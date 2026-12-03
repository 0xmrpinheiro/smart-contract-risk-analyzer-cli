import path from "node:path"

import type { Finding } from "./types"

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

	return [...groups.entries()].sort((left, right) => left[0].localeCompare(right[0]))
}
