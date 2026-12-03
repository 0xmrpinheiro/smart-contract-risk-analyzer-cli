import path from "node:path"

import type { AnalysisWarning, Finding } from "./types"

/** Compares code units, so that the order is the same in every locale. */
export function compareText(left: string, right: string): number {
	if (left === right) {
		return 0
	}

	return left < right ? -1 : 1
}

/** On these systems `Test` and `test` are normally the same folder. */
export const IGNORES_CASE = ["win32", "darwin"].includes(process.platform)

export function foldCase(value: string, ignoreCase = IGNORES_CASE): string {
	return ignoreCase ? value.toLowerCase() : value
}

export function toPosixPath(value: string, paths: path.PlatformPath = path): string {
	return value.split(paths.sep).join("/")
}

export function relativePath(from: string, to: string): string {
	const result = path.relative(from, to)
	return result.length > 0 ? toPosixPath(result) : "."
}

/** Path to print in a report. Never absolute, so reports do not expose local folders. */
export function displayPath(cwd: string, target: string, paths: path.PlatformPath = path): string {
	const result = paths.relative(cwd, target)

	if (result.length === 0) {
		return "."
	}

	return paths.isAbsolute(result) ? paths.basename(target) : toPosixPath(result, paths)
}

/** True when `target` is `folder` or below it. */
export function isInside(folder: string, target: string): boolean {
	const result = path.relative(folder, target)
	return result !== ".." && !result.startsWith(`..${path.sep}`) && !path.isAbsolute(result)
}

export function isSolidityFile(filePath: string): boolean {
	return path.extname(filePath).toLowerCase() === ".sol"
}

/** The offset where each line starts. A line ends with LF, CRLF or CR. */
export function findLineStarts(content: string): number[] {
	const starts = [0]

	for (const match of content.matchAll(/\r\n|\r|\n/gu)) {
		starts.push(match.index + match[0].length)
	}

	return starts
}

/** Line and column, both from 1. */
export function positionAt(lineStarts: number[], offset: number): [number, number] {
	let low = 0
	let high = lineStarts.length - 1

	while (low < high) {
		const middle = Math.ceil((low + high) / 2)
		if (lineStarts[middle] <= offset) {
			low = middle
		} else {
			high = middle - 1
		}
	}

	return [low + 1, offset - lineStarts[low] + 1]
}

const CONTROLS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/** Makes control and invisible characters visible, so that a name cannot change the terminal. */
export function escapeControls(value: string): string {
	return value.replace(CONTROLS_RE, (character) => `\\u{${character.codePointAt(0)?.toString(16)}}`)
}

/** The same for JSON text, as escapes that a JSON parser turns back. Keeps the line ends. */
export function escapeJsonControls(json: string): string {
	return json.replace(CONTROLS_RE, (character) =>
		character === "\n"
			? character
			: character.replace(
					/./gs,
					(unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
				),
	)
}

/** A notice is worth reading, but all code was still read. */
export function isNotice(warning: AnalysisWarning): boolean {
	return warning.kind === "nested-project" || warning.kind === "unknown-rule"
}

export function describeWarning(warning: AnalysisWarning): string {
	return `${warning.ruleId ?? warning.file}: ${warning.detail}`
}

export function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;")
}

export function dedupeFindings(findings: Finding[]): Finding[] {
	const seen = new Set<string>()
	const result: Finding[] = []

	for (const finding of findings) {
		const key = [
			finding.ruleId,
			finding.location.relativePath,
			finding.location.line,
			finding.location.column,
			finding.contractName ?? "",
			finding.functionName ?? "",
			finding.message,
		].join("|")

		if (seen.has(key)) {
			continue
		}

		seen.add(key)
		result.push(finding)
	}

	return result
}

export function groupFindingsByContract(findings: Finding[]): Array<[string, Finding[]]> {
	const groups = new Map<string, Finding[]>()

	for (const finding of findings) {
		const key = finding.contractName ?? finding.location.relativePath
		const existing = groups.get(key)

		if (existing) {
			existing.push(finding)
			continue
		}

		groups.set(key, [finding])
	}

	return [...groups.entries()].sort((left, right) => compareText(left[0], right[0]))
}
