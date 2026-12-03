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
export function readDisableComments(tokens: Token[], lineStarts: number[]): DisableComment[] {
	return tokens.flatMap(({ value, range }) => {
		const match = value?.startsWith("//") ? value.match(COMMENT_RE) : null
		if (!match || !range) {
			return []
		}

		const [ownLine] = positionAt(lineStarts, range[0])
		// A reason may follow the rule ids after `--`.
		const ruleIds = match[2]
			.split("--")[0]
			.split(/[\s,]+/u)
			.filter(Boolean)
		return [{ line: match[1] === "line" ? ownLine : ownLine + 1, ownLine, ruleIds }]
	})
}

/** Returns a function that tells whether a comment hides a finding. */
export function createSuppressionCheck(files: ParsedSource[]): (finding: Finding) => boolean {
	const rulesByLine = new Map<string, string[][]>()

	for (const { filePath, disableComments } of files) {
		for (const { line, ruleIds } of disableComments) {
			const key = `${filePath}:${line}`
			const others = rulesByLine.get(key)
			if (others) {
				others.push(ruleIds)
			} else {
				rulesByLine.set(key, [ruleIds])
			}
		}
	}

	return ({ ruleId, location }) =>
		(rulesByLine.get(`${location.filePath}:${location.line}`) ?? []).some(
			(ruleIds) => ruleIds.length === 0 || ruleIds.includes(ruleId),
		)
}
