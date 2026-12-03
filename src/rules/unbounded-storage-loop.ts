import { createFinding, signatureSpan } from "../core/analyzer"
import { type ASTNode, unwrapParens, walkAst } from "../core/ast"
import type { Scope } from "../core/scope"
import { getCallName, pathOf } from "../core/syntax"
import type { Finding, RuleDefinition } from "../core/types"
import {
	type FunctionTarget,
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
				const limits = isBounded(getLoopCondition(node), scope) ? [] : findLimits(node)
				const isOpen = (limit: ASTNode): boolean =>
					isStored(limit, node, scope) && !isCapped(limit, target, scope)
				if (limits.some(isOpen)) {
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

/** `i < list.length && i < 10`, or `&& gasleft() > 50000` */
function isBounded(condition: ASTNode | undefined, scope: Scope): boolean {
	const node = condition && unwrapParens(condition)
	if (node?.type !== "BinaryOperation" || node.operator !== "&&") {
		return false
	}

	return [node.left, node.right].some((part) => {
		const side = unwrapParens(part as ASTNode)
		if (isBounded(side, scope)) {
			return true
		}
		if (side.type !== "BinaryOperation" || !/^[<>]=?$/.test(side.operator)) {
			return false
		}
		const isLess = side.operator.startsWith("<")
		const counter = unwrapParens((isLess ? side.left : side.right) as ASTNode)
		const limit = (isLess ? side.right : side.left) as ASTNode
		const isCounter = counter.type === "Identifier" && scope.locals.has(counter.name)
		const isFixed = ["constant", "param"].includes(scope.originOf(limit).kind)
		return getCallName(unwrapParens(limit)) === "gasleft" || (isCounter && isFixed)
	})
}

/** `if (n > 50) n = 50;`, or `n = Math.min(n, 50)` */
function isCapped(limit: ASTNode, target: FunctionTarget, scope: Scope): boolean {
	const node = unwrapParens(limit)
	let capped = false

	if (node.type === "Identifier" && scope.locals.has(node.name)) {
		const { name } = node
		walkFunction(target, ({ node: current }) => {
			const isAssignment = current.type === "BinaryOperation" && current.operator === "="
			const left = isAssignment ? unwrapParens(current.left as ASTNode) : undefined
			if (isAssignment && left?.type === "Identifier" && left.name === name) {
				const value = unwrapParens(current.right as ASTNode)
				const isChoice =
					value.type === "Conditional" ||
					(value.type === "FunctionCall" && /min/i.test(getCallName(value) ?? ""))
				capped ||= isChoice || !readsStorage(value, scope)
			}
		})
	}

	return capped
}

function readsStorage(value: ASTNode, scope: Scope): boolean {
	let found = false
	walkAst(value, ({ node }) => {
		const isValue = ["Identifier", "MemberAccess", "IndexAccess"].includes(node.type)
		found ||= isValue && scope.originOf(node).kind === "state"
	})
	return found
}

function findLimits(loop: ASTNode): ASTNode[] {
	const condition = getLoopCondition(loop)
	const isEndless = !condition || (condition.type === "BooleanLiteral" && condition.value)
	if (condition && !isEndless) {
		return limitsOf(condition)
	}

	const isLoop = ["ForStatement", "WhileStatement", "DoWhileStatement"].includes(loop.type)
	const limits: ASTNode[] = []
	if (isLoop) {
		// `while (true) { if (i >= q.length) break; }`
		walkAst((loop as { body?: unknown }).body, ({ node }) => {
			if (node.type === "IfStatement" && endsLoop(node.trueBody as ASTNode)) {
				limits.push(...limitsOf(node.condition as ASTNode, true))
			}
		})
	}
	return limits
}

function endsLoop(node: ASTNode): boolean {
	const last = node.type === "Block" ? (node.statements.at(-1) as ASTNode | undefined) : node
	return last?.type === "BreakStatement" || last?.type === "ReturnStatement"
}

/** The sides of each comparison that decide when the loop ends. */
function limitsOf(condition: ASTNode, isEnd = false): ASTNode[] {
	const node = unwrapParens(condition)
	if (node.type !== "BinaryOperation") {
		return []
	}

	const left = node.left as ASTNode
	const right = node.right as ASTNode

	switch (node.operator) {
		case "&&":
		case "||":
			return [...limitsOf(left, isEnd), ...limitsOf(right, isEnd)]
		case "<":
		case "<=":
			return [isEnd ? left : right]
		case ">":
		case ">=":
			return [isEnd ? right : left]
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
		const isList =
			parent?.type === "MemberAccess" &&
			parent.memberName === "length" &&
			isFixedLength(parent, scope)
		const isKey = [...ancestors, node].some(
			(item, index, path) =>
				path[index - 1]?.type === "IndexAccess" && isIndexOf(path[index - 1], item),
		)
		const isChoice = ancestors.some((item) => item.type === "Conditional")
		const isCallee = parent?.type === "FunctionCall" && parent.expression === node
		const isValue = ["Identifier", "MemberAccess", "IndexAccess"].includes(node.type)

		// A helper that returns a stored value.
		const isGetter = node.type === "FunctionCall" && scope.returnedBy(node) !== undefined

		if ((isValue || isGetter) && !isStart && !isKey && !isList && !isChoice && !isCallee) {
			stored ||= scope.originOf(node).kind === "state" && !isFixedLength(node, scope)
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

/** `signers.length` of `address[3] signers` */
function isFixedLength(node: ASTNode, scope: Scope): boolean {
	const list =
		node.type === "MemberAccess" && node.memberName === "length" ? node.expression : undefined
	const type =
		list?.type === "Identifier" ? scope.model?.stateVariables.get(list.name)?.typeName : undefined
	return type?.type === "ArrayTypeName" && type.length !== null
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
