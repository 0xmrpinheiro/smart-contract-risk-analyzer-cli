import { createFinding, signatureSpan } from "../core/analyzer"
import { type ASTNode, unwrapParens, walkAst } from "../core/ast"
import type { ContractModel } from "../core/contract-model"
import type { Scope } from "../core/scope"
import { ASSIGNMENT_OPERATORS, getCallName, pathOf } from "../core/syntax"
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
	docs: {
		flags: [
			"A `for`, `while` or `do while` loop whose end depends on a stored array length, a stored counter, a stored set or a linked list, also when it is copied into a local variable first.",
			"Medium in functions that change state, low in view and pure functions.",
		],
		ignores: [
			"Loops with a fixed number of rounds, or over a fixed-size or constant array.",
			"Loops over a stored list whose every push first checks a fixed cap, such as `require(tokens.length < MAX_TOKENS)`.",
			"Loops over arrays the caller passes in.",
			"Loops with a second, fixed limit, such as `i < list.length && i < 50`, or a `gasleft()` check.",
			"Binary searches and other loops that need few rounds.",
		],
	},
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			const scope = scopeOf(target)

			walkFunction(target, ({ node }) => {
				const limits = isBounded(getLoopCondition(node), node, scope) ? [] : findLimits(node)
				const isOpen = (limit: ASTNode): boolean =>
					isStored(limit, node, scope) && !isCapped(limit, node, target, scope)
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
function isBounded(condition: ASTNode | undefined, loop: ASTNode, scope: Scope): boolean {
	const node = condition && unwrapParens(condition)
	if (node?.type !== "BinaryOperation" || node.operator !== "&&") {
		return false
	}

	return [node.left, node.right].some((part) => {
		const side = unwrapParens(part as ASTNode)
		if (isBounded(side, loop, scope)) {
			return true
		}
		if (side.type !== "BinaryOperation" || !/^[<>]=?$/.test(side.operator)) {
			return false
		}
		const isLess = side.operator.startsWith("<")
		const counter = unwrapParens((isLess ? side.left : side.right) as ASTNode)
		const limit = (isLess ? side.right : side.left) as ASTNode
		const isCounter = counter.type === "Identifier" && countsIn(loop, counter.name)
		const isFixed = ["constant", "param"].includes(scope.originOf(limit).kind)
		return getCallName(unwrapParens(limit)) === "gasleft" || (isCounter && isFixed)
	})
}

/** True when every round of the loop may move this local variable on: `i++`, `done += 1`. */
function countsIn(loop: ASTNode, name: string): boolean {
	let found = false
	walkAst(loop, ({ node, ancestors }) => {
		const isStep =
			(node.type === "UnaryOperation" && ["++", "--"].includes(node.operator)) ||
			(node.type === "BinaryOperation" && ["+=", "-="].includes(node.operator)) ||
			(node.type === "BinaryOperation" && node.operator === "=")
		const target =
			node.type === "UnaryOperation"
				? node.subExpression
				: node.type === "BinaryOperation"
					? node.left
					: undefined
		const isSkipped = ancestors.some(({ type }) => type === "IfStatement")
		found ||= isStep && !isSkipped && pathOf(target as ASTNode) === name
	})
	return found
}

/** `if (n > 50) n = 50;`, or `n = Math.min(n, 50)`, and nothing that undoes it before the loop. */
function isCapped(limit: ASTNode, loop: ASTNode, target: FunctionTarget, scope: Scope): boolean {
	const node = unwrapParens(limit)
	if (node.type !== "Identifier" || !scope.locals.has(node.name)) {
		return false
	}

	const { name } = node
	let capped = isBinarySearch(loop, name)

	walkFunction(target, ({ node: current, ancestors }) => {
		if (
			current.type !== "BinaryOperation" ||
			current.operator !== "=" ||
			pathOf(current.left as ASTNode) !== name ||
			startOfNode(current) > startOfNode(loop)
		) {
			return
		}

		const value = unwrapParens(current.right as ASTNode)
		const isDirect = ancestors.every(({ type }) => DIRECT_PARENTS.includes(type))
		const isCompared = ancestors.some(
			(item) => item.type === "IfStatement" && isOrdering(item.condition as ASTNode),
		)
		if (readsStorage(value, scope) && !isMinimum(value, scope)) {
			capped &&= !isDirect
		} else {
			capped ||= isDirect || isCompared
		}
	})

	return capped
}

/** `mid = (low + high) / 2; high = mid;` needs few rounds. */
function isBinarySearch(loop: ASTNode, limit: string): boolean {
	let halves = false
	let moves = false
	walkAst(loop, ({ node }) => {
		if (node.type === "BinaryOperation") {
			const isHalf = node.right.type === "NumberLiteral" && node.right.number
			halves ||=
				(node.operator === "/" && isHalf === "2") || (node.operator === ">>" && isHalf === "1")
			moves ||= node.operator === "=" && pathOf(node.left as ASTNode) === limit
		}
		halves ||= node.type === "FunctionCall" && /^_*(average|avg|mid)/i.test(getCallName(node) ?? "")
	})
	return halves && moves
}

/** Code directly in the function, which always runs. */
const DIRECT_PARENTS = ["FunctionDefinition", "ModifierDefinition", "Block", "ExpressionStatement"]

function startOfNode(node: ASTNode): number {
	return node.range?.[0] ?? 0
}

function isOrdering(node: ASTNode): boolean {
	const current = unwrapParens(node)
	return current.type === "BinaryOperation" && /^[<>]=?$/.test(current.operator)
}

/** The smaller of two values, where one does not come from storage. */
function isMinimum(value: ASTNode, scope: Scope): boolean {
	const choices =
		value.type === "Conditional" && isOrdering(value.condition as ASTNode)
			? [value.trueExpression, value.falseExpression]
			: value.type === "FunctionCall" && /^_*min$/i.test(getCallName(value) ?? "")
				? value.arguments
				: []
	return choices.some((choice) => !readsStorage(choice as ASTNode, scope))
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

/** `signers.length` of `address[3] signers`, or of a list that never grows past a fixed cap. */
function isFixedLength(node: ASTNode, scope: Scope): boolean {
	const list =
		node.type === "MemberAccess" && node.memberName === "length" ? node.expression : undefined
	if (list?.type !== "Identifier" || !scope.model) {
		return false
	}
	const type = scope.model.stateVariables.get(list.name)?.typeName
	return (
		type?.type === "ArrayTypeName" && (type.length !== null || isCappedList(list.name, scope.model))
	)
}

const cappedLists = new WeakMap<ContractModel, Map<string, boolean>>()

/**
 * A stored list that every push checks against a fixed cap first, and that grows no other way:
 * `require(tokens.length < MAX_TOKENS); tokens.push(t);`
 */
function isCappedList(name: string, model: ContractModel): boolean {
	const known = cappedLists.get(model) ?? new Map<string, boolean>()
	cappedLists.set(model, known)
	const cached = known.get(name)
	if (cached !== undefined) {
		return cached
	}

	let pushes = 0
	let isOpen = false
	for (const fn of model.lineage.flatMap((contract) => contract.functions)) {
		const caps: number[] = []
		walkAst(fn.node.body, ({ node, ancestors }) => {
			const isDirect = ancestors.every(({ type }) => DIRECT_PARENTS.includes(type))
			if (isDirect && isCapCheck(node, name, model)) {
				caps.push(startOfNode(node))
			}
		})

		walkAst(fn.node.body, ({ node, parent }) => {
			const callee = node.type === "FunctionCall" ? (node.expression as ASTNode) : undefined
			if (
				callee?.type === "MemberAccess" &&
				callee.memberName === "push" &&
				pathOf(callee.expression as ASTNode) === name
			) {
				pushes += 1
				isOpen ||= !caps.some((start) => start < startOfNode(node))
			}

			// `tokens = list`, `tokens.length++`, or the list handed to code that may push to it.
			const isWhole = node.type === "Identifier" && node.name === name
			const isAssigned =
				parent?.type === "BinaryOperation" && parent.operator === "=" && parent.left === node
			const isLength =
				node.type === "MemberAccess" &&
				node.memberName === "length" &&
				pathOf(node) === `${name}.length`
			const isLengthChanged =
				isLength &&
				((parent?.type === "UnaryOperation" && ["++", "--"].includes(parent.operator)) ||
					(parent?.type === "BinaryOperation" &&
						ASSIGNMENT_OPERATORS.has(parent.operator) &&
						parent.left === node))
			const isHandedOver =
				isWhole && parent?.type === "FunctionCall" && (parent.arguments as ASTNode[]).includes(node)
			isOpen ||= (isWhole && isAssigned) || isLengthChanged || isHandedOver
		})
	}

	const isCapped = pushes > 0 && !isOpen
	known.set(name, isCapped)
	return isCapped
}

/** `require(tokens.length < MAX_TOKENS)`, or `if (tokens.length >= MAX_TOKENS) revert Full();` */
function isCapCheck(node: ASTNode, name: string, model: ContractModel): boolean {
	const isRequire =
		node.type === "FunctionCall" &&
		node.expression.type === "Identifier" &&
		node.expression.name === "require"
	const condition = isRequire
		? (node.arguments[0] as ASTNode | undefined)
		: node.type === "IfStatement" && stops(node.trueBody as ASTNode)
			? (node.condition as ASTNode)
			: undefined
	const current = condition && unwrapParens(condition)
	if (current?.type !== "BinaryOperation") {
		return false
	}

	// What has to hold to go on, or what makes the branch leave, with the length on the left.
	const length = `${name}.length`
	const left = unwrapParens(current.left as ASTNode)
	const right = unwrapParens(current.right as ASTNode)
	const onLeft = isRequire ? ["<", "<="] : [">", ">=", "=="]
	const onRight = isRequire ? [">", ">="] : ["<", "<=", "=="]
	return (
		(onLeft.includes(current.operator) && pathOf(left) === length && isFixedValue(right, model)) ||
		(onRight.includes(current.operator) && pathOf(right) === length && isFixedValue(left, model))
	)
}

/** A branch that always leaves: `revert Full();`, `revert("full")` or `return`. */
function stops(node: ASTNode | undefined): boolean {
	const last = node?.type === "Block" ? (node.statements.at(-1) as ASTNode | undefined) : node
	const expression = last?.type === "ExpressionStatement" ? (last.expression as ASTNode) : last
	return (
		last?.type === "RevertStatement" ||
		last?.type === "ReturnStatement" ||
		(expression?.type === "FunctionCall" && getCallName(expression) === "revert")
	)
}

/** A number, a constant or immutable value, or arithmetic on them. */
function isFixedValue(node: ASTNode, model: ContractModel): boolean {
	const current = unwrapParens(node)
	if (current.type === "NumberLiteral") {
		return true
	}
	if (current.type === "Identifier") {
		const variable = model.stateVariables.get(current.name)
		return Boolean(variable?.isConstant || variable?.isImmutable)
	}
	return (
		current.type === "BinaryOperation" &&
		["+", "-", "*", "/"].includes(current.operator) &&
		isFixedValue(current.left as ASTNode, model) &&
		isFixedValue(current.right as ASTNode, model)
	)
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
