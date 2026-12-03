import { promises as fs, type Dirent } from "node:fs"
import os from "node:os"
import path from "node:path"

import { parse as parseToml } from "smol-toml"

import { AnalysisFailure, debugError, errorCode, isMissing } from "./errors"
import type {
	AnalysisWarning,
	ImportScope,
	PreparedProject,
	ProjectType,
	Remapping,
	ResolvedProjectType,
} from "./types"
import { compareText, displayPath, foldCase, isInside, isSolidityFile, toPosixPath } from "./utils"

const FOUNDRY_CONFIG_FILE = "foundry.toml"

const REMAPPINGS_FILE = "remappings.txt"

export const HARDHAT_CONFIG_FILES = [
	"hardhat.config.ts",
	"hardhat.config.js",
	"hardhat.config.cjs",
	"hardhat.config.mjs",
]

/** Ignored at any depth. */
const ALWAYS_IGNORED = [".git", "node_modules"]

/** Ignored only directly under a project root, next to the dependency folders. */
const ROOT_IGNORE_DIRS: Record<Exclude<ResolvedProjectType, "foundry">, string[]> = {
	hardhat: ["artifacts", "cache", "coverage", "dist", "test"],
	plain: ["artifacts", "cache", "coverage", "dist", "out"],
}

/** The same for Foundry: the settings that name a folder, and their defaults. */
const FOUNDRY_IGNORE_DIRS = {
	broadcast: "broadcast",
	cache_path: "cache",
	out: "out",
	script: "script",
	test: "test",
}

/** What the settings files of a project or library say. Paths are relative to its folder. */
interface SoliditySettings {
	remappings: Remapping[]
	libraryDirs: string[]
	skippedDirs: string[]
}

type OnError = (filePath: string, error: unknown) => void

/** A target that is missing, not Solidity or not readable stops the command. */
export async function checkTarget(targetPath: string, cwd: string): Promise<{ isFile: boolean }> {
	const shown = displayPath(cwd, targetPath)

	try {
		const stats = await fs.stat(targetPath)
		if (!stats.isDirectory() && !stats.isFile()) {
			throw new AnalysisFailure("usage", `Target is not a file or folder: ${shown}`)
		}
		if (stats.isFile() && !isSolidityFile(targetPath)) {
			throw new AnalysisFailure("usage", `Target file must be a Solidity file: ${shown}`)
		}
		if (stats.isDirectory()) {
			await fs.access(targetPath, fs.constants.R_OK | fs.constants.X_OK)
		}
		return { isFile: stats.isFile() }
	} catch (error) {
		if (error instanceof AnalysisFailure) {
			throw error
		}
		throw isMissing(error)
			? new AnalysisFailure("usage", `Target does not exist: ${shown}`)
			: new AnalysisFailure("io", `Unable to read target ${shown}: ${errorCode(error)}`)
	}
}

/** The project that a file or folder belongs to. */
export async function locateProject(
	targetPath: string,
	isFile: boolean,
	wanted: ProjectType,
): Promise<
	Pick<PreparedProject, "projectRoot" | "projectType" | "repositoryRoot" | "hasRepository">
> {
	const folder = isFile ? path.dirname(targetPath) : targetPath
	const repository = await findRepository(folder)
	const detected = await detectProject(folder, repository.repositoryRoot, wanted)

	return {
		...repository,
		projectRoot: detected?.projectRoot ?? folder,
		projectType: wanted === "auto" ? (detected?.projectType ?? "plain") : wanted,
	}
}

export async function prepareProject(
	targetPath: string,
	explicitProjectType: ProjectType,
	cwd = process.cwd(),
): Promise<PreparedProject> {
	const resolvedTarget = path.resolve(targetPath)
	const { isFile } = await checkTarget(resolvedTarget, cwd)
	const location = await locateProject(resolvedTarget, isFile, explicitProjectType)
	const { projectRoot, projectType } = location
	const warnings: AnalysisWarning[] = []
	const { remappings, libraryDirs, skippedDirs } = await loadSoliditySettings(
		projectRoot,
		projectType,
		(filePath, error) => warnings.push(readWarning(projectRoot, filePath, error)),
	)
	const project: PreparedProject = {
		...location,
		realRoot: await realPath(projectRoot),
		targetPath: resolvedTarget,
		entryFiles: [resolvedTarget],
		remappings,
		libraryDirs: libraryDirs.map((folder) => path.resolve(projectRoot, folder)),
		dependencyDirs: ["node_modules", "dependencies", ...libraryDirs],
		skippedDirs,
		warnings,
		scopes: new Map(),
	}

	if (!isFile) {
		project.entryFiles = await discoverEntryFiles(project)
	}

	if (project.entryFiles.length === 0) {
		throw noFilesFailure(project, displayPath(cwd, resolvedTarget))
	}

	return project
}

function noFilesFailure(project: PreparedProject, shownTarget: string): AnalysisFailure {
	const { projectRoot, targetPath, projectType, dependencyDirs, skippedDirs, warnings } = project
	const problem = warnings.find((warning) => warning.kind === "read-error")

	if (problem) {
		const message =
			problem.file === displayPath(projectRoot, targetPath)
				? problem.detail.replace("Unable to read", `Unable to read target ${shownTarget}`)
				: `${problem.detail} (${problem.file})`
		return new AnalysisFailure("io", message)
	}

	const skipped = [...new Set([...skippedDirs, ...dependencyDirs])].sort(compareText).join(", ")
	return new AnalysisFailure(
		"usage",
		`No Solidity files found under target: ${shownTarget} (skipped in a ${projectType} project: ${skipped}; to analyze a skipped folder, make it the target)`,
	)
}

function readWarning(projectRoot: string, filePath: string, error: unknown): AnalysisWarning {
	const file = displayPath(projectRoot, filePath)
	return { kind: "read-error", file, detail: `Unable to read: ${errorCode(error)}` }
}

/**
 * The nearest folder with `.git`. Without one, searches stop below the home folder, the
 * temporary folder and the top of the disk, where files belong to other work or other people.
 */
async function findRepository(
	startDirectory: string,
): Promise<{ repositoryRoot: string; hasRepository: boolean }> {
	const directories = ancestorsOf(startDirectory)

	for (const directory of directories) {
		if (await exists(path.join(directory, ".git"))) {
			return { repositoryRoot: directory, hasRepository: true }
		}
	}

	const shared = [os.homedir(), os.tmpdir(), path.parse(startDirectory).root]
	shared.push(...(await Promise.all(shared.map(realPath))))
	const end = directories.findIndex((directory) =>
		shared.some((folder) => path.relative(folder, directory) === ""),
	)
	return { repositoryRoot: directories[Math.max(end - 1, 0)], hasRepository: false }
}

/** The folder itself and the folders above it, up to `last`. */
export function ancestorsOf(startDirectory: string, last?: string): string[] {
	const directories = [startDirectory]
	let parent = path.dirname(startDirectory)

	while (directories.at(-1) !== last && parent !== directories.at(-1)) {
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
	const directories = ancestorsOf(startDirectory, repositoryRoot)

	for (const directory of directories) {
		for (const projectType of await projectTypesOf(directory)) {
			if (wanted === "auto" || wanted === projectType) {
				return { projectRoot: directory, projectType }
			}
		}
	}

	if (wanted === "auto" || wanted === "foundry") {
		for (const directory of directories) {
			if (await exists(path.join(directory, REMAPPINGS_FILE))) {
				return { projectRoot: directory, projectType: "foundry" }
			}
		}
	}

	return undefined
}

async function projectTypesOf(directory: string): Promise<Array<"foundry" | "hardhat">> {
	const types: Array<"foundry" | "hardhat"> = []

	if (await exists(path.join(directory, FOUNDRY_CONFIG_FILE))) {
		types.push("foundry")
	}

	for (const configName of HARDHAT_CONFIG_FILES) {
		if (await exists(path.join(directory, configName))) {
			types.push("hardhat")
			break
		}
	}

	return types
}

interface Walk {
	project: PreparedProject
	/** Real paths of folders to skip, with `foldCase`. */
	ignored: Set<string>
	/** Real paths, so that a link cannot lead to the same code twice or into a loop. */
	seen: Set<string>
	/** Followed last, so that code keeps its own path and not the one of a link to it. */
	links: string[]
	found: string[]
}

async function discoverEntryFiles(project: PreparedProject): Promise<string[]> {
	const { projectRoot, realRoot, targetPath, dependencyDirs, skippedDirs } = project
	const realTarget = await realPath(targetPath)
	const walk: Walk = {
		project,
		ignored: new Set(),
		seen: new Set(),
		links: [],
		found: [],
	}
	ignoreFolders(walk, realRoot, [...skippedDirs, ...dependencyDirs])
	await walkDirectory(walk, targetPath, realTarget)

	const boundary = project.hasRepository ? await realPath(project.repositoryRoot) : realRoot
	for (const link of walk.links) {
		await followLink(walk, link, [boundary, realTarget])
	}

	return walk.found.sort((left, right) =>
		compareText(displayPath(projectRoot, left), displayPath(projectRoot, right)),
	)
}

/** Skips these folders under a project root, whichever path leads to them. */
function ignoreFolders(walk: Walk, realRoot: string, names: string[]): void {
	for (const name of names) {
		walk.ignored.add(foldCase(path.resolve(realRoot, name)))
	}
}

async function walkDirectory(walk: Walk, directory: string, realDirectory: string): Promise<void> {
	if (walk.seen.has(realDirectory)) {
		return
	}
	walk.seen.add(realDirectory)

	const { project } = walk
	let entries: Dirent[]

	try {
		entries = await fs.readdir(directory, { withFileTypes: true })
	} catch (error) {
		project.warnings.push(readWarning(project.projectRoot, directory, error))
		return
	}

	if (directory !== project.projectRoot && realDirectory !== project.realRoot) {
		await noteNestedProject(walk, directory, realDirectory)
	}

	for (const entry of entries.sort((left, right) => compareText(left.name, right.name))) {
		const absolutePath = path.join(directory, entry.name)
		const real = path.join(realDirectory, entry.name)

		if (ALWAYS_IGNORED.includes(foldCase(entry.name)) || walk.ignored.has(foldCase(real))) {
			continue
		}

		if (entry.isSymbolicLink()) {
			walk.links.push(absolutePath)
		} else if (entry.isDirectory()) {
			await walkDirectory(walk, absolutePath, real)
		} else if (entry.isFile() && isSolidityFile(entry.name)) {
			addFile(walk, absolutePath, real)
		}
	}
}

function addFile(walk: Walk, filePath: string, real: string): void {
	if (!walk.seen.has(real)) {
		walk.seen.add(real)
		walk.found.push(filePath)
	}
}

/** Code in a nested project is reported, but its own dependencies are not. */
async function noteNestedProject(walk: Walk, directory: string, real: string): Promise<void> {
	const [projectType] = await projectTypesOf(directory)
	if (!projectType) {
		return
	}

	const { project } = walk
	const scope = projectType === "foundry" ? await loadScope(project, directory, false) : undefined
	const skippedDirs =
		projectType === "foundry" ? (scope?.skippedDirs ?? []) : ROOT_IGNORE_DIRS[projectType]
	const dependencyDirs = [
		"dependencies",
		...(scope?.libraryDirs ?? []).map((folder) => path.relative(directory, folder)),
	]
	ignoreFolders(walk, real, [...skippedDirs, ...dependencyDirs])

	for (const relative of [
		path.relative(project.projectRoot, directory),
		path.relative(project.realRoot, real),
	]) {
		project.dependencyDirs.push(...dependencyDirs.map((folder) => path.join(relative, folder)))
	}
	project.warnings.push({
		kind: "nested-project",
		file: displayPath(project.projectRoot, directory),
		detail: `This folder is a ${projectType} project of its own. Scan it separately for exact results.`,
	})
}

async function followLink(walk: Walk, link: string, boundaries: string[]): Promise<void> {
	const { project } = walk
	let real: string
	let isDirectory: boolean
	let isFile: boolean

	try {
		real = await fs.realpath(link)
		const stats = await fs.stat(real)
		isDirectory = stats.isDirectory()
		isFile = stats.isFile() && isSolidityFile(link)
	} catch (error) {
		// A broken link to something else hides no code.
		if (isSolidityFile(link) || !isMissing(error)) {
			project.warnings.push(readWarning(project.projectRoot, link, error))
		}
		return
	}

	if (!isDirectory && !isFile) {
		return
	}

	if (!boundaries.some((boundary) => isInside(boundary, real))) {
		project.warnings.push({
			kind: "read-error",
			file: displayPath(project.projectRoot, link),
			detail:
				"This link leads outside the repository. Files behind it are only read when they are imported, as dependencies.",
		})
		return
	}

	if (inDependencyFolder(project, path.relative(project.realRoot, real))) {
		return
	}

	if (isDirectory) {
		await walkDirectory(walk, link, real)
	} else {
		addFile(walk, link, real)
	}
}

export async function resolveImportSpecifier(
	specifier: string,
	importerPath: string,
	project: PreparedProject,
): Promise<string | undefined> {
	const normalizedSpecifier = specifier.replaceAll("\\", "/")
	const candidates = new Set<string>()
	const folders = [path.dirname(importerPath), path.dirname(await realPath(importerPath))]

	if (normalizedSpecifier.startsWith(".")) {
		for (const folder of folders) {
			addSolidityCandidates(candidates, path.resolve(folder, normalizedSpecifier))
		}
	} else {
		const scopes = await importScopes(project, importerPath)
		addRemappedCandidates(candidates, project, scopes, importerPath, normalizedSpecifier)

		for (const directory of scopes.flatMap((scope) => scope.libraryDirs)) {
			addFoundryLibraryCandidates(candidates, directory, normalizedSpecifier)
		}

		// A package manager may link a package into place. Its own packages are near its real folder.
		for (const start of [...folders].reverse().concat(project.projectRoot)) {
			for (const directory of ancestorsOf(start, project.repositoryRoot)) {
				addSolidityCandidates(candidates, path.join(directory, "node_modules", normalizedSpecifier))
			}
		}

		for (const { root } of scopes) {
			addSolidityCandidates(candidates, path.join(root, normalizedSpecifier))
			addSolidityCandidates(candidates, path.join(root, "contracts", normalizedSpecifier))
			addSolidityCandidates(candidates, path.join(root, "src", normalizedSpecifier))
		}
	}

	for (const candidate of candidates) {
		try {
			if ((await fs.stat(candidate)).isFile() && isSolidityFile(await fs.realpath(candidate))) {
				return candidate
			}
		} catch (error) {
			if (!isMissing(error)) {
				project.warnings.push({
					kind: "read-error",
					file: displayPath(project.projectRoot, importerPath),
					detail: `Unable to read import "${specifier}": ${errorCode(error)}`,
				})
			}
		}
	}

	return undefined
}

/** The folders whose import settings apply to a file, nearest first. The project comes last. */
async function importScopes(
	project: PreparedProject,
	importerPath: string,
): Promise<ImportScope[]> {
	const { projectRoot, remappings, libraryDirs } = project
	const scopes: ImportScope[] = [{ root: projectRoot, remappings, libraryDirs }]
	const below = ancestorsOf(path.dirname(importerPath), project.repositoryRoot)
		.filter((directory) => !isInside(directory, projectRoot))
		.reverse()

	for (const directory of below) {
		const parent = path.dirname(directory)
		const isLibrary = scopes.some((scope) => scope.libraryDirs.includes(parent))
		const scope = await loadScope(project, directory, isLibrary)
		if (scope) {
			scopes.unshift(scope)
		}
	}

	return scopes
}

/** Reads the import settings of a library or a nested project. */
async function loadScope(
	project: PreparedProject,
	directory: string,
	isLibrary: boolean,
): Promise<ImportScope | undefined> {
	if (!project.scopes.has(directory)) {
		const isScope =
			isLibrary ||
			(await exists(path.join(directory, REMAPPINGS_FILE))) ||
			(await projectTypesOf(directory)).length > 0
		project.scopes.set(directory, isScope ? await readScope(project, directory) : undefined)
	}

	return project.scopes.get(directory)
}

async function readScope(project: PreparedProject, root: string): Promise<ImportScope> {
	const onError: OnError = (filePath, error) => {
		project.warnings.push(readWarning(project.projectRoot, filePath, error))
	}

	try {
		const { libraryDirs, ...settings } = await loadSoliditySettings(root, "foundry", onError)
		return {
			root,
			...settings,
			libraryDirs: libraryDirs.map((folder) => path.resolve(root, folder)),
		}
	} catch (error) {
		// Other people's broken settings must not stop the analysis.
		if (!(error instanceof AnalysisFailure)) {
			throw error
		}
		project.warnings.push({
			kind: "read-error",
			file: displayPath(project.projectRoot, root),
			detail: error.message,
		})
		return { root, remappings: [], libraryDirs: [path.join(root, "lib")] }
	}
}

/** Like forge: the longest context wins, then the longest prefix. */
function addRemappedCandidates(
	candidates: Set<string>,
	project: PreparedProject,
	scopes: ImportScope[],
	importerPath: string,
	specifier: string,
): void {
	const matches = [...scopes].reverse().flatMap(({ root, remappings }) => {
		const importer = toPosixPath(path.relative(root, importerPath))
		const depth = path.relative(project.projectRoot, root).length

		return remappings
			.filter(
				({ context = "", prefix }) => importer.startsWith(context) && specifier.startsWith(prefix),
			)
			.map(({ context = "", prefix, target }) => ({
				contextLength: depth + context.length,
				prefix,
				folder: path.resolve(root, target),
			}))
	})
	matches.sort(
		(left, right) =>
			right.contextLength - left.contextLength || right.prefix.length - left.prefix.length,
	)

	for (const { prefix, folder } of matches) {
		addSolidityCandidates(candidates, path.join(folder, specifier.slice(prefix.length)))
	}
}

function addFoundryLibraryCandidates(
	candidates: Set<string>,
	libraryDir: string,
	specifier: string,
): void {
	const [libraryName, ...rest] = specifier.split("/")
	const suffix = rest.join("/")

	addSolidityCandidates(candidates, path.join(libraryDir, libraryName, suffix))
	addSolidityCandidates(candidates, path.join(libraryDir, libraryName, "src", suffix))
	addSolidityCandidates(candidates, path.join(libraryDir, libraryName, "contracts", suffix))

	// The mappings forge works out by itself after `forge install` of OpenZeppelin.
	for (const [scope, folder] of [
		["@openzeppelin/contracts/", "openzeppelin-contracts"],
		["@openzeppelin/contracts-upgradeable/", "openzeppelin-contracts-upgradeable"],
	]) {
		if (specifier.startsWith(scope)) {
			addSolidityCandidates(
				candidates,
				path.join(libraryDir, folder, "contracts", specifier.slice(scope.length)),
			)
		}
	}
}

/** Only `.sol` files: an import must not make the tool open anything else. */
function addSolidityCandidates(candidates: Set<string>, candidatePath: string): void {
	candidates.add(
		path.normalize(isSolidityFile(candidatePath) ? candidatePath : `${candidatePath}.sol`),
	)
}

async function loadSoliditySettings(
	root: string,
	projectType: ResolvedProjectType,
	onError: OnError,
): Promise<SoliditySettings> {
	const remappings = new Map<string, Remapping>()
	const add = (entry: string): void => {
		// `context:prefix=target`, where the context is optional.
		const [, context, prefix, target] = entry.match(/^(?:([^:=]*):)?([^=]+)=(.+)$/u) ?? []
		const trimmed = { context: context?.trim().replace(/^\.\//u, ""), prefix: prefix?.trim() }

		if (trimmed.prefix && target?.trim()) {
			remappings.set(`${trimmed.context ?? ""}:${trimmed.prefix}`, {
				context: trimmed.context || undefined,
				prefix: trimmed.prefix,
				target: target.trim(),
			})
		}
	}
	const remappingsFile = await readOptional(path.join(root, REMAPPINGS_FILE), onError)

	for (const line of remappingsFile?.split(/\r?\n/u) ?? []) {
		if (!line.trim().startsWith("#")) {
			add(line.trim())
		}
	}

	let libraryDirs: string[] = []
	let skippedDirs: string[]

	if (projectType === "foundry") {
		const foundryToml = await readOptional(path.join(root, FOUNDRY_CONFIG_FILE), onError)
		const profile = readFoundryProfile(foundryToml ?? "")
		profile.remappings.forEach(add)
		// The project's own code is never skipped, whatever the other settings say.
		const holdsSource = (folder: string): boolean =>
			isInside(path.resolve(root, folder), path.resolve(root, profile.src))
		const dropSource = (folders: string[]): string[] =>
			[...new Set(folders)].filter((folder) => !holdsSource(folder))
		libraryDirs = dropSource(["lib", ...profile.libs])
		skippedDirs = dropSource(["artifacts", ...profile.skipped])
	} else {
		skippedDirs = ROOT_IGNORE_DIRS[projectType]
	}

	return { remappings: [...remappings.values()], libraryDirs, skippedDirs }
}

function readFoundryProfile(source: string): {
	remappings: string[]
	libs: string[]
	src: string
	skipped: string[]
} {
	let parsed: Record<string, unknown>

	try {
		parsed = parseToml(source)
	} catch (error) {
		debugError(error)
		const reason = errorCode(error).split("\n")[0]
		throw new AnalysisFailure("config", `Unable to read foundry.toml: ${reason}`)
	}

	const profiles = (parsed.profile ?? {}) as Record<string, Record<string, unknown> | undefined>
	const profile = { ...profiles.default, ...profiles[process.env.FOUNDRY_PROFILE || "default"] }
	const strings = (value: unknown): string[] =>
		[value].flat().filter((item): item is string => typeof item === "string")
	const folder = (key: string, standard: string): string =>
		typeof profile[key] === "string" && profile[key] !== "" ? profile[key] : standard

	return {
		remappings: strings(profile.remappings ?? parsed.remappings),
		libs: strings(profile.libs),
		src: folder("src", "src"),
		skipped: Object.entries(FOUNDRY_IGNORE_DIRS).map(([key, name]) => folder(key, name)),
	}
}

/** Code the project only uses: installed packages, libraries, files outside the root. */
export async function isDependency(project: PreparedProject, filePath: string): Promise<boolean> {
	const inside = (root: string, file: string): boolean =>
		isInside(root, file) && !inDependencyFolder(project, path.relative(root, file))

	// A link inside the project does not make the code behind it the project's own.
	return (
		!inside(project.projectRoot, filePath) || !inside(project.realRoot, await realPath(filePath))
	)
}

function inDependencyFolder(project: PreparedProject, relative: string): boolean {
	const posix = foldCase(toPosixPath(relative))

	return (
		posix.split("/").includes("node_modules") ||
		project.dependencyDirs.some((directory) => {
			const normalized = path.posix.normalize(directory.replaceAll("\\", "/"))
			const folder = foldCase(normalized.replace(/\/$/, ""))
			return `${posix}/`.startsWith(`${folder}/`)
		})
	)
}

async function readOptional(filePath: string, onError: OnError): Promise<string | undefined> {
	try {
		return await readText(filePath)
	} catch (error) {
		if (!isMissing(error)) {
			onError(filePath, error)
		}
		return undefined
	}
}

/** Reads a settings file. Opening a pipe or a device could wait for ever. */
export async function readText(filePath: string): Promise<string> {
	if (!(await fs.stat(filePath)).isFile()) {
		throw new AnalysisFailure("io", "it is not a normal file")
	}

	const bytes = await fs.readFile(filePath)
	if (["fffe", "feff"].includes(bytes.subarray(0, 2).toString("hex")) || bytes.includes(0)) {
		throw new AnalysisFailure("config", "the file is UTF-16 or binary. Save it as UTF-8")
	}

	return bytes.toString("utf8").replace(/^\uFEFF/u, "")
}

/** The path without links, or the path itself if it cannot be read. */
export async function realPath(filePath: string): Promise<string> {
	return fs.realpath(filePath).catch(() => filePath)
}

/** True also when something is there that cannot be read. */
export async function exists(filePath: string): Promise<boolean> {
	return fs.stat(filePath).then(
		() => true,
		(error) => !isMissing(error),
	)
}
