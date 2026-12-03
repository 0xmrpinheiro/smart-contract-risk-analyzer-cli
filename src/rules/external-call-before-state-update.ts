import { createFinding } from "../core/analyzer"
import { type ASTNode, type FunctionCall, walkAst } from "../core/ast"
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
	const checks = new Map<string, Set<string>>()
	const before = new Map<string, string>()
	const after = new Map<string, string>()
	let called = false

	walkAst(body, ({ node }) => {
		called ||= isRisky(node) || (node.type === "Identifier" && node.name === "_")

		for (const [name, values] of valuesInCheck(node, scope)) {
			if (!called && !before.has(name)) {
				checks.set(name, new Set([...(checks.get(name) ?? []), ...values]))
			}
		}

		if (node.type === "BinaryOperation" && node.operator === "=") {
			const name = nameOfSlot(node.left as ASTNode, scope)
			const value = constantOf(node.right as ASTNode, scope)
			if (name && value && checks.has(name)) {
				;(called ? after : before).set(name, value)
			}
		}
	})

	// The value is changed first and put back last, and the check looks for one of the two.
	return [...before].some(([name, first]) => {
		const last = after.get(name)
		const wanted = checks.get(name)
		return last !== undefined && last !== first && (wanted?.has(first) || wanted?.has(last))
	})
}

/** Stored variables that `require(..)` or `if (..)` compares, with the values they are compared to. */
function valuesInCheck(node: ASTNode, scope: Scope): Map<string, string[]> {
	const condition =
		node.type === "IfStatement"
			? node.condition
			: node.type === "FunctionCall" &&
					node.expression.type === "Identifier" &&
					node.expression.name === "require"
				? node.arguments[0]
				: undefined
	const found = new Map<string, string[]>()

	walkAst(condition, ({ node: inner, parent }) => {
		const name = nameOfSlot(inner, scope)
		if (!name) {
			return
		}

		const sides = parent?.type === "BinaryOperation" ? [parent.left, parent.right] : []
		const values = sides.flatMap((side) => constantOf(side as ASTNode, scope) ?? [])
		found.set(name, [...values, "true", "false"])
	})

	return found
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
