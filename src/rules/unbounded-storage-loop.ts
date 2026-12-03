import { createFinding, signatureSpan } from "../core/analyzer"
import { type ASTNode, unwrapParens, walkAst } from "../core/ast"
import type { Scope } from "../core/scope"
import { getCallName, pathOf } from "../core/syntax"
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

				if (condition && limitsOf(condition).some((limit) => isStored(limit, node, scope))) {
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

/** The sides of each comparison that decide when the loop ends. */
function limitsOf(condition: ASTNode): ASTNode[] {
	const node = unwrapParens(condition)
	if (node.type !== "BinaryOperation") {
		return []
	}

	const left = node.left as ASTNode
	const right = node.right as ASTNode

	switch (node.operator) {
		case "&&":
		case "||":
			return [...limitsOf(left), ...limitsOf(right)]
		case "<":
		case "<=":
			return [right]
		case ">":
		case ">=":
			return [left]
		case "==":
		case "!=":
			return [left, right]
		default:
			return []
	}
}

function isStored(limit: ASTNode, loop: ASTNode, scope: Scope): boolean {
	const start = startOf(loop)
	let stored = false

	walkAst(limit, ({ node, parent, ancestors }) => {
		// `i = cursor; i < cursor + 50` runs a fixed number of times.
		const isStart = start !== undefined && pathOf(node) === start
		const isKey = [...ancestors, node].some(
			(item, index, path) =>
				path[index - 1]?.type === "IndexAccess" && isIndexOf(path[index - 1], item),
		)
		const isChoice = ancestors.some((item) => item.type === "Conditional")
		const isCallee = parent?.type === "FunctionCall" && parent.expression === node
		const isValue = ["Identifier", "MemberAccess", "IndexAccess"].includes(node.type)

		if (isValue && !isStart && !isKey && !isChoice && !isCallee) {
			stored ||= scope.originOf(node).kind === "state"
		}

		// `admins.length()` of a stored set
		if (node.type === "FunctionCall" && getCallName(node) === "length") {
			const callee = node.expression
			stored ||=
				callee.type === "MemberAccess" && Boolean(scope.slotOf(callee.expression as ASTNode))
		}
	})

	return stored
}

function isIndexOf(access: ASTNode, node: ASTNode): boolean {
	return access.type === "IndexAccess" && access.index === node
}

function startOf(loop: ASTNode): string | undefined {
	const first = loop.type === "ForStatement" ? (loop.initExpression as ASTNode | null) : null
	if (first?.type === "VariableDeclarationStatement" && first.initialValue) {
		return pathOf(first.initialValue as ASTNode)
	}
	return undefined
}
