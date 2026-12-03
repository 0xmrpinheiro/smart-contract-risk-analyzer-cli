import { type ASTNode, type FunctionCall, unwrapParens, walkAst } from "./ast"
import { type Scope, isAccount } from "./scope"
import { getCallName, pathOf, unwrapCallee } from "./syntax"

/** What is known about the caller once a check has passed. */
export interface Proof {
	/** Only some callers get here. */
	guarded: boolean
	/** Names that are the caller, or an account that agreed. */
	callerNames: string[]
}

export const NO_PROOF: Proof = { guarded: false, callerNames: [] }
const GUARDED: Proof = { guarded: true, callerNames: [] }

/** Numbers that ordinary users have too, so a minimum does not make them an authority. */
const VALUE_NAME_RE =
	/bal|allow|amount|deposit|stake|share|nonce|time|last|count|claim|vote|credit|debt|reward|point/i
const AUTHORITY_WORD_RE = /(owner|role|auth|admin|access|only|cancall|approved|permission)(?!less)/i
const LOOKUP_NAME_RE = /^_*(contains|has|is|can)(?=[A-Z_]|$)/
const OTHER_LOOKUP_RE =
	/contract|block|black|paus|frozen|freez|ban|sanction|exclu|human|eoa|empty|zero|claim|vote/i
/** Calls that say whether a signature or proof is valid. */
const PROOF_CALL_RE =
	/^_*(isValid\w*Signature\w*|verify((Multi)?Proof|Calldata|Sig(nature)?|Merkle|Tx|Claim)?\w{0,8})$/
const VALUE_CHECK_RE = /^_*verify\w*(Fee|Amount|Price|Limit|Max|Min|Param|Input|Config)/

/** Both hold. */
export function both(left: Proof, right: Proof): Proof {
	return {
		guarded: left.guarded || right.guarded,
		callerNames: [...left.callerNames, ...right.callerNames],
	}
}

/** Only one of the two is known to hold. */
export function either(left: Proof, right: Proof): Proof {
	if (left.guarded && right.guarded) {
		return GUARDED
	}

	if (left.guarded || right.guarded) {
		// `owner == msg.sender || isOperator[owner][msg.sender]`: owner agreed either way.
		return { guarded: false, callerNames: left.guarded ? right.callerNames : left.callerNames }
	}

	return {
		guarded: false,
		callerNames: left.callerNames.filter((name) => right.callerNames.includes(name)),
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
		const initial = scope.locals.get(node.name)?.initial
		if (initial) {
			return readGuard(initial, truth, scope, fuel)
		}
	}

	if (node.type === "FunctionCall") {
		return readCall(node, truth, scope, fuel)
	}

	return truth && callerLookup(node, scope) !== undefined ? GUARDED : NO_PROOF
}

function readEquality(
	left: ASTNode,
	right: ASTNode,
	equal: boolean,
	scope: Scope,
	fuel: { left: number },
): Proof {
	const sides = [unwrapParens(left), unwrapParens(right)]

	for (const [side, other] of [sides, [sides[1], sides[0]]]) {
		if (equal && isAccount(scope.originOf(side))) {
			return readOperand(other, scope)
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
	}

	return NO_PROOF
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

	const onLeft = callerLookup(left, scope)
	const lookup = onLeft ?? callerLookup(right, scope)
	if (lookup === undefined || VALUE_NAME_RE.test(lookup)) {
		return NO_PROOF
	}

	const limit = scope.originOf(onLeft === undefined ? left : right)
	const isMinimum = (operator.startsWith(">") === (onLeft !== undefined)) === truth
	// `x >= 0` holds for everyone, `x > 0` does not.
	const isStrict = (operator.length === 1) === truth
	return limit.kind === "constant" && isMinimum && (isStrict || !limit.isZero) ? GUARDED : NO_PROOF
}

function readCall(node: FunctionCall, truth: boolean, scope: Scope, fuel: { left: number }): Proof {
	const name = getCallName(node) ?? ""
	const args = node.arguments as ASTNode[]
	const returned = scope.returnedBy(node)

	if (returned) {
		const proof = readGuard(returned.expression, truth, returned.scope, fuel)
		const { parameters } = returned.target.fn
		const callerNames = proof.callerNames.flatMap((inner) => {
			const [first, ...rest] = inner.split(".")
			const argument = args[parameters.findIndex((parameter) => parameter.name === first)]
			const path = argument && pathOf(argument)
			return path ? [[path, ...rest].join(".")] : []
		})
		return { guarded: proof.guarded, callerNames }
	}

	if (!truth) {
		return NO_PROOF
	}

	const hasAccount = args.some((argument) => isAccount(scope.originOf(argument)))

	if (AUTHORITY_WORD_RE.test(name) && (args.length === 0 || hasAccount)) {
		return GUARDED
	}

	if (LOOKUP_NAME_RE.test(name) && hasAccount && !OTHER_LOOKUP_RE.test(name)) {
		return GUARDED
	}

	return isProofCall(node) ? readProof(node, scope) : NO_PROOF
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
		const initial = scope.locals.get(node.name)?.initial
		return initial && callerLookup(initial, scope, depth + 1)
	}

	if (node.type === "MemberAccess") {
		const base = callerLookup(node.expression as ASTNode, scope, depth + 1)
		return base === undefined ? undefined : `${base}.${node.memberName}`
	}

	return undefined
}

/** The caller equals this expression: does that limit who may call? */
function readOperand(expression: ASTNode, scope: Scope): Proof {
	const node = unwrapParens(expression)
	const origin = scope.originOf(node)

	if (origin.kind === "param") {
		const path = pathOf(node)
		return { guarded: false, callerNames: path ? [path] : [] }
	}

	// A fixed address written as a constant is a check, a literal such as address(0) is not.
	const limits = ["state", "constant", "call", "self"].includes(origin.kind) && !origin.isSigner
	return { guarded: limits && !containsOnlyLiterals(node), callerNames: [] }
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
				const origin = scope.originOf(part)
				const name = innerIdentifier(part)
				return origin.kind === "param" && origin.isAddress && name ? [name] : []
			})
		: []
	return { guarded: false, callerNames }
}

/** `owner` in `IERC1271(owner)`. */
function innerIdentifier(node: ASTNode): string | undefined {
	const current = unwrapParens(node)
	if (current.type === "FunctionCall" && current.arguments.length === 1) {
		return innerIdentifier(current.arguments[0] as ASTNode)
	}
	return current.type === "Identifier" ? current.name : undefined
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

/** `user != address(0)` where user is the caller: true for every real call. */
export function comparesCallerToZero(condition: ASTNode, scope: Scope): boolean {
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
