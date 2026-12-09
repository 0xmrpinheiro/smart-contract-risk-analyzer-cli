import { createFinding } from "../core/analyzer"
import { type ASTNode, unwrapParens, walkAst } from "../core/ast"
import { type CallTarget, type ContractModel, resolveModifier } from "../core/contract-model"
import { changesState, findStop } from "../core/effects"
import { Scope } from "../core/scope"
import { getLowLevelCall, getWriteTargets } from "../core/syntax"
import type { Finding, FunctionMetadata, RuleDefinition } from "../core/types"
import { type FunctionTarget, findingTarget, getFunctionTargets, viewsOf } from "./helpers"

const REENTRANCY_GUARD_RE = /no(n|_)*reentran|reentrancy_?(guard|lock)|^_*(mutex|lock|locked)$/i

/** Tokens are called with empty hands: they get no ether and rarely call back. */
const TOKEN_CALL_RE =
	/^(try)?(safe|force)(Transfer|TransferFrom|Approve|IncreaseAllowance|DecreaseAllowance)$/i

export const externalCallBeforeStateUpdateRule: RuleDefinition = {
	id: "external-call-before-state-update",
	title: "Low-level call before state update",
	summary: "Flags functions that make a low-level call and change stored state afterwards.",
	severity: "medium",
	confidence: "medium",
	category: "reentrancy",
	remediation: "Apply checks-effects-interactions and update critical state before external calls.",
	docs: {
		flags: [
			"A low-level `call` or `delegatecall` (also the old `call.value()` form and `call` in inline assembly) that is followed by a write to stored state. This is the usual reentrancy pattern.",
			"The call or the write may be in the function, in an internal helper it uses, or in a modifier that runs after it.",
			"Writes through storage pointers, nested and inherited mappings, `sstore` in assembly, and a call result stored straight into a state variable.",
		],
		ignores: [
			"Writes that happen before the call (the checks-effects-interactions order).",
			"Functions with a `nonReentrant` style modifier, or a lock variable that is checked and set before the call and reset after it. A modifier with such a name that only adds to a counter, and checks nothing, does not count.",
			"`staticcall`, `send` and `transfer`, calls through a contract interface, and `safeTransfer` style helpers in a library.",
			"Constructors, and branches that return before any write.",
			"It looks at one function and the code it uses. It does not follow a call back into a different function of the contract (cross-function or read-only reentrancy).",
		],
	},
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			const found = viewsOf(target)
				.map((view) => ({ view, risky: isProtected(view) ? undefined : findRiskyCall(view) }))
				.find(({ risky }) => risky)

			if (found?.risky) {
				findings.push(
					createFinding(target.file, externalCallBeforeStateUpdateRule, found.risky, {
						...findingTarget(target),
						message: `Function ${found.view.label} makes a low-level call before it updates stored state.`,
					}),
				)
			}
		}

		return findings
	},
}

function isProtected({ fn, model, contract }: FunctionTarget): boolean {
	// Code outside cannot call back into a contract that is still being created.
	if (fn.isConstructor || isLock(fn.node.body, Scope.forFunction(model, contract, fn))) {
		return true
	}

	return modifiersOf(fn, model).some(({ name, target }) => {
		return isNamedLock(name, target) || (target && isLock(target.fn.node.body, scopeOf(target)))
	})
}

/**
 * A lock by its name. When its code is known, it has to set something: a counter that it never
 * checks locks nothing.
 */
function isNamedLock(name: string, target: CallTarget | undefined): boolean {
	const body = target?.fn.node.body
	return REENTRANCY_GUARD_RE.test(name) && (!target || (changesState(body) && !onlyCounts(body)))
}

/** `modifier nonReentrant() { calls++; _; }`: it adds to numbers, and does nothing else. */
function onlyCounts(body: unknown): boolean {
	let counts = 0
	let isOther = false
	walkAst(body, ({ node }) => {
		const isCount =
			(node.type === "UnaryOperation" && ["++", "--"].includes(node.operator)) ||
			(node.type === "BinaryOperation" && ["+=", "-="].includes(node.operator))
		if (isCount) {
			counts += 1
			return
		}
		// A write, a check, a helper or assembly.
		isOther ||=
			getWriteTargets(node).length > 0 ||
			["IfStatement", "RevertStatement", "InlineAssemblyStatement"].includes(node.type) ||
			(node.type === "FunctionCall" && node.expression.type === "Identifier")
	})
	return counts > 0 && !isOther
}

function modifiersOf(
	fn: FunctionMetadata,
	model: ContractModel | undefined,
): Array<{ name: string; target: CallTarget | undefined }> {
	return fn.modifiers.map(({ name }) => ({ name, target: model && resolveModifier(model, name) }))
}

function scopeOf({ fn, contract, model }: CallTarget): Scope {
	return Scope.forFunction(model, contract, fn)
}

/** `require(!busy); busy = true; ..; busy = false;` around the calls or around `_`. */
function isLock(root: unknown, rootScope: Scope): boolean {
	const checks: Array<{ condition: ASTNode; truth: boolean; scope: Scope }> = []
	const before = new Map<string, string>()
	const after = new Map<string, string>()
	let called = false
	let left = 200

	const scan = (body: unknown, scope: Scope, depth: number): void => {
		walkAst(body, ({ node }) => {
			scope.declare(node)
			called ||= isRisky(node) || isPlaceholder(node)

			const check = called ? undefined : readCheck(node, scope)
			if (check) {
				checks.push({ ...check, scope })
			}

			if (node.type === "BinaryOperation" && node.operator === "=") {
				const name = nameOfLock(node.left as ASTNode, scope)
				const value = constantOf(node.right as ASTNode, scope)
				if (name && value) {
					;(called ? after : before).set(name, value)
				}
			}

			// `_before(); _; _after();`
			const helper =
				node.type === "FunctionCall" && node.arguments.length === 0 && depth < 3 && left > 0
					? scope.resolve(node)?.target
					: undefined
			if (helper) {
				left -= 1
				scan(helper.fn.node.body, scopeOf(helper), depth + 1)
			}
		})
	}
	scan(root, rootScope, 0)

	return [...before].some(([name, locked]) => {
		const open = after.get(name)
		return (
			open !== undefined &&
			open !== locked &&
			checks.some(({ condition, truth, scope }) =>
				rejects(condition, truth, { name, locked, open }, scope),
			)
		)
	})
}

function isPlaceholder(node: ASTNode): boolean {
	return node.type === "Identifier" && node.name === "_"
}

/** A condition that must have the given truth value for the code to go on. */
function readCheck(
	node: ASTNode,
	scope: Scope,
): { condition: ASTNode; truth: boolean } | undefined {
	if (node.type === "IfStatement") {
		return findStop(node.trueBody as ASTNode, scope) === "revert"
			? { condition: node.condition as ASTNode, truth: false }
			: undefined
	}

	const isRequire =
		node.type === "FunctionCall" &&
		node.expression.type === "Identifier" &&
		node.expression.name === "require"
	return isRequire && node.arguments.length > 0
		? { condition: node.arguments[0] as ASTNode, truth: true }
		: undefined
}

/** Whether the condition stops a second entry while the variable holds its locked value. */
function rejects(
	condition: ASTNode,
	truth: boolean,
	lock: { name: string; locked: string; open: string },
	scope: Scope,
): boolean {
	const node = unwrapParens(condition)

	if (node.type === "UnaryOperation" && node.operator === "!") {
		return rejects(node.subExpression as ASTNode, !truth, lock, scope)
	}

	if (node.type === "Identifier" || node.type === "IndexAccess") {
		return nameOfLock(node, scope) === lock.name && lock.locked === String(!truth)
	}

	if (node.type !== "BinaryOperation") {
		return false
	}

	const sides = [unwrapParens(node.left as ASTNode), unwrapParens(node.right as ASTNode)]
	if (node.operator === "&&" || node.operator === "||") {
		const results = sides.map((side) => rejects(side, truth, lock, scope))
		// Both parts have to hold, so one that rejects is enough.
		return (node.operator === "&&") === truth ? results.includes(true) : !results.includes(false)
	}

	if (node.operator !== "==" && node.operator !== "!=") {
		return false
	}

	const other = sides.findIndex((side) => nameOfLock(side, scope) !== lock.name)
	const value = other >= 0 ? constantOf(sides[other], scope) : undefined
	const isCompared = other >= 0 && nameOfLock(sides[1 - other], scope) === lock.name
	const mustBeEqual = (node.operator === "==") === truth
	return isCompared && value === (mustBeEqual ? lock.open : lock.locked)
}

function constantOf(node: ASTNode, scope: Scope): string | undefined {
	switch (node.type) {
		case "BooleanLiteral":
			return String(node.value)
		case "NumberLiteral":
			return node.number
		case "Identifier":
			return scope.originOf(node).kind === "constant" ? node.name : undefined
		default:
			return undefined
	}
}

/** A stored variable, or the caller's own entry in it. */
function nameOfLock(node: ASTNode, scope: Scope): string | undefined {
	const slot = scope.slotOf(node)
	const isLock = slot?.variable && !slot.member && slot.keys.every((key) => key.kind === "caller")
	return isLock ? `${slot.variable} ${slot.keys.length}` : undefined
}

/** Walks the statements in the order they run and finds a call that a write follows. */
function findRiskyCall(target: FunctionTarget): ASTNode | undefined {
	const scope = Scope.forFunction(target.model, target.contract, target.fn)
	let risky: ASTNode | undefined

	/** Takes the first call made so far and returns it, or the first one in the statement. */
	const run = (node: ASTNode, made: ASTNode | undefined): ASTNode | undefined => {
		if (risky) {
			return made
		}

		switch (node.type) {
			case "Block": {
				let current = made
				for (const statement of node.statements as ASTNode[]) {
					current = run(statement, current)
				}
				return current
			}
			case "UncheckedStatement":
				return run(node.block, made)
			case "IfStatement": {
				const before = run(node.condition as ASTNode, made)
				const [first, second] = [node.trueBody, node.falseBody].map((branch) => {
					if (!branch) {
						return before
					}
					const after = run(branch as ASTNode, before)
					return findStop(branch as ASTNode, scope) ? undefined : after
				})
				return first ?? second
			}
			default:
				return visit(node, made)
		}
	}

	const visit = (root: ASTNode, made: ASTNode | undefined): ASTNode | undefined => {
		const inner = innerStatements(root)
		if (inner) {
			return inner.reduce<ASTNode | undefined>((current, part) => run(part, current), made)
		}

		let current = made
		let writes = false

		walkAst(root, ({ node }) => {
			scope.declare(node)

			if (isRisky(node)) {
				current ??= node
			} else if (node.type === "FunctionCall") {
				const callee = scope.resolve(node)?.target
				const helper =
					callee && callee.fn !== target.fn ? summarize(callee) : { calls: false, writes: false }
				if (helper.writes) {
					risky ??= current
				}
				if (helper.calls) {
					current ??= node
				}
			} else if (isAssemblyWrite(node)) {
				risky ??= current
			}

			// `x = t.call()` writes after its call.
			writes ||= getWriteTargets(node).some((written) => scope.slotOf(written))
		})

		if (writes) {
			risky ??= current
		}
		return current
	}

	let made = target.fn.node.body ? run(target.fn.node.body, undefined) : undefined
	for (const { name, target: modifier } of modifiersOf(target.fn, target.model).reverse()) {
		if (modifier && !/initializ/i.test(name)) {
			made = runAfterPlaceholder(modifier, made, (call) => {
				risky ??= call
			})
		}
	}
	return risky
}

/** The code of a modifier that runs after the function. */
function runAfterPlaceholder(
	modifier: CallTarget,
	made: ASTNode | undefined,
	report: (call: ASTNode) => void,
): ASTNode | undefined {
	const scope = scopeOf(modifier)
	let isAfter = false
	let current = made

	walkAst(modifier.fn.node.body, ({ node }) => {
		scope.declare(node)
		if (isPlaceholder(node)) {
			isAfter = true
			return
		}

		const isWrite =
			isAssemblyWrite(node) || getWriteTargets(node).some((written) => scope.slotOf(written))
		if (isAfter && isWrite && current) {
			report(current)
		}
		if (isRisky(node)) {
			current ??= node
		}
	})

	return current
}

/** The parts of a loop or try statement, in order. */
function innerStatements(node: ASTNode): ASTNode[] | undefined {
	const parts =
		node.type === "ForStatement"
			? [node.initExpression, node.conditionExpression, node.body, node.loopExpression]
			: node.type === "WhileStatement" || node.type === "DoWhileStatement"
				? [node.condition, node.body]
				: node.type === "TryStatement"
					? [node.expression, node.body, ...node.catchClauses.map((clause) => clause.body)]
					: undefined

	return parts?.filter((part) => part) as ASTNode[] | undefined
}

/** staticcall cannot change state, and send forwards too little gas to re-enter. */
function isRisky(node: ASTNode): boolean {
	if (node.type === "AssemblyCall") {
		return ["call", "delegatecall", "callcode"].includes(node.functionName)
	}

	const kind = getLowLevelCall(node)?.kind
	return kind === "call" || kind === "delegatecall"
}

function isAssemblyWrite(node: ASTNode): boolean {
	return node.type === "AssemblyCall" && node.functionName === "sstore"
}

interface Summary {
	calls: boolean
	writes: boolean
	callees: CallTarget[]
}

type Summaries = WeakMap<object, Map<FunctionMetadata, Summary>>

// The same function may use other code in a contract that inherits it.
const ownSummaries: Summaries = new WeakMap()
const fullSummaries: Summaries = new WeakMap()

function summariesOf(all: Summaries, { model }: CallTarget): Map<FunctionMetadata, Summary> {
	const known = all.get(model) ?? new Map<FunctionMetadata, Summary>()
	all.set(model, known)
	return known
}

/** Whether a helper function, with everything it uses, makes a low-level call or changes state. */
function summarize(target: CallTarget): Summary {
	const known = summariesOf(fullSummaries, target).get(target.fn)
	if (known) {
		return known
	}

	const full: Summary = { calls: false, writes: false, callees: [] }
	const queue = [target]
	const seen = new Set([target.fn])

	for (const current of queue) {
		const own = isHarmless(current) ? undefined : summarizeOwn(current)
		full.calls ||= Boolean(own?.calls)
		full.writes ||= Boolean(own?.writes)
		for (const callee of own?.callees ?? []) {
			if (!seen.has(callee.fn)) {
				seen.add(callee.fn)
				queue.push(callee)
			}
		}
	}

	summariesOf(fullSummaries, target).set(target.fn, full)
	return full
}

/** Locked code, and token transfers written as a library. */
function isHarmless({ fn, contract, model }: CallTarget): boolean {
	return (
		modifiersOf(fn, model).some(({ name, target }) => isNamedLock(name, target)) ||
		((contract?.kind === "library" || fn.kind === "free") && TOKEN_CALL_RE.test(fn.name))
	)
}

function summarizeOwn(target: CallTarget): Summary {
	const known = summariesOf(ownSummaries, target).get(target.fn)
	if (known) {
		return known
	}

	const summary: Summary = { calls: false, writes: false, callees: [] }
	const scope = scopeOf(target)
	walkAst(target.fn.node.body, ({ node }) => {
		scope.declare(node)
		summary.calls ||= isRisky(node)
		summary.writes ||=
			isAssemblyWrite(node) || getWriteTargets(node).some((written) => scope.slotOf(written))

		const callee = node.type === "FunctionCall" ? scope.resolve(node)?.target : undefined
		if (callee) {
			summary.callees.push(callee)
		}
	})

	summariesOf(ownSummaries, target).set(target.fn, summary)
	return summary
}
