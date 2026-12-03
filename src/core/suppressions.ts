import type { Finding, ParsedSource } from "./types"

const COMMENT_RE = /\/\/\s*scra-disable-(next-line|line)\b([^\n\r]*)/u

/** Reads `// scra-disable-next-line rule-id` comments. No rule id means every rule. */
export function isSuppressed(finding: Finding, file: ParsedSource | undefined): boolean {
	if (!file) {
		return false
	}

	const lines = file.content.split("\n")
	const { line } = finding.location

	return (
		covers(lines[line - 1], "line", finding.ruleId) ||
		covers(lines[line - 2], "next-line", finding.ruleId)
	)
}

function covers(text: string | undefined, scope: string, ruleId: string): boolean {
	const match = text?.match(COMMENT_RE)
	if (!match || match[1] !== scope) {
		return false
	}

	// A reason may follow the rule ids after `--`.
	const ids = match[2]
		.split("--")[0]
		.split(/[\s,]+/u)
		.filter(Boolean)
	return ids.length === 0 || ids.includes(ruleId)
}
