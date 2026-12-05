import { describe, expect, test } from "vitest"

// The benchmark is plain JavaScript without types; load it by URL so that tsc does not need them.
const labelsUrl = new URL("../benchmarks/precision/lib/labels.mjs", import.meta.url).href
const { checkCorpus, nextLabels } = await import(labelsUrl)

interface Finding {
	rule: string
	path: string
	contract: string
	function: string
	ordinal: number
	line: number
	severity: string
	message: string
}

const SEED = "test-seed"
const corpus = { id: "demo", sha: "0".repeat(40), set: "held-out" }

function finding(name: string, line: number, extra: Partial<Finding> = {}): Finding {
	return {
		rule: "missing-access-control",
		path: "src/Pool.sol",
		contract: "Pool",
		function: name,
		ordinal: 1,
		line,
		severity: "high",
		message: `Function Pool.${name} changes balances, and no access check was found.`,
		...extra,
	}
}

const swap = finding("swap", 10)
const flash = finding("flash", 40)

function labelled(item: Finding, label: string) {
	return { ...item, label, reason: `${item.function} is ${label}.` }
}

const labels = {
	corpus: "demo",
	findings: [labelled(swap, "intentional"), labelled(flash, "wrong")],
	resolved: [],
}
const baseline = { "missing-access-control": 1 }

function check(findings: Finding[], complete = true): string[] {
	return checkCorpus({ findings, complete }, labels, SEED, baseline).problems
}

describe("precision benchmark check", () => {
	test("passes when every finding matches its label", () => {
		expect(check([swap, flash])).toEqual([])
	})

	test("passes when findings only move to other lines", () => {
		expect(
			check([
				{ ...swap, line: 35 },
				{ ...flash, line: 65 },
			]),
		).toEqual([])
	})

	test("fails when a labelled finding is no longer reported", () => {
		const problems = check([swap])
		expect(problems).toHaveLength(1)
		expect(problems[0]).toMatch(/^no longer reported: .*\|flash\|1 \(wrong\)/)
	})

	test("fails and says why when findings are gone from an incomplete analysis", () => {
		const problems = check([], false)
		expect(problems.filter((problem) => problem.startsWith("no longer reported"))).toHaveLength(2)
		expect(problems.at(-1)).toMatch(/incomplete \(complete=false\)/)
	})

	test("fails when a labelled finding changes severity or message", () => {
		const problems = check([{ ...swap, severity: "critical" }, flash])
		expect(problems).toHaveLength(1)
		expect(problems[0]).toMatch(/^changed finding: .*\|swap\|1 \(severity was high, now critical\)/)

		const reworded = check([swap, { ...flash, message: "Anyone can call flash." }])
		expect(reworded).toHaveLength(1)
		expect(reworded[0]).toMatch(/^changed finding: .*\|flash\|1 \(message was/)
	})

	test("fails when a new finding earlier in a function shifts the ordinals", () => {
		const earlier = finding("swap", 5, { message: "Function Pool.swap changes owner." })
		const problems = check([earlier, { ...swap, ordinal: 2 }, flash])
		expect(problems.some((problem) => problem.startsWith("changed finding:"))).toBe(true)
		expect(problems.some((problem) => problem.startsWith("no label entry:"))).toBe(true)
	})
})

describe("precision benchmark sync", () => {
	test("moves labelled findings that are gone to resolved and keeps the others", () => {
		const next = nextLabels(corpus, labels, [swap], SEED, { why: "rule change" })
		expect(next.findings).toEqual([labelled(swap, "intentional")])
		expect(next.resolved).toEqual([{ ...labelled(flash, "wrong"), resolvedBy: "rule change" }])
		expect(
			checkCorpus({ findings: [swap], complete: true }, next, SEED, baseline).problems,
		).toEqual([])
	})

	test("refuses to keep a label when the finding changed", () => {
		const earlier = finding("swap", 5, { message: "Function Pool.swap changes owner." })
		const findings = [earlier, { ...swap, ordinal: 2 }, flash]
		expect(() => nextLabels(corpus, labels, findings, SEED)).toThrow(
			/1 findings changed severity or message[\s\S]*Nothing was written/,
		)
	})

	test("with relabel, sets changed findings to todo and keeps the old label aside", () => {
		const earlier = finding("swap", 5, { message: "Function Pool.swap changes owner." })
		const findings = [earlier, { ...swap, ordinal: 2 }, flash]
		const next = nextLabels(corpus, labels, findings, SEED, { relabel: true })
		const [first, second] = next.findings

		expect(first).toMatchObject({ ordinal: 1, message: earlier.message, label: "todo" })
		expect(first.previous).toEqual({
			label: "intentional",
			reason: "swap is intentional.",
			severity: "high",
			message: swap.message,
		})
		expect(second).toMatchObject({ ordinal: 2, message: swap.message, label: "todo" })
		expect(next.findings[2]).toEqual(labelled(flash, "wrong"))
	})
})
