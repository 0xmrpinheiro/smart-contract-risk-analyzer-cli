import { createFinding, signatureSpan } from "../core/analyzer"
import {
	type Effects,
	type TransferEffect,
	type WriteEffect,
	collectEffects,
} from "../core/effects"
import { type Origin, isAccount } from "../core/scope"
import type { Confidence, RuleDefinition, Severity } from "../core/types"
import {
	type FunctionTarget,
	findingTarget,
	getFunctionTargets,
	isExternallyReachable,
	isMutableFunction,
} from "./helpers"

const SENSITIVE_STATE_RE =
	/^_*(owner|admin|guardian|govern(or|ance)|operator|minter|authority|implementation|treasury|paused|pauser|contractOwner)$/i
/** Stored lists of people with special rights. */
const AUTHORITY_STATE_RE =
	/(admin|owner|minter|operator|role|authori[sz]ed|whitelist|allowlist|keeper|guardian|governor|manager|signer)/i
const SWITCH_STATE_RE = /(enabled|active|paused|live)$/i
const CREDIT_STATE_RE = /(bal|share|credit)/i
const SENSITIVE_NAME_RE =
	/^_*(safe)?(mint|burn|withdraw|sweep|rescue|pause|unpause|upgrade|set|update|destroy|transferOwnership|grantRole|revokeRole)/i

interface Problem {
	reason: string
	severity?: Severity
	confidence?: Confidence
}

const HINT: Omit<Problem, "reason"> = { severity: "medium", confidence: "low" }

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
				!(isExternallyReachable(target) || isOpenUpgradeHook(target)) ||
				!isMutableFunction(target)
			) {
				continue
			}

			const effects = collectEffects(target.model, target.contract, target.fn)
			const problem = [...(effects.guarded ? [] : [effects]), ...effects.earlyExits]
				.flatMap((path) => findProblems(target, path))
				.sort((left, right) => Number(isHint(left)) - Number(isHint(right)))
				.at(0)

			if (problem) {
				findings.push(
					createFinding(target.file, missingAccessControlRule, target.fn.node, {
						...findingTarget(target),
						message: `Function ${target.label} ${problem.reason}, and no access check was found.`,
						severity: problem.severity,
						confidence: problem.confidence,
						span: signatureSpan(target.file.content, target.fn.node),
					}),
				)
			}
		}

		return findings
	},
}

function isHint(problem: Problem): boolean {
	return problem.confidence === "low"
}

/** An `_authorizeUpgrade` that checks nothing opens the inherited upgrade function. */
function isOpenUpgradeHook(target: FunctionTarget): boolean {
	return target.fn.kind === "function" && target.fn.name === "_authorizeUpgrade"
}

function findProblems(target: FunctionTarget, effects: Effects): Problem[] {
	const problems: Problem[] = []
	const add = (reason: string, rating: Omit<Problem, "reason"> = {}): void => {
		problems.push({ reason, ...rating, ...(effects.possiblyGuarded ? HINT : {}) })
	}

	if (isOpenUpgradeHook(target)) {
		add("allows every upgrade")
		return problems
	}

	if (effects.isTruncated) {
		add("calls code that is too deep to check", HINT)
	}

	if (effects.selfdestruct) {
		add("can run selfdestruct")
	}

	for (const { kind, target: called, hasParamArgument } of effects.calls) {
		const isChosen =
			called.kind === "param" ||
			(kind === "delegatecall" && !["constant", "self"].includes(called.kind))
		const isPayout = kind === "call" && effects.callerPays && !hasParamArgument

		if (isChosen && !isPayout && !isRecordedFor(called, effects)) {
			add(`makes a low-level ${kind} to an address that is not fixed`)
		}
	}

	for (const write of effects.writes) {
		const name = write.variable || "stored state"
		const rating = rateWrite(write, effects)
		if (rating) {
			add(`changes ${name}`, rating)
		}
	}

	if (effects.callerPays) {
		return problems
	}

	for (const transfer of effects.transfers) {
		const { recipient, source, amount } = transfer

		if (source.kind === "param" && !effects.transfers.some((other) => returns(other, transfer))) {
			add("moves funds between addresses the caller chooses")
		} else if (recipient.kind === "param" && !isRecordedFor(recipient, effects)) {
			if (!effects.transfers.some((other) => returns(transfer, other))) {
				add("moves funds between addresses the caller chooses")
			}
		} else if (recipient.kind === "caller" && source.kind === "self" && !effects.knowsCaller) {
			// A fixed reward for whoever calls is common, and other code may check the caller.
			const isFixed = amount && ["state", "constant"].includes(amount.kind)
			const isComputed = effects.passesCaller && amount?.kind === "call"
			if (!isComputed) {
				add("sends funds to whoever calls it", isFixed || effects.passesCaller ? HINT : {})
			}
		}
	}

	for (const write of effects.writes) {
		if (isOtherAccountWrite(write, effects)) {
			add(`changes ${write.variable || "stored state"} for any address`)
		}
	}

	const hidden = effects.unresolvedCalls.find(
		({ name, args }) =>
			SENSITIVE_NAME_RE.test(name) && !args.some((origin) => origin.kind === "caller"),
	)
	if (hidden && target.model && target.model.unresolvedBases.length > 0) {
		add(
			`calls ${hidden.name}, whose code in ${target.model.unresolvedBases.join(", ")} was not found`,
			HINT,
		)
	}

	return problems
}

/** A payout to an account whose own record changes, such as `release(account)`. */
function isRecordedFor(recipient: Origin, effects: Effects): boolean {
	return (
		recipient.id !== undefined &&
		effects.writes.some((write) => write.keys.some((key) => key.id === recipient.id)) &&
		!effects.transfers.some(
			(transfer) => transfer.recipient.id === recipient.id && transfer.amount?.kind === "param",
		)
	)
}

/** True when the second transfer takes back from the account that the first one paid. */
function returns(paid: TransferEffect, back: TransferEffect): boolean {
	return paid.recipient.id !== undefined && paid.recipient.id === back.source.id
}

/** Settings and lists of rights that everyone can change. Undefined when the write is ordinary. */
function rateWrite(write: WriteEffect, effects: Effects): Omit<Problem, "reason"> | undefined {
	const { variable, keys, operator, value } = write
	const isAuthority = SENSITIVE_STATE_RE.test(variable)
	const isChosen = value?.kind === "param"

	// Someone who pays may become the highest bidder, but not the owner.
	if (effects.callerPays && !isAuthority) {
		return undefined
	}

	if (keys.length === 0) {
		if (["=", "delete"].includes(operator) && (isAuthority || (operator === "=" && isChosen))) {
			return {}
		}
		if (operator === "push" && isChosen && AUTHORITY_STATE_RE.test(variable)) {
			return {}
		}
		return operator === "=" && SWITCH_STATE_RE.test(variable) ? HINT : undefined
	}

	const byCaller = keys.some(isAccount)
	const isGrant = operator === "=" && !value?.isZero && AUTHORITY_STATE_RE.test(variable)

	if (byCaller) {
		const isSelfGrant = isGrant && keys.length === 1 && (isChosen || value?.kind === "constant")
		const isSelfCredit = operator === "+=" && isChosen && CREDIT_STATE_RE.test(variable)
		return isSelfGrant || isSelfCredit ? (effects.passesCaller ? HINT : {}) : undefined
	}

	// `price[id] = newPrice`
	if (operator === "=" && isChosen && keys.some((key) => key.kind === "param" && !key.isAddress)) {
		return isGrant || /(price|fee|rate)/i.test(variable) ? {} : HINT
	}

	return undefined
}

function isOtherAccountWrite(write: WriteEffect, effects: Effects): boolean {
	const { variable, keys, operator, value, isDecrease } = write
	if (keys.some(isAccount)) {
		return false
	}

	const account = keys.find((key) => key.kind === "param" && key.isAddress)
	if (isDecrease) {
		// Not a payout to the same account.
		const isPaid = account && effects.transfers.some(({ recipient }) => recipient.id === account.id)
		const isBalance = keys.some((key) => key.kind === "state") && /bal/i.test(variable)
		return (Boolean(account) || isBalance) && !isPaid
	}

	const isGrant = !value?.isZero && AUTHORITY_STATE_RE.test(variable)
	return (
		Boolean(account) &&
		["=", "+="].includes(operator) &&
		(value?.kind === "param" || (isGrant && value?.kind === "constant"))
	)
}
