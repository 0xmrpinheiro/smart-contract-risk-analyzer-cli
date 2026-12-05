// Guard-removal mutation test: delete one owner or role check from a function in a scratch
// copy of a corpus, and see whether missing-access-control then reports that function.
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

import { runCli } from "./analyze.mjs"
import { functionName, parseSource, visit } from "./solidity.mjs"

/** Modifiers that check the caller's owner status or role. */
const GUARD_MODIFIER_RE =
	/^(only(Owner|Role|Admin|Authorized|Governance|RoleOrOpenRole|Minter|Pauser|Operator)|requiresAuth|restricted|auth)$/
/** Calls at the start of a function body that check the caller. */
const GUARD_CALL_RE = /^_check(Owner|Role|Authorized|Governance|CanCall|Admin)$/
const CALLER_RE = /\b(msg\.sender|_msgSender\(\))/u
const AUTHORITY_RE = /owner|admin|role|auth|governance/iu

function callName(node) {
	const callee = node.expression
	return callee?.type === "Identifier"
		? callee.name
		: callee?.type === "MemberAccess"
			? callee.memberName
			: ""
}

/** The first statements of a body that check the caller: `_checkOwner();`, `require(msg.sender == owner)`. */
function guardStatements(body, text) {
	const found = []
	for (const statement of body?.statements ?? []) {
		const source = text.slice(statement.range[0], statement.range[1] + 1)
		const expression = statement.type === "ExpressionStatement" ? statement.expression : undefined
		const isCall = expression?.type === "FunctionCall"
		const name = isCall ? callName(expression) : ""
		const isGuardCall = isCall && GUARD_CALL_RE.test(name)
		const isRequire =
			isCall && name === "require" && CALLER_RE.test(source) && AUTHORITY_RE.test(source)
		const isIfRevert =
			statement.type === "IfStatement" &&
			!statement.falseBody &&
			CALLER_RE.test(text.slice(statement.condition.range[0], statement.condition.range[1] + 1)) &&
			AUTHORITY_RE.test(source) &&
			/revert/u.test(text.slice(statement.trueBody.range[0], statement.trueBody.range[1] + 1))
		if (!isGuardCall && !isRequire && !isIfRevert) {
			break
		}
		found.push({ kind: "statement", text: source.split("\n")[0], range: statement.range })
	}
	return found
}

/** Externally callable, state-changing functions with an owner or role check of their own. */
export function findGuardedFunctions(file, text) {
	const ast = parseSource(text)
	const mutants = []

	visit(ast, {
		ContractDefinition(contract) {
			if (contract.kind === "interface" || contract.kind === "library") {
				return
			}
			for (const fn of contract.subNodes ?? []) {
				const isOpen = ["public", "external", "default"].includes(fn.visibility)
				const isMutable = !["view", "pure", "constant"].includes(fn.stateMutability ?? "")
				if (fn.type !== "FunctionDefinition" || !fn.body || !isOpen || !isMutable) {
					continue
				}
				const name = functionName(fn, contract.name)
				if (name === "constructor") {
					continue
				}
				const guards = [
					...fn.modifiers
						.filter((modifier) => GUARD_MODIFIER_RE.test(modifier.name))
						.map((modifier) => ({
							kind: "modifier",
							text: text.slice(modifier.range[0], modifier.range[1] + 1),
							range: modifier.range,
						})),
					...guardStatements(fn.body, text),
				]
				// One mutant per function: all of its own checks are removed together.
				if (guards.length > 0) {
					mutants.push({
						file,
						contract: contract.name,
						function: name,
						line: fn.loc.start.line,
						removed: guards.map((guard) => guard.text),
						ranges: guards.map((guard) => guard.range),
					})
				}
			}
		},
	})
	return mutants
}

function applyMutants(text, mutants) {
	const ranges = mutants.flatMap((mutant) => mutant.ranges).sort((a, b) => b[0] - a[0])
	let result = text
	for (const [start, end] of ranges) {
		// Keep the line count: replace the check with spaces.
		const removed = result.slice(start, end + 1).replace(/[^\n]/gu, " ")
		result = result.slice(0, start) + removed + result.slice(end + 1)
	}
	return result
}

const isFlagged = (findings, mutant) =>
	findings.some(
		(finding) =>
			finding.ruleId === "missing-access-control" &&
			finding.contractName === mutant.contract &&
			finding.functionName === mutant.function,
	)

/**
 * Runs the mutants of one corpus. Each round removes at most one function's checks per file,
 * so that the mutants in one file do not change each other's result.
 */
export function runMutants(work, dir, corpus, files) {
	const mutants = files.flatMap((file) =>
		findGuardedFunctions(file, readFileSync(path.join(dir, file), "utf8")),
	)
	const byFile = new Map()
	for (const mutant of mutants) {
		byFile.set(mutant.file, [...(byFile.get(mutant.file) ?? []), mutant])
	}
	const rounds = Math.max(0, ...[...byFile.values()].map((list) => list.length))
	const base = runCli(dir, corpus.target, corpus.exclude).report.findings

	for (let round = 0; round < rounds; round += 1) {
		const copy = path.join(work, "mutants", `${corpus.id}-${round}`)
		rmSync(copy, { recursive: true, force: true })
		cpSync(dir, copy, { recursive: true, filter: (source) => path.basename(source) !== ".git" })
		const active = [...byFile.values()].flatMap((list) => (list[round] ? [list[round]] : []))
		for (const [file, list] of new Map(active.map((mutant) => [mutant.file, [mutant]]))) {
			const target = path.join(copy, file)
			writeFileSync(target, applyMutants(readFileSync(target, "utf8"), list))
		}
		const { findings } = runCli(copy, corpus.target, corpus.exclude).report
		for (const mutant of active) {
			mutant.flaggedBefore = isFlagged(base, mutant)
			mutant.flagged = isFlagged(findings, mutant)
		}
		rmSync(copy, { recursive: true, force: true })
	}

	return mutants.map(({ ranges, ...rest }) => rest)
}
