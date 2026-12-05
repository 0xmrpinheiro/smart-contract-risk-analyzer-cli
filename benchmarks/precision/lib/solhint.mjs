// Side by side with Solhint's security rules. Solhint is installed by the user in a scratch
// folder (see README.md); it is not a dependency of this repository.
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

import { run } from "./common.mjs"
import { functionAt, listFunctions, parseSource } from "./solidity.mjs"

/** Every rule in Solhint's "security" group (Solhint 6.2). */
export const SOLHINT_SECURITY_RULES = [
	"avoid-call-value",
	"avoid-low-level-calls",
	"avoid-sha3",
	"avoid-suicide",
	"avoid-throw",
	"avoid-tx-origin",
	"check-send-result",
	"compiler-version",
	"func-visibility",
	"multiple-sends",
	"no-complex-fallback",
	"no-immutable-before-declaration",
	"no-inline-assembly",
	"no-unchecked-calls",
	"not-rely-on-block-hash",
	"not-rely-on-time",
	"reentrancy",
	"state-visibility",
]

/**
 * Risk categories. Each names the scra rule and the Solhint rules that look for the same risk.
 * `solhintLine` narrows a Solhint rule that covers more than the category.
 */
export const CATEGORIES = [
	{
		category: "Missing access control",
		scra: "missing-access-control",
		solhint: [],
	},
	{
		category: "State change after a low-level call",
		scra: "external-call-before-state-update",
		solhint: ["reentrancy"],
	},
	{
		category: "Unchecked call result",
		scra: "unchecked-low-level-call",
		solhint: ["no-unchecked-calls", "check-send-result"],
	},
	{ category: "tx.origin", scra: "tx-origin-auth", solhint: ["avoid-tx-origin"] },
	{
		category: "delegatecall",
		scra: "delegatecall-usage",
		solhint: ["avoid-low-level-calls"],
		solhintLine: /delegatecall|callcode/u,
	},
	{
		category: "selfdestruct",
		scra: "selfdestruct-usage",
		solhint: ["avoid-suicide"],
	},
	{
		category: "Block values as randomness",
		scra: "weak-randomness",
		solhint: ["not-rely-on-time", "not-rely-on-block-hash"],
	},
	{ category: "Loop bound in storage", scra: "unbounded-storage-loop", solhint: [] },
]

export function solhintVersion(solhintDir) {
	const pkg = path.join(solhintDir, "node_modules", "solhint", "package.json")
	return JSON.parse(readFileSync(pkg, "utf8")).version
}

/** Runs Solhint with only its security rules on the given files (relative to dir). */
export function runSolhint(solhintDir, dir, files, work) {
	const config = path.join(work, "solhint-security.json")
	const rules = Object.fromEntries(
		SOLHINT_SECURITY_RULES.map((rule) => [rule, rule === "compiler-version" ? "off" : "warn"]),
	)
	writeFileSync(config, JSON.stringify({ rules }))
	const bin = path.join(solhintDir, "node_modules", "solhint", "solhint.js")
	const found = []

	for (let index = 0; index < files.length; index += 80) {
		const chunk = files.slice(index, index + 80)
		const result = run(
			process.execPath,
			[bin, "--disc", "--noPoster", "-c", config, "-f", "json", ...chunk],
			{ cwd: dir, allowFailure: true },
		)
		const text = result.stdout.slice(result.stdout.indexOf("["))
		const reports = JSON.parse(text.slice(0, text.lastIndexOf("]") + 1))
		for (const item of reports) {
			if (item.ruleId) {
				found.push({
					rule: item.ruleId,
					path: path.relative(dir, path.resolve(dir, item.filePath)).split(path.sep).join("/"),
					line: item.line,
				})
			}
		}
	}

	// The function around each warning, to compare with scra by function.
	const functionsOf = new Map()
	for (const item of found) {
		if (!functionsOf.has(item.path)) {
			const text = readFileSync(path.join(dir, item.path), "utf8")
			functionsOf.set(item.path, {
				lines: text.split(/\r?\n/u),
				fns: listFunctions(parseSource(text)),
			})
		}
		const { lines, fns } = functionsOf.get(item.path)
		const fn = functionAt(fns, item.line)
		item.contract = fn?.contract ?? ""
		item.function = fn?.function ?? ""
		item.source = lines[item.line - 1] ?? ""
	}
	return found
}

/** Compares by category: functions both report, only scra reports, only Solhint reports. */
export function compare(scraRows, solhintRows) {
	const where = (row) => `${row.path}|${row.contract}|${row.function}`
	return CATEGORIES.map((entry) => {
		const scra = scraRows.filter((row) => row.rule === entry.scra)
		const hint = solhintRows.filter(
			(row) =>
				entry.solhint.includes(row.rule) &&
				(!entry.solhintLine || entry.solhintLine.test(row.source)),
		)
		const hintPlaces = new Set(hint.map(where))
		const scraPlaces = new Set(scra.map(where))
		const both = scra.filter((row) => hintPlaces.has(where(row)))
		const onlyScra = scra.filter((row) => !hintPlaces.has(where(row)))
		const onlySolhint = [...hintPlaces].filter((place) => !scraPlaces.has(place))
		const split = (rows) =>
			Object.fromEntries(
				["actionable", "intentional", "wrong"].map((label) => [
					label,
					rows.filter((row) => row.label === label).length,
				]),
			)
		return {
			...entry,
			solhintLine: undefined,
			scraFindings: scra.length,
			solhintFindings: hint.length,
			solhintFunctions: hintPlaces.size,
			both: both.length,
			bothLabels: split(both),
			onlyScra: onlyScra.length,
			onlyScraLabels: split(onlyScra),
			onlySolhintFunctions: onlySolhint.length,
		}
	})
}
