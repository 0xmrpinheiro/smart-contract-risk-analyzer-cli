import { promises as fs } from "node:fs"
import path from "node:path"

import { parse as parseToml } from "smol-toml"

import { AnalysisFailure } from "./errors"
import type { PreparedProject, ProjectType, Remapping, ResolvedProjectType } from "./types"

const HARDHAT_CONFIG_FILES = [
	"hardhat.config.ts",
	"hardhat.config.js",
	"hardhat.config.cjs",
	"hardhat.config.mjs",
]

const ENTRY_IGNORE_DIRS: Record<ResolvedProjectType, Set<string>> = {
	foundry: new Set([
		".git",
		"artifacts",
		"broadcast",
		"cache",
		"dependencies",
		"lib",
		"node_modules",
		"out",
		"script",
		"test",
	]),
	hardhat: new Set([".git", "artifacts", "cache", "coverage", "dist", "node_modules", "test"]),
	plain: new Set([".git", "artifacts", "cache", "coverage", "dist", "node_modules", "out"]),
}

export async function prepareProject(
	targetPath: string,
	explicitProjectType: ProjectType,
): Promise<PreparedProject> {
	const resolvedTarget = path.resolve(targetPath)
	const targetStats = await safeStat(resolvedTarget)

	if (!targetStats) {
		throw new AnalysisFailure("usage", `Target does not exist: ${resolvedTarget}`)
	}

	if (targetStats.isFile() && path.extname(resolvedTarget) !== ".sol") {
		throw new AnalysisFailure("usage", `Target file must be a Solidity file: ${resolvedTarget}`)
	}

	const detectionBase = targetStats.isDirectory() ? resolvedTarget : path.dirname(resolvedTarget)
	const repositoryRoot = await findRepositoryRoot(detectionBase)
	const detected = await detectProject(detectionBase, repositoryRoot, explicitProjectType)
	const projectType =
		explicitProjectType === "auto" ? (detected?.projectType ?? "plain") : explicitProjectType
	const projectRoot = detected?.projectRoot ?? detectionBase
	const { remappings, libraryDirs } = await loadSolidityConfig(projectRoot, projectType)
	const dependencyDirs = ["node_modules", "dependencies", ...libraryDirs]
	const entryFiles = await discoverEntryFiles(
		resolvedTarget,
		targetStats.isDirectory(),
		projectType,
		new Set(dependencyDirs.map((directory) => path.resolve(projectRoot, directory))),
	)

	if (entryFiles.length === 0) {
		throw new AnalysisFailure("usage", `No Solidity files found under target: ${resolvedTarget}`)
	}

	return {
		projectRoot,
		targetPath: resolvedTarget,
		projectType,
		entryFiles,
		remappings,
		dependencyDirs,
		repositoryRoot,
	}
}

/** The nearest folder with `.git`. Without one, the whole disk counts as the repository. */
async function findRepositoryRoot(startDirectory: string): Promise<string> {
	for (const directory of ancestorsOf(startDirectory)) {
		if (await safeStat(path.join(directory, ".git"))) {
			return directory
		}
	}

	return path.parse(startDirectory).root
}

function ancestorsOf(startDirectory: string): string[] {
	const directories = [startDirectory]
	let parent = path.dirname(startDirectory)

	while (parent !== directories.at(-1)) {
		directories.push(parent)
		parent = path.dirname(parent)
	}

	return directories
}

async function detectProject(
	startDirectory: string,
	repositoryRoot: string,
	wanted: ProjectType,
): Promise<{ projectRoot: string; projectType: ResolvedProjectType } | undefined> {
	const canBe = (type: ResolvedProjectType): boolean => wanted === "auto" || wanted === type

	for (const directory of ancestorsOf(startDirectory)) {
		if (canBe("foundry") && (await safeStat(path.join(directory, "foundry.toml")))) {
			return { projectRoot: directory, projectType: "foundry" }
		}

		if (canBe("hardhat") && (await hasHardhatMarkers(directory))) {
			return { projectRoot: directory, projectType: "hardhat" }
		}

		if (directory === repositoryRoot) {
			return undefined
		}
	}

	return undefined
}

async function hasHardhatMarkers(directory: string): Promise<boolean> {
	for (const configName of HARDHAT_CONFIG_FILES) {
		if (await safeStat(path.join(directory, configName))) {
			return true
		}
	}

	return false
}

async function discoverEntryFiles(
	targetPath: string,
	targetIsDirectory: boolean,
	projectType: ResolvedProjectType,
	dependencyDirs: Set<string>,
): Promise<string[]> {
	if (!targetIsDirectory) {
		return [targetPath]
	}

	const discovered: string[] = []
	await walkDirectory(targetPath, ENTRY_IGNORE_DIRS[projectType], dependencyDirs, discovered)
	return discovered.sort((left, right) => left.localeCompare(right))
}

async function walkDirectory(
	directory: string,
	ignoreDirs: Set<string>,
	dependencyDirs: Set<string>,
	discovered: string[],
): Promise<void> {
	const entries = await fs.readdir(directory, { withFileTypes: true })

	for (const entry of entries) {
		const absolutePath = path.join(directory, entry.name)

		if (entry.isDirectory()) {
			if (!ignoreDirs.has(entry.name) && !dependencyDirs.has(absolutePath)) {
				await walkDirectory(absolutePath, ignoreDirs, dependencyDirs, discovered)
			}
			continue
		}

		if (entry.isFile() && path.extname(entry.name) === ".sol") {
			discovered.push(absolutePath)
		}
	}
}

export async function resolveImportSpecifier(
	specifier: string,
	importerPath: string,
	project: PreparedProject,
): Promise<string | undefined> {
	const normalizedSpecifier = specifier.replaceAll("\\", "/")
	const candidates = new Set<string>()

	if (normalizedSpecifier.startsWith(".")) {
		addSolidityCandidates(candidates, path.resolve(path.dirname(importerPath), normalizedSpecifier))
	} else {
		const matchedRemappings = [...project.remappings].sort(
			(left, right) => right.prefix.length - left.prefix.length,
		)

		for (const remapping of matchedRemappings) {
			if (normalizedSpecifier.startsWith(remapping.prefix)) {
				const suffix = normalizedSpecifier.slice(remapping.prefix.length)
				addSolidityCandidates(candidates, path.join(project.projectRoot, remapping.target, suffix))
			}
		}

		if (project.projectType === "foundry") {
			addSolidityCandidates(candidates, path.join(project.projectRoot, "lib", normalizedSpecifier))
			addFoundryLibraryCandidates(candidates, project.projectRoot, normalizedSpecifier)
		}

		for (const directory of ancestorsOf(project.projectRoot)) {
			addSolidityCandidates(candidates, path.join(directory, "node_modules", normalizedSpecifier))
			if (directory === project.repositoryRoot) {
				break
			}
		}

		addSolidityCandidates(candidates, path.join(project.projectRoot, normalizedSpecifier))
		addSolidityCandidates(
			candidates,
			path.join(project.projectRoot, "contracts", normalizedSpecifier),
		)
		addSolidityCandidates(candidates, path.join(project.projectRoot, "src", normalizedSpecifier))
	}

	for (const candidate of candidates) {
		if ((await safeStat(candidate))?.isFile()) {
			return candidate
		}
	}

	return undefined
}

function addFoundryLibraryCandidates(
	candidates: Set<string>,
	projectRoot: string,
	specifier: string,
): void {
	const segments = specifier.split("/")

	if (segments.length === 0) {
		return
	}

	const [libraryName, ...rest] = segments
	const suffix = rest.join("/")

	addSolidityCandidates(candidates, path.join(projectRoot, "lib", libraryName, suffix))
	addSolidityCandidates(candidates, path.join(projectRoot, "lib", libraryName, "src", suffix))
	addSolidityCandidates(candidates, path.join(projectRoot, "lib", libraryName, "contracts", suffix))

	// The mappings forge works out by itself after `forge install` of OpenZeppelin.
	for (const [scope, folder] of [
		["@openzeppelin/contracts/", "openzeppelin-contracts"],
		["@openzeppelin/contracts-upgradeable/", "openzeppelin-contracts-upgradeable"],
	]) {
		if (specifier.startsWith(scope)) {
			addSolidityCandidates(
				candidates,
				path.join(projectRoot, "lib", folder, "contracts", specifier.slice(scope.length)),
			)
		}
	}
}

function addSolidityCandidates(candidates: Set<string>, candidatePath: string): void {
	candidates.add(path.normalize(candidatePath))

	if (path.extname(candidatePath) !== ".sol") {
		candidates.add(path.normalize(`${candidatePath}.sol`))
	}
}

async function loadSolidityConfig(
	projectRoot: string,
	projectType: ResolvedProjectType,
): Promise<{ remappings: Remapping[]; libraryDirs: string[] }> {
	const remappings = new Map<string, string>()
	const libraryDirs = new Set(projectType === "foundry" ? ["lib"] : [])
	const add = (entry: string): void => {
		// `context:prefix=target`: the context narrows a mapping, which is not needed here.
		const separator = entry.indexOf("=")
		const prefix = entry.slice(0, separator).split(":").at(-1)?.trim()
		const target = entry.slice(separator + 1).trim()

		if (separator > 0 && prefix && target) {
			remappings.set(prefix, target)
		}
	}

	const remappingsFile = await safeReadFile(path.join(projectRoot, "remappings.txt"))

	for (const line of remappingsFile?.split(/\r?\n/u) ?? []) {
		if (!line.trim().startsWith("#")) {
			add(line.trim())
		}
	}

	const foundryToml =
		projectType === "foundry"
			? await safeReadFile(path.join(projectRoot, "foundry.toml"))
			: undefined

	if (foundryToml) {
		const profile = readFoundryProfile(foundryToml)
		profile.remappings.forEach(add)
		for (const directory of profile.libs) {
			libraryDirs.add(directory)
		}
	}

	return {
		remappings: [...remappings.entries()].map(([prefix, target]) => ({ prefix, target })),
		libraryDirs: [...libraryDirs],
	}
}

function readFoundryProfile(source: string): { remappings: string[]; libs: string[] } {
	let parsed: Record<string, unknown>

	try {
		parsed = parseToml(source)
	} catch (error) {
		const reason = error instanceof Error ? error.message.split("\n")[0] : "unknown error"
		throw new AnalysisFailure("config", `Unable to read foundry.toml: ${reason}`)
	}

	const profiles = parsed.profile as { default?: Record<string, unknown> } | undefined
	const strings = (value: unknown): string[] =>
		Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

	return {
		remappings: strings(profiles?.default?.remappings ?? parsed.remappings),
		libs: strings(profiles?.default?.libs),
	}
}

/** Code the project only uses: installed packages, libraries, files outside the root. */
export function isDependency(project: PreparedProject, filePath: string): boolean {
	const relative = path.relative(project.projectRoot, filePath)

	if (relative.startsWith("..") || path.isAbsolute(relative)) {
		return true
	}

	const posix = relative.split(path.sep).join("/")
	return (
		posix.split("/").includes("node_modules") ||
		project.dependencyDirs.some((directory) => {
			const folder = path.posix.normalize(directory.replaceAll("\\", "/")).replace(/\/$/, "")
			return posix.startsWith(`${folder}/`)
		})
	)
}

async function safeReadFile(filePath: string): Promise<string | undefined> {
	try {
		return await fs.readFile(filePath, "utf8")
	} catch {
		return undefined
	}
}

async function safeStat(filePath: string): Promise<import("node:fs").Stats | undefined> {
	try {
		return await fs.stat(filePath)
	} catch {
		return undefined
	}
}
