import path from "node:path"

import { afterEach, describe, expect, test, vi } from "vitest"

import { analyzeTarget } from "../src/core/analyzer"
import { matchesGlob } from "../src/core/glob"
import { sortFindings, summarizeFindings, summarizeTriggeredRules } from "../src/core/severity"
import type { Confidence, Finding, RuleDefinition, Severity } from "../src/core/types"
import {
	dedupeFindings,
	displayPath,
	escapeControls,
	escapeHtml,
	findLineStarts,
	groupFindingsByContract,
	positionAt,
} from "../src/core/utils"
import { withTempProject } from "./helpers"

function finding(overrides: Partial<Finding> & { file?: string; line?: number } = {}): Finding {
	const { file = "a.sol", line = 1, ...rest } = overrides

	return {
		ruleId: "rule",
		title: "Title",
		severity: "high",
		confidence: "high",
		category: "Category",
		message: "Message",
		remediation: "Fix",
		location: {
			filePath: file,
			relativePath: file,
			line,
			column: 1,
			endLine: line,
			endColumn: 2,
		},
		contractName: "C",
		...rest,
	}
}

function rule(id: string, run: RuleDefinition["run"]): RuleDefinition {
	return {
		id,
		title: "Title",
		summary: "",
		severity: "high",
		confidence: "high",
		category: "",
		remediation: "",
		run,
	}
}

async function analyze(
	rules: RuleDefinition[],
	source: Record<string, string> = { "a.sol": "contract A {}" },
	failOn: Severity = "low",
	minSeverity: Severity = "low",
) {
	let execution: Awaited<ReturnType<typeof analyzeTarget>> | undefined

	await withTempProject({ ".git/HEAD": "", ...source }, async (root) => {
		execution = await analyzeTarget(
			{ targetPath: root, projectType: "auto", minSeverity, failOn, cwd: root },
			rules,
		)
	})

	return execution as NonNullable<typeof execution>
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe("analyzer", () => {
	test.each([
		["low", false],
		["medium", true],
		["high", true],
	] as [Confidence, boolean][])("%s confidence fails the build: %s", async (confidence, fails) => {
		const found = finding({ confidence, severity: "critical" })
		const execution = await analyze([rule("rule", () => [found])])
		expect(execution.hasFailingFindings).toBe(fails)
		expect(execution.result.findings).toHaveLength(1)
	})

	test("a finding below --fail-on does not fail the build", async () => {
		const run = () => [finding({ severity: "medium" })]
		const source = { "a.sol": "contract A {}" }
		expect((await analyze([rule("rule", run)], source, "high")).hasFailingFindings).toBe(false)
		expect((await analyze([rule("rule", run)], source, "medium")).hasFailingFindings).toBe(true)
	})

	test("the summary counts hidden findings, the triggered rules do not", async () => {
		const shown = finding({ ruleId: "shown", severity: "high" })
		const hidden = finding({ ruleId: "hidden", severity: "low" })
		const rules = [rule("shown", () => [shown]), rule("hidden", () => [hidden])]
		const { result } = await analyze(rules, undefined, "critical", "medium")
		expect(result.findings.map((item) => item.ruleId)).toEqual(["shown"])
		expect(result.summary).toEqual({ total: 2, critical: 0, high: 1, medium: 0, low: 1 })
		expect(result.rulesTriggered.map((item) => item.ruleId)).toEqual(["shown"])
	})

	test("a rule that uses up the stack is said to have met nested code", async () => {
		const broken = rule("broken", () => {
			const again = (): number => again() + 1
			again()
			return []
		})
		const { result } = await analyze([broken])
		expect(result.warnings[0].detail).toBe(
			"This rule failed, so its findings are missing: the code is too deeply nested.",
		)
	})

	test("rules see the files in code unit order", async () => {
		let files: string[] = []
		const spy = rule("spy", ({ parsedFiles }) => {
			files = parsedFiles.map((file) => file.relativePath)
			return []
		})
		const one = "contract A {}"
		await analyze([spy], { "a.sol": one, "Z.sol": one, "ä.sol": one, "b.sol": one })
		expect(files).toEqual(["Z.sol", "a.sol", "b.sol", "ä.sol"])
	})

	test("counts suppressed findings once each", async () => {
		const source = { "a.sol": "// scra-disable-next-line one\ncontract A {}\ncontract B {}" }
		const found = (file: string, line: number): Finding =>
			finding({ ruleId: "one", line, location: { ...finding({ line }).location, filePath: file } })
		const one = rule("one", ({ parsedFiles: [file] }) => [
			found(file.filePath, 2),
			found(file.filePath, 2),
			found(file.filePath, 3),
		])
		const { result } = await analyze([one], source)
		expect(result).toMatchObject({ suppressed: 1, summary: { total: 1, high: 1 } })
	})

	test("a rule that fails is a warning, and the other rules still run", async () => {
		const broken = rule("broken", () => {
			throw new Error("boom")
		})
		const { result } = await analyze([broken, rule("rule", () => [finding()])])
		expect(result.findings).toHaveLength(1)
		expect(result.complete).toBe(false)
		expect(result.warnings).toEqual([
			{
				kind: "rule-error",
				file: ".",
				ruleId: "broken",
				detail: "This rule failed, so its findings are missing: boom",
			},
		])
	})
})

describe("sorting", () => {
	test("does not ask for the locale", async () => {
		const compare = vi.spyOn(String.prototype, "localeCompare")
		const list = [finding({ file: "b" }), finding({ file: "a" }), finding({ ruleId: "x" })]
		sortFindings(list)
		summarizeTriggeredRules(list)
		groupFindingsByContract([finding({ contractName: "b" }), finding({ contractName: "a" })])
		expect(compare).not.toHaveBeenCalled()
	})

	test("is by severity, file, line and rule", () => {
		const sorted = [
			finding({ severity: "critical", file: "z.sol", line: 9 }),
			finding({ severity: "high", file: "B.sol" }),
			finding({ severity: "high", file: "a.sol", line: 2, ruleId: "Z" }),
			finding({ severity: "high", file: "a.sol", line: 2, ruleId: "a" }),
			finding({ severity: "high", file: "a.sol", line: 10 }),
			finding({ severity: "medium", file: "a.sol" }),
			finding({ severity: "low", file: "a.sol" }),
		]
		expect(sortFindings([...sorted].reverse())).toEqual(sorted)
	})

	test("of triggered rules is by severity and id, with counts", () => {
		const list = [
			finding({ ruleId: "b" }),
			finding({ ruleId: "a" }),
			finding({ ruleId: "c", severity: "critical" }),
			finding({ ruleId: "a" }),
		]
		expect(
			summarizeTriggeredRules(list).map(({ ruleId, count, severity }) => [ruleId, count, severity]),
		).toEqual([
			["c", 1, "critical"],
			["a", 2, "high"],
			["b", 1, "high"],
		])
		expect(summarizeFindings(list)).toEqual({ total: 4, critical: 1, high: 3, medium: 0, low: 0 })
	})

	test("of groups is by name, and a finding without a contract goes to its file", () => {
		const list = [
			finding({ contractName: "b" }),
			finding({ contractName: undefined, file: "x.sol" }),
			finding({ contractName: "Z" }),
			finding({ contractName: "b", line: 2 }),
		]
		expect(groupFindingsByContract(list).map(([name, items]) => [name, items.length])).toEqual([
			["Z", 1],
			["b", 2],
			["x.sol", 1],
		])
	})
})

describe("duplicates", () => {
	test("are findings that are the same in every field a reader sees", () => {
		const other = [
			finding({ ruleId: "x" }),
			finding({ file: "x" }),
			finding({ line: 2 }),
			finding({ location: { ...finding().location, column: 2 } }),
			finding({ contractName: "x" }),
			finding({ functionName: "x" }),
			finding({ message: "x" }),
		]
		expect(dedupeFindings([finding(), finding(), ...other])).toEqual([finding(), ...other])
	})
})

describe("positions", () => {
	test("count lines that end with LF, CRLF or CR", () => {
		const text = "a\nbc\r\n\rd"
		const starts = findLineStarts(text)
		expect(starts).toEqual([0, 2, 6, 7])
		expect([0, 1, 2, 3, 4, 6, 7, 8].map((offset) => positionAt(starts, offset))).toEqual([
			[1, 1],
			[1, 2],
			[2, 1],
			[2, 2],
			[2, 3],
			[3, 1],
			[4, 1],
			[4, 2],
		])
		expect(positionAt(findLineStarts(""), 0)).toEqual([1, 1])
	})
})

describe("paths", () => {
	test("on another Windows drive are shown without folders", () => {
		expect(displayPath("C:\\work", "D:\\secret\\a.sol", path.win32)).toBe("a.sol")
		expect(displayPath("C:\\work", "C:\\work\\x\\a.sol", path.win32)).toBe("x/a.sol")
		expect(displayPath("C:\\work", "c:\\WORK", path.win32)).toBe(".")
	})
})

describe("control characters", () => {
	test("include line and paragraph separators", () => {
		expect(escapeControls("a\u2028b\u2029c\u00ADd")).toBe("a\\u{2028}b\\u{2029}c\\u{ad}d")
	})
})

describe("html", () => {
	test("escapes every special character, the ampersand first", () => {
		expect(escapeHtml(`&lt; <a b="c" d='e'>`)).toBe(
			"&amp;lt; &lt;a b=&quot;c&quot; d=&#39;e&#39;&gt;",
		)
	})
})

describe("glob patterns", () => {
	test.each([
		["./src", "src/a.sol", true],
		["./src", "x/src/a.sol", false],
		["src?a.sol", "src/a.sol", false],
		["src/?.sol", "src/ab.sol", false],
	])("%s on %s is %s", (pattern, file, expected) => {
		expect(matchesGlob(pattern, file)).toBe(expected)
	})
})
