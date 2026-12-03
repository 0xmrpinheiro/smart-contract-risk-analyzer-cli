import { type ASTNode, type FunctionCall, unwrapParens } from "./ast"

// Small questions about one syntax node, without any knowledge of the contract.

export interface LowLevelCall {
	kind: "call" | "delegatecall" | "staticcall" | "send"
	target: ASTNode
	args: ASTNode[]
}

export const ASSIGNMENT_OPERATORS = new Set([
	"=",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"|=",
	"&=",
	"^=",
	"<<=",
	">>=",
])

/** Removes `{value: ..}` and the old `.value(..)` / `.gas(..)` wrappers from a callee. */
export function unwrapCallee(node: ASTNode): ASTNode {
	const current = unwrapParens(node)

	if (current.type === "NameValueExpression") {
		return unwrapCallee(current.expression as ASTNode)
	}

	if (current.type === "FunctionCall") {
		const inner = current.expression
		if (inner.type === "MemberAccess" && ["value", "gas"].includes(inner.memberName)) {
			return unwrapCallee(inner.expression as ASTNode)
		}
	}

	return current
}

export function getCallName(node: ASTNode): string | undefined {
	if (node.type !== "FunctionCall") {
		return undefined
	}

	const callee = unwrapCallee(node.expression as ASTNode)
	if (callee.type === "Identifier") {
		return callee.name
	}

	return callee.type === "MemberAccess" ? callee.memberName : undefined
}

/** The amount in `x.call{value: amount}("")` or `x.call.value(amount)("")`. */
export function getSentValue(node: FunctionCall): ASTNode | undefined {
	const callee = unwrapParens(node.expression as ASTNode)

	if (callee.type === "NameValueExpression") {
		const list = callee.arguments
		const index = list.names.indexOf("value")
		return index < 0 ? undefined : (list.arguments[index] as ASTNode)
	}

	if (callee.type === "FunctionCall" && callee.expression.type === "MemberAccess") {
		return callee.expression.memberName === "value"
			? (callee.arguments[0] as ASTNode | undefined)
			: undefined
	}

	return undefined
}

export function getLowLevelCall(node: ASTNode): LowLevelCall | undefined {
	if (node.type !== "FunctionCall") {
		return undefined
	}

	const callee = unwrapCallee(node.expression as ASTNode)
	if (callee.type !== "MemberAccess") {
		return undefined
	}

	// `x.call.value(1)` on its own is only part of `x.call.value(1)(data)`.
	if (
		node.expression.type === "MemberAccess" &&
		["value", "gas"].includes(node.expression.memberName)
	) {
		return undefined
	}

	const kind = callee.memberName
	const target = callee.expression as ASTNode
	const args = node.arguments as ASTNode[]

	if (kind === "callcode") {
		return { kind: "delegatecall", target, args }
	}

	if (kind === "call" || kind === "delegatecall" || kind === "staticcall") {
		return { kind, target, args }
	}

	return kind === "send" && args.length === 1 ? { kind, target, args } : undefined
}

export function isMsgSender(node: ASTNode): boolean {
	const current = unwrapParens(node)

	if (current.type === "MemberAccess") {
		return (
			current.memberName === "sender" &&
			current.expression.type === "Identifier" &&
			current.expression.name === "msg"
		)
	}

	return (
		current.type === "FunctionCall" &&
		current.arguments.length === 0 &&
		["_msgSender", "msgSender"].includes(getCallName(current) ?? "")
	)
}

export function isMsgValue(node: ASTNode): boolean {
	return (
		node.type === "MemberAccess" &&
		node.memberName === "value" &&
		node.expression.type === "Identifier" &&
		node.expression.name === "msg"
	)
}

export function isTxOrigin(node: ASTNode): boolean {
	return (
		node.type === "MemberAccess" &&
		node.memberName === "origin" &&
		node.expression.type === "Identifier" &&
		node.expression.name === "tx"
	)
}

/** The expressions a node writes to: assignment targets, `++`, `--`, `delete`, push and pop. */
export function getWriteTargets(node: ASTNode): ASTNode[] {
	if (node.type === "BinaryOperation" && ASSIGNMENT_OPERATORS.has(node.operator)) {
		const left = unwrapParens(node.left as ASTNode)
		if (left.type === "TupleExpression") {
			return left.components.filter((item) => item !== null) as ASTNode[]
		}
		return [left]
	}

	if (node.type === "UnaryOperation" && ["++", "--", "delete"].includes(node.operator)) {
		return [unwrapParens(node.subExpression as ASTNode)]
	}

	if (
		node.type === "FunctionCall" &&
		node.expression.type === "MemberAccess" &&
		["push", "pop"].includes(node.expression.memberName)
	) {
		return [node.expression.expression as ASTNode]
	}

	return []
}

/** `order.maker` for `order.maker`, and undefined for anything that is not a plain name. */
export function pathOf(node: ASTNode): string | undefined {
	const current = unwrapParens(node)

	if (current.type === "Identifier") {
		return current.name
	}

	if (current.type === "MemberAccess") {
		const base = pathOf(current.expression as ASTNode)
		return base && `${base}.${current.memberName}`
	}

	return undefined
}

export function isZeroNumber(node: ASTNode): boolean {
	return node.type === "NumberLiteral" && /^0(x0*)?$/i.test(node.number)
}
