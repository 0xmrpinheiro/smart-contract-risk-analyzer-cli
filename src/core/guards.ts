import { type ASTNode, type FunctionCall, unwrapParens, walkAst } from "./ast"
import {
	MAX_CHECK_DEPTH,
	MAX_HELPER_DEPTH,
	type Origin,
	Scope,
	type Slot,
	isAccount,
} from "./scope"
import { getCallName, pathOf, unwrapCallee } from "./syntax"

/** What is known about the caller once a check has passed. */
export interface Proof {
	/** Only some callers get here. */
	guarded: boolean
	/** Names that are the caller, or an account that agreed. */
	callerNames: string[]
	/** Ids of values that a stored list or a signature allows. */
	approved?: string[]
	/** Stored variables that still are zero, false or empty. */
	empty?: string[]
	/** Names that equal something stored, such as `from` in `ownerOf[id] == from`. */
	stored?: string[]
}

export const NO_PROOF: Proof = { guarded: false, callerNames: [] }
const GUARDED: Proof = { guarded: true, callerNames: [] }

/** Numbers that ordinary users have too, so a minimum does not make them an authority. */
const VALUE_NAME_RE =
	/bal|allowance|allowed$|amount|deposit|stake|share|nonce|time|last|count|claim|vote|credit|debt|reward|point|contribut|donat|spent|paid/i
const AUTHORITY_WORD_RE = /(owner|role|auth|admin|access|only|cancall|approved|permission)(?!less)/i
/** When a queued operation may run, such as `_timestamps[id]`: a record of the operation. */
const SCHEDULE_NAME_RE = /time|eta|ready|queue|schedul/i
/** Who holds an item, such as `ownerOf[id]`. */
const ITEM_OWNER_RE = /^_*(owner|holder|staker|depositor)(s|Of)?$/i
const LOOKUP_NAME_RE = /^_*(contains|has|is|can)(?=[A-Z_]|$)/
const OTHER_LOOKUP_RE =
	/contract|block|black|paus|frozen|freez|ban|sanction|exclu|human|eoa|empty|zero|claim|vote/i
/** Calls that say whether a signature or proof is valid. */
const PROOF_CALL_RE =
	/^_*(isValid\w*Signature\w*|verify((Multi)?Proof|Calldata|Sig(nature)?|Merkle|Tx|Claim)?\w{0,8})$/
const VALUE_CHECK_RE = /^_*verify\w*(Fee|Amount|Price|Limit|Max|Min|Param|Input|Config)/

/** Both hold. */
export function both(left: Proof, right: Proof): Proof {
	const callerNames = [...left.callerNames, ...right.callerNames]
	const stored = [...(left.stored ?? []), ...(right.stored ?? [])]
	return {
		// The stored owner agreed.
		guarded: left.guarded || right.guarded || callerNames.some((name) => stored.includes(name)),
		callerNames,
		stored,
		approved: [...(left.approved ?? []), ...(right.approved ?? [])],
		empty: [...(left.empty ?? []), ...(right.empty ?? [])],
	}
}

/** Only one of the two is known to hold. */
export function either(left: Proof, right: Proof): Proof {
	if (left.guarded && right.guarded) {
		return GUARDED
	}

	// `owner == msg.sender || isOperator[owner][msg.sender]`: owner agreed either way.
	if (left.guarded || right.guarded) {
		return { ...(left.guarded ? right : left), guarded: false }
	}

	const shared = (a: string[] = [], b: string[] = []): string[] => a.filter((x) => b.includes(x))
	return {
		guarded: false,
		callerNames: shared(left.callerNames, right.callerNames),
		approved: shared(left.approved, right.approved),
		empty: shared(left.empty, right.empty),
	}
}

/** What is proven about the caller when the expression has the given truth value. */
export function readGuard(
	expression: ASTNode,
	truth: boolean,
	scope: Scope,
	fuel = { left: 200 },
): Proof {
	const node = unwrapParens(expression)
	fuel.left -= 1

	if (fuel.left < 0) {
		return NO_PROOF
	}

	if (node.type === "UnaryOperation" && node.operator === "!") {
		return readGuard(node.subExpression as ASTNode, !truth, scope, fuel)
	}

	if (node.type === "BinaryOperation") {
		const left = node.left as ASTNode
		const right = node.right as ASTNode

		// `auth != address(0) && owner != auth` where auth is the caller: the first part always holds.
		if (node.operator === "&&") {
			if (comparesCallerToZero(left, scope)) {
				return readGuard(right, truth, scope, fuel)
			}
			if (comparesCallerToZero(right, scope)) {
				return readGuard(left, truth, scope, fuel)
			}
		}

		if (node.operator === "&&" || node.operator === "||") {
			const combine = (node.operator === "&&") === truth ? both : either
			return combine(readGuard(left, truth, scope, fuel), readGuard(right, truth, scope, fuel))
		}

		if (node.operator === "==" || node.operator === "!=") {
			return readEquality(left, right, (node.operator === "==") === truth, scope, fuel)
		}

		return readMinimum(node.operator, left, right, truth, scope)
	}

	if (node.type === "Identifier") {
		const { initial, from, part } = scope.locals.get(node.name) ?? {}
		// `(bool ok, ) = check(msg.sender); require(ok);`
		if (part) {
			return readCall(part.call, truth, scope, fuel, part.index)
		}
		if (initial) {
			const proof = readGuard(initial, truth, from ?? scope, fuel)
			// Names of another function mean something else here.
			return from ? { ...NO_PROOF, guarded: proof.guarded } : proof
		}
	}

	if (node.type === "FunctionCall") {
		return readCall(node, truth, scope, fuel)
	}

	if (node.type === "Conditional") {
		const pick =
			node.trueExpression.type === "BooleanLiteral" ? node.trueExpression.value : undefined
		const other =
			node.falseExpression.type === "BooleanLiteral" ? node.falseExpression.value : undefined
		return pick === undefined || other === undefined || pick === other
			? NO_PROOF
			: readGuard(node.condition as ASTNode, truth === pick, scope, fuel)
	}

	if (!truth) {
		return emptyVariable(node, scope)
	}
	return callerLookup(node, scope) !== undefined ? GUARDED : approvedBy(node, scope)
}

/** `!initialized`, `owner == address(0)` */
function emptyVariable(node: ASTNode, scope: Scope): Proof {
	const slot = scope.slotOf(unwrapParens(node))
	return slot?.keys.every((key) => key.id) ? { ...NO_PROOF, empty: [nameOfSlot(slot)] } : NO_PROOF
}

/** The same text for the same stored value. */
export function nameOfSlot({ variable, member, keys }: Slot): string {
	return [variable, member ?? "", ...keys.map((key) => key.id ?? "")].join(".")
}

/** `allowed[target]`, or `queued[id]` where id is a hash of the values. */
function approvedBy(node: ASTNode, scope: Scope, depth = 0): Proof {
	const current = unwrapParens(node)
	const slot = scope.slotOf(current)

	// `ownerOf[id] != address(0)` only says that the item exists, and anyone may own one.
	const isItemOwner =
		slot !== undefined &&
		ITEM_OWNER_RE.test(slot.variable) &&
		slot.keys.every((key) => !key.isAddress && !isAccount(key))
	// `_timestamps[id]` where id is a hash of the operation
	const isSchedule =
		SCHEDULE_NAME_RE.test(slot?.variable ?? "") &&
		Boolean(slot?.keys.every((key) => key.madeOf && key.madeOf.length > 0))
	const isValue = VALUE_NAME_RE.test(slot?.variable ?? "") && !isSchedule
	if (slot && slot.keys.length > 0 && !isValue && !isItemOwner) {
		const index = current.type === "IndexAccess" ? pathOf(current.index as ASTNode) : undefined
		// `_schedules[hashOperation(msg.sender, target, data)]`: someone approved this caller.
		const namesCaller = slot.keys.some((key) => key.kind === "call" && key.isForCaller)
		return {
			...NO_PROOF,
			guarded: namesCaller,
			approved: slot.keys.flatMap((key) => [...(key.id ? [key.id] : []), ...(key.madeOf ?? [])]),
			stored: index && slot.keys.at(-1)?.kind === "param" ? [index] : [],
		}
	}

	if (current.type === "Identifier" && depth < 4) {
		const { initial, from } = scope.locals.get(current.name) ?? {}
		return initial ? approvedBy(initial, from ?? scope, depth + 1) : NO_PROOF
	}

	// `getTimestamp(id)` that returns `_timestamps[id]`
	const returned =
		current.type === "FunctionCall" && depth < 4 ? scope.returnedBy(current) : undefined
	if (returned) {
		return approvedBy(returned.expression, returned.scope, depth + 1)
	}

	// `operation.ready` of a stored struct
	return current.type === "MemberAccess" && !slot && depth < 4
		? approvedBy(current.expression as ASTNode, scope, depth + 1)
		: NO_PROOF
}

/** The same for a lookup by hash, such as `votes[id] >= quorum`. */
function approvedByHash(node: ASTNode, scope: Scope, depth = 0): Proof {
	const current = unwrapParens(node)
	// `getTimestamp(id) > 1`, or a copy of the stored value
	const returned =
		current.type === "FunctionCall" && depth < 4 ? scope.returnedBy(current) : undefined
	if (returned) {
		return approvedByHash(returned.expression, returned.scope, depth + 1)
	}
	const { initial, from } =
		current.type === "Identifier" ? (scope.locals.get(current.name) ?? {}) : {}
	if (initial && depth < 4) {
		return approvedByHash(initial, from ?? scope, depth + 1)
	}

	const slot = scope.slotOf(current)
	const approved = slot?.keys.flatMap((key) => key.madeOf ?? []) ?? []
	return { ...NO_PROOF, approved }
}

function readEquality(
	left: ASTNode,
	right: ASTNode,
	equal: boolean,
	scope: Scope,
	fuel: { left: number },
): Proof {
	const sides = [unwrapParens(left), unwrapParens(right)]
	const stored: string[] = []

	// `receiver.onFlashLoan(msg.sender, ..) == RETURN_VALUE`: told who calls, the receiver agreed.
	for (const [side, other] of [sides, [sides[1], sides[0]]]) {
		const asked =
			equal && side.type === "FunctionCall" && isMagicValue(other, scope)
				? askedAccount(side, scope)
				: undefined
		if (asked) {
			return { ...NO_PROOF, callerNames: [asked] }
		}
	}

	// Only what went into the hash is approved.
	const hashes = equal ? sides.filter((_, index) => isStoredHash(sides[1 - index], scope)) : []
	const hash = hashes.map((side) => scope.originOf(side)).find(({ madeOf }) => madeOf)
	if (hash) {
		// `keccak256(abi.encode(msg.sender)) == ownerHash`
		const isCaller = Boolean(hash.isForCaller) && hash.madeOf?.length === 0
		return { ...NO_PROOF, guarded: isCaller, approved: hash.madeOf }
	}

	for (const [side, other] of [sides, [sides[1], sides[0]]]) {
		// `getOperationState(id) == OperationState.Ready`: what holds where the helper returns it.
		if (equal && side.type === "FunctionCall" && isNamedConstant(other, scope)) {
			const returns = readReturns(side, scope, fuel, undefined, other)
			if (returns?.proof.guarded || returns?.proof.approved?.length) {
				return { ...returns.proof, callerNames: [] }
			}
		}

		const account = scope.originOf(side)
		const path = pathOf(side)
		if (equal && path && account.kind === "param" && scope.originOf(other).kind === "state") {
			stored.push(path)
		}
		if (equal && isAccount(account)) {
			const proof = readOperand(other, scope)
			// A signer that the caller names freely approves nothing.
			const isBound = proof.guarded || isMadeOf(scope.originOf(other), account)
			return { ...proof, approved: isBound ? account.madeOf : [] }
		}

		if (other.type === "BooleanLiteral") {
			return readGuard(side, equal === other.value, scope, fuel)
		}

		// `IERC1271(owner).isValidSignature(hash, signature) == MAGIC_VALUE`
		if (equal && side.type === "FunctionCall" && isProofCall(side)) {
			return readProof(side, scope)
		}

		// Permissions stored as numbers or enums: `wards[msg.sender] == 1`.
		const lookup = callerLookup(side, scope)
		const origin = scope.originOf(other)
		if (lookup !== undefined && origin.kind === "constant" && !VALUE_NAME_RE.test(lookup)) {
			return equal !== Boolean(origin.isZero) ? GUARDED : NO_PROOF
		}

		if (origin.kind === "constant" && lookup === undefined) {
			if (equal && origin.isZero) {
				return emptyVariable(side, scope)
			}
			if (equal !== Boolean(origin.isZero)) {
				return approvedBy(side, scope)
			}
		}
	}

	return { ...NO_PROOF, stored }
}

/** A `bytes32` that the contract keeps, such as a Merkle root. */
function isStoredHash(node: ASTNode, scope: Scope): boolean {
	const slot = scope.slotOf(node)
	let type = slot && scope.model?.stateVariables.get(slot.variable)?.typeName
	while (type?.type === "Mapping") {
		type = type.valueType as ASTNode
	}
	return (
		type?.type === "ElementaryTypeName" && type.name === "bytes32" && !slot?.keys.some(isAccount)
	)
}

/** Whether the value, or the struct it is part of, went into the hash. */
function isMadeOf(value: Origin, hash: Origin): boolean {
	const { id } = value
	return Boolean(id && hash.madeOf?.some((part) => id === part || id.startsWith(`${part}.`)))
}

/** `level[msg.sender] >= 3` */
function readMinimum(
	operator: string,
	left: ASTNode,
	right: ASTNode,
	truth: boolean,
	scope: Scope,
): Proof {
	if (!["<", "<=", ">", ">="].includes(operator)) {
		return NO_PROOF
	}

	const isLeftMinimum = operator.startsWith(">") === truth
	const onLeft = callerLookup(left, scope)
	const lookup = onLeft ?? callerLookup(right, scope)
	if (lookup === undefined) {
		return approvedByHash(isLeftMinimum ? left : right, scope)
	}
	if (VALUE_NAME_RE.test(lookup)) {
		return NO_PROOF
	}

	const limit = scope.originOf(onLeft === undefined ? left : right)
	const isMinimum = (operator.startsWith(">") === (onLeft !== undefined)) === truth
	// `x >= 0` holds for everyone, `x > 0` does not.
	const isStrict = (operator.length === 1) === truth
	// `validUntil[msg.sender] >= block.timestamp`
	if (limit.isBlockValue) {
		return isMinimum && /until|expir|deadline|valid/i.test(lookup) ? GUARDED : NO_PROOF
	}
	return limit.kind === "constant" && isMinimum && (isStrict || !limit.isZero) ? GUARDED : NO_PROOF
}

function readCall(
	node: FunctionCall,
	truth: boolean,
	scope: Scope,
	fuel: { left: number },
	index?: number,
): Proof {
	const name = getCallName(node) ?? ""
	const args = node.arguments as ASTNode[]
	const hasAccount = (): boolean => args.some((argument) => isAccount(scope.originOf(argument)))
	const combined = index === undefined ? readCombination(node, truth, scope, fuel) : undefined
	if (combined) {
		return combined
	}

	const returned = scope.returnedBy(node, undefined, false, MAX_CHECK_DEPTH)
	const value = returned && resultOf(returned.expression, index)
	const inner = returned
		? value
			? readGuard(value, truth, returned.scope, fuel)
			: NO_PROOF
		: truth
			? readReturns(node, scope, fuel, index)
			: undefined

	if (inner) {
		const { proof, parameters, checksSome } =
			"proof" in inner
				? inner
				: { proof: inner, parameters: returned?.target.fn.parameters ?? [], checksSome: false }
		const callerNames = proof.callerNames.flatMap((inner) => {
			const [first, ...rest] = inner.split(".")
			const argument = args[parameters.findIndex((parameter) => parameter.name === first)]
			const path = argument && pathOf(argument)
			return path ? [[path, ...rest].join(".")] : []
		})
		// `verify(..)` of a library that only hashes, as long as it does not just return true.
		const provesNothing = !proof.guarded && callerNames.length === 0
		const isFixed = value?.type === "BooleanLiteral"
		if (provesNothing && truth && !isFixed && isProofCall(node)) {
			return readProof(node, scope)
		}
		// `hasRole(roleId, caller)` that checks the caller's role, but lets anyone in for a role
		// that its admins made public: the check is there, and the rest is a setting.
		const isNamedCheck = AUTHORITY_WORD_RE.test(name) && (index ?? 0) === 0 && hasAccount()
		return provesNothing && truth && checksSome && isNamedCheck
			? GUARDED
			: { ...proof, callerNames }
	}

	if (!truth || (index ?? 0) > 0) {
		return NO_PROOF
	}

	if (AUTHORITY_WORD_RE.test(name) && (args.length === 0 || hasAccount())) {
		return GUARDED
	}

	if (LOOKUP_NAME_RE.test(name) && hasAccount() && !OTHER_LOOKUP_RE.test(name)) {
		return GUARDED
	}

	return isProofCall(node) ? readProof(node, scope) : NO_PROOF
}

/**
 * `either(src == msg.sender, can[src][msg.sender] == 1)` of a helper that only joins what it is
 * given, as `return x || y;` or `assembly { z := or(x, y) }` does: what the arguments prove here.
 */
function readCombination(
	node: FunctionCall,
	truth: boolean,
	scope: Scope,
	fuel: { left: number },
): Proof | undefined {
	const fn = scope.depth < MAX_HELPER_DEPTH ? scope.resolve(node)?.target.fn : undefined
	const body = fn?.node.body
	const statement = body?.statements.length === 1 ? (body.statements[0] as ASTNode) : undefined
	if (!fn || !statement) {
		return undefined
	}

	const result = fn.returns[0]
	let value: ASTNode | undefined
	if (statement.type === "ReturnStatement") {
		value = statement.expression as ASTNode | undefined
	} else if (
		statement.type === "ExpressionStatement" &&
		statement.expression?.type === "BinaryOperation" &&
		statement.expression.operator === "=" &&
		statement.expression.left.type === "Identifier" &&
		statement.expression.left.name === result
	) {
		value = statement.expression.right as ASTNode
	} else if (statement.type === "InlineAssemblyStatement") {
		const [operation, ...rest] = statement.body.operations as ASTNode[]
		const isResult =
			rest.length === 0 &&
			operation?.type === "AssemblyAssignment" &&
			operation.names.length === 1 &&
			operation.names[0].type === "Identifier" &&
			operation.names[0].name === result
		value = isResult ? (operation.expression as ASTNode) : undefined
	}

	const names = fn.parameters.map((parameter) => parameter.name)
	const read = (expression: ASTNode, holds: boolean): Proof | undefined => {
		const current = unwrapParens(expression)
		const name =
			current.type === "Identifier"
				? current.name
				: current.type === "AssemblyCall" && current.arguments.length === 0
					? current.functionName
					: undefined
		if (name !== undefined) {
			const argument = node.arguments[names.indexOf(name)] as ASTNode | undefined
			return names.includes(name) && argument ? readGuard(argument, holds, scope, fuel) : undefined
		}

		const isNot =
			(current.type === "UnaryOperation" && current.operator === "!") ||
			(current.type === "AssemblyCall" && current.functionName === "iszero")
		if (isNot) {
			const inner = current.type === "UnaryOperation" ? current.subExpression : current.arguments[0]
			return inner ? read(inner as ASTNode, !holds) : undefined
		}

		const joint =
			current.type === "BinaryOperation" && ["&&", "||"].includes(current.operator)
				? { isAnd: current.operator === "&&", parts: [current.left, current.right] }
				: current.type === "AssemblyCall" &&
						["and", "or"].includes(current.functionName) &&
						current.arguments.length === 2
					? { isAnd: current.functionName === "and", parts: current.arguments }
					: undefined
		if (!joint) {
			return undefined
		}
		const [left, right] = joint.parts.map((part) => read(part as ASTNode, holds))
		return left && right ? (joint.isAnd === holds ? both : either)(left, right) : undefined
	}

	return value ? read(value, truth) : undefined
}

/** What must hold for a longer helper function to return true. */
function readReturns(
	node: FunctionCall,
	scope: Scope,
	fuel: { left: number },
	index?: number,
	expected?: ASTNode,
): { proof: Proof; parameters: Array<{ name: string }>; checksSome: boolean } | undefined {
	const call = scope.depth < MAX_HELPER_DEPTH ? scope.resolve(node) : undefined
	const body = call?.target.fn.node.body
	if (!call || !body) {
		return undefined
	}

	const { fn, contract, model } = call.target
	const inner = Scope.forFunction(model, contract, fn, call.bindings, scope)
	const proofs: Proof[] = []
	const addValue = (known: Proof, value: ASTNode): void => {
		if (value.type !== "BooleanLiteral") {
			proofs.push(both(known, readGuard(value, true, inner, fuel)))
		} else if (value.value) {
			proofs.push(known)
		}
	}
	// A result that cannot be read may be true.
	const add = (known: Proof, returned: ASTNode): void => {
		const value = resultOf(returned, index)
		// Only the paths that return the expected value, such as `OperationState.Ready`.
		if (expected) {
			const isOther =
				value !== undefined && isNamedConstant(value, inner) && pathOf(value) !== pathOf(expected)
			if (!isOther) {
				proofs.push(known)
			}
			return
		}
		if (value) {
			addValue(known, value)
		} else {
			proofs.push(known)
		}
	}

	/** Returns what is known afterwards, or undefined when the function has ended. */
	const run = (statement: ASTNode, known: Proof): Proof | undefined => {
		switch (statement.type) {
			case "Block": {
				let current: Proof | undefined = known
				for (const child of statement.statements as ASTNode[]) {
					current = current && run(child, current)
				}
				return current
			}
			case "VariableDeclarationStatement":
				inner.declare(statement)
				return known
			case "RevertStatement":
				return undefined
			case "ReturnStatement":
				if (statement.expression) {
					add(known, statement.expression as ASTNode)
				}
				return undefined
			case "IfStatement": {
				const condition = statement.condition as ASTNode
				const [yes, no] = [true, false].map((truth) =>
					both(known, readGuard(condition, truth, inner, fuel)),
				)
				const first = run(statement.trueBody as ASTNode, yes)
				const second = statement.falseBody ? run(statement.falseBody as ASTNode, no) : no
				return first && second ? known : (first ?? second)
			}
			case "ForStatement":
				if (statement.initExpression) {
					inner.declare(statement.initExpression as ASTNode)
				}
				run(statement.body as ASTNode, known)
				return known
			case "WhileStatement":
				run(statement.body as ASTNode, known)
				return known
			case "ExpressionStatement": {
				const value = statement.expression as ASTNode | null
				if (value?.type === "BinaryOperation" && value.operator === "=") {
					const result = fn.returns[index ?? 0]
					const isResult = value.left.type === "Identifier" && value.left.name === result
					if (isResult && result) {
						addValue(known, unwrapParens(value.right as ASTNode))
					}
				}
				const isRequire = value?.type === "FunctionCall" && getCallName(value) === "require"
				return isRequire && value.arguments[0]
					? both(known, readGuard(value.arguments[0] as ASTNode, true, inner, fuel))
					: known
			}
			default:
				return known
		}
	}

	run(body, NO_PROOF)
	const proof = proofs.length > 0 ? proofs.reduce(either) : NO_PROOF
	return { proof, parameters: fn.parameters, checksSome: proofs.some(({ guarded }) => guarded) }
}

/** An enum member such as `OperationState.Ready`, or a named constant. */
function isNamedConstant(node: ASTNode, scope: Scope): boolean {
	const current = unwrapParens(node)
	if (current.type === "MemberAccess") {
		return current.expression.type === "Identifier" && /^[A-Z]/.test(current.expression.name)
	}
	return current.type === "Identifier" && scope.originOf(current).kind === "constant"
}

/** An answer that a callback must give, such as `RETURN_VALUE` or `IERC721Receiver.onERC721Received.selector`. */
function isMagicValue(node: ASTNode, scope: Scope): boolean {
	const current = unwrapParens(node)
	if (current.type === "MemberAccess") {
		return current.memberName === "selector"
	}
	const origin = scope.originOf(current)
	return current.type === "Identifier" && origin.kind === "constant" && !origin.isZero
}

/** `receiver` in `receiver.onFlashLoan(msg.sender, ..)`: an account that a call asks, telling it who calls. */
function askedAccount(call: FunctionCall, scope: Scope): string | undefined {
	const callee = unwrapCallee(call.expression as ASTNode)
	if (callee.type !== "MemberAccess") {
		return undefined
	}

	let receiver = unwrapParens(callee.expression as ASTNode)
	// `IERC3156FlashBorrower(receiver)`
	if (
		receiver.type === "FunctionCall" &&
		receiver.arguments.length === 1 &&
		receiver.expression.type === "Identifier" &&
		/^[A-Z]/.test(receiver.expression.name)
	) {
		receiver = unwrapParens(receiver.arguments[0] as ASTNode)
	}

	const tellsCaller = call.arguments.some(
		(argument) => scope.originOf(argument as ASTNode).kind === "caller",
	)
	const path = pathOf(receiver)
	return tellsCaller && path && scope.originOf(receiver).kind === "param" ? path : undefined
}

/** The value of `return (a, b)` that a call's result at `index` gets; the whole value without one. */
function resultOf(value: ASTNode, index: number | undefined): ASTNode | undefined {
	const current = unwrapParens(value)
	if (index === undefined) {
		return current
	}
	const part = current.type === "TupleExpression" ? current.components[index] : undefined
	return (part as ASTNode | null | undefined) ?? undefined
}

function isProofCall(node: FunctionCall): boolean {
	const name = getCallName(node) ?? ""
	return PROOF_CALL_RE.test(name) && !VALUE_CHECK_RE.test(name)
}

/** The stored variable in `admins[msg.sender]`, also through a struct, a pointer or a copy. */
function callerLookup(expression: ASTNode, scope: Scope, depth = 0): string | undefined {
	const node = unwrapParens(expression)
	const slot = scope.slotOf(node)

	if (slot?.keys.some(isAccount)) {
		return node.type === "MemberAccess" ? `${slot.variable}.${node.memberName}` : slot.variable
	}

	if (depth > 4) {
		return undefined
	}

	if (node.type === "Identifier") {
		const { initial, from, part } = scope.locals.get(node.name) ?? {}
		if (part) {
			const returned = scope.returnedBy(part.call)
			const value = returned && resultOf(returned.expression, part.index)
			return value && callerLookup(value, returned.scope, depth + 1)
		}
		return initial && callerLookup(initial, from ?? scope, depth + 1)
	}

	// `roles[msg.sender] & 2`
	if (node.type === "BinaryOperation" && ["&", ">>"].includes(node.operator)) {
		return (
			callerLookup(node.left as ASTNode, scope, depth + 1) ??
			callerLookup(node.right as ASTNode, scope, depth + 1)
		)
	}

	// `allowance(owner, msg.sender)`
	const returned = node.type === "FunctionCall" ? scope.returnedBy(node) : undefined
	if (node.type === "FunctionCall" && returned) {
		const found = callerLookup(returned.expression, returned.scope, depth + 1)
		// An ERC-20 allowance of the caller that is worked out in a way not read here, such as
		// `Math.tryAdd(super.allowance(owner, spender), _temporaryAllowance(owner, spender))`.
		const name = getCallName(node) ?? ""
		const isAllowance =
			/^_*allowance$/i.test(name) &&
			node.arguments.some((argument) => isAccount(scope.originOf(argument as ASTNode)))
		return found ?? (isAllowance ? name : undefined)
	}

	if (node.type === "MemberAccess") {
		const base = callerLookup(node.expression as ASTNode, scope, depth + 1)
		return base === undefined ? undefined : `${base}.${node.memberName}`
	}

	return undefined
}

/** The caller equals this expression: does that limit who may call? */
function readOperand(expression: ASTNode, scope: Scope, depth = 0): Proof {
	const node = unwrapParens(expression)
	const origin = scope.originOf(node)

	if (origin.kind === "param") {
		const path = pathOf(node)
		return { guarded: false, callerNames: path ? [path] : [] }
	}

	// `_ownerOf(reg)` of a helper that returns `reg.owner()`: read what it returns.
	const returned =
		node.type === "FunctionCall" && depth < MAX_HELPER_DEPTH ? scope.returnedBy(node) : undefined
	if (returned) {
		const inner = readOperand(returned.expression, returned.scope, depth + 1)
		// Names in the helper mean nothing here.
		return inner.guarded ? inner : { guarded: false, callerNames: [] }
	}

	// `registry.owner()` of a registry that the caller chose: the caller owns that registry.
	const callee = node.type === "FunctionCall" ? unwrapCallee(node.expression as ASTNode) : undefined
	if (origin.kind === "call" && !origin.isSigner && callee?.type === "MemberAccess") {
		const receiver = callee.expression as ASTNode
		if (scope.originOf(receiver).kind === "param") {
			const path = innerPath(receiver)
			return { guarded: false, callerNames: path ? [path] : [] }
		}
	}

	// Nobody can call from address(0), and anyone can sign.
	const limits = ["state", "constant", "call", "self"].includes(origin.kind)
	return { guarded: limits && !origin.isSigner && !origin.isZero, callerNames: [] }
}

/** A valid proof only limits the caller when it is checked against something stored. */
function readProof(node: FunctionCall, scope: Scope): Proof {
	const callee = unwrapCallee(node.expression as ASTNode)
	const receiver = callee.type === "MemberAccess" ? [callee.expression as ASTNode] : []
	const parts = [...receiver, ...(node.arguments as ASTNode[])]
	const isAuthority = (part: ASTNode): boolean => {
		const current = unwrapParens(part)
		const { kind } = scope.originOf(current)
		const isGetter =
			current.type === "FunctionCall" &&
			current.arguments.length === 0 &&
			unwrapCallee(current.expression as ASTNode).type === "Identifier"
		return (["state", "constant"].includes(kind) && !containsOnlyLiterals(current)) || isGetter
	}

	if (parts.some(isAuthority)) {
		return GUARDED
	}

	// `isValidSignatureNow(owner, hash, signature)`: owner agreed to this call.
	const isSignature = /Signature/.test(getCallName(node) ?? "")
	const callerNames = isSignature
		? parts.flatMap((part) => {
				const path = innerPath(part)
				const origin = scope.originOf(part)
				const isAddress = origin.isAddress || (path?.includes(".") && origin.kind === "param")
				return origin.kind === "param" && isAddress && path ? [path] : []
			})
		: []
	return { guarded: false, callerNames }
}

/** `owner` in `IERC1271(owner)`. */
function innerPath(node: ASTNode): string | undefined {
	const current = unwrapParens(node)
	if (current.type === "FunctionCall" && current.arguments.length === 1) {
		return innerPath(current.arguments[0] as ASTNode)
	}
	return pathOf(current)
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

/**
 * `user != address(0)` where user is the caller: true for every real call. So is
 * `emitEvent || user != address(0)`.
 */
export function comparesCallerToZero(condition: ASTNode, scope: Scope): boolean {
	const node = unwrapParens(condition)
	if (node.type === "BinaryOperation" && node.operator === "||") {
		return (
			comparesCallerToZero(node.left as ASTNode, scope) ||
			comparesCallerToZero(node.right as ASTNode, scope)
		)
	}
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

/** True when a path that takes nothing from the caller is fine: the caller acts on their own account. */
export function needsNoPayment(condition: ASTNode, truth: boolean, scope: Scope): boolean {
	const node = unwrapParens(condition)

	if (node.type === "UnaryOperation" && node.operator === "!") {
		return needsNoPayment(node.subExpression as ASTNode, !truth, scope)
	}
	if (node.type !== "BinaryOperation") {
		return truth && callerLookup(node, scope) !== undefined
	}

	const left = node.left as ASTNode
	const right = node.right as ASTNode
	if (node.operator === "&&" || node.operator === "||") {
		const sides = [left, right].map((side) => needsNoPayment(side, truth, scope))
		return (node.operator === "&&") === truth ? sides.includes(true) : !sides.includes(false)
	}

	const isEqual = node.operator === "==" || node.operator === "!="
	if (isEqual) {
		if ((node.operator === "==") !== truth) {
			return false
		}
		const isOwnAccount = [left, right].some((side) => isAccount(scope.originOf(side)))
		// An allowance without limit, or an amount of zero.
		const isUnlimited = callerLookup(left, scope) ?? callerLookup(right, scope)
		const isZero = [left, right].some((side) => scope.originOf(side).isZero)
		return isOwnAccount || isUnlimited !== undefined || isZero
	}

	// `current < type(uint256).max` is false, or `amount > 0` is false.
	const isLookup = (callerLookup(left, scope) ?? callerLookup(right, scope)) !== undefined
	const isPositive = node.operator === ">" && Boolean(scope.originOf(right).isZero)
	return !truth && ((isLookup && node.operator === "<") || isPositive)
}

/** `require(token.balanceOf(address(this)) >= before + fee)`: the funds have to come back. */
export function requiresRepayment(condition: ASTNode, truth: boolean, scope: Scope): boolean {
	const node = unwrapParens(condition)
	if (node.type !== "BinaryOperation") {
		return false
	}

	const sides = [node.left as ASTNode, node.right as ASTNode]
	if (node.operator === "&&" && truth) {
		return sides.some((side) => requiresRepayment(side, truth, scope))
	}

	const [left, right] = sides.map((side) => scope.originOf(side))
	const isMinimum = [">", ">="].includes(node.operator) === truth
	if (!["<", "<=", ">", ">="].includes(node.operator)) {
		return false
	}
	const [larger, smaller] = isMinimum ? sides : [sides[1], sides[0]]
	return (
		(Boolean(left.isWholeBalance && right.isWholeBalance) &&
			(isMinimum ? left : right).kind === "call") ||
		// `require(balance0 * balance1 >= reserve0 * reserve1)`: what the contract holds may not drop
		// below what it keeps on record.
		(holdsBalances(larger, scope) && isRecord(smaller, scope))
	)
}

const ARITHMETIC_OPERATORS = new Set(["+", "-", "*", "/"])

/** `uint256(reserve0)`: the value inside a type conversion. */
function unwrapConversion(node: ASTNode): ASTNode {
	const current = unwrapParens(node)
	const callee = current.type === "FunctionCall" ? current.expression : undefined
	const isConversion =
		current.type === "FunctionCall" &&
		current.arguments.length === 1 &&
		(callee?.type === "ElementaryTypeName" ||
			(callee?.type === "Identifier" && /^u?int\d*$/.test(callee.name)))
	return isConversion ? unwrapConversion(current.arguments[0] as ASTNode) : current
}

/** Stored values and numbers only, such as `uint256(reserve0) * reserve1 * 1e6`. */
function isRecord(node: ASTNode, scope: Scope): boolean {
	let hasState = false
	const visit = (expression: ASTNode): boolean => {
		const current = unwrapConversion(expression)
		if (current.type === "BinaryOperation" && ARITHMETIC_OPERATORS.has(current.operator)) {
			return visit(current.left as ASTNode) && visit(current.right as ASTNode)
		}
		const { kind } = scope.originOf(current)
		hasState ||= kind === "state"
		return kind === "state" || kind === "constant"
	}
	return visit(node) && hasState
}

/**
 * The contract's own balances, which may only grow the value, as in Uniswap V2's
 * `(balance0 * 1000 - amount0In * 3) * (balance1 * 1000 - amount1In * 3)`. A value that the
 * caller picks may only make it smaller.
 */
function holdsBalances(node: ASTNode, scope: Scope): boolean {
	let hasBalance = false
	const visit = (expression: ASTNode, grows: boolean): boolean => {
		const current = unwrapConversion(expression)
		if (current.type === "BinaryOperation" && ARITHMETIC_OPERATORS.has(current.operator)) {
			const flips = current.operator === "-" || current.operator === "/"
			return (
				visit(current.left as ASTNode, grows) &&
				visit(current.right as ASTNode, flips ? !grows : grows)
			)
		}
		if (!grows) {
			return true
		}
		const origin = scope.originOf(current)
		hasBalance ||= Boolean(origin.isWholeBalance)
		return Boolean(origin.isWholeBalance) || ["constant", "state"].includes(origin.kind)
	}
	return visit(node, true) && hasBalance
}
