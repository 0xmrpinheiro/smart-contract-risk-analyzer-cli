import type { AnalysisResult, RuleDefinition, Severity } from "../core/types"
import { describeWarning, escapeControls, groupFindingsByContract, isNotice } from "../core/utils"

const severityColor: Record<Severity, number> = {
	low: 36,
	medium: 33,
	high: 31,
	critical: 35,
}

export function renderTextReport(report: AnalysisResult, useColor: boolean): string {
	const result = escapeStrings(report)
	const lines: string[] = []

	lines.push(`${bold("Smart Contract Risk Analyzer", useColor)} v${result.version}`)
	lines.push(`Target: ${result.target}`)
	lines.push(`Project type: ${result.projectType} (root: ${result.projectRoot})`)
	if (result.config) {
		lines.push(`Config: ${result.config}`)
	}
	lines.push(
		`Analyzed files: ${result.analyzedFiles.length} (${result.entryFiles.length} entry files)`,
	)
	lines.push(
		`Severity summary: critical ${result.summary.critical} | high ${result.summary.high} | medium ${result.summary.medium} | low ${result.summary.low}`,
	)

	if (result.suppressed > 0) {
		lines.push(`Suppressed by comments: ${result.suppressed}`)
	}
	if (result.excludedFiles > 0) {
		lines.push(`Excluded files: ${result.excludedFiles}`)
	}
	if (result.disabledRules.length > 0) {
		lines.push(`Disabled rules: ${result.disabledRules.join(", ")}`)
	}

	if (!result.complete) {
		lines.push("")
		lines.push(bold("ANALYSIS INCOMPLETE: some code could not be read or checked.", useColor))
		for (const warning of result.warnings.filter((item) => !isNotice(item))) {
			lines.push(`  ${describeWarning(warning)}`)
		}
	}

	for (const warning of result.warnings.filter(isNotice)) {
		lines.push(`Note: ${describeWarning(warning)}`)
	}

	if (result.findings.length < result.summary.total) {
		lines.push(`Showing ${result.findings.length} of ${result.summary.total} findings`)
	}

	if (result.findings.length === 0) {
		lines.push("")
		lines.push(noFindingsText(result))
		return `${lines.join("\n")}\n`
	}

	for (const [groupName, findings] of groupFindingsByContract(result.findings)) {
		lines.push("")
		lines.push(bold(groupName, useColor))

		for (const finding of findings) {
			const severityLabel = paint(
				finding.severity.toUpperCase(),
				severityColor[finding.severity],
				useColor,
			)
			lines.push(
				`  [${severityLabel}] ${finding.title} - ${finding.location.relativePath}:${finding.location.line}:${finding.location.column}`,
			)
			lines.push(`    Rule: ${finding.ruleId}`)
			lines.push(`    Function: ${finding.functionName ?? "n/a"}`)
			lines.push(`    Message: ${finding.message}`)
			lines.push(`    Remediation: ${finding.remediation}`)
		}
	}

	lines.push("")
	lines.push("Triggered rules:")
	for (const rule of result.rulesTriggered) {
		lines.push(`- ${rule.ruleId} (${rule.severity}, ${rule.count} findings)`)
	}

	return `${lines.join("\n")}\n`
}

function noFindingsText(result: AnalysisResult): string {
	if (result.summary.total > 0) {
		return "No findings at or above the selected severity filter."
	}

	return result.suppressed > 0 ? "All findings were suppressed by comments." : "No findings."
}

export function renderRulesList(rules: RuleDefinition[], useColor: boolean): string {
	const lines = [`${bold("Built-in Rules", useColor)} (${rules.length})`, ""]

	for (const rule of rules) {
		lines.push(
			`- ${paint(rule.severity.toUpperCase(), severityColor[rule.severity], useColor)} ${rule.id}: ${rule.summary}`,
		)
		lines.push(`  Category: ${rule.category}`)
		lines.push(`  Remediation: ${rule.remediation}`)
	}

	return `${lines.join("\n")}\n`
}

/** Names and messages come from the analyzed code, which may hold terminal control characters. */
function escapeStrings(result: AnalysisResult): AnalysisResult {
	return JSON.parse(JSON.stringify(result), (_key, value) =>
		typeof value === "string" ? escapeControls(value) : value,
	)
}

function bold(value: string, useColor: boolean): string {
	return useColor ? `\u001B[1m${value}\u001B[22m` : value
}

function paint(value: string, color: number, useColor: boolean): string {
	return useColor ? `\u001B[${color}m${value}\u001B[39m` : value
}
