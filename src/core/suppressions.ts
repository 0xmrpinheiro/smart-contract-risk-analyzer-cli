import type { DisableComment, Finding, ParsedSource } from "./types"
import { positionAt } from "./utils"

const COMMENT_RE = /\/\/\s*scra-disable-(next-line|line)\b(.*)/u

interface Token {
	value?: string
	range?: [number, number]
}

/**
 * Reads `// scra-disable-next-line rule-id` comments. No rule id means every rule.
 * The parser gives comments as tokens, so text inside strings and block comments does not count.
 */
export function readDisableComments(tokens: Token[], content: string): DisableComment[] {
	return tokens.flatMap(({ value, range }) => {
		const match = value?.startsWith("//") ? value.match(COMMENT_RE) : null
		if (!match || !range) {
			return []
		}

		const [line] = positionAt(content, range[0])
		// A reason may follow the rule ids after `--`.
		const ruleIds = match[2]
			.split("--")[0]
			.split(/[\s,]+/u)
			.filter(Boolean)
		return [{ line: match[1] === "line" ? line : line + 1, ruleIds }]
	})
}

export function isSuppressed(finding: Finding, file: ParsedSource | undefined): boolean {
	return Boolean(
		file?.disableComments.some(
			({ line, ruleIds }) =>
				line === finding.location.line &&
				(ruleIds.length === 0 || ruleIds.includes(finding.ruleId)),
		),
	)
}
