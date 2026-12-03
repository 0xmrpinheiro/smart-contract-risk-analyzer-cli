import { createFinding, signatureSpan } from "../core/analyzer"
import { type Effects, type WriteEffect, collectEffects } from "../core/effects"
import type { Confidence, RuleDefinition, Severity } from "../core/types"
import {
	type FunctionTarget,
	findingTarget,
	getFunctionTargets,
	isExternallyReachable,
	isMutableFunction,
} from "./helpers"

const SENSITIVE_STATE_RE =
	/^_*(owner|admin|guardian|govern(or|ance)|operator|minter|authority|implementation|treasury|paused|pauser)$/i
const SENSITIVE_NAME_RE =
	/^_*(mint|burn|withdraw|sweep|rescue|pause|unpause|upgrade|set|update|destroy|transferOwnership|grantRole|revokeRole)/

interface Problem {
	reason: string
	severity?: Severity
	confidence?: Confidence
}

export const missingAccessControlRule: RuleDefinition = {
	id: "missing-access-control",
	title: "Missing access control on sensitive function",
	summary:
		"Flags public or external functions that let anyone change settings or move someone else's funds.",
	severity: "high",
	confidence: "medium",
	category: "authorization",
	remediation:
		"Protect sensitive state-changing and fund-moving functions with explicit role or ownership checks.",
	run(context) {
		const findings = []

		for (const target of getFunctionTargets(context)) {
			if (
				target.contract?.kind === "library" ||
				target.fn.isConstructor ||
				target.fn.isFallback ||
				!target.contract ||
				!isExternallyReachable(target) ||
				!isMutableFunction(target)
			) {
				continue
			}

			const effects = collectEffects(target.model, target.contract, target.fn)
			const problem = effects.guarded ? undefined : findProblem(target, effects)

			if (problem) {
				findings.push(
					createFinding(target.file, missingAccessControlRule, target.fn.node, {
						...findingTarget(target),
						message: `Function ${target.label} ${problem.reason}, and no access check was found.`,
						severity: problem.severity,
						confidence: effects.possiblyGuarded ? "low" : problem.confidence,
						span: signatureSpan(target.file.content, target.fn.node),
					}),
				)
			}
		}

		return findings
	},
}

function findProblem(target: FunctionTarget, effects: Effects): Problem | undefined {
	if (effects.selfdestruct) {
		return { reason: "can run selfdestruct" }
	}

	const call = effects.calls.find(
		({ kind, target: called }) =>
			["param", "unknown"].includes(called.kind) ||
			(kind === "delegatecall" && !["constant", "self"].includes(called.kind)),
	)
	if (call && !(call.kind === "call" && effects.callerPays && !call.hasParamArgument)) {
		return { reason: `makes a low-level ${call.kind} to an address that is not fixed` }
	}

	const setter = effects.writes.find(isSetter)
	if (setter) {
		return { reason: `changes ${setter.variable || "stored state"}` }
	}

	if (!effects.callerPays) {
		if (
			effects.transfers.some(
				({ recipient, source }) =>
					recipient.kind === "param" ||
					recipient.kind === "unknown" ||
					source.kind === "param" ||
					source.kind === "unknown",
			)
		) {
			return { reason: "moves funds between addresses the caller chooses" }
		}

		const keyed = effects.writes.find((write) => isOtherAccountWrite(write))
		if (keyed) {
			return { reason: `changes ${keyed.variable || "stored state"} for any address` }
		}

		const hidden = effects.unresolvedCalls.find(
			({ name, args }) =>
				SENSITIVE_NAME_RE.test(name) && !args.some((origin) => origin.kind === "caller"),
		)
		if (hidden && target.model && target.model.unresolvedBases.length > 0) {
			return {
				reason: `calls ${hidden.name}, whose code in ${target.model.unresolvedBases.join(", ")} was not found`,
				severity: "medium",
				confidence: "low",
			}
		}
	}

	return undefined
}

/** A single stored value that the caller picks, or an authority variable. */
function isSetter(write: WriteEffect): boolean {
	if (write.keys.length > 0) {
		return false
	}

	return (
		(write.operator === "=" && write.value?.kind === "param") ||
		(["=", "delete"].includes(write.operator) && SENSITIVE_STATE_RE.test(write.variable))
	)
}

function isOtherAccountWrite(write: WriteEffect): boolean {
	return (
		!write.keys.some((key) => key.kind === "caller") &&
		write.keys.some((key) => key.kind === "param" && key.isAddress)
	)
}
