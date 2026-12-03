import { createFinding } from "../core/analyzer"
import { type ASTNode, unwrapParens } from "../core/ast"
import { isMsgSender, isTxOrigin } from "../core/effects"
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
			walkFunction(target, ({ node, ancestors }) => {
				const comparison = isTxOrigin(node) && ancestors.findLast(isComparison)

				if (!comparison || comparison.type !== "BinaryOperation") {
					return
				}

				const left = unwrapParens(comparison.left as ASTNode)
				const right = unwrapParens(comparison.right as ASTNode)
				if (left !== node && right !== node) {
					return
				}

				const isCallerKindCheck = isMsgSender(left === node ? right : left)
				findings.push(
					createFinding(target.file, txOriginAuthRule, node, {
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
