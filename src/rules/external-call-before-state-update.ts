import { createFinding } from "../core/analyzer"
import { type ASTNode, type FunctionCall, unwrapParens, walkAst } from "../core/ast"
import { resolveModifier } from "../core/contract-model"
import { findStop } from "../core/effects"
import { Scope } from "../core/scope"
import { getLowLevelCall, getWriteTargets } from "../core/syntax"
import type { Finding, FunctionMetadata, RuleDefinition } from "../core/types"
import { type FunctionTarget, findingTarget, getFunctionTargets } from "./helpers"

const REENTRANCY_GUARD_RE = /no(n|_)*reentran|reentrancy_?(guard|lock)|^_*(mutex|lock|locked)$/i

export const externalCallBeforeStateUpdateRule: RuleDefinition = {
	id: "external-call-before-state-update",
	title: "Low-level call before state update",
	summary: "Flags functions that make a low-level call and change stored state afterwards.",
	severity: "high",
	confidence: "medium",
	category: "reentrancy",
	remediation: "Apply checks-effects-interactions and update critical state before external calls.",
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			const risky = isProtected(target) ? undefined : findRiskyCall(target)

			if (risky) {
				findings.push(
					createFinding(target.file, externalCallBeforeStateUpdateRule, risky, {
						...findingTarget(target),
						message: `Function ${target.label} makes a low-level call before it updates stored state.`,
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

	return fn.modifiers.some(({ name }) => {
		const modifier = model && resolveModifier(model, name)
		return (
			REENTRANCY_GUARD_RE.test(name) ||
			(modifier !== undefined &&
				isLock(
					modifier.fn.node.body,
					Scope.forFunction(modifier.model, modifier.contract, modifier.fn),
				))
		)
	})
}

/** `require(!busy); busy = true; ..; busy = false;` around the calls or around `_`. */
function isLock(body: unknown, scope: Scope): boolean {
	const checks: Array<{ condition: ASTNode; truth: boolean }> = []
	const before = new Map<string, string>()
	const after = new Map<string, string>()
	let called = false

	walkAst(body, ({ node }) => {
		called ||= isRisky(node) || (node.type === "Identifier" && node.name === "_")

		const check = called ? undefined : readCheck(node, scope)
		if (check) {
			checks.push(check)
		}

		if (node.type === "BinaryOperation" && node.operator === "=") {
			const name = nameOfSlot(node.left as ASTNode, scope)
			const value = constantOf(node.right as ASTNode, scope)
			if (name && value) {
				;(called ? after : before).set(name, value)
			}
		}
	})

	return [...before].some(([name, locked]) => {
		const open = after.get(name)
		return (
			open !== undefined &&
			open !== locked &&
			checks.some(({ condition, truth }) =>
				rejects(condition, truth, { name, locked, open }, scope),
			)
		)
	})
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

	if (node.type === "Identifier") {
		return nameOfSlot(node, scope) === lock.name && lock.locked === String(!truth)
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

	const other = sides.findIndex((side) => nameOfSlot(side, scope) !== lock.name)
	const value = other >= 0 ? constantOf(sides[other], scope) : undefined
	const isCompared = other >= 0 && nameOfSlot(sides[1 - other], scope) === lock.name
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

function nameOfSlot(node: ASTNode, scope: Scope): string | undefined {
	const slot = node.type === "Identifier" ? scope.slotOf(node) : undefined
	return slot && slot.keys.length === 0 ? slot.variable : undefined
}

/** Walks the statements in the order they run and finds a call that a write follows. */
function findRiskyCall(target: FunctionTarget): ASTNode | undefined {
	const scope = Scope.forFunction(target.model, target.contract, target.fn)
	let risky: ASTNode | undefined

	/** Takes the calls made so far and returns the calls made after the statement. */
	const run = (node: ASTNode, made: ASTNode[]): ASTNode[] => {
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
				const paths = [node.trueBody, node.falseBody].map((branch) => {
					if (!branch) {
						return before
					}
					const after = run(branch as ASTNode, before)
					return findStop(branch as ASTNode, scope) ? [] : after
				})
				return [...new Set(paths.flat())]
			}
			default:
				return visit(node, made)
		}
	}

	const visit = (root: ASTNode, made: ASTNode[]): ASTNode[] => {
		const inner = innerStatements(root)
		if (inner) {
			return inner.reduce((current, part) => run(part, current), made)
		}

		const current = [...made]
		let writes = false

		walkAst(root, ({ node }) => {
			scope.declare(node)

			if (isRisky(node)) {
				current.push(node)
			} else if (node.type === "FunctionCall") {
				const helper = summarize(node, scope, [target.fn])
				if (helper.writes && current.length > 0) {
					risky ??= current[0]
				}
				if (helper.calls) {
					current.push(node)
				}
			}

			// `x = t.call()` writes after its call.
			writes ||= getWriteTargets(node).some((written) => scope.slotOf(written))
		})

		if (writes && current.length > 0) {
			risky ??= current[0]
		}
		return current
	}

	if (target.fn.node.body) {
		run(target.fn.node.body, [])
	}
	return risky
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
	const kind = getLowLevelCall(node)?.kind
	return kind === "call" || kind === "delegatecall"
}

/** Whether a helper function makes a low-level call or changes stored state. */
function summarize(
	node: FunctionCall,
	from: Scope,
	stack: readonly FunctionMetadata[],
): { calls: boolean; writes: boolean } {
	const summary = { calls: false, writes: false }
	const resolved = from.resolve(node)
	from.budget.left -= 1

	if (!resolved || stack.includes(resolved.target.fn)) {
		return summary
	}
	if (from.budget.left < 0) {
		return { calls: true, writes: true }
	}

	const { fn, contract, model } = resolved.target
	if (fn.modifiers.some(({ name }) => REENTRANCY_GUARD_RE.test(name))) {
		return summary
	}

	const scope = Scope.forFunction(model, contract, fn, resolved.bindings, from)
	walkAst(fn.node.body, ({ node: inner }) => {
		scope.declare(inner)
		summary.calls ||= isRisky(inner)
		summary.writes ||= getWriteTargets(inner).some((written) => scope.slotOf(written))

		if (inner.type === "FunctionCall") {
			const deeper = summarize(inner, scope, [...stack, fn])
			summary.calls ||= deeper.calls
			summary.writes ||= deeper.writes
		}
	})

	return summary
}
