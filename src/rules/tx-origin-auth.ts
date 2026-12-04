import { createFinding } from "../core/analyzer"
import { type ASTNode, isAstNode, unwrapParens } from "../core/ast"
import { getCallName, isMsgSender, isTxOrigin, isZeroNumber } from "../core/syntax"
import type { Finding, RuleDefinition } from "../core/types"
import { findingTarget, getFunctionTargets, isComparison, walkFunction } from "./helpers"

const PERMISSION_CALL_RE =
	/^_*(is|has|can|only|check)(?=[A-Z_])(?!Contract|Human|EOA)|[oO]wner|[aA]dmin|[rR]ole|[aA]uth/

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
			"A comparison of `tx.origin` with another value, also through a local copy or `payable(tx.origin)`, and `origin()` compared in inline assembly.",
			"A lookup such as `isAdmin[tx.origin]` or `hasRole(role, tx.origin)` that is used in a condition.",
			"`tx.origin == msg.sender`, used to block contract callers, is reported as low: it also blocks smart wallets.",
		],
		ignores: [
			"A comparison of `tx.origin` with the zero address.",
			"`tx.origin` that is only logged, stored, or used as a key for a counter.",
		],
	},
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			const aliases = new Set<string>()

			walkFunction(target, ({ node, ancestors }) => {
				if (node.type === "VariableDeclarationStatement") {
					const [variable] = node.variables as Array<ASTNode | null>
					if (variable?.type === "VariableDeclaration" && isOrigin(node.initialValue, aliases)) {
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
							![
								"FunctionDefinition",
								"ModifierDefinition",
								"Block",
								"ExpressionStatement",
							].includes(type),
					)
					if (isOrigin(node.right, aliases)) {
						aliases.add(node.left.name)
					} else if (!isOptional) {
						aliases.delete(node.left.name)
					}
				}

				const compared = isComparison(node) ? findComparedOrigin(node, aliases) : undefined
				const isLookup =
					(node.type === "IndexAccess" && isOrigin(node.index, aliases)) ||
					(node.type === "FunctionCall" &&
						PERMISSION_CALL_RE.test(getCallName(node) ?? "") &&
						node.arguments.some((argument) => isOrigin(argument, aliases)))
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

				if (isZeroCheck || (!compared && !isUsed && !assembly)) {
					return
				}

				const isCallerKindCheck =
					assembly === "caller" || Boolean(compared && isMsgSender(compared.other))
				findings.push(
					createFinding(target.file, txOriginAuthRule, compared?.origin ?? node, {
						...findingTarget(target),
						severity: isCallerKindCheck ? "low" : undefined,
						message: isCallerKindCheck
							? `Function ${target.label} compares tx.origin with msg.sender to block contract callers, which also blocks smart wallets.`
							: `Function ${target.label} relies on tx.origin, which a malicious contract can pass through.`,
					}),
				)
			})
		}

		return findings
	},
}

/** `tx.origin`, `payable(tx.origin)`, or a local variable that holds it. */
function isOrigin(value: unknown, aliases: Set<string>): boolean {
	if (!isAstNode(value)) {
		return false
	}

	const node = unwrapParens(value)
	if (node.type === "FunctionCall" && node.arguments.length === 1) {
		const isConversion =
			node.expression.type === "ElementaryTypeName" ||
			(node.expression.type === "Identifier" &&
				["payable", "address"].includes(node.expression.name))
		return isConversion && isOrigin(node.arguments[0], aliases)
	}

	return isTxOrigin(node) || (node.type === "Identifier" && aliases.has(node.name))
}

function findComparedOrigin(
	comparison: ASTNode,
	aliases: Set<string>,
): { origin: ASTNode; other: ASTNode } | undefined {
	if (comparison.type !== "BinaryOperation") {
		return undefined
	}

	const left = unwrapParens(comparison.left as ASTNode)
	const right = unwrapParens(comparison.right as ASTNode)
	if (isOrigin(left, aliases)) {
		return { origin: left, other: right }
	}
	return isOrigin(right, aliases) ? { origin: right, other: left } : undefined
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
