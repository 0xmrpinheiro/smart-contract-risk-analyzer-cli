import path from "node:path"

import type { AnalysisWarning, Finding } from "./types"

/** Compares code units, so that the order is the same in every locale. */
export function compareText(left: string, right: string): number {
	if (left === right) {
		return 0
	}

	return left < right ? -1 : 1
}

export function toPosixPath(value: string): string {
	return value.split(path.sep).join("/")
}

export function relativePath(from: string, to: string): string {
	const result = path.relative(from, to)
	return result.length > 0 ? toPosixPath(result) : "."
}

/** Path to print in a report. Never absolute, so reports do not expose local folders. */
export function displayPath(cwd: string, target: string): string {
	const result = path.relative(cwd, target)

	if (result.length === 0) {
		return "."
	}

	return path.isAbsolute(result) ? path.basename(target) : toPosixPath(result)
}

/** True when `target` is `folder` or below it. */
export function isInside(folder: string, target: string): boolean {
	const result = path.relative(folder, target)
	return result !== ".." && !result.startsWith(`..${path.sep}`) && !path.isAbsolute(result)
}

export function isSolidityFile(filePath: string): boolean {
	return path.extname(filePath).toLowerCase() === ".sol"
}

/** Line and column, both from 1. A line ends with LF, CRLF or CR. */
export function positionAt(content: string, offset: number): [number, number] {
	const lines = content.slice(0, offset).split(/\r\n|\r|\n/u)
	return [lines.length, (lines.at(-1) ?? "").length + 1]
}

/** Makes control and invisible characters visible, so that a name cannot change the terminal. */
export function escapeControls(value: string): string {
	return value.replace(
		/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
		(character) => `\\u{${character.codePointAt(0)?.toString(16)}}`,
	)
}

/** A notice is worth reading, but all code was still read. */
export function isNotice(warning: AnalysisWarning): boolean {
	return warning.kind === "nested-project"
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
