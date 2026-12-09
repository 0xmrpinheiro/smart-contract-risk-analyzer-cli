import { createFinding } from "../core/analyzer"
import { type ASTNode, unwrapParens, walkAst } from "../core/ast"
import { Scope } from "../core/scope"
import { ASSIGNMENT_OPERATORS, getCallName, pathOf } from "../core/syntax"
import type { Finding, RuleDefinition } from "../core/types"
import {
	type FunctionTarget,
	findingTarget,
	getFunctionTargets,
	isComparison,
	walkFunction,
} from "./helpers"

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
/** Words in the name of a function that returns a time slot. */
const SLOT_WORDS = new Set([
	"slot",
	"bucket",
	"epoch",
	"period",
	"interval",
	"window",
	"phase",
	"hour",
	"day",
	"week",
	"month",
	"year",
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
/** How often a function is read again to follow hashes through its variables. */
const MAX_PASSES = 4
/** How deep the rule follows internal calls that return a block value. */
const MAX_HELPER_DEPTH = 3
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
			"A hashed RANDAO value or block hash that is compared with a limit, shifted, stored or returned, such as `uint256(keccak256(..)) < max / 100` or `uint256(blockhash(n)) >> 255`.",
			"The same through an internal function that returns a block value, and through inline assembly that mixes block values with `xor` or hashes them with `keccak256` into a variable.",
		],
		ignores: [
			"Deadlines and time windows, such as `block.timestamp >= endTime`.",
			"Rounding a time, such as `t - (t % 1 days)`, and actions every N blocks, such as `block.number % 100 == 0`.",
			"A time slot returned by a function named for it, such as `slot()` returning `block.timestamp % 12`.",
			"Names that only contain such a word inside another word.",
			"A call of a function that already reports the value, such as `_rand() % 10`: the finding is in that function.",
			"Inside inline assembly, a draw made there, such as `mod(timestamp(), 10)`. Only a hashed or mixed block value that reaches a Solidity variable is followed.",
		],
	},
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			const reported = new Set<ASTNode>()
			// Local variables that hold a hash of block values.
			const tainted = taintedByAssembly(target)
			const use = useContext(target)
			let known = -1

			for (let pass = 0; pass < MAX_PASSES && known < tainted.size; pass += 1) {
				known = tainted.size
				walkFunction(target, ({ node, ancestors }) => {
					const isHashed = node.type === "Identifier" && tainted.has(node.name)
					if (!isHashed && !isSource(node, use)) {
						return
					}

					const found = findRandomUse(node, ancestors, use, isHashed)
					if (found.at) {
						reported.add(found.at)
					} else if (found.storedIn && target.fn.locals.has(found.storedIn)) {
						tainted.add(found.storedIn)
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

/** What the rule knows about the function it reads. */
interface UseContext {
	target: FunctionTarget
	scope: Scope
	/** Calls of internal functions that return a block value, and whether that value looks random. */
	helpers: Map<ASTNode, boolean | undefined>
	/** How many calls deep the function is read from the one being reported. */
	depth: number
}

function useContext(target: FunctionTarget, depth = 0): UseContext {
	const scope = Scope.forFunction(target.model, target.contract, target.fn)
	return { target, scope, helpers: new Map(), depth }
}

/** A block value, or a call of an internal function that returns one. */
function isSource(node: ASTNode, use: UseContext): boolean {
	return isBlockEntropySource(node) || returnsBlockValue(node, use) !== undefined
}

/**
 * For a call such as `_seed()` whose function returns `abi.encode(block.timestamp, ..)`: whether
 * the value looks random, by the function's name or a RANDAO value or block hash in it. Undefined
 * when the function returns no block value, or reports the value itself, as `_rand()` does when
 * it returns `uint256(keccak256(abi.encode(block.prevrandao)))`.
 */
function returnsBlockValue(node: ASTNode, use: UseContext): boolean | undefined {
	if (node.type !== "FunctionCall" || isBlockEntropySource(node) || use.depth >= MAX_HELPER_DEPTH) {
		return undefined
	}
	if (use.helpers.has(node)) {
		return use.helpers.get(node)
	}

	const called = use.scope.resolve(node)?.target
	let found: boolean | undefined
	let isReported = false
	if (called) {
		const inner = useContext({ ...use.target, ...called }, use.depth + 1)
		walkAst(called.fn.node.body, ({ node: current, ancestors }) => {
			if (
				!isBlockEntropySource(current) ||
				!ancestors.some(({ type }) => type === "ReturnStatement")
			) {
				return
			}
			isReported ||= findRandomUse(current, ancestors, inner, false).at !== undefined
			found = Boolean(found) || isRandomByNature(current) || isRandomName(called.fn.name)
		})
	}
	const result = isReported ? undefined : found
	use.helpers.set(node, result)
	return result
}

/** Where the block value becomes something random-looking, or the variable that keeps it. */
function findRandomUse(
	source: ASTNode,
	ancestors: readonly ASTNode[],
	use: UseContext,
	isHashed: boolean,
): { at?: ASTNode; storedIn?: string } {
	// `blockhash(block.number - 1)` counts once.
	if (ancestors.some((node) => node !== source && isSource(node, use))) {
		return {}
	}

	const { fn } = use.target
	// A RANDAO value, a block hash, or a helper that returns one.
	const isRandom = isRandomByNature(source, use)
	let hash: ASTNode | undefined = isHashed || isRandom ? source : undefined
	let child = source

	for (let index = ancestors.length - 1; index >= 0; index -= 1) {
		const ancestor = ancestors[index]
		const isOperation = ancestor.type === "BinaryOperation" && ancestor.left === child

		// A random value compared with a limit picks an outcome: `uint256(h) < max / 100`.
		if (hash && isOrdering(ancestor)) {
			return { at: ancestor }
		}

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

		// The top bit of a hash: `uint256(blockhash(n)) >> 255`.
		if (hash && isOperation && ancestor.operator === ">>") {
			return { at: ancestor }
		}

		if (ancestor.type === "BinaryOperation" && ancestor.operator === "%") {
			const isDraw =
				ancestor.left === child &&
				(hash || !isTimeArithmetic(source, ancestor, ancestors.slice(0, index), use))
			return isDraw ? { at: ancestor } : {}
		}

		// Mixing with xor works like a hash.
		if (ancestor.type === "BinaryOperation" && ancestor.operator === "^") {
			hash ??= ancestor
		}

		if (ancestor.type === "FunctionCall" && HASHES.includes(getCallName(ancestor) ?? "")) {
			hash = hash === source || !hash ? ancestor : hash
		}

		// A hashed RANDAO value or block hash is a seed when it is kept or handed out.
		const isRandomHash = isRandom && hash !== undefined && hash !== source

		const assigned = getAssignedName(ancestor, child)
		if (assigned !== undefined) {
			if (isRandomName(assigned) || (hash && isRandomName(fn.name))) {
				return { at: hash ?? source }
			}
			if (isRandomHash && !fn.locals.has(assigned)) {
				return { at: hash }
			}
			return hash ? { storedIn: assigned } : {}
		}

		if (isRandomHash && ancestor.type === "ReturnStatement") {
			return { at: hash }
		}

		child = ancestor
	}

	return hash && isRandomName(fn.name) ? { at: hash } : {}
}

function isOrdering(node: ASTNode): boolean {
	return node.type === "BinaryOperation" && ["<", "<=", ">", ">="].includes(node.operator)
}

/** Values that nobody uses as a time. */
function isRandomByNature(source: ASTNode, use?: UseContext): boolean {
	if (source.type === "MemberAccess") {
		return ["prevrandao", "difficulty"].includes(source.memberName)
	}
	return isBlockEntropySource(source) && source.type === "FunctionCall"
		? true
		: Boolean(use && returnsBlockValue(source, use))
}

const ASSEMBLY_BLOCK_VALUES = [
	"timestamp",
	"prevrandao",
	"difficulty",
	"number",
	"coinbase",
	"gaslimit",
	"blockhash",
]

/**
 * Variables of the function that inline assembly fills with a hashed or mixed block value:
 * `mask := xor(timestamp(), prevrandao())`, or `seed := keccak256(0, 64)` in a block that
 * stored block values first.
 */
function taintedByAssembly(target: FunctionTarget): Set<string> {
	const tainted = new Set<string>()

	walkFunction(target, ({ node }) => {
		if (node.type !== "InlineAssemblyStatement") {
			return
		}
		const readsBlock = ASSEMBLY_BLOCK_VALUES.some((name) => assemblyNames(node).has(name))

		walkAst(node, ({ node: current }) => {
			const isAssignment =
				current.type === "AssemblyAssignment" || current.type === "AssemblyLocalDefinition"
			if (!isAssignment || !current.expression || current.names.length !== 1) {
				return
			}

			const used = assemblyNames(current.expression)
			const isMixed = ASSEMBLY_BLOCK_VALUES.some((name) => used.has(name)) && used.has("xor")
			const isHashed = readsBlock && used.has("keccak256")
			const isRandom = ["prevrandao", "difficulty", "blockhash"].some((name) => used.has(name))
			const name = (current.names[0] as ASTNode & { name: string }).name
			if ((isMixed || isHashed || isRandom) && target.fn.locals.has(name)) {
				tainted.add(name)
			}
		})
	})

	return tainted
}

function assemblyNames(root: unknown): Set<string> {
	const names = new Set<string>()
	walkAst(root, ({ node }) => {
		if (node.type === "AssemblyCall") {
			names.add(node.functionName)
		}
	})
	return names
}

/** `t % 1 days` and `t - (t % period)` round a time, they do not pick a number. */
function isTimeArithmetic(
	source: ASTNode,
	modulo: ASTNode,
	ancestors: readonly ASTNode[],
	use: UseContext,
): boolean {
	if (modulo.type !== "BinaryOperation") {
		return false
	}

	const right = constantValue(modulo.right as ASTNode, use)
	if (isTimeSpan(right, use)) {
		return true
	}

	// `(block.timestamp / 1 days + 4) % 7`, and a list with one place for each of 256 blocks.
	let isDivided = false
	walkAst(modulo.left, ({ node }) => {
		isDivided ||=
			node.type === "BinaryOperation" &&
			node.operator === "/" &&
			isTimeSpan(node.right as ASTNode, use)
	})
	const size = right.type === "NumberLiteral" ? Number(right.number) : 0
	if (isDivided || (size >= 64 && Number.isInteger(Math.log2(size)))) {
		return true
	}

	// `uint32(block.timestamp % 2**32)` shortens a time.
	if (right.type === "BinaryOperation" && right.operator === "**") {
		return true
	}
	if (PERIOD_RE.test(pathOf(unwrapParens(modulo.right as ASTNode)) ?? "")) {
		return true
	}

	const outer = ancestors.findLast((node) => node.type !== "TupleExpression")
	// `function slot() returns (uint256) { return block.timestamp % 12; }` gives a time slot.
	if (outer?.type === "ReturnStatement") {
		return isSlotName(use.target.fn.name)
	}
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

/** The number a constant such as `HOUR = 3600` stands for, or the expression itself. */
function constantValue(node: ASTNode, use: UseContext): ASTNode {
	const current = unwrapParens(node)
	const value =
		current.type === "Identifier"
			? use.target.model?.stateVariables.get(current.name)?.value
			: undefined
	return value ? unwrapParens(value) : current
}

function isTimeSpan(node: ASTNode, use: UseContext): boolean {
	const current = constantValue(node, use)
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

function nameWords(name: string): string[] {
	return name.split(/_|(?<=[a-z0-9])(?=[A-Z])/u).map((word) => word.toLowerCase())
}

function isRandomName(name: string): boolean {
	const words = nameWords(name)
	return words.some((word) => RANDOM_WORDS.has(word)) && !words.some((word) => TIME_WORDS.has(word))
}

/** `slot`, `currentEpoch` or `hourBucket`, but not `randomSlot`. */
function isSlotName(name: string): boolean {
	const words = nameWords(name).map((word) => word.replace(/s$/u, ""))
	return words.some((word) => SLOT_WORDS.has(word)) && !isRandomName(name)
}
