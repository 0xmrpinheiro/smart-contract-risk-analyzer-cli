import { type ASTNode, type FunctionCall, unwrapParens, walkAst } from "./ast"
import { type ContractModel, resolveInternalCall, resolveModifier } from "./contract-model"
import type { ContractMetadata, FunctionMetadata } from "./types"

/** Where a value comes from, seen from the function that is being checked. */
export type OriginKind =
	| "caller" // msg.sender, or a value proven equal to it
	| "self" // address(this)
	| "constant" // literal, constant or immutable
	| "state" // stored by the contract
	| "call" // returned by another call
	| "param" // chosen freely by the caller
	| "unknown"

export interface Origin {
	kind: OriginKind
	isAddress?: boolean
	isZero?: boolean
	/** True when a local's value was derived from a parameter. */
	fromParam?: boolean
}

export interface WriteEffect {
	variable: string
	keys: Origin[]
	operator: string
	value?: Origin
}

export interface TransferEffect {
	recipient: Origin
	source: Origin
}

export interface CallEffect {
	kind: "call" | "delegatecall"
	target: Origin
	hasParamArgument: boolean
}

export interface Effects {
	guarded: boolean
	writes: WriteEffect[]
	transfers: TransferEffect[]
	calls: CallEffect[]
	selfdestruct: boolean
	/** The caller's own balance, allowance, tokens or ether pays for the action. */
	callerPays: boolean
	/** Internal calls whose code was not found, with the origins of their arguments. */
	unresolvedCalls: Array<{ name: string; args: Origin[] }>
}

export interface LowLevelCall {
	kind: "call" | "delegatecall" | "staticcall" | "send"
	target: ASTNode
	args: ASTNode[]
}

export const ASSIGNMENT_OPERATORS: ReadonlySet<string> = new Set([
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

const MAX_DEPTH = 8
const UNKNOWN: Origin = { kind: "unknown" }
const CALLER: Origin = { kind: "caller", isAddress: true }
const ALWAYS_GUARD_MODIFIER_RE = /^(initializer|reinitializer|onlyInitializing)$/
const MODIFIER_NAME_RE =
	/(only|owner|admin|role|auth|govern|guardian|operator|manager|minter|keeper|restricted)/i
const AUTHORITY_WORD_RE = /(owner|role|auth|admin|access|only|cancall|approved|permission)/i
const GUARD_HELPER_RE = /^_*(check|only|require|authorize|enforce|validate|verify)/i
const PROOF_CALL_RE =
	/^(ecrecover|recover|tryRecover|isValidSignature(Now)?|verify(Calldata)?|processProof)$/

/** Removes `{value: ..}` and the old `.value(..)` / `.gas(..)` wrappers from a callee. */
function unwrapCallee(node: ASTNode): ASTNode {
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

interface Slot {
	/** Empty for a storage pointer whose variable is not known yet. */
	variable: string
	keys: Origin[]
}

interface Local {
	origin: Origin
	initial?: ASTNode
	/** Set when the local is a storage pointer. */
	slot?: Slot
}

/** Names that are visible inside one function. */
export class Scope {
	readonly locals = new Map<string, Local>()

	constructor(
		readonly model: ContractModel | undefined,
		readonly contract: ContractMetadata | undefined,
	) {}

	static forFunction(
		model: ContractModel | undefined,
		contract: ContractMetadata | undefined,
		fn: FunctionMetadata,
		bound?: Origin[],
	): Scope {
		const scope = new Scope(model, contract)

		fn.parameters.forEach((parameter, index) => {
			if (parameter.name) {
				const own: Origin = {
					kind: "param",
					isAddress: parameter.isAddress,
					fromParam: true,
				}
				const origin = bound ? (bound[index] ?? UNKNOWN) : own
				scope.locals.set(parameter.name, {
					origin,
					slot: parameter.isStorage ? { variable: "", keys: [] } : undefined,
				})
			}
		})

		for (const returned of fn.returns) {
			scope.locals.set(returned, { origin: UNKNOWN })
		}

		return scope
	}

	declare(node: ASTNode): void {
		if (node.type !== "VariableDeclarationStatement") {
			return
		}

		const initial = (node.initialValue as ASTNode | null) ?? undefined

		for (const variable of node.variables) {
			if (variable?.type !== "VariableDeclaration") {
				continue
			}

			const declaration = variable as ASTNode & { type: "VariableDeclaration" }
			if (!declaration.name) {
				continue
			}

			const single = node.variables.length === 1 ? initial : undefined
			const origin = single ? this.originOf(single) : UNKNOWN
			this.locals.set(declaration.name, {
				origin,
				initial: single,
				slot:
					declaration.storageLocation === "storage"
						? ((single && this.slotOf(single)) ?? { variable: "", keys: [] })
						: undefined,
			})
		}
	}

	/** The stored variable an expression points at, or undefined when it is not storage. */
	slotOf(node: ASTNode): Slot | undefined {
		const current = unwrapParens(node)

		if (current.type === "Identifier") {
			const local = this.locals.get(current.name)
			if (local) {
				return local.slot
			}
			return this.model?.stateVariables.has(current.name)
				? { variable: current.name, keys: [] }
				: undefined
		}

		if (current.type === "MemberAccess") {
			const base = this.slotOf(current.expression as ASTNode)
			return base && base.variable === "" ? { ...base, variable: current.memberName } : base
		}

		if (current.type === "IndexAccess") {
			const base = this.slotOf(current.base as ASTNode)
			return base && { ...base, keys: [...base.keys, this.originOf(current.index as ASTNode)] }
		}

		return undefined
	}

	originOf(node: ASTNode): Origin {
		const current = unwrapParens(node)

		if (isMsgSender(current)) {
			return CALLER
		}

		switch (current.type) {
			case "NumberLiteral":
				return { kind: "constant", isZero: /^0(x0*)?$/i.test(current.number) }
			case "BooleanLiteral":
			case "StringLiteral":
			case "HexLiteral":
				return { kind: "constant" }
			case "Identifier": {
				if (current.name === "this") {
					return { kind: "self", isAddress: true }
				}
				const local = this.locals.get(current.name)
				if (local) {
					return local.origin
				}
				const variable = this.model?.stateVariables.get(current.name)
				if (variable) {
					return { kind: variable.isConstant || variable.isImmutable ? "constant" : "state" }
				}
				return UNKNOWN
			}
			case "MemberAccess":
			case "IndexAccess": {
				if (isTxOrigin(current)) {
					return UNKNOWN
				}
				if (this.slotOf(current)) {
					return { kind: "state" }
				}
				const base = this.originOf(
					(current.type === "IndexAccess" ? current.base : current.expression) as ASTNode,
				)
				return base.kind === "param" ? { kind: "param", fromParam: true } : UNKNOWN
			}
			case "FunctionCall": {
				const callee = unwrapCallee(current.expression as ASTNode)
				const argument = current.arguments[0] as ASTNode | undefined
				const isCast =
					callee.type === "ElementaryTypeName" ||
					(callee.type === "Identifier" &&
						(["address", "payable"].includes(callee.name) || /^[A-Z]/.test(callee.name)))

				if (isCast && argument && current.arguments.length === 1) {
					const origin = this.originOf(argument)
					const toAddress =
						callee.type === "Identifier"
							? ["address", "payable"].includes(callee.name)
							: callee.type === "ElementaryTypeName" && callee.name.startsWith("address")
					return toAddress ? { ...origin, isAddress: true } : origin
				}
				return { kind: "call" }
			}
			case "Conditional": {
				const left = this.originOf(current.trueExpression as ASTNode)
				const right = this.originOf(current.falseExpression as ASTNode)
				if (left.kind === right.kind) {
					return left
				}
				return [left, right].find((origin) => origin.kind === "param") ?? UNKNOWN
			}
			default:
				return UNKNOWN
		}
	}

	/** Records that a name is proven equal to the caller. */
	bindToCaller(name: string): void {
		const local = this.locals.get(name)
		if (local) {
			this.locals.set(name, { ...local, origin: CALLER })
		}
	}
}

type GuardResult = { guarded: boolean; callerNames: string[] }
const NO_GUARD: GuardResult = { guarded: false, callerNames: [] }

/** What is proven about the caller when the expression has the given truth value. */
export function readGuard(expression: ASTNode, truth: boolean, scope: Scope): GuardResult {
	const node = unwrapParens(expression)

	if (node.type === "UnaryOperation" && node.operator === "!") {
		return readGuard(node.subExpression as ASTNode, !truth, scope)
	}

	if (node.type === "BinaryOperation" && (node.operator === "&&" || node.operator === "||")) {
		const left = readGuard(node.left as ASTNode, truth, scope)
		const right = readGuard(node.right as ASTNode, truth, scope)
		const bothHold = (node.operator === "&&") === truth

		if (bothHold) {
			return {
				guarded: left.guarded || right.guarded,
				callerNames: [...left.callerNames, ...right.callerNames],
			}
		}

		// Only one side is known to hold, so every side must be a check on the caller.
		const proves = (result: GuardResult): boolean => result.guarded || result.callerNames.length > 0
		if (!proves(left) || !proves(right)) {
			return NO_GUARD
		}
		const callerNames = [...left.callerNames, ...right.callerNames]
		return { guarded: callerNames.length === 0, callerNames }
	}

	if (node.type === "BinaryOperation" && (node.operator === "==" || node.operator === "!=")) {
		if ((node.operator === "==") !== truth) {
			return NO_GUARD
		}

		for (const [side, other] of [
			[node.left, node.right],
			[node.right, node.left],
		] as Array<[ASTNode, ASTNode]>) {
			if (scope.originOf(side).kind === "caller") {
				return readOperand(other, scope)
			}
			// Permission flags stored as numbers: `wards[msg.sender] == 1`.
			const literal = unwrapParens(other)
			if (
				isCallerLookup(side, scope) &&
				((literal.type === "NumberLiteral" && !scope.originOf(literal).isZero) ||
					(literal.type === "BooleanLiteral" && literal.value))
			) {
				return { guarded: true, callerNames: [] }
			}
		}

		return NO_GUARD
	}

	if (!truth) {
		return NO_GUARD
	}

	if (node.type === "Identifier") {
		const initial = scope.locals.get(node.name)?.initial
		return initial && initial.type !== "Identifier" ? readGuard(initial, truth, scope) : NO_GUARD
	}

	if (isCallerLookup(node, scope)) {
		return { guarded: true, callerNames: [] }
	}

	if (node.type === "FunctionCall") {
		const name = getCallName(node) ?? ""
		const args = (node.arguments as ASTNode[]).map((argument) => scope.originOf(argument))
		const aboutCaller = args.length === 0 || args.some((origin) => origin.kind === "caller")

		if (AUTHORITY_WORD_RE.test(name) && aboutCaller) {
			return { guarded: true, callerNames: [] }
		}
	}

	return NO_GUARD
}

function isCallerLookup(expression: ASTNode, scope: Scope): boolean {
	const node = unwrapParens(expression)
	if (node.type !== "IndexAccess") {
		return false
	}

	return Boolean(scope.slotOf(node)?.keys.some((key) => key.kind === "caller"))
}

/** The caller equals this expression: does that limit who may call? */
function readOperand(expression: ASTNode, scope: Scope): GuardResult {
	const node = unwrapParens(expression)
	const origin = scope.originOf(node)

	if (origin.kind === "param" && node.type === "Identifier") {
		return { guarded: false, callerNames: [node.name] }
	}

	// A fixed address written as a constant is a check, a literal such as address(0) is not.
	const isLiteral = containsOnlyLiterals(node)
	const limits = ["state", "constant", "call", "self"].includes(origin.kind)
	return { guarded: limits && !isLiteral, callerNames: [] }
}

function containsOnlyLiterals(node: ASTNode): boolean {
	let identifiers = false
	walkAst(node, ({ node: current }) => {
		if (current.type === "Identifier" && !["payable", "address"].includes(current.name)) {
			identifiers = true
		}
	})
	return !identifiers
}

function newEffects(): Effects {
	return {
		guarded: false,
		writes: [],
		transfers: [],
		calls: [],
		selfdestruct: false,
		callerPays: false,
		unresolvedCalls: [],
	}
}

/** Follows a function, its modifiers and the internal functions it calls. */
export function collectEffects(
	model: ContractModel | undefined,
	contract: ContractMetadata | undefined,
	fn: FunctionMetadata,
	bound?: Origin[],
	stack: readonly FunctionMetadata[] = [],
): Effects {
	const effects = newEffects()

	if (stack.includes(fn) || stack.length >= MAX_DEPTH) {
		return effects
	}

	const scope = Scope.forFunction(model, contract, fn, bound)
	const walker = new EffectWalker(scope, effects, [...stack, fn])

	for (const invocation of fn.modifiers) {
		walker.applyModifier(invocation.name, invocation.args)
	}

	if (fn.node.body) {
		walker.statement(fn.node.body)
	}

	return effects
}

class EffectWalker {
	constructor(
		private readonly scope: Scope,
		private readonly effects: Effects,
		private readonly stack: readonly FunctionMetadata[],
	) {}

	applyModifier(name: string, args: ASTNode[]): void {
		if (ALWAYS_GUARD_MODIFIER_RE.test(name)) {
			this.effects.guarded = true
			return
		}

		const { model } = this.scope
		const target = model && resolveModifier(model, name)

		if (target) {
			const origins = args.map((argument) => this.scope.originOf(argument))
			const inner = collectEffects(model, target.contract, target.fn, origins, this.stack)
			this.merge(inner, inner.guarded)
			return
		}

		// The code of the modifier is not available, so its name is all there is.
		const isBaseConstructor = /^[A-Z]/.test(name)
		if (!isBaseConstructor && MODIFIER_NAME_RE.test(name) && !/paus/i.test(name)) {
			this.effects.guarded = true
		}
	}

	private merge(inner: Effects, guards: boolean): void {
		// A guarded inner function protects its own effects and, when it always runs, the rest.
		if (guards) {
			this.effects.guarded = true
		}
		if (inner.guarded) {
			return
		}
		this.effects.writes.push(...inner.writes)
		this.effects.transfers.push(...inner.transfers)
		this.effects.calls.push(...inner.calls)
		this.effects.unresolvedCalls.push(...inner.unresolvedCalls)
		this.effects.selfdestruct ||= inner.selfdestruct
		this.effects.callerPays ||= inner.callerPays
	}

	/** `certain` is false for code that may not run, such as a branch or a loop body. */
	statement(node: ASTNode, certain = true): void {
		switch (node.type) {
			case "Block":
				for (const child of node.statements) {
					this.statement(child as ASTNode, certain)
				}
				return
			case "UncheckedStatement":
				this.statement(node.block, certain)
				return
			case "IfStatement":
				this.branch(node, certain)
				return
			case "ForStatement":
				if (node.initExpression) {
					this.statement(node.initExpression as ASTNode, false)
				}
				this.expression(node.conditionExpression, false)
				this.expression(node.loopExpression, false)
				this.statement(node.body as ASTNode, false)
				return
			case "WhileStatement":
			case "DoWhileStatement":
				this.expression(node.condition, false)
				this.statement(node.body as ASTNode, false)
				return
			case "TryStatement":
				this.expression(node.expression, certain)
				this.statement(node.body, false)
				for (const clause of node.catchClauses) {
					this.statement(clause.body, false)
				}
				return
			case "VariableDeclarationStatement":
				this.expression(node.initialValue, certain)
				this.scope.declare(node)
				return
			case "ExpressionStatement":
				this.expression(node.expression, certain, true)
				return
			case "ReturnStatement":
				this.expression(node.expression, certain, true)
				return
			default:
				this.expression(node, certain)
		}
	}

	private branch(node: ASTNode & { type: "IfStatement" }, certain: boolean): void {
		const condition = node.condition as ASTNode
		const whenTrue = readGuard(condition, true, this.scope)
		const whenFalse = readGuard(condition, false, this.scope)
		this.expression(condition, certain)

		const trueBody = node.trueBody as ASTNode
		const falseBody = node.falseBody as ASTNode | null

		if (certain && alwaysStops(trueBody)) {
			this.apply(whenFalse)
		} else if (certain && falseBody && alwaysStops(falseBody)) {
			this.apply(whenTrue)
		}

		// `if (auth != address(0)) check(auth)` always runs when auth is the caller.
		const runsForCaller = certain && comparesCallerToZero(condition, this.scope)

		if (!whenTrue.guarded) {
			this.statement(trueBody, runsForCaller)
		}
		if (falseBody && !whenFalse.guarded) {
			this.statement(falseBody, false)
		}
	}

	private apply(result: GuardResult): void {
		if (result.guarded) {
			this.effects.guarded = true
		}
		for (const name of result.callerNames) {
			this.scope.bindToCaller(name)
		}
	}

	private expression(root: unknown, certain: boolean, isStatement = false): void {
		walkAst(root, ({ node, parent }) => {
			this.recordWrites(node)

			if (node.type === "AssemblyCall" && ["selfdestruct", "suicide"].includes(node.functionName)) {
				this.effects.selfdestruct = true
			}

			if (
				node.type === "MemberAccess" &&
				node.memberName === "value" &&
				node.expression.type === "Identifier" &&
				node.expression.name === "msg"
			) {
				this.effects.callerPays = true
			}

			if (node.type === "FunctionCall") {
				const isWholeStatement = isStatement && (node === root || parent === null)
				this.call(node, certain, isWholeStatement)
			}
		})
	}

	private recordWrites(node: ASTNode): void {
		const targets = getWriteTargets(node)

		for (const target of targets) {
			if (target.type === "Identifier" && this.scope.locals.has(target.name)) {
				const local = this.scope.locals.get(target.name)
				if (!local?.slot) {
					const value =
						node.type === "BinaryOperation" && node.operator === "=" && targets.length === 1
							? this.scope.originOf(node.right as ASTNode)
							: UNKNOWN
					this.scope.locals.set(target.name, { origin: value })
					continue
				}
			}

			const slot = this.scope.slotOf(target)
			if (!slot) {
				continue
			}

			const operator =
				node.type === "BinaryOperation" || node.type === "UnaryOperation" ? node.operator : "push"
			const value =
				node.type === "BinaryOperation" && node.operator === "=" && targets.length === 1
					? this.scope.originOf(node.right as ASTNode)
					: undefined
			this.effects.writes.push({ variable: slot.variable, keys: slot.keys, operator, value })

			const callerKeyed = slot.keys.some((key) => key.kind === "caller")
			const keepsTrue =
				node.type === "BinaryOperation" &&
				unwrapParens(node.right as ASTNode).type === "BooleanLiteral"
			if (callerKeyed && !keepsTrue && ["-=", "--", "delete", "="].includes(operator)) {
				this.effects.callerPays = true
			}
		}
	}

	private call(node: FunctionCall, certain: boolean, isWholeStatement: boolean): void {
		const name = getCallName(node) ?? ""
		const args = node.arguments as ASTNode[]
		const origins = args.map((argument) => this.scope.originOf(argument))
		const callee = unwrapCallee(node.expression as ASTNode)

		if (callee.type === "Identifier" && ["require", "assert"].includes(name)) {
			if (certain && args[0]) {
				this.apply(readGuard(args[0], true, this.scope))
			}
			return
		}

		if (callee.type === "Identifier" && ["selfdestruct", "suicide"].includes(name)) {
			this.effects.selfdestruct = true
			return
		}

		if (PROOF_CALL_RE.test(name)) {
			this.effects.guarded = true
			return
		}

		if (this.lowLevelCall(node, origins) || this.valueTransfer(node, name, origins)) {
			return
		}

		const { model, contract } = this.scope
		const target = model && contract && resolveInternalCall(model, callee, args.length, contract)

		if (target?.fn.node.body) {
			const inner = collectEffects(model, target.contract, target.fn, origins, this.stack)
			this.merge(inner, certain && inner.guarded)
			return
		}

		if (certain && isWholeStatement && GUARD_HELPER_RE.test(name) && AUTHORITY_WORD_RE.test(name)) {
			this.effects.guarded = true
			return
		}

		if (callee.type === "Identifier" && !/^[A-Z]/.test(name)) {
			this.effects.unresolvedCalls.push({ name, args: origins })
		}
	}

	private lowLevelCall(node: FunctionCall, origins: Origin[]): boolean {
		const call = getLowLevelCall(node)
		if (!call) {
			return false
		}

		const target = this.scope.originOf(call.target)

		if (call.kind === "send") {
			this.effects.transfers.push({ recipient: target, source: { kind: "self" } })
		} else if (call.kind !== "staticcall") {
			this.effects.calls.push({
				kind: call.kind,
				target,
				hasParamArgument: origins.some((origin) => origin.kind === "param"),
			})
		}

		return true
	}

	/** Ether and token transfers, with the receiving and paying address of each. */
	private valueTransfer(node: FunctionCall, name: string, origins: Origin[]): boolean {
		const callee = unwrapCallee(node.expression as ASTNode)
		const isMember = callee.type === "MemberAccess"
		const receiver = isMember ? (callee.expression as ASTNode) : undefined

		if (name === "transfer" && receiver && origins.length === 1) {
			this.effects.transfers.push({
				recipient: this.scope.originOf(receiver),
				source: { kind: "self" },
			})
			return true
		}

		// Inside the contract, `transfer(..)` without a receiver is its own function.
		if (!receiver) {
			return false
		}

		const viaLibrary =
			receiver.type === "Identifier" &&
			/^[A-Z]/.test(receiver.name) &&
			/(safe|transfer|erc20|token)/i.test(receiver.name) &&
			!this.scope.locals.has(receiver.name) &&
			!this.scope.model?.stateVariables.has(receiver.name)
		const moved = viaLibrary ? origins.slice(1) : origins
		const isSuper = receiver.type === "Identifier" && receiver.name === "super"

		if (isSuper) {
			return false
		}

		if (["transfer", "safeTransfer"].includes(name) && moved.length >= 2) {
			this.effects.transfers.push({ recipient: moved[0], source: { kind: "self" } })
			return true
		}

		if (["transferFrom", "safeTransferFrom"].includes(name) && moved.length >= 3) {
			this.effects.transfers.push({ recipient: moved[1], source: moved[0] })
			if (moved[0].kind === "caller") {
				this.effects.callerPays = true
			}
			return true
		}

		return false
	}
}

function alwaysStops(node: ASTNode): boolean {
	switch (node.type) {
		case "Block":
			return node.statements.some((statement) => alwaysStops(statement as ASTNode))
		case "RevertStatement":
		case "ThrowStatement":
		case "ReturnStatement":
			return true
		case "ExpressionStatement":
			return (
				node.expression !== null &&
				["revert"].includes(getCallName(node.expression as ASTNode) ?? "")
			)
		case "IfStatement":
			return Boolean(
				node.falseBody &&
					alwaysStops(node.trueBody as ASTNode) &&
					alwaysStops(node.falseBody as ASTNode),
			)
		default:
			return false
	}
}

function comparesCallerToZero(condition: ASTNode, scope: Scope): boolean {
	const node = unwrapParens(condition)
	if (node.type !== "BinaryOperation" || node.operator !== "!=") {
		return false
	}

	const left = scope.originOf(node.left as ASTNode)
	const right = scope.originOf(node.right as ASTNode)
	return (
		(left.kind === "caller" && Boolean(right.isZero)) ||
		(right.kind === "caller" && Boolean(left.isZero))
	)
}
