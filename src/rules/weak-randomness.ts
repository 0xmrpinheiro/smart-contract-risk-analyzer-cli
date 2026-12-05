import { createFinding } from "../core/analyzer"
import { type ASTNode, unwrapParens, walkAst } from "../core/ast"
import { ASSIGNMENT_OPERATORS, getCallName, pathOf } from "../core/syntax"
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
	"dna",
	"gene",
	"genes",
	"trait",
	"traits",
	"roll",
	"dice",
	"coin",
	"flip",
	"lucky",
	"draw",
	"spin",
	"guess",
])
/** `lastWinnerTime` is a time, not a random number. */
const TIME_WORDS = new Set([
	"time",
	"timestamp",
	"start",
	"started",
	"end",
	"ends",
	"deadline",
	"duration",
	"until",
	"at",
	"opened",
	"closed",
	"date",
	"block",
	"close",
])
const PERIOD_RE = /epoch|period|interval|duration|window|week|day|hour|length/i
const BLOCK_MEMBERS = [
	"timestamp",
	"prevrandao",
	"difficulty",
	"number",
	"coinbase",
	"gaslimit",
	"blockhash",
]
/** How often a function is read again to follow hashes through its variables. */
const MAX_PASSES = 4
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
	docs: {
		flags: [
			"A block value (`block.timestamp`, `block.number`, `blockhash`, `block.prevrandao`, `block.difficulty`, `block.coinbase`, `block.gaslimit`) that is hashed, taken modulo, masked or mixed into a value that looks random.",
			"The same through local variables. A block value stored in a variable with a name such as `random`, `seed` or `winner`, and a hashed block value in a function with such a name.",
		],
		ignores: [
			"Deadlines and time windows, such as `block.timestamp >= endTime`.",
			"Rounding a time, such as `t - (t % 1 days)`, and actions every N blocks, such as `block.number % 100 == 0`.",
			"Names that only contain such a word inside another word.",
			"Weak randomness inside inline assembly is mostly missed.",
		],
	},
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			const reported = new Set<ASTNode>()
			// Local variables that hold a hash of block values.
			const tainted = new Set<string>()
			let known = -1

			for (let pass = 0; pass < MAX_PASSES && known < tainted.size; pass += 1) {
				known = tainted.size
				walkFunction(target, ({ node, ancestors }) => {
					const isHashed = node.type === "Identifier" && tainted.has(node.name)
					if (!isHashed && !isBlockEntropySource(node)) {
						return
					}

					const use = findRandomUse(node, ancestors, target.fn.name, isHashed)
					if (use.at) {
						reported.add(use.at)
					} else if (use.storedIn && target.fn.locals.has(use.storedIn)) {
						tainted.add(use.storedIn)
					}
				})
			}

			for (const use of reported) {
				findings.push(
					createFinding(target.file, weakRandomnessRule, use, {
						...findingTarget(target),
						message: `Function ${target.label} uses block-controlled values in a randomness-like expression.`,
					}),
				)
			}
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

/** Where the block value becomes something random-looking, or the variable that keeps it. */
function findRandomUse(
	source: ASTNode,
	ancestors: readonly ASTNode[],
	functionName: string,
	isHashed: boolean,
): { at?: ASTNode; storedIn?: string } {
	// `blockhash(block.number - 1)` counts once.
	if (ancestors.some((node) => node !== source && isBlockEntropySource(node))) {
		return {}
	}

	let hash: ASTNode | undefined = isHashed || isRandomByNature(source) ? source : undefined
	let child = source

	for (let index = ancestors.length - 1; index >= 0; index -= 1) {
		const ancestor = ancestors[index]

		// Deadlines and time windows compare the value, they do not draw from it.
		if (isComparison(ancestor) && !hash) {
			return {}
		}

		// `(uint160(msg.sender) ^ block.timestamp) & 7`
		const isMask =
			ancestor.type === "BinaryOperation" &&
			ancestor.operator === "&" &&
			ancestor.right.type === "NumberLiteral" &&
			Number(ancestor.right.number) < 256
		if (isMask && ancestor.left === child) {
			const isMixed = ancestors
				.slice(index)
				.some((node) => node.type === "BinaryOperation" && node.operator === "^")
			const only = unwrapParens(child)
			const isXor = only.type === "BinaryOperation" && only.operator === "^"
			return hash || isMixed || isXor ? { at: ancestor } : {}
		}

		if (ancestor.type === "BinaryOperation" && ancestor.operator === "%") {
			const isDraw =
				ancestor.left === child &&
				(hash || !isTimeArithmetic(source, ancestor, ancestors.slice(0, index)))
			return isDraw ? { at: ancestor } : {}
		}

		if (ancestor.type === "FunctionCall" && HASHES.includes(getCallName(ancestor) ?? "")) {
			hash = hash === source || !hash ? ancestor : hash
		}

		const assigned = getAssignedName(ancestor, child)
		if (assigned !== undefined) {
			if (isRandomName(assigned) || (hash && isRandomName(functionName))) {
				return { at: hash ?? source }
			}
			return hash ? { storedIn: assigned } : {}
		}

		child = ancestor
	}

	return hash && isRandomName(functionName) ? { at: hash } : {}
}

/** Values that nobody uses as a time. */
function isRandomByNature(source: ASTNode): boolean {
	return (
		source.type === "FunctionCall" ||
		(source.type === "MemberAccess" && ["prevrandao", "difficulty"].includes(source.memberName))
	)
}

/** `t % 1 days` and `t - (t % period)` round a time, they do not pick a number. */
function isTimeArithmetic(
	source: ASTNode,
	modulo: ASTNode,
	ancestors: readonly ASTNode[],
): boolean {
	if (modulo.type !== "BinaryOperation") {
		return false
	}

	const right = unwrapParens(modulo.right as ASTNode)
	if (isTimeSpan(right)) {
		return true
	}

	// `(block.timestamp / 1 days + 4) % 7`, and a list with one place for each of 256 blocks.
	let isDivided = false
	walkAst(modulo.left, ({ node }) => {
		isDivided ||=
			node.type === "BinaryOperation" && node.operator === "/" && isTimeSpan(node.right as ASTNode)
	})
	const size = right.type === "NumberLiteral" ? Number(right.number) : 0
	if (isDivided || (size >= 64 && Number.isInteger(Math.log2(size)))) {
		return true
	}

	// `uint32(block.timestamp % 2**32)` shortens a time.
	if (right.type === "BinaryOperation" && right.operator === "**") {
		return true
	}
	if (PERIOD_RE.test(pathOf(right) ?? "")) {
		return true
	}

	const outer = ancestors.findLast((node) => node.type !== "TupleExpression")
	if (outer?.type !== "BinaryOperation") {
		return false
	}

	// `block.number % 100 == 0` acts once every hundred blocks.
	const isEveryNthBlock =
		source.type === "MemberAccess" && source.memberName === "number" && isComparison(outer)
	return (
		isEveryNthBlock || (outer.operator === "-" && unwrapParens(outer.right as ASTNode) === modulo)
	)
}

function isTimeSpan(node: ASTNode): boolean {
	const current = unwrapParens(node)
	if (current.type !== "NumberLiteral") {
		return false
	}
	const isWholeHours = Number(current.number) >= 3600 && Number(current.number) % 3600 === 0
	return isWholeHours || TIME_UNITS.includes(current.subdenomination ?? "")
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
	const words = name.split(/_|(?<=[a-z0-9])(?=[A-Z])/u).map((word) => word.toLowerCase())
	return words.some((word) => RANDOM_WORDS.has(word)) && !words.some((word) => TIME_WORDS.has(word))
}
