import { type ASTNode, type FunctionCall, unwrapParens, walkAst } from "./ast"
import { type CallTarget, type ContractModel, resolveInternalCall } from "./contract-model"
import { getCallName, isMsgSender, isTxOrigin, isZeroNumber, pathOf, unwrapCallee } from "./syntax"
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
	/** The result of recovering a signer. */
	isSigner?: boolean
	isZero?: boolean
	/** The result of a call that received the caller, such as `earned(msg.sender)`. */
	isForCaller?: boolean
	/** The result of a subtraction. */
	isDifference?: boolean
	/** The contract's whole balance. */
	isWholeBalance?: boolean
	/** A block value such as the time. Nobody chooses it, but it protects nothing either. */
	isBlockValue?: boolean
	/** Partly chosen by the caller, such as `stored + amount`. */
	includesParam?: boolean
	/** Read from what is stored for the caller. */
	isCallerRecord?: boolean
	/** The variable of a record read at a key the caller chose, such as `orders` in `orders[id].amt`. */
	chosenRecord?: string
	/** The same for every use of one parameter, or of one part of it. */
	id?: string
	/** Ids of the values that were hashed or passed to make this one. */
	madeOf?: string[]
}

/** A stored variable and the keys used to reach into it. */
export interface Slot {
	/** Empty for a storage pointer whose variable is not known. */
	variable: string
	keys: Origin[]
	/** The last struct member, such as `owner` in `pools[id].owner`. */
	member?: string
}

interface Local {
	origin: Origin
	initial?: ASTNode
	/** Where the initial value was written, when that is another function. */
	from?: Scope
	/** Set when the local is a storage pointer. */
	slot?: Slot
	/** Declared without a value, so it starts as zero or false. */
	startsEmpty?: boolean
	/** `(bool ok, uint256 delay) = check(..)`: the call, and which of its results this is. */
	part?: Part
}

/** One of the results of a call that returns several. */
export interface Part {
	call: FunctionCall
	index: number
}

/** What a parameter receives from the code that makes the call. */
export interface Binding {
	origin: Origin
	slot?: Slot
	/** The argument, and the code it is written in. */
	initial?: ASTNode
	from?: Scope
}

const UNKNOWN: Origin = { kind: "unknown" }
const CALLER: Origin = { kind: "caller", isAddress: true }
export const MAX_HELPER_DEPTH = 6
/** A check of the caller is followed further, through helpers that return what it gives. */
export const MAX_CHECK_DEPTH = 8
const ARITHMETIC = ["+", "-", "*", "/", "%", "**", "<<", ">>", "|", "&", "^"]
/** Calls that return the address that signed a message. Anyone can sign with their own key. */
const SIGNER_CALL_RE = /^_*(ecrecover|recover|tryRecover|recoverSigner)/
/** Typed views of a slot in OpenZeppelin's TransientSlot, and reading one. */
const SLOT_VIEW_RE = /^(as(Address|Boolean|Bytes32|Uint256|Int256)|tload)$/

let nextId = 0
/** Whether a `_msgSender` body takes the sender from the calldata, by body. */
const spoofedSenders = new WeakMap<object, boolean>()

/** `var x = ..` and `var (a, b) = ..`, which Solidity allowed before 0.5. */
function isLegacyVar(declaration: ASTNode & { type: "VariableDeclaration" }): boolean {
	const type = declaration.typeName
	return !type || (type.type === "ElementaryTypeName" && type.name === "var")
}

export function isAccount(origin: Origin): boolean {
	return origin.kind === "caller" || Boolean(origin.isSigner)
}

export function idsOf(origins: Origin[]): string[] {
	return origins.flatMap((origin) => [...(origin.id ? [origin.id] : []), ...(origin.madeOf ?? [])])
}

/** Names that are visible inside one function. */
export class Scope {
	private constructor(
		readonly model: ContractModel | undefined,
		readonly contract: ContractMetadata | undefined,
		/** Shared by everything followed from one function, so that odd code stays fast. */
		readonly budget: { left: number; copies: number },
		readonly depth: number,
		readonly locals: Map<string, Local>,
		private readonly callerPaths: Set<string>,
	) {}

	static forFunction(
		model: ContractModel | undefined,
		contract: ContractMetadata | undefined,
		fn: FunctionMetadata,
		bound?: Binding[],
		from?: Scope,
	): Scope {
		const scope = new Scope(
			model,
			contract,
			from?.budget ?? { left: 3000, copies: 20_000 },
			from ? from.depth + 1 : 0,
			new Map(),
			new Set(),
		)

		fn.parameters.forEach((parameter, index) => {
			if (parameter.name) {
				nextId += 1
				const own: Binding = {
					origin: { kind: "param", isAddress: parameter.isAddress, id: `${nextId}` },
				}
				const given = bound ? (bound[index] ?? { origin: UNKNOWN }) : own
				scope.locals.set(parameter.name, {
					...given,
					slot: parameter.isStorage ? (given.slot ?? { variable: "", keys: [] }) : undefined,
				})
			}
		})

		for (const returned of fn.returns) {
			scope.locals.set(returned, { origin: UNKNOWN, startsEmpty: true })
		}

		return scope
	}

	/** A copy for one branch. The given names are the caller only there. */
	branch(callerNames: string[]): Scope {
		const copy = new Scope(
			this.model,
			this.contract,
			this.budget,
			this.depth,
			new Map(this.locals),
			new Set(this.callerPaths),
		)

		for (const name of callerNames) {
			copy.assumeCaller(name)
		}

		return copy
	}

	/** Takes over what a branch, which may or may not have run, did to local variables. */
	join(branch: Scope, entry: Map<string, unknown>, condition?: ASTNode): void {
		for (const [name, before] of this.locals) {
			const after = branch.locals.get(name)
			if (!after || after === entry.get(name)) {
				continue
			}

			const merged =
				before.origin.kind === after.origin.kind
					? before.origin
					: ([before.origin, after.origin].find((item) => item.kind === "param") ?? UNKNOWN)
			// A sum built in a loop or a branch, such as `total += values[i]`, keeps what it adds up.
			const parts = [...new Set(idsOf([before.origin, after.origin]))]
			const origin =
				merged.kind === "unknown" && parts.length > 0 ? { ...merged, madeOf: parts } : merged
			const wasFalse =
				before.startsEmpty ||
				(before.initial?.type === "BooleanLiteral" && before.initial.value === false)
			const isTrue = after.initial?.type === "BooleanLiteral" && after.initial.value
			// `if (owners[i] == msg.sender) found = true;`: found stands for the condition.
			const meaning = isTrue ? condition : after.initial
			this.locals.set(name, {
				origin,
				slot: after.slot,
				initial: wasFalse ? meaning : undefined,
			})
		}
	}

	declare(node: ASTNode): void {
		if (node.type !== "VariableDeclarationStatement") {
			return
		}

		const initial = (node.initialValue as ASTNode | null) ?? undefined
		const values = this.spread(initial, node.variables.length)

		node.variables.forEach((variable, index) => {
			const declaration = variable as ASTNode | null
			if (declaration?.type !== "VariableDeclaration" || !declaration.name) {
				return
			}

			const value = values[index]
			const isDecoded =
				initial?.type === "FunctionCall" &&
				getCallName(initial) === "decode" &&
				value.origin.kind === "param"
			if (isDecoded) {
				// `(address to, uint256 amount) = abi.decode(data, (address, uint256))`
				nextId += 1
				const type = declaration.typeName
				value.origin = {
					...value.origin,
					isAddress: type?.type === "ElementaryTypeName" && type.name.startsWith("address"),
					id: `${value.origin.madeOf?.[0] ?? "data"}.${nextId}`,
				}
			}
			const isPointer =
				declaration.storageLocation === "storage" ||
				(isLegacyVar(declaration) && value.node !== undefined && this.holdsReference(value.node))
			this.locals.set(declaration.name, {
				origin: value.origin,
				initial: value.node,
				part: value.part,
				startsEmpty: !initial,
				slot: isPointer
					? ((value.node && this.slotOf(value.node)) ?? { variable: "", keys: [] })
					: undefined,
			})
		})
	}

	/**
	 * Whether a stored value is a struct, array or mapping. Before Solidity 0.5, `var x = s[k]`
	 * made x point into storage for these, and copied other values, such as a contract address.
	 */
	private holdsReference(node: ASTNode): boolean {
		const slot = this.slotOf(unwrapParens(node))
		let type = slot?.variable ? this.model?.stateVariables.get(slot.variable)?.typeName : undefined
		if (!slot || !type || slot.member) {
			return false
		}
		for (const _ of slot.keys) {
			if (type.type === "Mapping") {
				type = type.valueType as ASTNode
			} else if (type.type === "ArrayTypeName") {
				type = type.baseTypeName as ASTNode
			} else {
				return false
			}
		}
		if (type.type === "UserDefinedTypeName") {
			return this.model?.isStruct(type.namePath) ?? false
		}
		return type.type === "Mapping" || type.type === "ArrayTypeName"
	}

	/** The values given to the parts of `(a, b) = ..`. */
	spread(
		value: ASTNode | undefined,
		count: number,
	): Array<{ origin: Origin; node?: ASTNode; part?: Part }> {
		const current = value && unwrapParens(value)

		if (count === 1) {
			return [{ origin: current ? this.originOf(current) : UNKNOWN, node: current }]
		}

		if (current?.type === "TupleExpression") {
			return Array.from({ length: count }, (_, index) => {
				const part = current.components[index] as ASTNode | null | undefined
				return part ? { origin: this.originOf(part), node: part } : { origin: UNKNOWN }
			})
		}

		const whole = current ? this.originOf(current) : UNKNOWN
		const call = current?.type === "FunctionCall" ? current : undefined
		// `(address signer, , ) = ECDSA.tryRecover(..)`
		return Array.from({ length: count }, (_, index) => ({
			origin: index === 0 || !whole.isSigner ? whole : UNKNOWN,
			part: call && { call, index },
		}))
	}

	/** Sets a local variable that is not a storage pointer. */
	assign(name: string, origin: Origin, initial?: ASTNode): void {
		this.locals.set(name, { origin, initial })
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
			if (!base) {
				return undefined
			}
			return base.variable === ""
				? { ...base, variable: current.memberName }
				: { ...base, member: current.memberName }
		}

		if (current.type === "IndexAccess") {
			const base = this.slotOf(current.base as ASTNode)
			return base && { ...base, keys: [...base.keys, this.originOf(current.index as ASTNode)] }
		}

		if (current.type === "FunctionCall") {
			const name = getCallName(current) ?? ""
			const callee = unwrapParens(current.expression as ASTNode)
			const receiver = callee.type === "MemberAccess" ? (callee.expression as ASTNode) : undefined
			// `SLOT.deriveMapping(owner)` of OpenZeppelin's SlotDerivation: an entry of a mapping.
			if (name === "deriveMapping" && receiver) {
				const isLibrary =
					receiver.type === "Identifier" && this.originOf(receiver).kind === "unknown"
				const [base, key] = (
					isLibrary ? current.arguments : [receiver, ...current.arguments]
				) as Array<ASTNode | undefined>
				const slot =
					base &&
					(this.slotOf(base) ??
						(base.type === "Identifier" ? { variable: base.name, keys: [] } : undefined))
				return slot && key ? { ...slot, keys: [...slot.keys, this.originOf(key)] } : undefined
			}
			// `slot.asUint256().tload()` reads that same slot.
			if (SLOT_VIEW_RE.test(name) && receiver) {
				return this.slotOf(receiver)
			}
			// A helper that returns such a slot, such as `_temporaryAllowanceSlot(owner, spender)`.
			const helper = this.returnedBy(current)
			const inner = helper && unwrapParens(helper.expression)
			const isDerived =
				inner?.type === "FunctionCall" &&
				/^(deriveMapping|as(Address|Boolean|Bytes32|Uint256|Int256))$/.test(
					getCallName(inner) ?? "",
				)
			if (helper && isDerived) {
				return helper.scope.slotOf(helper.expression)
			}

			const called = this.resolve(current)?.target.fn.node
			const returned =
				called?.type === "FunctionDefinition" ? called.returnParameters?.[0] : undefined
			const isSlot =
				returned?.storageLocation === "storage" || /^get\w+Slot$/.test(getCallName(current) ?? "")
			return isSlot ? { variable: "", keys: [] } : undefined
		}

		return undefined
	}

	originOf(node: ASTNode): Origin {
		const current = unwrapParens(node)

		if (isMsgSender(current)) {
			return this.readsSenderFromData(current) ? { kind: "param", isAddress: true } : CALLER
		}

		switch (current.type) {
			case "NumberLiteral":
				return { kind: "constant", isZero: isZeroNumber(current) }
			case "BooleanLiteral":
				return { kind: "constant", isZero: !current.value }
			case "StringLiteral":
			case "HexLiteral":
				return { kind: "constant" }
			case "Identifier":
				return this.originOfName(current.name)
			case "MemberAccess":
			case "IndexAccess":
				return this.originOfPart(current)
			case "BinaryOperation":
				return this.originOfArithmetic(current.operator, [
					this.originOf(current.left as ASTNode),
					this.originOf(current.right as ASTNode),
				])
			case "FunctionCall":
				return this.originOfCall(current)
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

	private originOfName(name: string): Origin {
		if (name === "this") {
			return { kind: "self", isAddress: true }
		}

		const local = this.locals.get(name)
		if (local) {
			return local.origin
		}

		const variable = this.model?.stateVariables.get(name)
		if (variable) {
			const isFixed = variable.isConstant || variable.isImmutable
			return { kind: isFixed ? "constant" : "state", id: `stored ${name}` }
		}

		return UNKNOWN
	}

	private originOfPart(node: ASTNode): Origin {
		if ((node.type !== "MemberAccess" && node.type !== "IndexAccess") || isTxOrigin(node)) {
			return UNKNOWN
		}

		const path = pathOf(node)
		if (path && this.callerPaths.has(path)) {
			return CALLER
		}

		const slot = this.slotOf(node)
		if (slot) {
			const isCallerRecord = slot.keys.some(isAccount)
			const isChosen = slot.variable && slot.keys.some((key) => key.kind === "param")
			const chosenRecord = isChosen ? slot.variable : undefined
			return { kind: "state", isCallerRecord, chosenRecord, id: path && `stored ${path}` }
		}

		const inner = unwrapParens(
			(node.type === "IndexAccess" ? node.base : node.expression) as ASTNode,
		)

		if (node.type === "MemberAccess" && inner.type === "Identifier") {
			if (inner.name === "msg" && node.memberName === "data") {
				return { kind: "param" }
			}
			if (inner.name === "block") {
				return { kind: "unknown", isBlockValue: true }
			}
		}

		// `Role.Admin`, `Config.LIMIT`
		if (
			node.type === "MemberAccess" &&
			inner.type === "Identifier" &&
			/^[A-Z]/.test(inner.name) &&
			!this.locals.has(inner.name)
		) {
			const first = this.model?.firstOfEnum(inner.name)
			const isZero = first
				? first === node.memberName
				: /^(none|null|unknown|zero|empty|default)$/i.test(node.memberName)
			return { kind: "constant", isZero }
		}

		const base = this.originOf(inner)
		if (base.kind === "param") {
			const isAddress = node.type === "IndexAccess" ? base.isAddress : undefined
			const part = node.type === "IndexAccess" ? pathOf(node.index as ASTNode) : node.memberName
			return { kind: "param", isAddress, id: base.id && part && `${base.id}.${part}` }
		}

		if (base.kind === "self" && node.type === "MemberAccess" && node.memberName === "balance") {
			return { kind: "unknown", isWholeBalance: true }
		}

		return base.kind === "state" || base.kind === "call"
			? { kind: base.kind, isCallerRecord: base.isCallerRecord, chosenRecord: base.chosenRecord }
			: UNKNOWN
	}

	private originOfArithmetic(operator: string, origins: Origin[]): Origin {
		if (!ARITHMETIC.includes(operator)) {
			return UNKNOWN
		}

		if (origins.every((origin) => origin.kind === "constant")) {
			return { kind: "constant" }
		}

		// A value mixed with stored data is not simply picked by the caller.
		const isFree = (origin: Origin): boolean =>
			["param", "constant"].includes(origin.kind) || Boolean(origin.isBlockValue)
		const isChosen = origins.every(isFree) && origins.some((origin) => origin.kind === "param")
		return {
			kind: isChosen ? "param" : "unknown",
			isDifference: operator === "-",
			includesParam: origins.some((origin) => origin.kind === "param" || origin.includesParam),
			isCallerRecord: origins.some((origin) => origin.isCallerRecord),
			isWholeBalance: origins.some((origin) => origin.isWholeBalance),
			isBlockValue: origins.every((origin) => origin.isBlockValue || origin.kind === "constant"),
			madeOf: idsOf(origins),
		}
	}

	private originOfCall(node: FunctionCall): Origin {
		const callee = unwrapCallee(node.expression as ASTNode)
		const args = node.arguments as ASTNode[]
		const name = getCallName(node) ?? ""
		const isType =
			callee.type === "ElementaryTypeName" ||
			(callee.type === "Identifier" &&
				(["address", "payable"].includes(callee.name) || /^[A-Z]/.test(callee.name)))

		// Worked out once: each argument may be a long chain of calls.
		const origins = args.map((argument) => this.originOf(argument))

		if (isType && args.length === 1) {
			const [origin] = origins
			const toAddress =
				callee.type === "ElementaryTypeName"
					? callee.name.startsWith("address")
					: ["address", "payable"].includes(name)
			return toAddress ? { ...origin, isAddress: true } : origin
		}

		// A struct built from what the caller passed.
		if (isType && origins.some((origin) => origin.kind === "param")) {
			return { kind: "param", isForCaller: origins.some(isAccount) }
		}

		if (SIGNER_CALL_RE.test(name)) {
			return { kind: "call", isAddress: true, isSigner: true, madeOf: idsOf(origins) }
		}

		// `fee.toUint96()`
		if (callee.type === "MemberAccess" && args.length === 0 && /^to[A-Z]/.test(name)) {
			return this.originOf(callee.expression as ASTNode)
		}

		// `x.add(y)` of a math library
		const operator = { add: "+", sub: "-", mul: "*", div: "/" }[name]
		if (operator && callee.type === "MemberAccess" && args.length > 0) {
			return this.originOfArithmetic(operator, [
				this.originOf(callee.expression as ASTNode),
				origins[0],
			])
		}

		const isHash = /^(encode\w*|keccak256|sha256)$/.test(name)
		const isForCaller = origins.some(
			(origin) => isAccount(origin) || (isHash && origin.isForCaller),
		)
		const madeOf = idsOf(origins)

		// Encoding, decoding and hashing keep what the caller chose.
		const recoded = name === "decode" ? origins.slice(0, 1) : origins
		const isRecoded =
			/^(decode|encode\w*|keccak256|sha256)$/.test(name) &&
			recoded.every((origin) => ["param", "constant"].includes(origin.kind)) &&
			recoded.some((origin) => origin.kind === "param")
		if (isRecoded) {
			return { kind: "param", madeOf }
		}

		if (name === "balanceOf" && origins[0]?.kind === "self") {
			return { kind: "call", isWholeBalance: true }
		}

		const returned = this.returnedBy(node, origins, true)
		const origin = returned?.scope.originOf(returned.expression)
		const isKnown =
			origin && (isAccount(origin) || ["state", "constant", "param"].includes(origin.kind))
		// `safeSub(balance, amount)` of the contract's own code subtracts, as `balance.sub(amount)` does.
		return isKnown
			? { ...origin, madeOf: origin.madeOf ?? madeOf }
			: {
					kind: "call",
					isForCaller,
					includesParam: origin?.includesParam,
					isDifference: origin?.isDifference,
					madeOf,
				}
	}

	/**
	 * A `_msgSender()` of this code that takes the sender from the end of the calldata without
	 * asking who sent it, as a trusted forwarder check does. Anyone can put any address there.
	 */
	private readsSenderFromData(node: ASTNode): boolean {
		const body = node.type === "FunctionCall" ? this.resolve(node)?.target.fn.node.body : undefined
		if (!body) {
			return false
		}

		let cached = spoofedSenders.get(body)
		if (cached === undefined) {
			let readsData = false
			let readsCaller = false
			walkAst(body, ({ node: inner }) => {
				const name = inner.type === "AssemblyCall" ? inner.functionName : ""
				readsCaller ||= isMsgSender(inner) || name === "caller"
				readsData ||=
					name.startsWith("calldata") ||
					(inner.type === "MemberAccess" &&
						inner.memberName === "data" &&
						inner.expression.type === "Identifier" &&
						inner.expression.name === "msg")
			})
			cached = readsData && !readsCaller
			spoofedSenders.set(body, cached)
		}
		return cached
	}

	/** The code a call runs, with what its parameters receive. */
	resolve(
		node: FunctionCall,
		origins?: Origin[],
	): { target: CallTarget; bindings: Binding[] } | undefined {
		if (!this.model || !this.contract) {
			return undefined
		}

		const callee = unwrapCallee(node.expression as ASTNode)
		const args = node.arguments as ASTNode[]
		const looksLikeAddress = args.map((argument) => {
			const current = unwrapParens(argument)
			const local = current.type === "Identifier" ? this.locals.get(current.name) : undefined
			return isMsgSender(current) || Boolean(local?.origin.isAddress)
		})
		const target = resolveInternalCall(
			this.model,
			callee,
			args.length,
			this.contract,
			looksLikeAddress,
		)
		if (!target) {
			return undefined
		}

		// `f({to: a, from: b})`
		const names = node.names ?? []
		const ordered: Array<ASTNode | undefined> =
			names.length > 0
				? target.fn.parameters.map(({ name }) => args[names.indexOf(name)])
				: target.takesReceiver && callee.type === "MemberAccess"
					? [callee.expression as ASTNode, ...args]
					: args

		return {
			target,
			bindings: ordered.map((argument, index) => {
				if (!argument) {
					return { origin: UNKNOWN }
				}
				const isStorage = target.fn.parameters[index]?.isStorage
				return {
					origin: origins?.[args.indexOf(argument)] ?? this.originOf(argument),
					slot: isStorage ? this.slotOf(argument) : undefined,
					initial: argument,
					from: this,
				}
			}),
		}
	}

	/** The result of a helper that only prepares local variables and then returns a value. */
	returnedBy(
		node: FunctionCall,
		origins?: Origin[],
		skipsChecks = false,
		limit = MAX_HELPER_DEPTH,
	): { expression: ASTNode; scope: Scope; target: CallTarget } | undefined {
		if (this.depth >= limit || this.budget.left <= 0) {
			return undefined
		}
		this.budget.left -= 1

		const call = this.resolve(node, origins)
		const statements = (call?.target.fn.node.body?.statements ?? []) as ASTNode[]
		if (!call || statements.length === 0) {
			return undefined
		}

		const { target } = call
		const scope = Scope.forFunction(target.model, target.contract, target.fn, call.bindings, this)
		const last = statements.at(-1)

		for (const statement of statements) {
			if (statement === last && statement.type === "ReturnStatement") {
				const expression = statement.expression as ASTNode | null
				return expression ? { expression, scope, target } : undefined
			}

			if (statement.type === "VariableDeclarationStatement") {
				scope.declare(statement)
				continue
			}

			const assignment = statement.type === "ExpressionStatement" ? statement.expression : null
			// `signer = ecrecover(..); require(signer != address(0));`
			if (
				skipsChecks &&
				assignment?.type === "FunctionCall" &&
				getCallName(assignment) === "require"
			) {
				const result = scope.locals.get(target.fn.returns[0] ?? "")?.initial
				if (statement === last && result) {
					return { expression: result, scope, target }
				}
				continue
			}
			if (assignment?.type !== "BinaryOperation" || assignment.operator !== "=") {
				return undefined
			}

			// `(currentDelay, pendingDelay, effect) = access.delay.getFull();`
			if (assignment.left.type === "TupleExpression") {
				const names = assignment.left.components as Array<ASTNode | null>
				const values = scope.spread(assignment.right as ASTNode, names.length)
				names.forEach((component, index) => {
					if (component?.type === "Identifier" && scope.locals.has(component.name)) {
						const { origin, node: initial, part } = values[index]
						scope.locals.set(component.name, { origin, initial, part })
					}
				})
				continue
			}

			const name = assignment.left.type === "Identifier" ? assignment.left.name : ""
			const value = assignment.right as ASTNode
			if (!scope.locals.has(name)) {
				return undefined
			}
			if (statement === last && target.fn.returns[0] === name) {
				return { expression: value, scope, target }
			}
			scope.assign(name, scope.originOf(value), value)
		}

		return undefined
	}

	/**
	 * Records that a parameter is the caller, or an account that signed. The origin object is shared
	 * with earlier writes and calling functions, because a failed check undoes those too.
	 */
	bindToCaller(path: string): void {
		const local = this.locals.get(path)
		if (local?.origin.kind === "param") {
			local.origin.kind = "caller"
		} else {
			this.assumeCaller(path)
		}
	}

	/** The same, but only for code that follows. */
	assumeCaller(path: string): void {
		const local = this.locals.get(path)
		if (local) {
			this.locals.set(path, { ...local, origin: CALLER })
		} else {
			this.callerPaths.add(path)
		}
	}
}
