import { type ASTNode, type FunctionCall, unwrapParens, walkAst } from "./ast"
import { type ContractModel, resolveModifier } from "./contract-model"
import { NO_PROOF, type Proof, both, comparesCallerToZero, either, readGuard } from "./guards"
import { type Binding, type Origin, Scope, isAccount } from "./scope"
import {
	getCallName,
	getLowLevelCall,
	getSentValue,
	getWriteTargets,
	isMsgValue,
	isZeroNumber,
	unwrapCallee,
} from "./syntax"
import type { ContractMetadata, FunctionMetadata } from "./types"

export interface WriteEffect {
	variable: string
	keys: Origin[]
	operator: string
	value?: Origin
	/** True for `x = x - 1`, `delete x` and similar. */
	isDecrease: boolean
}

export interface TransferEffect {
	recipient: Origin
	source: Origin
	amount?: Origin
}

export interface CallEffect {
	kind: "call" | "delegatecall"
	target: Origin
	hasParamArgument: boolean
}

export interface Effects {
	guarded: boolean
	/** The code was too deep to follow to its end. */
	isTruncated: boolean
	/** A check was found in code that may not run, such as a loop. */
	possiblyGuarded: boolean
	writes: WriteEffect[]
	transfers: TransferEffect[]
	calls: CallEffect[]
	selfdestruct: boolean
	/** The caller's own balance, allowance, tokens or ether pays for the action. */
	callerPays: boolean
	/** Something stored for the caller is used, or the caller is passed on. */
	knowsCaller: boolean
	/** The caller is passed to code that was not followed. */
	passesCaller: boolean
	/** Internal calls whose code was not found, with the origins of their arguments. */
	unresolvedCalls: Array<{ name: string; args: Origin[] }>
	/** What happens on paths that return before a later check. */
	earlyExits: Effects[]
}

const MAX_DEPTH = 16
const ALWAYS_GUARD_MODIFIER_RE = /^(initializer|reinitializer|onlyInitializing)$/
const MODIFIER_NAME_RE =
	/(only|owner|admin|role|auth|govern|guardian|operator|manager|minter|keeper|restricted)/i
const GUARD_HELPER_RE = /^_*(check|only|require|authorize|enforce|validate|verify)/i
const GUARD_HELPER_WORD_RE =
	/(owner|role|auth|admin|access|only|cancall|approved|permission)(?!less)/i
const PAYING_CALL_RE = /^_*(burn|burnFrom|safeBurn|spendAllowance|collect|pull)$/
const LIBRARY_RECEIVER_RE = /(safe|transfer|erc20|token|address)/i
const LIST_WRITE_RE = /^(add|remove|set|push|grant|revoke)$/

type Stop = "revert" | "return" | undefined

function newEffects(): Effects {
	return {
		guarded: false,
		isTruncated: false,
		possiblyGuarded: false,
		writes: [],
		transfers: [],
		calls: [],
		selfdestruct: false,
		callerPays: false,
		knowsCaller: false,
		passesCaller: false,
		unresolvedCalls: [],
		earlyExits: [],
	}
}

/** Adds what another piece of code does. Its early exits become ordinary paths here. */
function append(target: Effects, source: Effects): void {
	target.writes.push(...source.writes)
	target.transfers.push(...source.transfers)
	target.calls.push(...source.calls)
	target.unresolvedCalls.push(...source.unresolvedCalls)
	target.isTruncated ||= source.isTruncated
	target.possiblyGuarded ||= source.possiblyGuarded
	target.selfdestruct ||= source.selfdestruct
	target.callerPays ||= source.callerPays
	target.knowsCaller ||= source.knowsCaller
	target.passesCaller ||= source.passesCaller
}

/** Follows a function, its modifiers and the internal functions it calls. */
export function collectEffects(
	model: ContractModel | undefined,
	contract: ContractMetadata | undefined,
	fn: FunctionMetadata,
	bound?: Binding[],
	from?: Scope,
	stack: readonly FunctionMetadata[] = [],
): Effects {
	const effects = newEffects()
	const scope = Scope.forFunction(model, contract, fn, bound, from)
	scope.budget.left -= 1

	if (scope.budget.left < 0 || stack.length >= MAX_DEPTH) {
		effects.isTruncated = true
		return effects
	}
	if (stack.includes(fn)) {
		return effects
	}

	const walker = new EffectWalker(scope, effects, [...stack, fn], fn)

	for (const invocation of fn.modifiers) {
		walker.applyModifier(invocation.name, invocation.args)
	}

	if (fn.node.body) {
		walker.statement(fn.node.body)
	}

	return effects
}

class EffectWalker {
	/** What a branch proves when it runs. Undefined for code that always runs. */
	private collected: Proof | undefined
	/** Set after `if (msg.sender != owner) return;` */
	private restGuarded = false

	constructor(
		private readonly scope: Scope,
		private readonly effects: Effects,
		private readonly stack: readonly FunctionMetadata[],
		private readonly fn: FunctionMetadata,
	) {}

	applyModifier(name: string, args: ASTNode[]): void {
		if (ALWAYS_GUARD_MODIFIER_RE.test(name)) {
			this.effects.guarded = true
			return
		}

		const { model } = this.scope
		const target = model && resolveModifier(model, name)

		if (target) {
			const bindings = args.map((argument) => ({
				origin: this.scope.originOf(argument),
				slot: this.scope.slotOf(argument),
			}))
			const inner = collectEffects(
				model,
				target.contract,
				target.fn,
				bindings,
				this.scope,
				this.stack,
			)
			this.merge(inner, true)
			return
		}

		// The code of the modifier is not available, so its name is all there is.
		const isBaseConstructor = /^[A-Z]/.test(name)
		if (!isBaseConstructor && MODIFIER_NAME_RE.test(name) && !/paus/i.test(name)) {
			this.effects.guarded = true
		}
	}

	/** A guarded inner function protects its own effects and, when it always runs, the rest. */
	private merge(inner: Effects, certain: boolean): void {
		if (!inner.guarded) {
			append(this.effects, inner)
		} else if (certain) {
			this.apply({ guarded: true, callerNames: [] })
		}

		for (const exit of inner.earlyExits) {
			append(this.effects, exit)
		}
	}

	private apply(proof: Proof): void {
		if (this.collected) {
			this.collected = both(this.collected, proof)
			for (const name of proof.callerNames) {
				this.scope.assumeCaller(name)
			}
			return
		}

		this.effects.guarded ||= proof.guarded
		for (const name of proof.callerNames) {
			this.scope.bindToCaller(name)
		}
	}

	statement(node: ASTNode): void {
		if (this.restGuarded) {
			return
		}

		switch (node.type) {
			case "Block":
				for (const child of node.statements) {
					this.statement(child as ASTNode)
				}
				return
			case "UncheckedStatement":
				this.statement(node.block)
				return
			case "IfStatement":
				this.branch(node)
				return
			case "ForStatement":
				if (node.initExpression) {
					this.statement(node.initExpression as ASTNode)
				}
				this.maybe([node.conditionExpression, node.body, node.loopExpression])
				return
			case "WhileStatement":
			case "DoWhileStatement":
				this.maybe([node.condition, node.body])
				return
			case "TryStatement":
				this.expression(node.expression)
				this.maybe([node.body])
				for (const clause of node.catchClauses) {
					this.maybe([clause.body])
				}
				return
			case "VariableDeclarationStatement":
				this.expression(node.initialValue, "declared")
				this.scope.declare(node)
				return
			case "ExpressionStatement":
				this.expression(node.expression, "discarded")
				return
			case "ReturnStatement":
				this.expression(node.expression)
				return
			case "InlineAssemblyStatement":
				this.assembly(node)
				return
			case "EmitStatement":
			case "RevertStatement":
				return
			default:
				this.expression(node)
		}
	}

	/** A walker for code that may not run. */
	private fork(scope: Scope, effects: Effects): EffectWalker {
		const walker = new EffectWalker(scope, effects, this.stack, this.fn)
		walker.collected = NO_PROOF
		return walker
	}

	/** Loop bodies and try blocks: they may run, and prove nothing for the code after them. */
	private maybe(parts: unknown[]): void {
		const scope = this.scope.branch([])
		const entry = new Map(scope.locals)
		const walker = this.fork(scope, this.effects)

		for (const part of parts) {
			if (part) {
				walker.statement(part as ASTNode)
			}
		}

		this.effects.possiblyGuarded ||= Boolean(walker.collected?.guarded)
		this.scope.join(scope, entry)
	}

	private branch(node: ASTNode & { type: "IfStatement" }): void {
		const condition = node.condition as ASTNode
		const trueBody = node.trueBody as ASTNode
		const falseBody = node.falseBody as ASTNode | null
		const whenTrue = readGuard(condition, true, this.scope)
		const whenFalse = readGuard(condition, false, this.scope)
		const stops = [findStop(trueBody, this.scope), falseBody && findStop(falseBody, this.scope)]
		this.expression(condition, stops.includes("revert") ? undefined : "tested")

		// `modifier m() { if (msg.sender == owner) _; }`
		if (this.fn.kind === "modifier") {
			// Every `_` has to be on the checked side.
			const total = countPlaceholders(this.fn.node.body)
			if (countPlaceholders(trueBody) === total) {
				this.apply(whenTrue)
			} else if (countPlaceholders(falseBody) === total) {
				this.apply(whenFalse)
			}
		}

		// `if (auth != address(0)) check(auth)` always runs when auth is the caller.
		if (comparesCallerToZero(condition, this.scope)) {
			this.statement(trueBody)
			return
		}

		const first = this.path(trueBody, whenTrue, condition)
		const second = falseBody
			? this.path(falseBody, whenFalse)
			: { proof: whenFalse, stop: undefined }

		if (first.stop && second.stop) {
			return
		}

		const after = first.stop
			? second.proof
			: second.stop
				? first.proof
				: either(first.proof, second.proof)

		// `if (msg.sender != owner) return;` ends the function but undoes nothing before it.
		const leaves = first.stop === "return" || second.stop === "return"
		if (leaves && this.fn.kind !== "modifier") {
			for (const name of after.callerNames) {
				this.scope.assumeCaller(name)
			}
			this.restGuarded ||= after.guarded
		} else {
			this.apply(after)
		}
	}

	/** Runs one side of an `if`. */
	private path(body: ASTNode, known: Proof, condition?: ASTNode): { proof: Proof; stop: Stop } {
		const scope = this.scope.branch(known.callerNames)
		const entry = new Map(scope.locals)
		const effects = newEffects()
		const walker = this.fork(scope, effects)
		const stop = findStop(body, this.scope)
		walker.statement(body)
		const proof = both(known, walker.collected ?? NO_PROOF)

		if (stop !== "revert" && !proof.guarded) {
			effects.callerPays ||= this.effects.callerPays
			effects.knowsCaller ||= this.effects.knowsCaller

			if (stop === "return" && !this.collected && this.fn.kind !== "modifier") {
				if (!this.effects.guarded) {
					this.effects.earlyExits.push(effects)
				}
			} else {
				append(this.effects, effects)
			}
		}

		if (!stop) {
			this.scope.join(scope, entry, condition)
		}

		return { proof, stop }
	}

	private expression(root: unknown, use?: "discarded" | "declared" | "tested"): void {
		walkAst(root, ({ node, parent, ancestors }) => {
			if (ancestors.some((item) => item.type === "EmitStatement")) {
				return
			}

			this.recordWrites(node)

			// `require(msg.value == 0)` means that nothing is paid.
			const isZeroCheck =
				parent?.type === "BinaryOperation" &&
				["==", "<="].includes(parent.operator) &&
				(isZeroNumber(parent.left as ASTNode) || isZeroNumber(parent.right as ASTNode))
			const isOnlyCopied = use === "declared" && parent === null
			if (this.isPaidValue(node) && !isZeroCheck && !isOnlyCopied && use !== "tested") {
				this.effects.callerPays = true
			}

			if (node.type === "IndexAccess") {
				this.effects.knowsCaller ||= Boolean(this.scope.slotOf(node)?.keys.some(isAccount))
			}

			if (node.type === "FunctionCall") {
				this.call(node, !isOptional(node, ancestors), use === "discarded" && parent === null)
			}
		})
	}

	private isPaidValue(node: ASTNode): boolean {
		if (node.type === "Identifier") {
			const initial = this.scope.locals.get(node.name)?.initial
			return initial !== undefined && isMsgValue(initial)
		}
		return isMsgValue(node)
	}

	private assembly(node: ASTNode): void {
		let readsCaller = false
		let reverts = false

		walkAst(node, ({ node: current }) => {
			// Such as `if iszero(eq(caller(), sload(slot))) { revert(0, 0) }`.
			if (current.type === "AssemblyIf") {
				const tested = callNames(current.condition)
				reverts ||=
					(tested.has("caller") || tested.has("sload")) && callNames(current.body).has("revert")
			}

			if (current.type !== "AssemblyCall") {
				return
			}

			const { functionName } = current
			readsCaller ||= functionName === "caller"
			this.effects.selfdestruct ||= ["selfdestruct", "suicide"].includes(functionName)

			const value = current.arguments[1] as ASTNode | undefined
			if (functionName === "sstore" && value?.type === "AssemblyCall") {
				const local = this.scope.locals.get(value.functionName)
				this.effects.writes.push({
					variable: "",
					keys: [],
					operator: "=",
					value: local?.origin,
					isDecrease: false,
				})
			}
		})

		if (readsCaller && reverts) {
			this.apply({ guarded: true, callerNames: [] })
		}
	}

	private recordWrites(node: ASTNode): void {
		const targets = getWriteTargets(node)
		if (targets.length === 0) {
			return
		}

		const operator =
			node.type === "BinaryOperation" || node.type === "UnaryOperation" ? node.operator : "push"
		const right = node.type === "BinaryOperation" ? (node.right as ASTNode) : undefined
		const values = this.scope.spread(right, targets.length)
		const pushed =
			node.type === "FunctionCall" && node.arguments.length === 1
				? this.scope.originOf(node.arguments[0] as ASTNode)
				: undefined

		targets.forEach((target, index) => {
			const value = values[index]

			if (target.type === "Identifier") {
				const local = this.scope.locals.get(target.name)
				if (local && !local.slot) {
					if (operator === "=") {
						this.scope.assign(target.name, value.origin, value.node)
					} else if (local.origin.kind !== "param") {
						this.scope.assign(target.name, { kind: "unknown" })
					}
					return
				}
			}

			const slot = this.scope.slotOf(target)
			if (!slot) {
				return
			}

			const isDecrease =
				["-=", "--", "delete"].includes(operator) ||
				(operator === "=" && Boolean(value.origin.isZero || value.origin.isDifference))
			this.effects.writes.push({
				variable: slot.variable,
				keys: slot.keys,
				operator,
				value: right ? value.origin : pushed,
				isDecrease,
			})

			if (slot.keys.some(isAccount)) {
				this.effects.knowsCaller = true
				this.effects.callerPays ||= isDecrease
			}
		})
	}

	private call(node: FunctionCall, certain: boolean, isDiscarded: boolean): void {
		const name = getCallName(node) ?? ""
		const args = node.arguments as ASTNode[]
		const callee = unwrapCallee(node.expression as ASTNode)

		if (callee.type === "Identifier" && ["require", "assert"].includes(name)) {
			if (args[0] && certain) {
				this.apply(readGuard(args[0], true, this.scope))
			}
			return
		}

		if (callee.type === "Identifier" && ["selfdestruct", "suicide"].includes(name)) {
			this.effects.selfdestruct = true
			return
		}

		const origins = args.map((argument) => this.scope.originOf(argument))

		if (this.lowLevelCall(node, origins) || this.valueTransfer(node, name, origins)) {
			return
		}

		const isConversion =
			callee.type === "ElementaryTypeName" ||
			(callee.type === "Identifier" && /^(payable$|address$|[A-Z])/.test(name))
		const isPlain = isConversion || /^(keccak256|sha256|encode)/.test(name)
		const hasAccount = !isPlain && origins.some(isAccount)
		const resolved = this.scope.resolve(node)
		if (resolved?.target.fn.node.body) {
			this.follow(resolved.target, resolved.bindings, certain)
			return
		}

		this.effects.passesCaller ||= hasAccount

		// `receipt.burn(msg.sender, shares)`
		if (PAYING_CALL_RE.test(name) && origins[0]?.kind === "caller") {
			this.effects.callerPays = true
		}

		const owner = args[0] && unwrapParens(args[0])
		if (
			/^_*spendAllowance$/.test(name) &&
			origins[1]?.kind === "caller" &&
			owner?.type === "Identifier" &&
			certain
		) {
			this.apply({ guarded: false, callerNames: [owner.name] })
		}

		// A helper whose result is dropped can only be there to revert.
		if (certain && isDiscarded && GUARD_HELPER_RE.test(name) && GUARD_HELPER_WORD_RE.test(name)) {
			this.apply({ guarded: true, callerNames: [] })
			return
		}

		// `admins.add(account)` on a stored set.
		const slot =
			callee.type === "MemberAccess" && LIST_WRITE_RE.test(name) && args.length > 0
				? this.scope.slotOf(callee.expression as ASTNode)
				: undefined
		if (slot) {
			this.effects.writes.push({
				...slot,
				operator: "push",
				value: origins.find((origin) => origin.kind === "param") ?? origins[0],
				isDecrease: false,
			})
		}

		if (callee.type === "Identifier" && !/^[A-Z]/.test(name)) {
			this.effects.unresolvedCalls.push({ name, args: origins })
		}
	}

	private follow(
		target: { fn: FunctionMetadata; contract: ContractMetadata; model: ContractModel },
		bindings: Binding[],
		certain: boolean,
	): void {
		// What a call in a branch proves must not reach the code around it.
		const isolated = !certain || Boolean(this.collected)
		const given = isolated
			? bindings.map(({ origin, slot }) => ({ origin: { ...origin }, slot }))
			: bindings
		const inner = collectEffects(
			target.model,
			target.contract,
			target.fn,
			given,
			this.scope,
			this.stack,
		)

		if (isolated && certain) {
			bindings.forEach(({ origin }, index) => {
				const path = [...this.scope.locals].find(([, local]) => local.origin === origin)?.[0]
				if (path && origin.kind === "param" && given[index].origin.kind === "caller") {
					this.apply({ guarded: false, callerNames: [path] })
				}
			})
		}

		this.merge(inner, certain)
	}

	private lowLevelCall(node: FunctionCall, origins: Origin[]): boolean {
		const call = getLowLevelCall(node)
		if (!call) {
			return false
		}

		const target = this.scope.originOf(call.target)
		const source: Origin = { kind: "self" }

		if (call.kind === "send") {
			this.effects.transfers.push({ recipient: target, source, amount: origins[0] })
		} else if (call.kind !== "staticcall") {
			const value = getSentValue(node)
			if (target.kind === "caller" && value) {
				const amount = this.scope.originOf(value)
				this.effects.transfers.push({ recipient: target, source, amount })
			}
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
		const receiver =
			callee.type === "MemberAccess" ? unwrapParens(callee.expression as ASTNode) : undefined
		const pay = (recipient: Origin, amount?: Origin, source: Origin = { kind: "self" }): true => {
			this.effects.transfers.push({ recipient, source, amount })
			return true
		}

		if (["safeTransferETH", "sendValue"].includes(name) && origins.length === 2) {
			return pay(origins[0], origins[1])
		}

		// Inside the contract, `transfer(..)` without a receiver is its own function.
		if (!receiver || (receiver.type === "Identifier" && receiver.name === "super")) {
			return false
		}

		if (["transfer", "sendValue"].includes(name) && origins.length === 1) {
			return pay(this.scope.originOf(receiver), origins[0])
		}

		const viaLibrary =
			receiver.type === "Identifier" &&
			/^[A-Z]/.test(receiver.name) &&
			LIBRARY_RECEIVER_RE.test(receiver.name) &&
			!this.scope.locals.has(receiver.name) &&
			!this.scope.model?.stateVariables.has(receiver.name)
		const moved = viaLibrary ? origins.slice(1) : origins

		if (["transfer", "safeTransfer", "mint", "safeMint"].includes(name) && moved.length >= 2) {
			return pay(moved[0], moved[1])
		}

		if (["approve", "safeApprove", "forceApprove"].includes(name) && moved.length === 2) {
			return pay(moved[0], moved[1])
		}

		if (["transferFrom", "safeTransferFrom"].includes(name) && moved.length >= 3) {
			this.effects.callerPays ||= moved[0].kind === "caller"
			return pay(moved[1], moved[2], moved[0])
		}

		return false
	}
}

/** True when the call may be skipped: `a && f()`, `a ? f() : g()`. */
function isOptional(node: ASTNode, ancestors: readonly ASTNode[]): boolean {
	let child = node

	for (const ancestor of [...ancestors].reverse()) {
		if (
			(ancestor.type === "BinaryOperation" &&
				["&&", "||"].includes(ancestor.operator) &&
				ancestor.right === child) ||
			(ancestor.type === "Conditional" && ancestor.condition !== child)
		) {
			return true
		}
		child = ancestor
	}

	return false
}

function callNames(root: unknown): Set<string> {
	const names = new Set<string>()
	walkAst(root, ({ node }) => {
		if (node.type === "AssemblyCall") {
			names.add(node.functionName)
		}
	})
	return names
}

function countPlaceholders(body: unknown): number {
	let count = 0
	walkAst(body, ({ node }) => {
		count += node.type === "Identifier" && node.name === "_" ? 1 : 0
	})
	return count
}

/** How a statement always ends the function, if it does. */
export function findStop(node: ASTNode, scope: Scope, depth = 0): Stop {
	switch (node.type) {
		case "Block":
			for (const statement of node.statements) {
				const stop = findStop(statement as ASTNode, scope, depth)
				if (stop) {
					return stop
				}
			}
			return undefined
		case "UncheckedStatement":
			return findStop(node.block, scope, depth)
		case "RevertStatement":
		case "ThrowStatement":
			return "revert"
		case "ReturnStatement":
			return "return"
		case "ExpressionStatement": {
			const call = node.expression as ASTNode | null
			const reverts = call?.type === "FunctionCall" && alwaysReverts(call, scope, depth)
			return reverts ? "revert" : undefined
		}
		case "IfStatement": {
			const { trueBody, falseBody } = node
			const first = findStop(trueBody as ASTNode, scope, depth)
			const second = falseBody ? findStop(falseBody as ASTNode, scope, depth) : undefined
			return first && second ? (first === second ? first : "return") : undefined
		}
		case "InlineAssemblyStatement":
			for (const operation of node.body.operations as ASTNode[]) {
				if (operation.type === "AssemblyCall") {
					if (["revert", "invalid"].includes(operation.functionName)) {
						return "revert"
					}
					if (["return", "stop"].includes(operation.functionName)) {
						return "return"
					}
				}
			}
			return undefined
		default:
			return undefined
	}
}

function alwaysReverts(node: FunctionCall, scope: Scope, depth: number): boolean {
	const name = getCallName(node) ?? ""
	const first = node.arguments[0] as ASTNode | undefined

	if (name === "revert") {
		return true
	}
	if (["require", "assert"].includes(name)) {
		return first?.type === "BooleanLiteral" && !first.value
	}

	const body = depth < 3 ? scope.resolve(node)?.target.fn.node.body : undefined
	return body ? findStop(body, scope, depth + 1) === "revert" : /^_*revert/i.test(name)
}
