import { createFinding, signatureSpan } from "../core/analyzer"
import { type Effects, type TransferEffect, type WriteEffect, effectsOf } from "../core/effects"
import { type Origin, isAccount } from "../core/scope"
import type { Confidence, RuleDefinition, Severity } from "../core/types"
import {
	type FunctionTarget,
	findingTarget,
	getFunctionTargets,
	isExternallyReachable,
	isMutableFunction,
	viewsOf,
} from "./helpers"

const SENSITIVE_STATE_RE =
	/^_*(owner|admin|guardian|govern(or|ance)|operator|minter|authority|implementation|facet(address)?(es|s)?|treasury|paused|pauser|contractOwner|manager|controller|creator|deployer|oracle)$/i
/** Stored lists of people with special rights or limits. */
const AUTHORITY_STATE_RE =
	/(admin|owner|minter|operator|role|authori[sz]ed|whitelist|allowlist|keeper|guardian|governor|manager|signer|validator|trusted|exclu|exempt|frozen|freez|blacklist|blocklist|blocked|approvals?$|approved)/i
/** Lists that anyone may join for themselves, but where adding someone else grants a right. */
const MEMBER_STATE_RE = /(member|(^|\s)_*has(\s|$))/i
const SWITCH_STATE_RE = /(enabled|active|paused|live|finished|frozen|open)$/i
const CREDIT_STATE_RE = /(bal|share|credit|point|reward)/i
const LIMIT_STATE_RE = /(cap|limit|max|min|fee|price|rate)s?$/i
const SENSITIVE_NAME_RE =
	/^_*(safe)?(mint|burn|withdraw|sweep|rescue|pause|unpause|upgrade|set|update|destroy|transferOwnership|grantRole|revokeRole)/i
/** Standard token bases from OpenZeppelin and Solmate, whose code may not be in the files given. */
const TOKEN_BASE_RE = /^ERC(20|721|1155|4626|6909)(Upgradeable)?$/
const TOKEN_CALL_RE = /^_(safe)?(mint|burn)$/

interface Problem {
	reason: string
	severity?: Severity
	confidence?: Confidence
}

const HINT: Omit<Problem, "reason"> = { severity: "low", confidence: "low" }

export const missingAccessControlRule: RuleDefinition = {
	id: "missing-access-control",
	title: "Missing access control on sensitive function",
	summary:
		"Flags public or external functions that let anyone change settings or move someone else's funds.",
	severity: "medium",
	confidence: "medium",
	category: "authorization",
	remediation:
		"Protect sensitive state-changing and fund-moving functions with explicit role or ownership checks.",
	docs: {
		flags: [
			"A public or external function without an access check that lets anyone change a setting (owner, admin, fee, price, limit, pause switch, list of rights, the facets of a diamond) or take ownership.",
			"Moving funds or balances of an account that the caller chooses, sending the contract's funds to whoever calls, and minting.",
			"A payment that does not cover what the caller gets. An amount that the caller picks, the whole balance, or a setting such as `price = p`, has to be made of what the caller pays, as `amount` is after `balances[msg.sender] -= amount`, or each `values[i]` is when `total += values[i]` has to equal `msg.value`. Paying 1 wei for the whole balance, as in `require(msg.value >= 1 wei); to.transfer(address(this).balance);`, is reported.",
			"A payout to a stored address, such as the owner, a treasury or an immutable, that anyone can start and send again: the amount is one that the caller picks, or one worked out from stored values that the function does not update, as `payable(owner).transfer(collected)` without `collected = 0`. This is a low finding with low confidence. A lock that the function sets and then resets does not count as an update.",
			"A low-level call or `delegatecall` to an address the caller chooses, or a `selfdestruct` that anyone can reach.",
			"An `_authorizeUpgrade` that checks nothing.",
			"Checks that do not limit the caller count as missing: `whenNotPaused`, a check against a parameter, zero or `tx.origin`, a modifier whose code checks nothing or only `require(true)`, an inline assembly test of a call's result or of a stored switch, a signature that is not compared with a stored signer, a check inside a loop over a list the caller passes that may be empty (a loop from zero up to a length that an earlier check keeps at a stored minimum, as `require(v.length >= threshold)` does, runs and counts), or a `_msgSender()` that takes the sender from the calldata without asking who sent it.",
			"When it is less sure, for example when only some paths have a check, or a sensitive call such as `_setFee` goes to a base contract whose code was not found, the finding is low with low confidence. `_mint` and `_burn` of a missing standard token base, such as OpenZeppelin's or Solmate's `ERC20`, `ERC721` or `ERC1155`, are reported as usual.",
		],
		ignores: [
			"Functions with an access check, such as `require(msg.sender == owner)`, `onlyOwner`, a role check, a valid signature or proof, an operation that the caller scheduled, kept under a hash of the caller and the call, or a queued operation that is ready, as in `require(isOperationReady(id))` where `id` is a hash of the call. Clearing the record of that operation is not reported. A check can also be one of several results of a helper, as in `(bool allowed, ) = canCall(msg.sender, ..)`, or be passed to a helper that only joins what it is given, as in `either(src == msg.sender, can[src][msg.sender] == 1)`.",
			"Paying the caller what is stored for the caller, taking funds from the caller, and other bookkeeping that only touches the caller's own entry.",
			"Taking funds from an account that agreed: a callback that is told who calls and has to give a fixed answer, as in `receiver.onFlashLoan(msg.sender, ..) == RETURN_VALUE` of an ERC-3156 flash loan. A callback that is not told who calls proves nothing.",
			"A prize that a draw of block values decides, such as `if (block.timestamp % 15 == 0) payable(msg.sender).transfer(address(this).balance);`, after the caller paid to play. `weak-randomness` reports the draw. If the winner picks the amount, it is still reported.",
			"Sending the whole balance only when it is less than an amount owed, as in `if (amount > balance) token.transfer(to, balance); else token.transfer(to, amount);`: that counts as sending the amount.",
			"A payout to a stored address that the function records, as `released += amount` or `fees = 0` do. Sending all or a share of the balance to stored addresses, as `TokenTimelock.release` does after its release time, or a fixed number such as `payable(treasury).send(1)`: a sweep leaves nothing to send again.",
			"Sending funds that a later check makes come back: the contract's balance has to grow by at least what it sent, or what it holds has to stay at or above what it keeps on record, as in a swap's `require(balance0 * balance1 >= reserve0 * reserve1)`. An amount that the caller picks may only make that check harder to pass.",
			"Spending an allowance that the owner gave the caller, also one kept in a transient slot that OpenZeppelin's `SlotDerivation` derives, as ERC-7674 temporary approvals are, or one that an `allowance(owner, msg.sender)` of the contract works out in a way that is not read.",
			"Internal and private functions, libraries, view and pure functions, constructors and the fallback.",
			"When the code of a modifier or base contract is missing, names such as `onlyOwner` count as checks. A list that anyone can join still counts as a check.",
		],
	},
	run(context) {
		const findings = []

		for (const target of getFunctionTargets(context)) {
			if (
				target.contract?.kind === "library" ||
				target.fn.isConstructor ||
				!target.contract ||
				!(isExternallyReachable(target) || target.fn.isFallback || isOpenUpgradeHook(target)) ||
				!isMutableFunction(target)
			) {
				continue
			}

			const problem = viewsOf(target)
				.flatMap((view) => {
					const effects = effectsOf(view.model, view.contract, view.fn)
					return [...(effects.guarded ? [] : [effects]), ...effects.earlyExits]
						.flatMap((path) => findProblems(view, path))
						.map((found) => ({ ...found, label: view.label }))
				})
				.sort((left, right) => Number(isHint(left)) - Number(isHint(right)))
				.at(0)

			if (problem) {
				findings.push(
					createFinding(target.file, missingAccessControlRule, target.fn.node, {
						...findingTarget(target),
						message: `Function ${problem.label} ${problem.reason}, and no access check was found.`,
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

	for (const { kind, target: called, hasParamArgument, hasRawData, isPaid } of effects.calls) {
		const isChosen =
			called.kind === "param" ||
			(kind === "delegatecall" &&
				!["constant", "self"].includes(called.kind) &&
				!target.fn.isFallback)
		const pays = effects.callerPays || isPaid
		const isPayout = kind === "call" && pays && !hasParamArgument

		if (isChosen && !isPayout && !isRecordedFor(called, effects)) {
			add(`makes a low-level ${kind} to an address that is not fixed`)
		} else if (kind === "call" && hasRawData && called.kind !== "caller") {
			add("makes a low-level call with data the caller chooses")
		}
	}

	for (const write of effects.writes) {
		const rating = rateWrite(write, effects)
		if (rating) {
			add(`changes ${nameOf(write)}`, rating)
		}
	}

	// What the caller pays covers only what comes from it, and a prize that a draw decides.
	const isCovered = (isPaid: boolean | undefined, amount: Origin | undefined): boolean =>
		(effects.callerPays || Boolean(isPaid)) && isPaidFor(amount, effects)

	for (const transfer of effects.transfers) {
		const { recipient, source, amount } = transfer
		const isPrize = transfer.isWon && amount?.kind !== "param"
		if (isCovered(transfer.isPaid, isPrize ? undefined : amount)) {
			continue
		}

		if (source.kind === "param" && !effects.transfers.some((other) => returns(other, transfer))) {
			add("moves funds between addresses the caller chooses")
		} else if (recipient.kind === "param" && !isRecordedFor(recipient, effects)) {
			if (!effects.transfers.some((other) => returns(transfer, other))) {
				add("moves funds between addresses the caller chooses")
			}
		} else if (recipient.kind === "caller" && source.kind === "self") {
			const rating = ratePayout(amount, effects)
			if (rating) {
				add("sends funds to whoever calls it", rating)
			}
		} else if (
			isStoredAddress(recipient) &&
			source.kind === "self" &&
			isPaidAgain(amount) &&
			!isRecorded(effects)
		) {
			// The funds reach the right address, but anyone can send them again and again.
			add("sends funds to a stored address without recording it", HINT)
		}
	}

	for (const write of effects.writes) {
		if (!isCovered(write.isPaid, write.value) && isOtherAccountWrite(write, effects)) {
			add(`changes ${nameOf(write)} for any address`)
		}
	}

	if (effects.callerPays) {
		return problems
	}

	const hidden = effects.unresolvedCalls.find(
		({ name, args }) =>
			SENSITIVE_NAME_RE.test(name) && !args.some((origin) => origin.kind === "caller"),
	)
	const bases = target.model?.unresolvedBases ?? []
	// `_mint` and `_burn` of a standard token do what their names say, even when its code is missing.
	const token = bases.find((base) => TOKEN_BASE_RE.test(base))
	if (hidden && token && TOKEN_CALL_RE.test(hidden.name)) {
		add(`calls ${hidden.name} of ${token}, which changes token balances`)
	} else if (hidden && bases.length > 0) {
		add(`calls ${hidden.name}, whose code in ${bases.join(", ")} was not found`, HINT)
	}

	return problems
}

function nameOf({ variable, member }: WriteEffect): string {
	return member ?? (variable || "stored state")
}

/** A payout to the caller. Undefined when the amount comes from what is stored for the caller. */
function ratePayout(
	amount: Origin | undefined,
	effects: Effects,
): Omit<Problem, "reason"> | undefined {
	// `if (msg.sender.call.value(am)()) { acc[msg.sender] -= am; }` pays the caller from their own record.
	const isOwnFunds =
		amount?.id !== undefined &&
		effects.writes.some(
			({ keys, operator, value }) =>
				keys.some(isAccount) && operator === "-=" && value?.id === amount.id,
		)
	if (isOwnFunds) {
		return undefined
	}

	if (amount && (amount.kind === "param" || amount.isWholeBalance)) {
		// Other code may check the caller.
		return effects.passesCaller ? HINT : {}
	}

	if (effects.knowsCaller || amount?.isForCaller || amount?.isCallerRecord) {
		return undefined
	}

	// `a = orders[id].amt; delete orders[id];`: the funds of a record that the caller picks.
	const record = amount?.chosenRecord
	const isSettled = effects.writes.some(
		(write) =>
			write.variable === record &&
			write.isDecrease &&
			write.keys.some((key) => key.kind === "param"),
	)
	if (isSettled) {
		return effects.passesCaller ? HINT : {}
	}

	// A fixed reward for whoever calls is common.
	const isFixed = amount && ["state", "constant"].includes(amount.kind)
	return isFixed || effects.passesCaller ? HINT : {}
}

/**
 * A payment covers what comes from it. An amount that the caller picks, or the whole balance,
 * has to be made of what the caller pays, as `x` is after `bal[msg.sender] -= x`: paying 1 wei
 * does not buy the whole balance. A check that makes the funds come back covers everything.
 */
function isPaidFor(amount: Origin | undefined, effects: Effects): boolean {
	if (effects.isRepaid || !amount) {
		return true
	}
	const isFree = amount.kind === "param" || Boolean(amount.isWholeBalance)
	if (!isFree || amount.isCallerRecord || amount.isForCaller) {
		return true
	}
	const idsOf = (origin: Origin): string[] =>
		[origin.id, ...(origin.madeOf ?? [])].filter((id): id is string => id !== undefined)
	const paid = new Set(effects.paidWith.flatMap(idsOf))
	return idsOf(amount).some((id) => paid.has(id))
}

/** A fixed address kept in the contract, such as `owner`, `treasury` or an immutable. */
function isStoredAddress(origin: Origin): boolean {
	return (
		origin.kind === "state" ||
		(origin.kind === "constant" && Boolean(origin.id?.startsWith("stored ")) && !origin.isZero)
	)
}

/**
 * An amount that a second call pays again: one that the caller picks, or one worked out from
 * stored values, such as `fees` or `allocation * elapsed / duration`. A fixed number is not
 * reported, and neither is all or a share of the balance: a sweep leaves nothing to send again.
 */
function isPaidAgain(amount: Origin | undefined): boolean {
	if (!amount || amount.isWholeBalance || amount.kind === "constant") {
		return false
	}
	const ids = [amount.id, ...(amount.madeOf ?? [])]
	return (
		amount.kind === "param" ||
		Boolean(amount.includesParam) ||
		amount.kind === "state" ||
		ids.some((id) => id?.startsWith("stored "))
	)
}

/**
 * The function keeps count of what it does, as `released += amount` or `fees = 0` do. A lock
 * that the function sets and sets back, such as `unlocked = 0; _; unlocked = 1;`, keeps no count.
 */
function isRecorded(effects: Effects): boolean {
	const isLock = (write: WriteEffect): boolean => {
		const same = effects.writes.filter(
			(other) => other.variable === write.variable && other.keys.length === 0,
		)
		return same.length >= 2 && same.every((other) => other.value?.kind === "constant")
	}
	return effects.writes.some((write) => !isLock(write))
}

/** A payout to an account whose own record changes, such as `release(account)`. */
function isRecordedFor(recipient: Origin, effects: Effects): boolean {
	return (
		recipient.id !== undefined &&
		effects.writes.some((write) => write.keys.some((key) => key.id === recipient.id)) &&
		!effects.transfers.some(
			(transfer) =>
				transfer.recipient.id === recipient.id &&
				(transfer.amount?.kind === "param" || transfer.amount?.isWholeBalance),
		)
	)
}

/** True when the second transfer takes back from the account that the first one paid. */
function returns(paid: TransferEffect, back: TransferEffect): boolean {
	return paid.recipient.id !== undefined && paid.recipient.id === back.source.id
}

/** Settings and lists of rights that everyone can change. Undefined when the write is ordinary. */
function rateWrite(write: WriteEffect, effects: Effects): Omit<Problem, "reason"> | undefined {
	const { keys, operator, value } = write
	const name = nameOf(write)
	const isAuthority = SENSITIVE_STATE_RE.test(name)
	const isList = AUTHORITY_STATE_RE.test(`${write.variable} ${write.member ?? ""}`)
	const isChosen = value?.kind === "param"
	const isSet = operator === "="

	// Someone who pays may become the highest bidder, but not the owner. A setting that the payer
	// picks has to come from what it pays, which `require(msg.value >= 1 wei); price = p;` does not.
	const isBought = keys.length > 0 || !isSet || !isChosen || isPaidFor(value, effects)
	if ((effects.callerPays || write.isPaid) && isBought && !(isAuthority && keys.length === 0)) {
		return undefined
	}

	if (keys.length === 0) {
		if (["=", "delete"].includes(operator) && (isAuthority || (isSet && isChosen))) {
			return {}
		}
		if (operator === "push" && isChosen) {
			// `plans.push(Plan(msg.sender, price))` adds the caller's own entry.
			const isOwnEntry = effects.knowsCaller || effects.passesCaller || value?.isForCaller
			return isList ? {} : isOwnEntry ? undefined : HINT
		}
		if (["+=", "-="].includes(operator) && isChosen && LIMIT_STATE_RE.test(name)) {
			return {}
		}
		return isSet && SWITCH_STATE_RE.test(name) ? HINT : undefined
	}

	const isTrue = value?.kind === "constant" && !value.isZero
	if (keys.some(isAccount)) {
		// `operatorOf[msg.sender] = operator` names someone else, for the caller's own things.
		const isOwnChoice = value?.isAddress && !/^_*(admin|owner|minter|governor)s?$/i.test(name)
		const isGrant = isTrue || (isChosen && !isOwnChoice)
		const isSelfGrant = isSet && keys.length === 1 && isList && isGrant
		const isAdded = operator === "+=" ? isChosen : isSet && (isChosen || value?.includesParam)
		const isSelfCredit =
			isAdded && !write.isDecrease && keys.length === 1 && CREDIT_STATE_RE.test(name)
		return isSelfGrant || isSelfCredit ? (effects.passesCaller ? HINT : {}) : undefined
	}

	// `price[id] = newPrice`
	const isItem = keys.some((key) => key.kind === "param" && !key.isAddress)
	const isOwn = value?.kind === "caller" || Boolean(value?.isForCaller)
	if (isItem && isSet && isOwn) {
		const isTaken = value?.kind === "caller" && (isList || isAuthority)
		return isTaken && !write.isNew && !effects.knowsCaller ? {} : undefined
	}
	if (isItem && isSet && isChosen && !effects.knowsCaller) {
		return isList || isAuthority || LIMIT_STATE_RE.test(name) ? {} : HINT
	}
	if (isItem && isSet && (isChosen || isTrue)) {
		return isList || isAuthority || SWITCH_STATE_RE.test(name) ? {} : isChosen ? HINT : undefined
	}

	// A payout that follows the stored record.
	const isSettled = effects.transfers.some(({ recipient }) => recipient.kind === "state")
	return isItem && operator === "delete" && !effects.knowsCaller && !isSettled ? HINT : undefined
}

function isOtherAccountWrite(write: WriteEffect, effects: Effects): boolean {
	const { variable, keys, operator, value, isDecrease } = write
	if (keys.some(isAccount)) {
		return false
	}

	const account = keys.find((key) => key.kind === "param" && key.isAddress)
	if (isDecrease) {
		const paid = [
			...effects.transfers.map(({ recipient }) => recipient),
			...effects.calls.map(({ target }) => target),
		]
		// Not a payout to the same account, or `bal[funders[i]] = 0` next to one to a stored address.
		const isPaid = account && paid.some(({ id }) => id !== undefined && id === account.id)
		const isBalance = keys.some((key) => key.kind === "state") && /bal/i.test(variable)
		const isRefund = isBalance && paid.some(({ kind }) => kind === "state")
		return (Boolean(account) || (isBalance && !isRefund)) && !isPaid
	}

	if (!account) {
		return false
	}

	const name = `${variable} ${write.member ?? ""}`
	const isList = AUTHORITY_STATE_RE.test(name) || MEMBER_STATE_RE.test(name)
	const isTrue = value?.kind === "constant" && !value.isZero
	const isAdded =
		value?.kind === "param" ||
		(value?.includesParam && (operator === "=" || CREDIT_STATE_RE.test(variable)))
	return ["=", "+="].includes(operator) && (Boolean(isAdded) || (isList && isTrue))
}
