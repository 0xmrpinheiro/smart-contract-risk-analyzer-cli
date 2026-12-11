import { type ASTNode, type FunctionCall, isAstNode, unwrapParens, walkAst } from "./ast"
import { type ContractModel, resolveModifier } from "./contract-model"
import {
	NO_PROOF,
	type Proof,
	both,
	comparesCallerToZero,
	either,
	nameOfSlot,
	needsNoPayment,
	readGuard,
	requiresRepayment,
} from "./guards"
import { type Binding, type Origin, Scope, idsOf, isAccount } from "./scope"
import {
	ASSIGNMENT_OPERATORS,
	getCallName,
	getLowLevelCall,
	getSentValue,
	getWriteTargets,
	isMsgValue,
	isZeroNumber,
	pathOf,
	unwrapCallee,
} from "./syntax"
import type { ContractMetadata, FunctionMetadata } from "./types"

export interface WriteEffect {
	/** The caller pays in the branch that does this. */
	isPaid?: boolean
	/** A check found that nothing was stored there yet. */
	isNew?: boolean
	variable: string
	member?: string
	keys: Origin[]
	operator: string
	value?: Origin
	/** True for `x = x - 1`, `delete x` and similar. */
	isDecrease: boolean
}

export interface TransferEffect {
	/** The caller pays in the branch that does this. */
	isPaid?: boolean
	/** Made only when a draw of block values comes out right, as a prize is. */
	isWon?: boolean
	recipient: Origin
	source: Origin
	amount?: Origin
}

export interface CallEffect {
	/** The caller pays in the branch that does this. */
	isPaid?: boolean
	kind: "call" | "delegatecall"
	target: Origin
	hasParamArgument: boolean
	/** The caller chooses which function is called. */
	hasRawData: boolean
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
	/** What the caller pays: amounts it gives up, or what its ether is compared with. */
	paidWith: Origin[]
	/** A check makes the funds come back, as in a flash loan or a swap: that pays for everything. */
	isRepaid: boolean
	/** Something stored for the caller is used, or the caller is passed on. */
	knowsCaller: boolean
	/** The caller is passed to code that was not followed. */
	passesCaller: boolean
	/** Internal calls whose code was not found, with the origins of their arguments. */
	unresolvedCalls: Array<{ name: string; args: Origin[] }>
	/** Ids of values that a stored list or a signature allows. */
	approved: string[]
	/** Stored variables that the checks of code that always runs keep empty, as `require(!initialized)` does. */
	empty: string[]
	/** What happens on paths that return before a later check. */
	earlyExits: Effects[]
}

const MAX_DEPTH = 16
const ALWAYS_GUARD_MODIFIER_RE = /^(initializer|reinitializer|onlyInitializing)$/
const MODIFIER_NAME_RE =
	/(only|owner|admin|role|auth|govern|guardian|operator|manager|minter|keeper|restricted)/i
const GUARD_HELPER_RE = /^_*(check|only|require|auth|enforce|ensure|assert|validate|verify)/i
const NO_ACCESS_MODIFIER_RE =
	/paus|^only(proxy|delegat|once|eoa|when|while|if|after|before|during|not|positive|valid|open|active|human|init)/i
const GUARD_HELPER_WORD_RE =
	/(owner|role|auth|admin|access|only|cancall|approved|permission|govern|manager|keeper|guardian|operator|minter|caller)(?!less)/i
const AMOUNT_RE =
	/bal|allow|deposit|stake|share|credit|debt|reward|claim|amount|pending|owed|due|refund|bid|contribut|payment|withdraw|position|fund/i
const PAYING_CALL_RE = /^_*(burn|burnFrom|safeBurn|spendAllowance|collect|pull)$/
const ETHER_CALL_RE = /^(sendValue|(force|trySafe|safe)?(Safe)?Transfer(All)?ETH)$/
const LIBRARY_RECEIVER_RE = /(safe|transfer|erc20|token|address)/i
const SELECTORS = new Map([
	["0x23b872dd", "transferFrom"],
	["0xa9059cbb", "transfer"],
	["0x095ea7b3", "approve"],
])
const CHECK_CALL_RE = /^_*(require|assert|ensure|enforce|check|validate)(?![a-z])|^that$/
const DEBT_RE = /debt|borrow|loan|owed/i
const LIST_WRITE_RE = /^(add|remove|set|push|grant|revoke)$/

type Stop = "revert" | "return" | undefined

const LOOPS = new Set(["ForStatement", "WhileStatement", "DoWhileStatement"])

const COMPARISONS = new Set(["<", "<=", ">", ">=", "==", "!="])

/**
 * Whether code can leave a loop body or try block before its end without reverting:
 * `return` anywhere, `break` or `continue` outside a nested loop, or assembly
 * `return` or `stop`.
 */
function canLeaveEarly(parts: unknown[]): boolean {
	let found = false
	walkAst(parts, ({ node, ancestors }) => {
		if (node.type === "ReturnStatement") {
			found = true
		} else if (node.type === "BreakStatement" || node.type === "ContinueStatement") {
			found ||= !ancestors.some((ancestor) => LOOPS.has(ancestor.type))
		} else if (node.type === "AssemblyCall") {
			found ||= node.functionName === "return" || node.functionName === "stop"
		}
	})
	return found
}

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
		paidWith: [],
		isRepaid: false,
		knowsCaller: false,
		passesCaller: false,
		unresolvedCalls: [],
		approved: [],
		empty: [],
		earlyExits: [],
	}
}

/** More than this is not worth following. */
const MAX_LISTED = 5000

/** The effect that a copy was made from. */
const originals = new WeakMap<object, object>()

/** The effects that are already listed, with what is known about their accounts. */
type Listed = Map<object, Set<string>>

/**
 * Adds what another piece of code does. Its early exits become ordinary paths here.
 * With `listed`, copies of an effect that differ in nothing are added once.
 */
function append(target: Effects, source: Effects, listed?: Listed): void {
	const add = <T extends object>(to: T[], from: T[], origins: (effect: T) => unknown[]): void => {
		for (const effect of from) {
			if (to.length >= MAX_LISTED) {
				target.isTruncated = true
				return
			}
			if (!listed || isNew(listed, effect, origins(effect))) {
				to.push(effect)
			}
		}
	}

	add(target.writes, source.writes, ({ keys, isPaid, isNew }) => [...keys, isPaid, isNew])
	add(target.transfers, source.transfers, ({ recipient, source: from, isPaid, isWon }) => [
		recipient,
		from,
		isPaid,
		isWon,
	])
	add(target.calls, source.calls, ({ target: called, isPaid }) => [called, isPaid])
	add(target.unresolvedCalls, source.unresolvedCalls, () => [])
	target.isTruncated ||= source.isTruncated
	target.possiblyGuarded ||= source.possiblyGuarded
	target.selfdestruct ||= source.selfdestruct
	target.callerPays ||= source.callerPays
	target.paidWith.push(...source.paidWith)
	target.isRepaid ||= source.isRepaid
	target.knowsCaller ||= source.knowsCaller
	target.passesCaller ||= source.passesCaller
}

function isNew(listed: Listed, effect: object, details: unknown[]): boolean {
	const original = originals.get(effect) ?? effect
	const key = details.map((detail) => (isOrigin(detail) ? detail.kind : Boolean(detail))).join(" ")
	const known = listed.get(original) ?? new Set<string>()
	listed.set(original, known)
	if (known.has(key)) {
		return false
	}
	known.add(key)
	return true
}

function isOrigin(detail: unknown): detail is Origin {
	return typeof detail === "object" && detail !== null && "kind" in detail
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

	walker.finish()
	effects.empty = walker.emptyNames()
	dropApproved(effects, effects.approved)
	return effects
}

const rootCache = new WeakMap<ContractModel, Map<FunctionMetadata, Effects>>()

/** The effects of a function that is called from outside. */
export function effectsOf(
	model: ContractModel | undefined,
	contract: ContractMetadata | undefined,
	fn: FunctionMetadata,
): Effects {
	if (!model) {
		return collectEffects(model, contract, fn)
	}

	const known = rootCache.get(model) ?? new Map<FunctionMetadata, Effects>()
	rootCache.set(model, known)
	const effects = known.get(fn) ?? collectEffects(model, contract, fn)
	known.set(fn, effects)
	return effects
}

/** Removes what a stored list or a signature allows: `require(queued[hash(target, data)])`. */
function dropApproved(effects: Effects, approved: string[]): void {
	if (approved.length === 0) {
		return
	}

	const isApproved = (origin: Origin | undefined): boolean =>
		approved.some((id) => origin?.id === id || Boolean(origin?.id?.startsWith(`${id}.`)))
	const isFree = (origin: Origin | undefined): boolean =>
		origin?.kind === "param" && !isApproved(origin)

	effects.calls = effects.calls.filter(({ target }) => !isApproved(target))
	effects.transfers = effects.transfers.filter(
		({ recipient, source, amount }) =>
			isFree(recipient) ||
			isFree(source) ||
			isFree(amount) ||
			![recipient, source, amount].some(isApproved),
	)
	// `_timestamps[id] = DONE` or `delete queued[id]`, where id is a hash of approved values:
	// the record of the approved operation itself.
	// Not `members[account] = false` after `hasRole(role, account)`: that list is not a record of
	// one operation.
	const isOperation = (key: Origin): boolean =>
		key.madeOf !== undefined &&
		key.madeOf.length > 0 &&
		key.madeOf.every((id) => approved.some((part) => id === part || id.startsWith(`${part}.`)))
	effects.writes = effects.writes.filter(
		({ keys, value }) =>
			!(keys.length > 0 && keys.every(isOperation) && !isFree(value)) &&
			(!isApproved(value) || keys.some((key) => isFree(key))),
	)
}

class EffectWalker {
	/** What a branch proves when it runs. Undefined for code that always runs. */
	private collected: Proof | undefined
	/** Stored variables that are known to be empty. */
	private readonly empty = new Set<string>()
	/** Those of them that only a modifier or a called function checked. */
	private readonly emptyElsewhere = new Set<string>()
	/** A flag that one of those keeps empty and this code sets, as an initializer does. */
	private setsFlag: string | undefined
	/** Paths such as `v.length` that a check keeps at one or more, as `v.length >= threshold` does. */
	private readonly positive = new Set<string>()
	/** What the checks so far prove together. */
	private known = NO_PROOF
	/** Set after `if (msg.sender != owner) return;` */
	private restGuarded = false

	constructor(
		private readonly scope: Scope,
		private readonly effects: Effects,
		private readonly stack: readonly FunctionMetadata[],
		private readonly fn: FunctionMetadata,
	) {}

	applyModifier(name: string, args: ASTNode[]): void {
		const { model } = this.scope
		const target = model && resolveModifier(model, name)

		const isInitializer =
			ALWAYS_GUARD_MODIFIER_RE.test(name) &&
			(!target || name === "onlyInitializing" || changesState(target.fn.node.body))
		if (isInitializer && (!target || checksSomething(target.fn.node.body))) {
			this.effects.guarded = true
			return
		}

		if (target) {
			const bindings = args.map((argument) => ({
				origin: this.scope.originOf(argument),
				slot: this.scope.slotOf(argument),
				initial: argument,
				from: this.scope,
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
		if (!isBaseConstructor && MODIFIER_NAME_RE.test(name) && !NO_ACCESS_MODIFIER_RE.test(name)) {
			this.effects.guarded = true
		}
	}

	emptyNames(): string[] {
		return [...this.empty]
	}

	/**
	 * `modifier notInitialized() { require(!initialized); _; }` with `owner = o; initialized = true;`
	 * runs once. Setting the flag and nothing else, as `pause() whenNotPaused { paused = true; }`
	 * does, turns a switch that anyone may turn.
	 */
	finish(): void {
		const flag = this.setsFlag
		if (flag && this.effects.writes.some(({ variable }) => variable !== flag)) {
			this.apply({ guarded: true, callerNames: [] })
		}
	}

	/** A guarded inner function protects its own effects and, when it always runs, the rest. */
	private merge(inner: Effects, certain: boolean): void {
		// `modifier notInitialized() { require(!initialized); _; }` keeps `initialized` empty here too.
		if (certain && inner.empty.length > 0) {
			for (const name of inner.empty) {
				if (!this.empty.has(name)) {
					this.emptyElsewhere.add(name)
				}
			}
			this.apply({ ...NO_PROOF, empty: inner.empty })
		}
		const listed: Listed | undefined = inner.earlyExits.length > 0 ? new Map() : undefined
		if (!inner.guarded) {
			append(this.effects, inner, listed)
			if (certain) {
				this.apply({ ...NO_PROOF, approved: inner.approved })
			}
		} else if (certain) {
			this.apply({ guarded: true, callerNames: [] })
		}

		for (const exit of inner.earlyExits) {
			append(this.effects, exit, listed)
		}
	}

	private apply(proof: Proof): void {
		for (const name of proof.empty ?? []) {
			this.empty.add(name)
		}

		if (this.collected) {
			this.collected = both(this.collected, proof)
			for (const name of proof.callerNames) {
				this.scope.assumeCaller(name)
			}
			return
		}

		this.known = both(this.known, proof)
		this.effects.guarded ||= this.known.guarded
		this.effects.approved.push(...(proof.approved ?? []))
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
				this.maybe(
					[node.conditionExpression, node.body, node.loopExpression],
					this.canSkip(node, node.conditionExpression as ASTNode | null, node.body as ASTNode),
					this.mustRun(node),
				)
				return
			case "WhileStatement":
				this.maybe(
					[node.condition, node.body],
					this.canSkip(node, node.condition as ASTNode, node.body as ASTNode),
				)
				return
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
				this.expression(node.initialValue, { use: "declared" })
				this.scope.declare(node)
				return
			case "ExpressionStatement":
				this.expression(node.expression, { use: "discarded" })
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
		for (const name of this.empty) {
			walker.empty.add(name)
		}
		for (const path of this.positive) {
			walker.positive.add(path)
		}
		return walker
	}

	/**
	 * `for (..; i < ids.length; ..) { require(ownerOf[ids[i]] == msg.sender); }` with a list the
	 * caller passes: the caller can make the loop run zero times. When the body only checks,
	 * skipping it changes nothing for the code after the loop. Not when the function compares the
	 * length elsewhere, as in `require(sigs.length >= threshold)`, and not in a helper, whose
	 * callers may compare it.
	 */
	private canSkip(loop: ASTNode, condition: ASTNode | null, body: ASTNode): boolean {
		if (this.stack.length > 1 || !condition) {
			return false
		}

		const bounds: ASTNode[] = []
		const findBounds = (node: ASTNode): void => {
			const current = unwrapParens(node)
			if (current.type !== "BinaryOperation") {
				return
			}
			if (current.operator === "&&") {
				findBounds(current.left as ASTNode)
				findBounds(current.right as ASTNode)
				return
			}
			const side = [">", ">="].includes(current.operator)
				? current.left
				: ["<", "<=", "!="].includes(current.operator)
					? current.right
					: undefined
			if (side && this.scope.originOf(side as ASTNode).kind === "param") {
				bounds.push(side as ASTNode)
			}
		}
		findBounds(condition)

		const lengths = new Set<string>()
		walkAst(bounds, ({ node }) => {
			const path = pathOf(node)
			const isLength = node.type === "MemberAccess" && node.memberName === "length"
			if (path && (isLength || node.type === "Identifier")) {
				lengths.add(path)
			}
		})
		const inLoop = new Set<unknown>()
		walkAst(loop, ({ node }) => {
			inLoop.add(node)
		})
		let isCompared = false
		walkAst(this.fn.node.body, ({ node }) => {
			if (inLoop.has(node) || node.type !== "BinaryOperation" || !COMPARISONS.has(node.operator)) {
				return
			}
			walkAst([node.left, node.right], ({ node: part }) => {
				const path = pathOf(part)
				isCompared ||= path !== undefined && lengths.has(path)
			})
		})

		const statements = body.type === "Block" ? (body.statements as ASTNode[]) : [body]
		const isCheck = (statement: ASTNode): boolean =>
			statement.type === "VariableDeclarationStatement" ||
			(statement.type === "ExpressionStatement" &&
				statement.expression?.type === "FunctionCall" &&
				["require", "assert"].includes(getCallName(statement.expression) ?? ""))
		let changes = false
		walkAst(body, ({ node }) => {
			changes ||=
				(node.type === "BinaryOperation" && ASSIGNMENT_OPERATORS.has(node.operator)) ||
				(node.type === "UnaryOperation" && ["++", "--", "delete"].includes(node.operator))
		})
		return bounds.length > 0 && !isCompared && statements.every(isCheck) && !changes
	}

	/**
	 * `require(v.length >= threshold); for (uint256 i; i < v.length; i++) { .. }`: a loop from zero
	 * up to a length that a check keeps at one or more runs at least once.
	 */
	private mustRun(loop: ASTNode & { type: "ForStatement" }): boolean {
		const condition = loop.conditionExpression && unwrapParens(loop.conditionExpression as ASTNode)
		const init = loop.initExpression as ASTNode | null
		if (condition?.type !== "BinaryOperation" || !init) {
			return false
		}

		const [counter, bound] =
			condition.operator === "<"
				? [condition.left, condition.right]
				: condition.operator === ">"
					? [condition.right, condition.left]
					: []
		const name = counter && pathOf(counter as ASTNode)
		const limit = bound && pathOf(bound as ASTNode)
		const isZero = (value: unknown): boolean =>
			!isAstNode(value) || Boolean(this.scope.originOf(value).isZero)
		const startsAtZero =
			init.type === "VariableDeclarationStatement"
				? init.variables.length === 1 &&
					(init.variables[0] as { name?: string } | null)?.name === name &&
					isZero(init.initialValue ?? undefined)
				: init.type === "ExpressionStatement" &&
					init.expression?.type === "BinaryOperation" &&
					init.expression.operator === "=" &&
					pathOf(init.expression.left as ASTNode) === name &&
					isZero(init.expression.right)
		return name !== undefined && limit !== undefined && startsAtZero && this.positive.has(limit)
	}

	/** `require(v.length >= threshold)` keeps `v.length` at one or more, for a stored threshold. */
	private notePositive(condition: ASTNode, truth: boolean): void {
		const node = unwrapParens(condition)
		if (node.type !== "BinaryOperation") {
			return
		}
		if ((node.operator === "&&" && truth) || (node.operator === "||" && !truth)) {
			this.notePositive(node.left as ASTNode, truth)
			this.notePositive(node.right as ASTNode, truth)
			return
		}

		const flipped: Record<string, string> = { "<": ">=", "<=": ">", ">": "<=", ">=": "<" }
		const operator = truth ? node.operator : flipped[node.operator]
		const [bounded, minimum] =
			operator === ">=" || operator === ">"
				? [node.left, node.right]
				: operator === "<=" || operator === "<"
					? [node.right, node.left]
					: []
		if (!bounded || !minimum) {
			return
		}
		const origin = this.scope.originOf(minimum as ASTNode)
		const isStrict = operator === ">" || operator === "<"
		const isPositive =
			origin.kind === "state" ||
			(origin.kind === "constant" &&
				(!origin.isZero || isStrict) &&
				isAstNode(minimum) &&
				minimum.type === "NumberLiteral")
		const path = pathOf(bounded as ASTNode)
		if (isPositive && path) {
			this.positive.add(path)
		}
	}

	/** Loop bodies and try blocks: they may run, and prove nothing for the code after them. */
	private maybe(parts: unknown[], canSkip = false, mustRun = false): void {
		const scope = this.scope.branch([])
		const entry = new Map(scope.locals)
		const { callerPays, knowsCaller, passesCaller } = this.effects
		const effects = { ...newEffects(), callerPays, knowsCaller, passesCaller }
		const walker = this.fork(scope, effects)

		// One statement at a time, to know where the first check is.
		const items = parts.flatMap((part) =>
			!isAstNode(part) ? [] : part.type === "Block" ? (part.statements as ASTNode[]) : [part],
		)
		let checkedAt = -1
		items.forEach((item, index) => {
			walker.statement(item)
			if (checkedAt < 0 && walker.collected?.guarded) {
				checkedAt = index
			}
		})

		// A check that runs each time the body runs undoes the whole call when it fails, so it
		// covers what the body does: `for (..) { _burn(id, msg.sender); token.transfer(to, id); }`.
		// Not when `break`, `continue` or `return` can leave the body before the check.
		const guarded = checkedAt >= 0 && !canLeaveEarly(items.slice(0, checkedAt + 1))
		if (!guarded) {
			append(this.effects, effects)
		}
		this.effects.possiblyGuarded ||= guarded && !canSkip && !mustRun
		this.scope.join(scope, entry)
		if (guarded && mustRun) {
			this.apply({ ...(walker.collected ?? NO_PROOF), callerNames: [] })
		}
	}

	private branch(node: ASTNode & { type: "IfStatement" }): void {
		const condition = node.condition as ASTNode
		const trueBody = node.trueBody as ASTNode
		const falseBody = node.falseBody as ASTNode | null
		const whenTrue = readGuard(condition, true, this.scope)
		const whenFalse = readGuard(condition, false, this.scope)
		const stops = [findStop(trueBody, this.scope), falseBody && findStop(falseBody, this.scope)]
		const passes = stops[0] === "revert" ? false : stops[1] === "revert" ? true : undefined
		this.expression(condition, { use: "tested", passes })
		if (passes !== undefined) {
			this.notePositive(condition, passes)
		}
		const isRepaid = passes !== undefined && requiresRepayment(condition, passes, this.scope)
		this.effects.callerPays ||= isRepaid
		this.effects.isRepaid ||= isRepaid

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
		// `require(!initialized); .. if (!initialized) initialized = true;` always sets it.
		if (comparesCallerToZero(condition, this.scope) || this.holds(condition)) {
			this.statement(trueBody)
			return
		}

		const isWon = isDraw(condition, this.scope)
		const first = this.path(trueBody, whenTrue, condition, {
			isWon,
			cap: capOf(condition, true, this.scope),
		})
		const second = falseBody
			? this.path(falseBody, whenFalse, undefined, {
					isWon,
					cap: capOf(condition, false, this.scope),
				})
			: { proof: whenFalse, stop: undefined, pays: false, isCovered: whenFalse.guarded }

		// Someone who may skip the payment does not pay.
		const firstIsFine = first.isCovered || needsNoPayment(condition, true, this.scope)
		const secondIsFine = second.isCovered || needsNoPayment(condition, false, this.scope)
		if ((first.pays || second.pays) && firstIsFine && secondIsFine) {
			this.effects.callerPays = true
		}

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

	/** True when the test only asks whether variables are empty that a check already keeps empty. */
	private holds(condition: ASTNode): boolean {
		const node = unwrapParens(condition)
		if (node.type === "BinaryOperation" && ["&&", "||"].includes(node.operator)) {
			const left = this.holds(node.left as ASTNode)
			const right = this.holds(node.right as ASTNode)
			return node.operator === "&&" ? left && right : left || right
		}

		const isTest =
			(node.type === "UnaryOperation" && node.operator === "!") ||
			(node.type === "BinaryOperation" && node.operator === "==")
		const { empty = [] } = isTest ? readGuard(node, true, this.scope) : NO_PROOF
		return empty.length > 0 && empty.every((name) => this.empty.has(name))
	}

	/**
	 * Runs one side of an `if`. A side that a draw decides makes prizes, and a side where the
	 * whole balance is below another amount pays at most that amount when it sends the balance.
	 */
	private path(
		body: ASTNode,
		known: Proof,
		condition?: ASTNode,
		{ isWon = false, cap }: { isWon?: boolean; cap?: Origin } = {},
	): { proof: Proof; stop: Stop; pays: boolean; isCovered: boolean } {
		const scope = this.scope.branch(known.callerNames)
		const entry = new Map(scope.locals)
		const effects = newEffects()
		const walker = this.fork(scope, effects)
		const stop = findStop(body, this.scope)
		for (const name of known.empty ?? []) {
			walker.empty.add(name)
		}
		walker.statement(body)
		for (const transfer of effects.transfers) {
			transfer.isWon ||= isWon
			if (cap && transfer.amount?.isWholeBalance) {
				transfer.amount = cap
			}
		}
		const proof = both(known, walker.collected ?? NO_PROOF)
		const pays = effects.callerPays
		const isCovered = pays || stop !== undefined || proof.guarded
		dropApproved(effects, proof.approved ?? [])

		if (stop !== "revert" && !proof.guarded) {
			if (effects.callerPays) {
				for (const effect of [...effects.writes, ...effects.transfers, ...effects.calls]) {
					effect.isPaid = true
				}
			}
			const isExit = stop === "return" && !this.collected && this.fn.kind !== "modifier"
			effects.callerPays = isExit && (effects.callerPays || this.effects.callerPays)
			effects.knowsCaller ||= this.effects.knowsCaller

			if (isExit) {
				if (!this.effects.guarded) {
					// What ran before the check stays done.
					const exit = this.copySoFar(known.callerNames)
					dropApproved(exit, proof.approved ?? [])
					append(exit, effects)
					this.effects.earlyExits.push(exit)
				}
			} else {
				append(this.effects, effects)
			}
		}

		if (!stop) {
			this.scope.join(scope, entry, condition)
		}

		return { proof, stop, pays, isCovered }
	}

	private copySoFar(callerNames: string[]): Effects {
		const { writes, transfers, calls } = this.effects
		const { budget } = this.scope
		budget.copies -= writes.length + transfers.length + calls.length
		const exit = newEffects()
		append(exit, budget.copies > 0 ? this.effects : { ...newEffects(), isTruncated: true })

		const ids = callerNames.map((name) => this.scope.locals.get(name)?.origin.id)
		const account = (origin: Origin): Origin =>
			origin.id !== undefined && ids.includes(origin.id)
				? { ...origin, kind: "caller" }
				: { ...origin }
		const copy = <T extends object>(effect: T, changes: Partial<T>): T => {
			const copied = { ...effect, ...changes }
			originals.set(copied, originals.get(effect) ?? effect)
			return copied
		}

		exit.writes = exit.writes.map((write) => copy(write, { keys: write.keys.map(account) }))
		exit.transfers = exit.transfers.map((transfer) =>
			copy(transfer, {
				recipient: account(transfer.recipient),
				source: account(transfer.source),
			}),
		)
		exit.calls = exit.calls.map((call) => copy(call, { target: account(call.target) }))
		return exit
	}

	private expression(
		root: unknown,
		{ use, passes }: { use?: "discarded" | "declared" | "tested"; passes?: boolean } = {},
	): void {
		walkAst(root, ({ node, parent, ancestors }) => {
			if (ancestors.some((item) => item.type === "EmitStatement")) {
				return
			}

			this.recordWrites(node)

			const isOnlyCopied = use === "declared" && parent === null
			if (this.isPaidValue(node) && !isOnlyCopied) {
				const isRequired = ancestors.some(
					(item) => item.type === "FunctionCall" && getCallName(item) === "require",
				)
				const truth = isRequired ? true : passes
				const isTest = isRequired || use === "tested"
				const pays = !isTest || (truth !== undefined && allowsPayment(parent, truth))
				this.effects.callerPays ||= pays
				// `require(msg.value == price * amount)` pays for what it is compared with.
				const other =
					isTest && parent?.type === "BinaryOperation"
						? ((parent.left === node ? parent.right : parent.left) as ASTNode)
						: undefined
				if (pays) {
					this.effects.paidWith.push(this.scope.originOf(other ?? node))
				}
			}

			// A count for the caller, such as `calls[msg.sender]++`, decides nothing.
			if (node.type === "IndexAccess" && !isCount(node, parent)) {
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
		const names = callNames(node)
		const readsCaller = names.has("caller")
		// Storage that belongs to the caller is found by hashing the caller.
		const hashesCaller = readsCaller && names.has("keccak256")
		const callerCopies = copiesOfCaller(node)
		let reverts = false

		walkAst(node, ({ node: current }) => {
			// Such as `if iszero(eq(caller(), sload(slot))) { revert(0, 0) }`, or a lookup of a slot
			// keyed by the caller. A test of a call's result or of a stored switch checks nobody.
			if (current.type === "AssemblyIf") {
				const tested = callNames(current.condition)
				const isCallerTest =
					comparesCaller(current.condition, callerCopies) || (hashesCaller && tested.has("sload"))
				reverts ||= isCallerTest && callNames(current.body).has("revert")
			}

			if (current.type === "AssemblyLocalDefinition" || current.type === "AssemblyAssignment") {
				this.assignInAssembly(
					current.names[0] as ASTNode,
					current.expression as ASTNode | null,
					hashesCaller,
				)
			}

			if (current.type === "AssemblyCall") {
				this.assemblyCall(current.functionName, current.arguments as ASTNode[], hashesCaller)
			}
		})

		if (readsCaller && reverts) {
			this.apply({ guarded: true, callerNames: [] })
		}
	}

	private assemblyCall(name: string, args: ASTNode[], hashesCaller: boolean): void {
		this.effects.selfdestruct ||= ["selfdestruct", "suicide"].includes(name)

		const variable = args[0] ? slotName(args[0]) : ""
		if (name === "sstore" && args[1] && (variable || !hashesCaller)) {
			const value = this.originInAssembly(args[1])
			this.effects.writes.push({ variable, keys: [], operator: "=", value, isDecrease: false })
		} else if (name === "sstore" && args[1]) {
			// The caller's own record, found by hashing the caller. Taking from it, as
			// `sstore(s, sub(v, a))` does, pays for what follows, as `b[msg.sender] -= a` would.
			this.effects.knowsCaller = true
			const taken =
				args[1].type === "AssemblyCall" && args[1].functionName === "sub"
					? (args[1].arguments[1] as ASTNode | undefined)
					: undefined
			this.effects.callerPays ||= taken !== undefined
			if (taken) {
				this.effects.paidWith.push(this.originInAssembly(taken) ?? { kind: "unknown" })
			}
		}

		const target = name === "call" ? toExpression(args[1]) : undefined
		if (target) {
			const sent = args[2]?.type === "AssemblyCall" ? args[2] : undefined
			// `call(gas(), to, callvalue(), ..)` passes on what the caller paid, as `msg.value` does.
			if (sent?.functionName === "callvalue") {
				this.effects.callerPays = true
				this.effects.paidWith.push(this.originInAssembly(sent) ?? { kind: "unknown" })
			}
			if (sent) {
				const amount: Origin | undefined =
					sent.functionName === "selfbalance"
						? { kind: "unknown", isWholeBalance: true }
						: this.originInAssembly(sent)
				const recipient = this.scope.originOf(target)
				this.effects.transfers.push({ recipient, source: { kind: "self" }, amount })
			}
			this.effects.calls.push({
				kind: "call",
				target: this.scope.originOf(target),
				hasParamArgument: false,
				hasRawData: false,
			})
		}
	}

	private originInAssembly(value: ASTNode): Origin | undefined {
		const expression = toExpression(value)
		const origins = [...callNames(value)].flatMap(
			(used) => this.scope.locals.get(used)?.origin ?? [],
		)
		return expression && origins.length === 0
			? this.scope.originOf(expression)
			: (origins.find((origin) => origin.kind === "param") ?? origins[0])
	}

	private assignInAssembly(target: ASTNode, value: ASTNode | null, hashesCaller: boolean): void {
		if (target.type !== "Identifier" || !value) {
			return
		}

		const initial = toExpression(value)
		if (initial) {
			this.scope.assign(target.name, this.scope.originOf(initial), initial)
		} else if (value.type === "AssemblyCall" && value.functionName === "sload") {
			this.scope.assign(target.name, { kind: "state", isCallerRecord: hashesCaller })
		} else if (value.type === "AssemblyCall" && /^(shr|shl|and|or)$/.test(value.functionName)) {
			const origin = this.originInAssembly(value)
			if (origin) {
				this.scope.assign(target.name, origin)
			}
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
						// `total += values[i]` is still made of what it adds up.
						this.scope.assign(target.name, {
							kind: "unknown",
							madeOf: idsOf([local.origin, value.origin]),
						})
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
			const flag = nameOfSlot(slot)
			this.effects.writes.push({
				...slot,
				isNew: slot.keys.length > 0 && this.empty.has(flag),
				operator,
				value: right ? value.origin : pushed,
				isDecrease,
			})

			// `require(!initialized); initialized = true;`
			if (
				slot.keys.length === 0 &&
				operator === "=" &&
				!value.origin.isZero &&
				this.empty.has(flag) &&
				!this.isCleared(slot.variable)
			) {
				if (!this.emptyElsewhere.has(flag)) {
					this.apply({ guarded: true, callerNames: [] })
				} else if (!this.collected) {
					this.setsFlag = slot.variable
				}
			}

			if (slot.keys.some(isAccount)) {
				this.effects.knowsCaller ||= !isCount(target, node)
				// Clearing a flag or a time stamp costs nothing.
				const isAmount = ["-=", "--"].includes(operator) || Boolean(value?.origin.isDifference)
				const name = `${slot.variable} ${slot.member ?? ""}`
				const isOwed = operator === "+=" && DEBT_RE.test(name)
				const pays = isOwed || (isDecrease && (isAmount || AMOUNT_RE.test(name)))
				this.effects.callerPays ||= pays
				if (pays && right) {
					this.effects.paidWith.push(value.origin)
				}
			}
		})
	}

	/** True when the contract sets the variable back, as a lock does. */
	private isCleared(variable: string): boolean {
		return (this.scope.model?.lineage ?? []).some((contract) =>
			contract.functions.some((fn) => {
				let found = false
				walkAst(fn.node.body, ({ node }) => {
					const isClearing =
						(node.type === "UnaryOperation" && node.operator === "delete") ||
						(node.type === "BinaryOperation" &&
							node.operator === "=" &&
							Boolean(this.scope.originOf(node.right as ASTNode).isZero))
					found ||=
						isClearing &&
						getWriteTargets(node).some((written) => {
							const name = pathOf(written)?.split(".")[0]
							return name === variable
						})
				})
				return found
			}),
		)
	}

	private call(node: FunctionCall, certain: boolean, isDiscarded: boolean): void {
		const name = getCallName(node) ?? ""
		const args = node.arguments as ASTNode[]
		const callee = unwrapCallee(node.expression as ASTNode)

		if (callee.type === "Identifier" && ["require", "assert"].includes(name)) {
			if (args[0] && certain) {
				this.notePositive(args[0], true)
				this.apply(readGuard(args[0], true, this.scope))
				const isRepaid = requiresRepayment(args[0], true, this.scope)
				this.effects.callerPays ||= isRepaid
				this.effects.isRepaid ||= isRepaid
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
			this.effects.paidWith.push(...origins.slice(1))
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

		// `Require.that(msg.sender == owner, "not owner")`
		const test = args[0] && unwrapParens(args[0])
		const isStatic =
			callee.type === "Identifier" ||
			(callee.type === "MemberAccess" &&
				callee.expression.type === "Identifier" &&
				/^[A-Z]/.test(callee.expression.name) &&
				this.scope.originOf(callee.expression).kind === "unknown")
		const isCheck = certain && isDiscarded && isStatic && CHECK_CALL_RE.test(name)
		if (isCheck && test?.type === "BinaryOperation") {
			this.apply(readGuard(test, true, this.scope))
		}

		// A helper whose result is dropped can only be there to revert. When another contract
		// answers with a bool, as `validator.validateCaller(..)` may, dropping it checks nothing.
		if (
			certain &&
			isDiscarded &&
			GUARD_HELPER_RE.test(name) &&
			GUARD_HELPER_WORD_RE.test(name) &&
			!this.answersWithBool(callee, name)
		) {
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

	/** `v.validateCaller(..)`, where `v` is a stored `IV` whose `validateCaller` returns a bool. */
	private answersWithBool(callee: ASTNode, name: string): boolean {
		if (callee.type !== "MemberAccess") {
			return false
		}
		const receiver = unwrapParens(callee.expression as ASTNode)
		const type =
			receiver.type === "Identifier" && !this.scope.locals.has(receiver.name)
				? this.scope.model?.stateVariables.get(receiver.name)?.typeName
				: undefined
		const typeName =
			type?.type === "UserDefinedTypeName"
				? type.namePath
				: receiver.type === "FunctionCall" && receiver.expression.type === "Identifier"
					? receiver.expression.name
					: undefined
		const declared = typeName
			? this.scope.model?.findContract(typeName)?.functions.find((fn) => fn.name === name)
			: undefined
		const returned =
			declared?.node.type === "FunctionDefinition"
				? (declared.node.returnParameters?.[0]?.typeName as ASTNode | null | undefined)
				: undefined
		return returned?.type === "ElementaryTypeName" && returned.name === "bool"
	}

	private follow(
		target: { fn: FunctionMetadata; contract: ContractMetadata; model: ContractModel },
		bindings: Binding[],
		certain: boolean,
	): void {
		// What a call in a branch proves must not reach the code around it.
		const isolated = !certain || Boolean(this.collected)
		const given = isolated
			? bindings.map((binding) => ({ ...binding, origin: { ...binding.origin } }))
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
			this.encodedTransfer(call.args[0])
			this.effects.calls.push({
				kind: call.kind,
				target,
				hasParamArgument: origins.some((origin) => origin.kind === "param"),
				hasRawData: this.isRawData(node.arguments[0] as ASTNode | undefined, origins[0]),
			})
		}

		return true
	}

	/** `token.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount))` */
	private encodedTransfer(data: ASTNode | undefined): void {
		const current = data && unwrapParens(data)
		if (
			current?.type !== "FunctionCall" ||
			!/^encode(With|Call)/.test(getCallName(current) ?? "")
		) {
			return
		}

		const [selector, ...rest] = current.arguments as ASTNode[]
		const text =
			selector?.type === "StringLiteral"
				? selector.value
				: selector?.type === "MemberAccess"
					? (pathOf(selector) ?? "")
					: selector?.type === "NumberLiteral"
						? (SELECTORS.get(selector.number.toLowerCase()) ?? "")
						: ""
		const args = rest.flatMap((item) =>
			item.type === "TupleExpression" && item.components.length > 1
				? (item.components as ASTNode[])
				: [item],
		)
		const [first, second, third] = args.map((argument) => this.scope.originOf(argument))

		if (/transferFrom/.test(text) && second) {
			this.effects.callerPays ||= first.kind === "caller"
			if (first.kind === "caller" && third) {
				this.effects.paidWith.push(third)
			}
			this.effects.transfers.push({ recipient: second, source: first, amount: third })
		} else if (/transfer|mint|approve/i.test(text) && first) {
			this.effects.transfers.push({ recipient: first, source: { kind: "self" }, amount: second })
		}
	}

	private isRawData(data: ASTNode | undefined, origin: Origin | undefined): boolean {
		const current = data && unwrapParens(data)
		return (
			origin?.kind === "param" &&
			!(current?.type === "FunctionCall" && /^encode/.test(getCallName(current) ?? ""))
		)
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

		if (
			ETHER_CALL_RE.test(name) &&
			origins.length >= 1 &&
			!this.scope.model?.lineage.some((contract) =>
				contract.functions.some((fn) => fn.name === name),
			)
		) {
			if (callee.type === "MemberAccess" && origins.length === 1 && name === "sendValue") {
				return pay(this.scope.originOf(callee.expression as ASTNode), origins[0])
			}
			return pay(
				origins[0],
				/All/.test(name) ? { kind: "unknown", isWholeBalance: true } : origins[1],
			)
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

		if (
			["transfer", "safeTransfer", "mint", "safeMint", "safeTransferAll"].includes(name) &&
			moved.length >= (name === "safeTransferAll" ? 1 : 2)
		) {
			return pay(moved[0], moved[1])
		}

		if (["approve", "safeApprove", "forceApprove"].includes(name) && moved.length === 2) {
			return pay(moved[0], moved[1])
		}

		if (["transferFrom", "safeTransferFrom"].includes(name) && moved.length >= 3) {
			this.effects.callerPays ||= moved[0].kind === "caller"
			if (moved[0].kind === "caller") {
				this.effects.paidWith.push(moved[2])
			}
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

/** `calls[msg.sender]++` or `points[msg.sender] += 1`: a number that only goes up by a fixed step. */
function isCount(node: ASTNode, parent: ASTNode | null): boolean {
	if (parent?.type === "UnaryOperation") {
		return parent.operator === "++"
	}
	return (
		parent?.type === "BinaryOperation" &&
		parent.operator === "+=" &&
		parent.left === node &&
		unwrapParens(parent.right as ASTNode).type === "NumberLiteral"
	)
}

/** Names that assembly sets to the caller: `let c := caller()`. */
function copiesOfCaller(root: unknown): Set<string> {
	const names = new Set<string>()
	walkAst(root, ({ node }) => {
		if (node.type !== "AssemblyLocalDefinition" && node.type !== "AssemblyAssignment") {
			return
		}
		const value = node.expression as ASTNode | null
		if (value?.type === "AssemblyCall" && value.functionName === "caller") {
			for (const name of node.names as Array<ASTNode & { name?: string }>) {
				names.add(name.name ?? "")
			}
		}
	})
	return names
}

/** `eq(caller(), x)`, `xor(c, x)` or `sub(x, caller())`, where c holds the caller. */
function comparesCaller(condition: unknown, copies: Set<string>): boolean {
	let found = false
	walkAst(condition, ({ node }) => {
		const isComparison =
			node.type === "AssemblyCall" && ["eq", "xor", "sub"].includes(node.functionName)
		found ||=
			isComparison &&
			(node.arguments as ASTNode[]).some(
				(argument) =>
					argument.type === "AssemblyCall" &&
					argument.arguments.length === 0 &&
					(argument.functionName === "caller" || copies.has(argument.functionName)),
			)
	})
	return found
}

/** Simple assembly written as an expression: names, `caller()`, `eq(a, b)` and `iszero(..)`. */
function toExpression(node: ASTNode | undefined): ASTNode | undefined {
	if (node?.type !== "AssemblyCall") {
		return undefined
	}

	const args = (node.arguments as ASTNode[]).map(toExpression)
	if (node.functionName === "caller") {
		const expression = { type: "Identifier", name: "msg" }
		return { type: "MemberAccess", expression, memberName: "sender" } as ASTNode
	}
	if (node.functionName === "eq" && args[0] && args[1]) {
		const operation = { type: "BinaryOperation", operator: "==", left: args[0], right: args[1] }
		return operation as ASTNode
	}
	if (node.functionName === "iszero" && args[0]) {
		const operation = { type: "UnaryOperation", operator: "!", subExpression: args[0] }
		return operation as ASTNode
	}
	return args.length === 0
		? ({ type: "Identifier", name: node.functionName } as ASTNode)
		: undefined
}

/** `owner` in `owner.slot` or `owner_slot`. */
function slotName(node: ASTNode): string {
	if (node.type === "AssemblyMemberAccess") {
		return node.expression.name
	}
	const name = node.type === "AssemblyCall" ? node.functionName : ""
	return name.endsWith("_slot") ? name.slice(0, -"_slot".length) : ""
}

/** False for `require(msg.value == 0)` and other tests that only pass without a payment. */
function allowsPayment(test: ASTNode | null, truth: boolean): boolean {
	if (test?.type !== "BinaryOperation" || !isZeroNumber(unwrapParens(test.right as ASTNode))) {
		const isBelowOne =
			test?.type === "BinaryOperation" &&
			test.right.type === "NumberLiteral" &&
			test.right.number === "1" &&
			["<", ">="].includes(test.operator)
		return !isBelowOne || (test.operator === ">=") === truth
	}
	return ["!=", ">"].includes(test.operator) === truth
}

function checksSomething(body: unknown): boolean {
	let found = false
	walkAst(body, ({ node }) => {
		// `require(true)` checks nothing.
		const isFixed = (condition: unknown): boolean =>
			isAstNode(condition) && unwrapParens(condition).type === "BooleanLiteral"
		const isCall = node.type === "FunctionCall" && node.expression.type === "Identifier"
		const isFixedCheck =
			isCall &&
			["require", "assert"].includes(getCallName(node) ?? "") &&
			isFixed(node.arguments[0])
		found ||=
			(node.type === "IfStatement" && !isFixed(node.condition)) ||
			node.type === "InlineAssemblyStatement" ||
			(isCall && !isFixedCheck)
	})
	return found
}

/** Whether the code writes anything, or may do so in a helper. */
export function changesState(body: unknown): boolean {
	let found = false
	walkAst(body, ({ node }) => {
		const isHelper =
			node.type === "FunctionCall" &&
			node.expression.type === "Identifier" &&
			!["require", "assert", "revert"].includes(node.expression.name)
		found ||=
			isHelper ||
			getWriteTargets(node).length > 0 ||
			(node.type === "AssemblyCall" && ["sstore", "tstore"].includes(node.functionName))
	})
	return found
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

const HASH_CALL_RE = /^(keccak256|sha256|sha3|ripemd160)$/
const BLOCK_ENTROPY = ["timestamp", "number", "difficulty", "prevrandao", "coinbase", "gaslimit"]

/**
 * A test that block values decide by chance, such as `block.timestamp % 15 == 0` or a hash of
 * `block.prevrandao`: a draw. A plain time test, such as `block.timestamp > end`, is not one.
 */
function isDraw(condition: ASTNode, scope: Scope): boolean {
	let mixes = false
	let usesBlock = false
	const visit = (root: unknown, inner: Scope, depth: number): void => {
		walkAst(root, ({ node }) => {
			mixes ||=
				(node.type === "BinaryOperation" && node.operator === "%") ||
				(node.type === "FunctionCall" && HASH_CALL_RE.test(getCallName(node) ?? ""))
			usesBlock ||=
				(node.type === "Identifier" && node.name === "now") ||
				(node.type === "MemberAccess" &&
					isAstNode(node.expression) &&
					node.expression.type === "Identifier" &&
					node.expression.name === "block" &&
					BLOCK_ENTROPY.includes(node.memberName)) ||
				(node.type === "FunctionCall" && getCallName(node) === "blockhash")
			// `uint r = block.timestamp % 15; if (r == 0)`
			const local = node.type === "Identifier" ? inner.locals.get(node.name) : undefined
			if (local?.initial && depth < 3) {
				visit(local.initial, local.from ?? inner, depth + 1)
			}
		})
	}
	visit(condition, scope, 0)
	return mixes && usesBlock
}

/**
 * The amount that keeps the whole balance below it where `condition` has the given truth, as
 * `amount` does on the first side of `if (amount > balance) send(balance); else send(amount);`.
 */
function capOf(condition: ASTNode, truth: boolean, scope: Scope): Origin | undefined {
	const node = unwrapParens(condition)
	if (node.type !== "BinaryOperation") {
		return undefined
	}
	const flipped: Record<string, string> = { "<": ">=", "<=": ">", ">": "<=", ">=": "<" }
	const operator = truth ? node.operator : flipped[node.operator]
	const [larger, smaller] =
		operator === ">=" || operator === ">"
			? [node.left, node.right]
			: operator === "<=" || operator === "<"
				? [node.right, node.left]
				: []
	if (!larger || !smaller) {
		return undefined
	}
	const bound = scope.originOf(larger as ASTNode)
	return scope.originOf(smaller as ASTNode).isWholeBalance && !bound.isWholeBalance
		? bound
		: undefined
}
