import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"

import { describe, expect, test } from "vitest"

import { analyzeSource } from "./helpers"

// The format is described in test/cases/README.md.

const RULES: Record<string, string> = {
	"missing-access-control": "ac",
	"external-call-before-state-update": "re",
	"selfdestruct-usage": "sd",
	"delegatecall-usage": "dc",
	"tx-origin-auth": "txo",
	"unbounded-storage-loop": "loop",
	"unchecked-low-level-call": "unc",
	"weak-randomness": "rnd",
}

async function report(source: string): Promise<string[]> {
	const { findings } = await analyzeSource(source)
	const found = findings.map(({ ruleId, functionName, severity, confidence }) => {
		const name = `${RULES[ruleId]}:${functionName}`
		return `${confidence === "low" ? "~" : ""}${name}@${severity}`
	})
	return [...new Set(found)].sort()
}

const folder = path.resolve("test", "cases")

for (const file of readdirSync(folder).filter((name) => name.endsWith(".txt"))) {
	const text = readFileSync(path.join(folder, file), "utf8").replaceAll("\r\n", "\n")

	describe(file, () => {
		for (const part of text.split(/^=== /mu).slice(1)) {
			const [title, ...lines] = part.split("\n")
			const [name, expected, gap] = title.split("|").map((item) => item.trim())
			const wanted = expected.split(" ").filter(Boolean).sort()

			if (gap) {
				// When one of these starts to pass, take the mark off the case.
				test.fails(name, async () => {
					const found = await report(lines.join("\n"))
					expect(found.map((item) => item.split("@")[0])).toEqual(wanted)
				})
			} else {
				test(name, async () => {
					expect(await report(lines.join("\n"))).toEqual(wanted)
				})
			}
		}
	})
}
