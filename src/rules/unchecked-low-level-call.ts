import { createFinding } from "../core/analyzer"
import { type ASTNode, unwrapParens } from "../core/ast"
import { ASSIGNMENT_OPERATORS, getLowLevelCall } from "../core/effects"
import type { Finding, RuleDefinition } from "../core/types"
import { type FunctionTarget, findingTarget, getFunctionTargets, walkFunction } from "./helpers"

export const uncheckedLowLevelCallRule: RuleDefinition = {
	id: "unchecked-low-level-call",
	title: "Unchecked low-level call result",
	summary: "Flags low-level calls whose success value is thrown away or never read.",
	severity: "high",
	confidence: "high",
	category: "error-handling",
	remediation:
		"Capture and validate the return value of low-level calls before continuing execution.",
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			walkFunction(target, ({ node, ancestors }) => {
				const problem = getLowLevelCall(node) && describeProblem(target, node, ancestors)

				if (problem) {
					findings.push(
						createFinding(target.file, uncheckedLowLevelCallRule, node, {
							...findingTarget(target),
							message: `Function ${target.label} ${problem}`,
						}),
					)
				}
			})
		}

		return findings
	},
}

function describeProblem(
	target: FunctionTarget,
	call: ASTNode,
	ancestors: readonly ASTNode[],
): string | undefined {
	// Brackets around the call do not use its result.
	const parent = ancestors.findLast((node) => unwrapParens(node) !== call)

	if (parent?.type === "ExpressionStatement") {
		return "ignores the result of a low-level call."
	}

	if (parent?.type === "VariableDeclarationStatement") {
		const first = parent.variables[0] as ASTNode | null | undefined
		return describeFirstResult(target, first?.type === "VariableDeclaration" ? first.name : null)
	}

	if (parent?.type === "BinaryOperation" && parent.operator === "=") {
		const left = unwrapParens(parent.left as ASTNode)
		const first = left.type === "TupleExpression" ? (left.components[0] as ASTNode | null) : left

		// `x.y = call` and similar store the result somewhere this rule does not follow.
		if (first && first.type !== "Identifier") {
			return undefined
		}

		return describeFirstResult(target, first ? first.name : null)
	}

	return undefined
}

function describeFirstResult(target: FunctionTarget, name: string | null): string | undefined {
	if (!name) {
		return "drops the success value of a low-level call."
	}

	const isLocal = target.fn.locals.has(name)
	return isLocal && !isRead(target, name)
		? `stores the result of a low-level call in ${name} but never checks it.`
		: undefined
}

function isRead(target: FunctionTarget, name: string): boolean {
	let read = false

	walkFunction(target, ({ node, parent, ancestors }) => {
		const isName =
			(node.type === "Identifier" && node.name === name) ||
			(node.type === "AssemblyCall" && node.functionName === name)

		if (!isName || parent?.type === "ExpressionStatement") {
			return
		}

		let child: ASTNode = node
		for (const ancestor of [...ancestors].reverse()) {
			if (ancestor.type === "BinaryOperation" && ASSIGNMENT_OPERATORS.has(ancestor.operator)) {
				if (ancestor.left === child && ancestor.operator === "=") {
					return
				}
				break
			}
			if (ancestor.type !== "TupleExpression") {
				break
			}
			child = ancestor
		}

		read = true
	})

	return read
}
