// Recall on SmartBugs Curated, from its own line annotations. No human judgment.
import { readFileSync } from "node:fs"
import path from "node:path"

import { runCli } from "./analyze.mjs"
import { readJson } from "./common.mjs"
import { containsLoop, functionAt, listFunctions, parseSource } from "./solidity.mjs"

/** The rules that report each SmartBugs category. Categories that are not listed have no rule. */
export const CATEGORY_RULES = {
	access_control: [
		"missing-access-control",
		"tx-origin-auth",
		"delegatecall-usage",
		"selfdestruct-usage",
	],
	reentrancy: ["external-call-before-state-update"],
	unchecked_low_level_calls: ["unchecked-low-level-call"],
	bad_randomness: ["weak-randomness"],
	denial_of_service: ["unbounded-storage-loop"],
}

/** The loop rule only covers loops: denial of service without a loop is outside its scope. */
function inScope(category, unit) {
	if (!CATEGORY_RULES[category]) {
		return false
	}
	return category !== "denial_of_service" || Boolean(unit.node && containsLoop(unit.node))
}

export function measureRecall(dir) {
	const samples = readJson(path.join(dir, "vulnerabilities.json"))
	const units = []
	const failures = []

	for (const sample of samples) {
		const text = readFileSync(path.join(dir, sample.path), "utf8")
		const functions = listFunctions(parseSource(text))
		let findings = []
		try {
			const { report } = runCli(dir, sample.path, [], ["--project", "plain"])
			findings = report.findings
			if (!report.complete) {
				failures.push({
					path: sample.path,
					detail: report.warnings.map((w) => w.detail).join("; "),
				})
			}
		} catch (error) {
			failures.push({ path: sample.path, detail: String(error.message).split("\n")[0] })
		}

		// One unit per category and function (or per line outside any function).
		const byUnit = new Map()
		for (const { category, lines } of sample.vulnerabilities) {
			for (const line of lines) {
				const fn = functionAt(functions, line)
				const id = fn ? `${fn.contract}.${fn.function}` : `line ${line}`
				const key = `${category}|${id}`
				const unit = byUnit.get(key) ?? {
					path: sample.path,
					pragma: sample.pragma,
					category,
					id,
					contract: fn?.contract,
					function: fn?.function,
					node: fn?.node,
					lines: [],
				}
				unit.lines.push(line)
				byUnit.set(key, unit)
			}
		}

		for (const unit of byUnit.values()) {
			const rules = CATEGORY_RULES[unit.category] ?? []
			const hits = findings.filter(
				(finding) =>
					rules.includes(finding.ruleId) &&
					((unit.function &&
						finding.contractName === unit.contract &&
						finding.functionName === unit.function) ||
						unit.lines.includes(finding.location.line)),
			)
			units.push({
				path: unit.path,
				pragma: unit.pragma,
				category: unit.category,
				unit: unit.id,
				lines: unit.lines,
				inScope: inScope(unit.category, unit),
				detected: hits.length > 0,
				rules: [...new Set(hits.map((hit) => hit.ruleId))],
			})
		}
	}

	return { samples: samples.length, units, failures }
}

export function summarizeRecall(result) {
	const categories = new Map()
	for (const unit of result.units) {
		const row = categories.get(unit.category) ?? {
			category: unit.category,
			rules: CATEGORY_RULES[unit.category] ?? [],
			units: 0,
			inScope: 0,
			detected: 0,
			outOfScope: 0,
		}
		row.units += 1
		if (unit.inScope) {
			row.inScope += 1
			row.detected += unit.detected ? 1 : 0
		} else {
			row.outOfScope += 1
		}
		categories.set(unit.category, row)
	}
	return [...categories.values()].sort((a, b) => a.category.localeCompare(b.category))
}
