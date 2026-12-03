import path from "node:path"

import { SEVERITY_LEVELS } from "./constants"
import { AnalysisFailure, debugError, errorCode } from "./errors"
import { findGlobProblem } from "./glob"
import { ancestorsOf, exists, locateProject, readText } from "./project"
import type { ProjectType, RuleOverride, Severity } from "./types"

export const CONFIG_FILE = "scra.config.json"

export interface ScraConfig {
	exclude: string[]
	rules: Map<string, RuleOverride>
	failOn?: Severity
	minSeverity?: Severity
	includeDependencies?: boolean
}

const KEYS = ["exclude", "rules", "failOn", "minSeverity", "includeDependencies"]

export const EMPTY_CONFIG: ScraConfig = { exclude: [], rules: new Map() }

/** The nearest config file, up to the repository root, or the project root without a repository. */
export async function findConfigFile(
	targetPath: string,
	isFile: boolean,
	projectType: ProjectType,
): Promise<string | undefined> {
	const location = await locateProject(targetPath, isFile, projectType)
	const last = location.hasRepository ? location.repositoryRoot : location.projectRoot

	for (const directory of ancestorsOf(isFile ? path.dirname(targetPath) : targetPath, last)) {
		const candidate = path.join(directory, CONFIG_FILE)
		if (await exists(candidate)) {
			return candidate
		}
	}

	return undefined
}

/** Reads the config file. A mistake in it is an error, so a typo cannot switch off a check. */
export async function loadConfig(filePath: string, ruleIds: string[]): Promise<ScraConfig> {
	const name = path.basename(filePath)
	let source: string

	try {
		source = await readText(filePath)
	} catch (error) {
		debugError(error)
		throw new AnalysisFailure("config", `Unable to read config file ${name}: ${errorCode(error)}`)
	}

	let parsed: unknown

	try {
		parsed = JSON.parse(source)
	} catch {
		throw new AnalysisFailure("config", `${name} is not valid JSON`)
	}

	return validate(parsed, ruleIds, name)
}

export function assertRuleIds(ids: string[], ruleIds: string[], where: string): void {
	for (const id of ids) {
		if (!ruleIds.includes(id)) {
			throw new AnalysisFailure(
				"usage",
				`Unknown rule "${id}" in ${where}. Valid rules: ${ruleIds.join(", ")}`,
			)
		}
	}
}

/** A pattern that cannot match would leave the reader with the wrong idea of the report. */
export function assertPatterns(patterns: string[], where: string): void {
	for (const pattern of patterns) {
		const problem = findGlobProblem(pattern)
		if (problem) {
			throw new AnalysisFailure("usage", `Pattern "${pattern}" in ${where} ${problem}.`)
		}
	}
}

function fail(name: string, message: string): never {
	throw new AnalysisFailure("config", `${name}: ${message}`)
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readSeverity(value: unknown, key: string, name: string): Severity | undefined {
	if (value === undefined || SEVERITY_LEVELS.includes(value as Severity)) {
		return value as Severity | undefined
	}

	return fail(name, `"${key}" must be one of ${SEVERITY_LEVELS.join(", ")}`)
}

function validate(value: unknown, ruleIds: string[], name: string): ScraConfig {
	if (!isObject(value)) {
		return fail(name, "the file must contain a JSON object")
	}

	for (const key of Object.keys(value)) {
		if (!KEYS.includes(key)) {
			fail(name, `unknown key "${key}". Valid keys: ${KEYS.join(", ")}`)
		}
	}

	const { exclude = [] } = value
	if (!Array.isArray(exclude) || exclude.some((item) => typeof item !== "string")) {
		return fail(name, '"exclude" must be a list of strings')
	}
	assertPatterns(exclude, `"exclude" in ${name}`)

	const { includeDependencies } = value
	if (includeDependencies !== undefined && typeof includeDependencies !== "boolean") {
		return fail(name, '"includeDependencies" must be true or false')
	}

	const { rules: entries = {} } = value
	if (!isObject(entries)) {
		return fail(name, '"rules" must be an object')
	}

	const rules = new Map<string, RuleOverride>()
	assertRuleIds(Object.keys(entries), ruleIds, name)

	for (const [id, setting] of Object.entries(entries)) {
		if (setting === "off") {
			rules.set(id, { off: true })
		} else if (isObject(setting) && Object.keys(setting).join() === "severity") {
			rules.set(id, { severity: readSeverity(setting.severity, `rules.${id}.severity`, name) })
		} else {
			fail(name, `rules.${id} must be "off" or { "severity": "..." }`)
		}
	}

	return {
		exclude: exclude as string[],
		rules,
		failOn: readSeverity(value.failOn, "failOn", name),
		minSeverity: readSeverity(value.minSeverity, "minSeverity", name),
		includeDependencies,
	}
}
