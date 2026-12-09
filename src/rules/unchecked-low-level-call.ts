import { createFinding } from "../core/analyzer"
import { type ASTNode, isAstNode, unwrapParens, walkAst } from "../core/ast"
import { resolveInternalCall } from "../core/contract-model"
import { ASSIGNMENT_OPERATORS, getLowLevelCall } from "../core/syntax"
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
	docs: {
		flags: [
			"A low-level `call`, `delegatecall`, `staticcall` or `send` whose result is thrown away.",
			"A result whose success value is skipped, as in `(, bytes memory data) = target.call(...)`.",
			"A success value stored in a local variable that is never read, or that is replaced before it is read.",
			"In inline assembly, `pop(call(..))` and a `let ok := call(..)` whose `ok` is never read, also for `delegatecall`, `staticcall` and `callcode`.",
		],
		ignores: [
			"Results that are read, for example in `require(ok)`, an `if`, or a `return`.",
			"`transfer`, which reverts by itself, and `send` or `transfer` functions of other contracts.",
			"Results stored into a struct field, a mapping or another place that the rule does not follow.",
			"In inline assembly, calls to a fixed address such as a precompile, and results stored in a named return value.",
		],
	},
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			walkFunction(target, ({ node, ancestors }) => {
				const call = getLowLevelCall(node)
				// `mailbox.send(x)` on a contract is not the built-in send.
				const isOwnSend = call?.kind === "send" && isContractValue(target, call.target)
				const problem = call
					? !isOwnSend && describeProblem(target, node, ancestors)
					: describeAssemblyProblem(target, node, ancestors)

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
		const name = first?.type === "VariableDeclaration" ? first.name : null
		return describeFirstResult(target, name, parent, ancestors)
	}

	if (parent?.type === "BinaryOperation" && parent.operator === "=") {
		const left = unwrapParens(parent.left as ASTNode)
		const first = left.type === "TupleExpression" ? (left.components[0] as ASTNode | null) : left

		// `x.y = call` and similar store the result somewhere this rule does not follow.
		if (first && first.type !== "Identifier") {
			return undefined
		}

		return describeFirstResult(target, first ? first.name : null, parent, ancestors)
	}

	return undefined
}

const ASSEMBLY_CALLS = new Set(["call", "callcode", "delegatecall", "staticcall"])
const LOOP_RE = /^(For|While|DoWhile)Statement$|^AssemblyFor$/

/** `pop(call(..))`, or `let ok := call(..)` where ok is never read. */
function describeAssemblyProblem(
	target: FunctionTarget,
	call: ASTNode,
	ancestors: readonly ASTNode[],
): string | undefined {
	if (call.type !== "AssemblyCall" || !ASSEMBLY_CALLS.has(call.functionName)) {
		return undefined
	}

	// A precompile at a fixed address, such as the one that copies memory.
	const address = call.arguments[1] as ASTNode | undefined
	if (address?.type === "DecimalNumber" || address?.type === "HexNumber") {
		return undefined
	}

	const parent = ancestors.at(-1)
	if (parent?.type === "AssemblyCall" && parent.functionName === "pop") {
		return "ignores the result of a low-level call."
	}

	const isStored =
		(parent?.type === "AssemblyLocalDefinition" || parent?.type === "AssemblyAssignment") &&
		parent.expression === call &&
		parent.names.length === 1
	if (!isStored) {
		return undefined
	}

	const name = (parent.names[0] as ASTNode & { name: string }).name
	// Not a named return value or a stored variable: nothing reads those later in this function.
	const isLocal = parent.type === "AssemblyLocalDefinition" || target.fn.locals.has(name)
	const isInLoop = ancestors.some((node) => LOOP_RE.test(node.type))
	return isLocal && !isRead(target.fn.node.body, name, isInLoop ? undefined : parent)
		? `stores the result of a low-level call in ${name} but never checks it.`
		: undefined
}

function describeFirstResult(
	target: FunctionTarget,
	name: string | null,
	assignment: ASTNode,
	ancestors: readonly ASTNode[],
): string | undefined {
	if (!name) {
		return "drops the success value of a low-level call."
	}

	const isLocal = target.fn.locals.has(name)
	const isInLoop = ancestors.some((node) => /^(For|While|DoWhile)Statement$/.test(node.type))
	return isLocal &&
		(!isRead(target.fn.node.body, name, isInLoop ? undefined : assignment) ||
			isOverwritten(name, assignment, ancestors))
		? `stores the result of a low-level call in ${name} but never checks it.`
		: undefined
}

/** True when a later statement in the same block replaces the value before anything reads it. */
function isOverwritten(name: string, assignment: ASTNode, ancestors: readonly ASTNode[]): boolean {
	const path = [...ancestors, assignment]
	const block = ancestors.findLast((node) => node.type === "Block")
	if (block?.type !== "Block") {
		return false
	}

	const statements = block.statements as ASTNode[]
	const own = statements.findIndex((statement) => path.includes(statement))

	for (const statement of statements.slice(own + 1)) {
		if (isRead(statement, name)) {
			return false
		}

		const replaced =
			statement.type === "ExpressionStatement" ? (statement.expression as ASTNode | null) : null
		if (
			replaced?.type === "BinaryOperation" &&
			replaced.operator === "=" &&
			mentions(replaced.left as ASTNode, name)
		) {
			return true
		}
	}

	return false
}

function mentions(root: ASTNode, name: string): boolean {
	let found = false
	walkAst(root, ({ node }) => {
		found ||= node.type === "Identifier" && node.name === name
	})
	return found
}

function isContractValue(target: FunctionTarget, receiver: ASTNode): boolean {
	const node = unwrapParens(receiver)
	const isConversion =
		node.type === "FunctionCall" &&
		node.expression.type === "Identifier" &&
		/^[A-Z]/.test(node.expression.name)
	return isConversion || typeOf(target, node)?.type === "UserDefinedTypeName"
}

/** The declared type of a variable, list entry, struct member or function result. */
function typeOf(target: FunctionTarget, expression: ASTNode): ASTNode | undefined {
	const node = unwrapParens(expression)

	if (node.type === "Identifier") {
		let typeName: unknown = target.model?.stateVariables.get(node.name)?.typeName
		walkAst(target.fn.node, ({ node: current }) => {
			if (current.type === "VariableDeclaration" && current.name === node.name) {
				typeName = current.typeName
			}
		})
		return isAstNode(typeName) ? typeName : undefined
	}

	if (node.type === "IndexAccess") {
		const base = typeOf(target, node.base as ASTNode)
		return base?.type === "Mapping"
			? (base.valueType as ASTNode)
			: base?.type === "ArrayTypeName"
				? (base.baseTypeName as ASTNode)
				: undefined
	}

	if (node.type === "MemberAccess") {
		const base = typeOf(target, node.expression as ASTNode)
		const name = base?.type === "UserDefinedTypeName" ? base.namePath.split(".").at(-1) : undefined
		const structs = (target.model?.lineage ?? []).flatMap(
			({ node: contract }) => contract.subNodes as ASTNode[],
		)
		const found = structs.find((item) => item.type === "StructDefinition" && item.name === name)
		const member =
			found?.type === "StructDefinition"
				? found.members.find((item) => item.name === node.memberName)
				: undefined
		return (member?.typeName as ASTNode | null | undefined) ?? undefined
	}

	if (node.type === "FunctionCall" && target.model && target.contract) {
		const called = resolveInternalCall(
			target.model,
			node.expression as ASTNode,
			node.arguments.length,
			target.contract,
		)?.fn.node
		const returned =
			called?.type === "FunctionDefinition" ? called.returnParameters?.[0] : undefined
		return (returned?.typeName as ASTNode | null | undefined) ?? undefined
	}

	return undefined
}

/** Whether anything reads the name, only counting what follows a statement if one is given. */
function isRead(root: unknown, name: string, after?: ASTNode): boolean {
	let read = false
	let counts = after === undefined

	walkAst(root, ({ node, parent, ancestors }) => {
		counts ||= node === after
		const isName =
			(node.type === "Identifier" && node.name === name) ||
			(node.type === "AssemblyCall" && node.functionName === name)
		// `ok` in `let ok := ..` and `ok := ..` is written, not read.
		const isAssemblyTarget =
			(parent?.type === "AssemblyLocalDefinition" || parent?.type === "AssemblyAssignment") &&
			(parent.names as ASTNode[]).includes(node)

		if (!counts || !isName || parent?.type === "ExpressionStatement" || isAssemblyTarget) {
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
