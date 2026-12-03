import { createFinding, signatureSpan } from "../core/analyzer"
import { type ASTNode, walkAst } from "../core/ast"
import type { Scope } from "../core/effects"
import type { Finding, RuleDefinition } from "../core/types"
import {
	findingTarget,
	getFunctionTargets,
	isMutableFunction,
	scopeOf,
	walkFunction,
} from "./helpers"

export const unboundedStorageLoopRule: RuleDefinition = {
	id: "unbounded-storage-loop",
	title: "Loop bound depends on storage",
	summary: "Flags loops whose end depends on a stored array or a changeable stored value.",
	severity: "medium",
	confidence: "medium",
	category: "gas",
	remediation:
		"Bound loop sizes, batch work, or move untrusted iteration out of state-changing paths.",
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			const scope = scopeOf(target)

			walkFunction(target, ({ node }) => {
				const condition = getLoopCondition(node)

				if (condition && hasStorageDependentBound(condition, scope)) {
					findings.push(
						createFinding(target.file, unboundedStorageLoopRule, node, {
							...findingTarget(target),
							message: `Function ${target.label} contains a loop whose end depends on stored state.`,
							severity: isMutableFunction(target) ? undefined : "low",
							span: signatureSpan(target.file.content, node),
						}),
					)
				}
			})
		}

		return findings
	},
}

function getLoopCondition(node: ASTNode): ASTNode | undefined {
	if (node.type === "ForStatement") {
		return node.conditionExpression as ASTNode | undefined
	}

	return node.type === "WhileStatement" || node.type === "DoWhileStatement"
		? (node.condition as ASTNode)
		: undefined
}

function hasStorageDependentBound(condition: ASTNode, scope: Scope): boolean {
	let depends = false

	walkAst(condition, ({ node, parent }) => {
		if (node.type === "MemberAccess" && node.memberName === "length") {
			depends ||= Boolean(scope.slotOf(node.expression as ASTNode))
		}

		if (node.type === "Identifier" && parent?.type !== "MemberAccess") {
			const isIndexed = parent?.type === "IndexAccess"
			const local = scope.locals.get(node.name)
			const initial = local?.initial

			depends ||= !isIndexed && !local && scope.originOf(node).kind === "state"
			// `uint256 n = list.length; i < n` is the same loop.
			depends ||= Boolean(
				initial?.type === "MemberAccess" &&
					initial.memberName === "length" &&
					scope.slotOf(initial.expression as ASTNode),
			)
		}
	})

	return depends
}
