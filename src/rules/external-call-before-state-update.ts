import { createFinding } from "../core/analyzer"
import type { ASTNode } from "../core/ast"
import { getLowLevelCall, getWriteTargets } from "../core/effects"
import type { Finding, RuleDefinition } from "../core/types"
import { findingTarget, getFunctionTargets, scopeOf, walkFunction } from "./helpers"

const REENTRANCY_GUARD_RE = /nonreentrant|reentrancyguard|^lock$/i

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
			if (target.fn.modifiers.some((modifier) => REENTRANCY_GUARD_RE.test(modifier.name))) {
				continue
			}

			const scope = scopeOf(target)
			const calls: ASTNode[] = []
			let lastWrite = -1

			walkFunction(target, ({ node }) => {
				const call = getLowLevelCall(node)

				// staticcall cannot change state, and send forwards too little gas to re-enter.
				if (call?.kind === "call" || call?.kind === "delegatecall") {
					calls.push(node)
				}

				if (getWriteTargets(node).some((written) => scope.slotOf(written))) {
					lastWrite = Math.max(lastWrite, endOf(node))
				}
			})

			// `x = t.call()` ends where its call ends, and the write happens second.
			const risky = calls.find((call) => lastWrite >= endOf(call))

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

function endOf(node: ASTNode): number {
	return node.range?.[1] ?? 0
}
