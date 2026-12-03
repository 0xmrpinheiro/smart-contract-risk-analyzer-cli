import { createFinding } from "../core/analyzer"
import { type ASTNode, isAstNode, unwrapParens } from "../core/ast"
import { isMsgSender, isTxOrigin } from "../core/syntax"
import type { Finding, RuleDefinition } from "../core/types"
import { findingTarget, getFunctionTargets, isComparison, walkFunction } from "./helpers"

export const txOriginAuthRule: RuleDefinition = {
	id: "tx-origin-auth",
	title: "tx.origin used for authorization",
	summary: "Flags checks that compare tx.origin with another value.",
	severity: "high",
	confidence: "medium",
	category: "authorization",
	remediation: "Use msg.sender or explicit role checks instead of tx.origin for access control.",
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

				const compared = isComparison(node) ? findComparedOrigin(node, aliases) : undefined
				const isLookup =
					node.type === "IndexAccess" &&
					isOrigin(node.index, aliases) &&
					ancestors.some((item) => isCondition(item) || item.type === "ReturnStatement")

				if (!compared && !isLookup) {
					return
				}

				const isCallerKindCheck = Boolean(compared && isMsgSender(compared.other))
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

function isCondition(node: ASTNode): boolean {
	return (
		node.type === "IfStatement" ||
		isComparison(node) ||
		(node.type === "FunctionCall" &&
			node.expression.type === "Identifier" &&
			["require", "assert"].includes(node.expression.name))
	)
}
