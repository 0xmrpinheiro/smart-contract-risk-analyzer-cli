import { TOOL_URL, TOOL_VERSION } from "../core/constants"
import type {
	AnalysisResult,
	AnalysisWarning,
	Confidence,
	Finding,
	RuleDefinition,
	Severity,
} from "../core/types"
import { describeWarning, escapeJsonControls, isNotice } from "../core/utils"

export const SARIF_SCHEMA =
	"https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json"

export const RULE_PAGES_URL =
	"https://0xmrpinheiro.github.io/smart-contract-risk-analyzer-cli/rules"

type Level = "error" | "warning" | "note"

const LEVELS: Record<Severity, Level> = {
	critical: "error",
	high: "error",
	medium: "warning",
	low: "note",
}

/** GitHub reads `problem.severity` for rules without `security-severity`. */
const PROBLEM_SEVERITIES: Record<Severity, string> = {
	critical: "error",
	high: "error",
	medium: "warning",
	low: "recommendation",
}

/** GitHub shows 9.0 and up as critical, 7.0 high, 4.0 medium, and above 0 low. */
const SECURITY_SEVERITIES: Record<Severity, string> = {
	critical: "9.5",
	high: "8.0",
	medium: "5.5",
	low: "3.0",
}

const PRECISIONS: Record<Confidence, string> = {
	high: "high",
	medium: "medium",
	low: "low",
}

interface Descriptor {
	id: string
	rule: RuleDefinition
	severity: Severity
}

/**
 * A SARIF 2.1.0 log for GitHub code scanning and other SARIF viewers.
 *
 * GitHub takes the severity of an alert from its rule, not from the result. A finding that
 * a rule rates differently from its default therefore gets its own rule id,
 * `<rule-id>/<severity>`, so that the Security tab shows the severity the report shows.
 */
export function renderSarifReport(result: AnalysisResult, rules: RuleDefinition[]): string {
	const descriptors: Descriptor[] = rules.map((rule) => ({
		id: rule.id,
		rule,
		severity: rule.severity,
	}))
	const indexes = new Map(descriptors.map((descriptor, index) => [descriptor.id, index]))
	const byId = new Map(rules.map((rule) => [rule.id, rule]))

	const ruleFor = (finding: Finding): { ruleId: string; ruleIndex?: number } => {
		const rule = byId.get(finding.ruleId)
		if (!rule) {
			return { ruleId: finding.ruleId }
		}

		const id = finding.severity === rule.severity ? rule.id : `${rule.id}/${finding.severity}`
		let index = indexes.get(id)
		if (index === undefined) {
			index = descriptors.length
			indexes.set(id, index)
			descriptors.push({ id, rule, severity: finding.severity })
		}
		return { ruleId: id, ruleIndex: index }
	}

	const results = result.findings.map((finding) => toResult(finding, ruleFor(finding)))
	const log = {
		$schema: SARIF_SCHEMA,
		version: "2.1.0",
		runs: [
			{
				tool: {
					driver: {
						name: "scra",
						fullName: "Smart Contract Risk Analyzer",
						informationUri: TOOL_URL,
						semanticVersion: TOOL_VERSION,
						rules: descriptors.map(toReportingDescriptor),
					},
				},
				invocations: [
					{
						executionSuccessful: result.complete,
						toolExecutionNotifications: result.warnings.map(toNotification),
					},
				],
				// The parser counts columns in UTF-16 code units, as JavaScript strings do.
				columnKind: "utf16CodeUnits",
				results,
			},
		],
	}

	return `${escapeJsonControls(JSON.stringify(log, null, 2))}\n`
}

function toReportingDescriptor({ id, rule, severity }: Descriptor) {
	const page = `${RULE_PAGES_URL}/${rule.id}.html`
	const rated =
		severity === rule.severity
			? ""
			: ` These findings are rated ${severity}; the rule's default is ${rule.severity}.`
	const ignores = rule.docs?.ignores ?? []

	return {
		id,
		shortDescription: {
			text: severity === rule.severity ? rule.title : `${rule.title} (${severity})`,
		},
		fullDescription: { text: `${rule.summary}${rated}` },
		helpUri: page,
		help: {
			text: [
				`${rule.summary}${rated}`,
				`Suggested fix: ${rule.remediation}`,
				...(ignores.length > 0
					? [`It does not flag:\n${ignores.map((line) => `- ${line}`).join("\n")}`]
					: []),
				`Rule page: ${page}`,
			].join("\n\n"),
			markdown: [
				`${rule.summary}${rated}`,
				`**Suggested fix:** ${rule.remediation}`,
				...(ignores.length > 0
					? [`**It does not flag:**\n\n${ignores.map((line) => `- ${line}`).join("\n")}`]
					: []),
				`[Rule page: \`${rule.id}\`](${page})`,
			].join("\n\n"),
		},
		defaultConfiguration: { level: LEVELS[severity] },
		properties: {
			tags: ["security", rule.category],
			precision: PRECISIONS[rule.confidence],
			"problem.severity": PROBLEM_SEVERITIES[severity],
			"security-severity": SECURITY_SEVERITIES[severity],
		},
	}
}

function toResult(finding: Finding, rule: { ruleId: string; ruleIndex?: number }) {
	const { location } = finding

	return {
		...rule,
		level: LEVELS[finding.severity],
		message: { text: finding.message },
		locations: [
			{
				physicalLocation: {
					artifactLocation: { uri: toUri(location.filePath) },
					region: reviewRegion(location),
				},
			},
		],
		properties: {
			severity: finding.severity,
			confidence: finding.confidence,
			...(finding.contractName ? { contractName: finding.contractName } : {}),
			...(finding.functionName ? { functionName: finding.functionName } : {}),
		},
	}
}

/**
 * GitHub shows an alert in a pull request only when all of its lines are in the diff. A
 * span over several lines, such as a function signature with one parameter per line, is
 * cut to its first line. Without `endColumn`, the region runs to the end of that line.
 */
export function reviewRegion(location: Finding["location"]): {
	startLine: number
	startColumn: number
	endLine: number
	endColumn?: number
} {
	const { line, column, endLine, endColumn } = location
	return endLine === line && endColumn > column
		? { startLine: line, startColumn: column, endLine: line, endColumn }
		: { startLine: line, startColumn: column, endLine: line }
}

/** A relative path as a URI reference: each part percent-encoded, `/` between them. */
export function toUri(filePath: string): string {
	return filePath.split("/").map(encodeURIComponent).join("/")
}

function toNotification(warning: AnalysisWarning) {
	return {
		// Anything that is not a notice makes the analysis incomplete, so it is an error.
		level: isNotice(warning) ? "note" : "error",
		message: { text: describeWarning(warning) },
		properties: { kind: warning.kind },
		...(warning.ruleId ? { associatedRule: { id: warning.ruleId } } : {}),
	}
}
