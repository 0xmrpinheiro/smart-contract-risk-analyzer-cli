import { createFinding } from "../core/analyzer"
import { type ASTNode, isAstNode, unwrapParens, walkAst } from "../core/ast"
import { resolveModifier } from "../core/contract-model"
import { Scope } from "../core/scope"
import { getCallName, isMsgSender, isTxOrigin, isZeroNumber } from "../core/syntax"
import type { Finding, FunctionMetadata, RuleDefinition } from "../core/types"
import { type FunctionTarget, findingTarget, getFunctionTargets, isComparison } from "./helpers"

const PERMISSION_CALL_RE =
	/^_*(is|has|can|only|check)(?=[A-Z_])(?!Contract|Human|EOA)|[oO]wner|[aA]dmin|[rR]ole|[aA]uth/
/** How deep the rule follows internal functions that return tx.origin. */
const MAX_HELPER_DEPTH = 3

export const txOriginAuthRule: RuleDefinition = {
	id: "tx-origin-auth",
	title: "tx.origin used for authorization",
	summary: "Flags checks that compare tx.origin with another value.",
	severity: "high",
	confidence: "medium",
	category: "authorization",
	remediation: "Use msg.sender or explicit role checks instead of tx.origin for access control.",
	docs: {
		flags: [
			"A comparison of `tx.origin` with another value, also through a local copy, `payable(tx.origin)` or an internal function that returns it, and `origin()` compared in inline assembly.",
			"A lookup such as `isAdmin[tx.origin]` or `hasRole(role, tx.origin)` that is used in a condition.",
			"`tx.origin` passed to a modifier that compares or looks up what it receives, as in `function set() external by(tx.origin)`.",
			"`tx.origin == msg.sender`, used to block contract callers, is reported as low: it also blocks smart wallets.",
		],
		ignores: [
			"A comparison of `tx.origin` with the zero address.",
			"`tx.origin` that is only logged, stored, or used as a key for a counter, and a comparison whose result is only logged.",
		],
	},
	run(context) {
		const findings: Finding[] = []
		const helpers = new Map<ASTNode, boolean>()

		for (const target of getFunctionTargets(context)) {
			const report = (at: ASTNode, isCallerKindCheck: boolean) => {
				findings.push(
					createFinding(target.file, txOriginAuthRule, at, {
						...findingTarget(target),
						severity: isCallerKindCheck ? "low" : undefined,
						message: isCallerKindCheck
							? `Function ${target.label} compares tx.origin with msg.sender to block contract callers, which also blocks smart wallets.`
							: `Function ${target.label} relies on tx.origin, which a malicious contract can pass through.`,
					}),
				)
			}

			const origins = originsOf(target, new Set(), 0, helpers)
			for (const check of findChecks(target.fn, origins)) {
				report(check.at, check.isCallerKindCheck)
			}

			// `function set() external by(tx.origin)`, where the modifier checks what it receives.
			for (const use of target.fn.modifiers) {
				const modifier = target.model && resolveModifier(target.model, use.name)
				use.args.forEach((argument, index) => {
					const name = modifier?.fn.parameters[index]?.name
					if (!modifier || !name || !isOrigin(argument, origins)) {
						return
					}
					const [check] = findChecks(modifier.fn, originsOf(modifier, new Set([name]), 1, helpers))
					if (check) {
						report(argument, check.isCallerKindCheck)
					}
				})
			}
		}

		return findings
	},
}

/** Where tx.origin can come from in the function the rule reads. */
interface Origins {
	/** Local variables and modifier parameters that hold tx.origin. */
	aliases: Set<string>
	scope: Scope
	/** How many calls deep the function is read from the one being reported. */
	depth: number
	/** Whether an internal function returns tx.origin, by its definition. */
	helpers: Map<ASTNode, boolean>
}

function originsOf(
	target: Pick<FunctionTarget, "model" | "contract" | "fn">,
	aliases: Set<string>,
	depth: number,
	helpers: Map<ASTNode, boolean>,
): Origins {
	const scope = Scope.forFunction(target.model, target.contract, target.fn)
	return { aliases, scope, depth, helpers }
}

/** A check of tx.origin in the code of a function or modifier. */
interface Check {
	at: ASTNode
	/** `tx.origin == msg.sender`, which keeps contracts out. */
	isCallerKindCheck: boolean
}

function findChecks(fn: FunctionMetadata, origins: Origins): Check[] {
	const checks: Check[] = []
	const { aliases } = origins

	walkAst(fn.node.body, ({ node, ancestors }) => {
		if (node.type === "VariableDeclarationStatement") {
			const [variable] = node.variables as Array<ASTNode | null>
			if (variable?.type === "VariableDeclaration" && isOrigin(node.initialValue, origins)) {
				aliases.add(variable.name ?? "")
			}
		}

		// `address o; o = tx.origin;`
		if (
			node.type === "BinaryOperation" &&
			node.operator === "=" &&
			node.left.type === "Identifier"
		) {
			// Only code directly in the function always runs.
			const isOptional = ancestors.some(
				({ type }) =>
					!["FunctionDefinition", "ModifierDefinition", "Block", "ExpressionStatement"].includes(
						type,
					),
			)
			if (isOrigin(node.right, origins)) {
				aliases.add(node.left.name)
			} else if (!isOptional) {
				aliases.delete(node.left.name)
			}
		}

		const compared = isComparison(node) ? findComparedOrigin(node, origins) : undefined
		const isLookup =
			(node.type === "IndexAccess" && isOrigin(node.index, origins)) ||
			(node.type === "FunctionCall" &&
				PERMISSION_CALL_RE.test(getCallName(node) ?? "") &&
				node.arguments.some((argument) => isOrigin(argument, origins)))
		const isUsed =
			isLookup &&
			ancestors.some(
				(item) =>
					isCondition(item) ||
					item.type === "ReturnStatement" ||
					isBoolDeclaration(item) ||
					(item.type === "ExpressionStatement" && node.type === "FunctionCall"),
			)
		const assembly = findAssemblyCheck(node, ancestors)
		const isZeroCheck = Boolean(compared && isZero(compared.other))
		const isLogged = Boolean(compared && isOnlyLogged(node, ancestors, fn.node.body))

		if (isZeroCheck || isLogged || (!compared && !isUsed && !assembly)) {
			return
		}

		checks.push({
			at: compared?.origin ?? node,
			isCallerKindCheck: assembly === "caller" || Boolean(compared && isMsgSender(compared.other)),
		})
	})

	return checks
}

/** `tx.origin`, `payable(tx.origin)`, a local variable that holds it, or `_sender()` that returns it. */
function isOrigin(value: unknown, origins: Origins): boolean {
	if (!isAstNode(value)) {
		return false
	}

	const node = unwrapParens(value)
	if (node.type === "FunctionCall") {
		const isConversion =
			node.arguments.length === 1 &&
			(node.expression.type === "ElementaryTypeName" ||
				(node.expression.type === "Identifier" &&
					["payable", "address"].includes(node.expression.name)))
		return isConversion ? isOrigin(node.arguments[0], origins) : returnsOrigin(node, origins)
	}

	return isTxOrigin(node) || (node.type === "Identifier" && origins.aliases.has(node.name))
}

/** A call of an internal function that returns tx.origin: `function _sender() .. { return tx.origin; }` */
function returnsOrigin(call: ASTNode, origins: Origins): boolean {
	if (call.type !== "FunctionCall" || origins.depth >= MAX_HELPER_DEPTH) {
		return false
	}

	const called = origins.scope.resolve(call)?.target
	const body = called?.fn.node.body
	if (!called || !body) {
		return false
	}

	const known = origins.helpers.get(body)
	if (known !== undefined) {
		return known
	}
	// A function that calls itself is not followed again.
	origins.helpers.set(body, false)

	const inner = originsOf(called, new Set(), origins.depth + 1, origins.helpers)
	let found = false
	walkAst(body, ({ node }) => {
		found ||= node.type === "ReturnStatement" && isOrigin(node.expression, inner)
	})
	origins.helpers.set(body, found)
	return found
}

function findComparedOrigin(
	comparison: ASTNode,
	origins: Origins,
): { origin: ASTNode; other: ASTNode } | undefined {
	if (comparison.type !== "BinaryOperation") {
		return undefined
	}

	const left = unwrapParens(comparison.left as ASTNode)
	const right = unwrapParens(comparison.right as ASTNode)
	if (isOrigin(left, origins)) {
		return { origin: left, other: right }
	}
	return isOrigin(right, origins) ? { origin: right, other: left } : undefined
}

/**
 * A comparison whose result is only logged: `emit Relayed(tx.origin == relayer)`, or
 * `bool relayed = tx.origin == relayer;` with `relayed` read only in events.
 */
function isOnlyLogged(
	comparison: ASTNode,
	ancestors: readonly ASTNode[],
	body: ASTNode | null | undefined,
): boolean {
	if (ancestors.some(({ type }) => type === "EmitStatement")) {
		return true
	}

	const parent = ancestors.findLast(({ type }) => type !== "TupleExpression")
	const [variable] = (
		parent?.type === "VariableDeclarationStatement" ? parent.variables : []
	) as Array<ASTNode | null>
	const name =
		variable?.type === "VariableDeclaration"
			? variable.name
			: parent?.type === "BinaryOperation" &&
					parent.operator === "=" &&
					parent.left.type === "Identifier" &&
					unwrapParens(parent.right as ASTNode) === comparison
				? parent.left.name
				: undefined
	if (!name) {
		return false
	}

	let isLogged = true
	walkAst(body, ({ node, ancestors: path }) => {
		const parentOf = path.at(-1)
		const isWrite =
			parentOf?.type === "BinaryOperation" && parentOf.operator === "=" && parentOf.left === node
		if (node.type === "Identifier" && node.name === name && !isWrite) {
			isLogged &&= path.some(({ type }) => type === "EmitStatement")
		}
	})
	return isLogged
}

/** `bool ok = isAdmin[tx.origin];` */
function isBoolDeclaration(node: ASTNode): boolean {
	const variable =
		node.type === "VariableDeclarationStatement" ? (node.variables[0] as ASTNode | null) : null
	return (
		variable?.type === "VariableDeclaration" &&
		variable.typeName?.type === "ElementaryTypeName" &&
		variable.typeName.name === "bool"
	)
}

/** `address(0)` */
function isZero(node: ASTNode): boolean {
	const current = unwrapParens(node)
	return (
		isZeroNumber(current) ||
		(current.type === "FunctionCall" &&
			current.arguments.length === 1 &&
			isZeroNumber(current.arguments[0] as ASTNode))
	)
}

/** What `origin()` is compared with in assembly. */
function findAssemblyCheck(
	node: ASTNode,
	ancestors: readonly ASTNode[],
): "caller" | "other" | undefined {
	const parent = ancestors.at(-1)
	if (
		node.type !== "AssemblyCall" ||
		node.functionName !== "origin" ||
		parent?.type !== "AssemblyCall" ||
		!["eq", "xor", "sub"].includes(parent.functionName)
	) {
		return undefined
	}

	const isCaller = parent.arguments.some(
		(item) => item.type === "AssemblyCall" && item.functionName === "caller",
	)
	return isCaller ? "caller" : "other"
}

function isCondition(node: ASTNode): boolean {
	return (
		node.type === "IfStatement" ||
		isComparison(node) ||
		(node.type === "FunctionCall" &&
			node.expression.type === "Identifier" &&
			["require", "assert"].includes(node.expression.name))
	)
}
