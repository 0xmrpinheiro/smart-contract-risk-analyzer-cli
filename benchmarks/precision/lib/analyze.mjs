// Runs the built CLI on one corpus and turns its JSON report into keyed findings.
import { readFileSync } from "node:fs"
import path from "node:path"

import { CLI, countCodeLines, exists, isExcluded, listSolidity, run, toPosix } from "./common.mjs"

export function runCli(projectDir, target, exclude, extra = []) {
	if (!exists(CLI)) {
		throw new Error("dist/index.js is missing. Run pnpm build first.")
	}
	const args = [CLI, "analyze", target, "--format", "json", "--no-color", "--no-config"]
	for (const folder of exclude) {
		args.push("--exclude", folder)
	}
	args.push(...extra)

	const started = Date.now()
	// Exit code 1 only means that a finding met --fail-on.
	const result = run(process.execPath, args, {
		cwd: projectDir,
		allowFailure: true,
		env: { NO_COLOR: "1", FORCE_COLOR: "" },
	})
	if (result.status !== 0 && result.status !== 1) {
		throw new Error(`scra failed on ${projectDir} (${result.status})\n${result.stderr}`)
	}
	return { report: JSON.parse(result.stdout), seconds: (Date.now() - started) / 1000 }
}

/**
 * Gives each finding a key that survives unrelated code moves: rule id, path, contract,
 * function and the ordinal of the finding among those with the same four values, in source order.
 */
export function keyFindings(findings) {
	const sorted = [...findings].sort(
		(a, b) =>
			a.relativePath.localeCompare(b.relativePath) ||
			a.line - b.line ||
			a.column - b.column ||
			a.rule.localeCompare(b.rule),
	)
	const counts = new Map()

	return sorted.map((finding) => {
		const group = [finding.rule, finding.relativePath, finding.contract, finding.function].join("|")
		const ordinal = (counts.get(group) ?? 0) + 1
		counts.set(group, ordinal)
		return { ...finding, path: finding.relativePath, ordinal }
	})
}

/** Analyzes one precision corpus and returns its findings and size. */
export function analyzeCorpus(dir, corpus) {
	const { report, seconds } = runCli(dir, corpus.target, corpus.exclude)

	if (path.relative(dir, path.resolve(dir, report.projectRoot)) !== "") {
		throw new Error(`${corpus.id}: scra chose ${report.projectRoot} as project root, not the clone`)
	}

	const findings = keyFindings(
		report.findings.map((item) => ({
			rule: item.ruleId,
			relativePath: toPosix(item.location.relativePath),
			contract: item.contractName ?? "",
			function: item.functionName ?? "",
			line: item.location.line,
			column: item.location.column,
			severity: item.severity,
			confidence: item.confidence,
			message: item.message,
		})),
	)

	// The files that can be reported: the entry files minus the excluded folders. Code in
	// dependencies is read but is not reported, so it does not count.
	const entries = report.entryFiles.map(toPosix)
	const files = entries.filter((file) => !isExcluded(file, corpus.exclude))
	const lines = new Map(
		files.map((file) => [file, countCodeLines(readFileSync(path.join(dir, file), "utf8"))]),
	)
	const outside = findings.filter((finding) => !lines.has(finding.path))
	if (outside.length > 0) {
		throw new Error(`${corpus.id}: findings outside the counted files: ${outside[0].path}`)
	}
	const listed = listSolidity(dir, corpus.target === "." ? "" : corpus.target)

	return {
		id: corpus.id,
		seconds,
		complete: report.complete,
		warnings: report.warnings,
		projectType: report.projectType,
		analyzedFiles: report.analyzedFiles.length,
		dependencyFiles: report.analyzedFiles.filter((file) => !entries.includes(toPosix(file))).length,
		solidityFilesUnderTarget: listed.length,
		files: files.length,
		fileList: files,
		codeLines: [...lines.values()].reduce((sum, value) => sum + value, 0),
		filesWithFindings: new Set(findings.map((finding) => finding.path)).size,
		findings,
	}
}
