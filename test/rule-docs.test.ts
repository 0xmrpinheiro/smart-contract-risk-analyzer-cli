import { readFileSync, readdirSync } from "node:fs"

import { describe, expect, test } from "vitest"

import { builtInRules } from "../src/rules"
import { analyzeFixture, fixturePath } from "./helpers"

// docs/rules shows these examples. `pnpm docs:rules` writes the pages, and CI checks them.

const examples = (ruleId: string, kind: "bad" | "good") =>
	analyzeFixture("rule-examples", {
		targetPath: fixturePath("rule-examples", ruleId, `${kind}.sol`),
	})

test("every rule has docs and examples, and every example belongs to a rule", () => {
	expect(readdirSync(fixturePath("rule-examples")).sort()).toEqual(
		builtInRules.map((rule) => rule.id).sort(),
	)

	for (const rule of builtInRules) {
		expect(rule.docs?.flags.length, rule.id).toBeGreaterThan(0)
		expect(rule.docs?.ignores.length, rule.id).toBeGreaterThan(0)
	}
})

test("the GitHub Pages index links every rule page", () => {
	const index = readFileSync(new URL("../docs/index.md", import.meta.url), "utf8")

	for (const rule of builtInRules) {
		expect(index, rule.id).toContain(`(rules/${rule.id}.md)`)
	}
})

describe.each(builtInRules.map((rule) => rule.id))("%s", (ruleId) => {
	test("the flagged example gives a finding of the rule", async () => {
		const { result } = await examples(ruleId, "bad")

		expect(result.complete).toBe(true)
		expect(result.findings.map((finding) => finding.ruleId)).toContain(ruleId)
	})

	test("the example that is not flagged gives no finding at all", async () => {
		const { result } = await examples(ruleId, "good")

		expect(result.complete).toBe(true)
		expect(result.findings).toEqual([])
	})
})
