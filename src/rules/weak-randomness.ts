import { createFinding } from "../core/analyzer"
import type { ASTNode } from "../core/ast"
import { ASSIGNMENT_OPERATORS, getCallName } from "../core/effects"
import type { Finding, RuleDefinition } from "../core/types"
import { findingTarget, getFunctionTargets, isComparison, walkFunction } from "./helpers"

const RANDOM_WORDS = new Set([
	"rand",
	"random",
	"randomness",
	"seed",
	"entropy",
	"lottery",
	"raffle",
	"winner",
	"shuffle",
])
const BLOCK_MEMBERS = [
	"timestamp",
	"prevrandao",
	"difficulty",
	"number",
	"coinbase",
	"gaslimit",
	"blockhash",
]
const HASHES = ["keccak256", "sha256", "sha3"]
const TIME_UNITS = ["seconds", "minutes", "hours", "days", "weeks", "years"]

export const weakRandomnessRule: RuleDefinition = {
	id: "weak-randomness",
	title: "Timestamp or block value used as randomness",
	summary: "Flags block-derived entropy used in randomness-like flows.",
	severity: "medium",
	confidence: "medium",
	category: "entropy",
	remediation:
		"Use a verifiable randomness source or a commit-reveal design instead of block-derived entropy.",
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			const reported = new Set<ASTNode>()

			walkFunction(target, ({ node, ancestors }) => {
				const use = isBlockEntropySource(node) && findRandomUse(node, ancestors, target.fn.name)

				if (use && !reported.has(use)) {
					reported.add(use)
					findings.push(
						createFinding(target.file, weakRandomnessRule, use, {
							...findingTarget(target),
							message: `Function ${target.label} uses block-controlled values in a randomness-like expression.`,
						}),
					)
				}
			})
		}

		return findings
	},
}

function isBlockEntropySource(node: ASTNode): boolean {
	if (node.type === "Identifier") {
		return node.name === "now"
	}

	if (node.type === "MemberAccess") {
		return (
			node.expression.type === "Identifier" &&
			node.expression.name === "block" &&
			BLOCK_MEMBERS.includes(node.memberName)
		)
	}

	return (
		node.type === "FunctionCall" &&
		node.expression.type === "Identifier" &&
		node.expression.name === "blockhash"
	)
}

/** The expression that turns the block value into something random-looking. */
function findRandomUse(
	source: ASTNode,
	ancestors: readonly ASTNode[],
	functionName: string,
): ASTNode | undefined {
	let hash: ASTNode | undefined
	let child = source

	for (let index = ancestors.length - 1; index >= 0; index -= 1) {
		const ancestor = ancestors[index]

		// Deadlines and time windows compare the value, they do not draw from it.
		if (isComparison(ancestor) && !hash) {
			return undefined
		}

		if (ancestor.type === "BinaryOperation" && ancestor.operator === "%") {
			const isDraw =
				ancestor.left === child && (hash || !isTimeArithmetic(ancestor, ancestors[index - 1]))
			return isDraw ? ancestor : undefined
		}

		if (ancestor.type === "FunctionCall" && HASHES.includes(getCallName(ancestor) ?? "")) {
			hash ??= ancestor
		}

		const assigned = getAssignedName(ancestor, child)
		if (assigned !== undefined) {
			return isRandomName(assigned) || (hash && isRandomName(functionName))
				? (hash ?? source)
				: undefined
		}

		child = ancestor
	}

	return hash && isRandomName(functionName) ? hash : undefined
}

/** `t % 1 days` and `t - (t % period)` round a time, they do not pick a number. */
function isTimeArithmetic(modulo: ASTNode, parent: ASTNode | undefined): boolean {
	if (modulo.type !== "BinaryOperation") {
		return false
	}

	const right = modulo.right
	if (right.type === "NumberLiteral" && TIME_UNITS.includes(right.subdenomination ?? "")) {
		return true
	}

	const outer = parent?.type === "TupleExpression" ? undefined : parent
	return outer?.type === "BinaryOperation" && outer.operator === "-" && outer.right === modulo
}

function getAssignedName(ancestor: ASTNode, child: ASTNode): string | undefined {
	if (ancestor.type === "VariableDeclarationStatement") {
		const first = ancestor.variables[0] as ASTNode | null
		return first?.type === "VariableDeclaration" ? (first.name ?? "") : ""
	}

	if (
		ancestor.type === "BinaryOperation" &&
		ASSIGNMENT_OPERATORS.has(ancestor.operator) &&
		ancestor.right === child
	) {
		const left = ancestor.left
		return left.type === "Identifier"
			? left.name
			: left.type === "MemberAccess"
				? left.memberName
				: ""
	}

	return undefined
}

function isRandomName(name: string): boolean {
	return name
		.split(/_|(?<=[a-z0-9])(?=[A-Z])/u)
		.some((word) => RANDOM_WORDS.has(word.toLowerCase()))
}
