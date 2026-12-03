import { describe, expect, test } from "vitest"

import { renderHtmlReport } from "../src/reporters/html"
import { renderJsonReport } from "../src/reporters/json"
import { renderTextReport } from "../src/reporters/text"
import { analyzeFixture, analyzeSource } from "./helpers"

describe("reporters", () => {
	test("no report contains an absolute path", async () => {
		const { result } = await analyzeFixture("plain-project")
		const reports = [
			renderTextReport(result, false),
			renderJsonReport(result),
			renderHtmlReport(result),
		]

		for (const report of reports) {
			expect(report).not.toContain(process.cwd())
			expect(report).not.toContain(JSON.stringify(process.cwd()).slice(1, -1))
			expect(report).toContain("contracts/VulnerableVault.sol")
		}
	})

	test("the json report has a version, a complete flag and exact spans", async () => {
		const { result } = await analyzeFixture("plain-project")
		const report = JSON.parse(renderJsonReport(result))

		expect(report).toMatchObject({
			schemaVersion: 1,
			tool: "smart-contract-risk-analyzer",
			complete: true,
			warnings: [],
			suppressed: 0,
			target: "test/fixtures/plain-project",
			projectRoot: "test/fixtures/plain-project",
			summary: { critical: 1, high: 10, medium: 2, low: 0, total: 13 },
		})
		expect(report).not.toHaveProperty("score")

		// `recipient.call("")` without the semicolon.
		const finding = report.findings.find(
			(item: { ruleId: string; location: { line: number } }) =>
				item.ruleId === "unchecked-low-level-call" && item.location.line === 26,
		)
		const source = `        recipient.call{value: amount}("");`
		expect(finding.location).toMatchObject({
			filePath: "test/fixtures/plain-project/contracts/VulnerableVault.sol",
			relativePath: "contracts/VulnerableVault.sol",
			line: 26,
			column: 9,
			endLine: 26,
			endColumn: source.length,
		})
	})

	test("a function finding points at its signature only", async () => {
		const { findings } = await analyzeSource(
			"contract T { uint256 fee;\nfunction setFee(\nuint256 f\n) external {\nfee = f;\n} }",
		)

		expect(findings[0].location).toMatchObject({ line: 2, column: 1, endLine: 4, endColumn: 11 })
	})

	test("every report says when code could not be read", async () => {
		const { result } = await analyzeFixture("plain-project")
		const incomplete = {
			...result,
			complete: false,
			warnings: [
				{
					kind: "unresolved-import" as const,
					file: "a.sol",
					detail: 'Unable to resolve import "<b>"',
				},
			],
		}

		expect(renderTextReport(result, false)).not.toContain("INCOMPLETE")
		expect(renderTextReport(incomplete, false)).toContain("ANALYSIS INCOMPLETE")
		expect(renderHtmlReport(result)).not.toContain("Analysis incomplete")
		expect(renderHtmlReport(incomplete)).toContain("Unable to resolve import &quot;&lt;b&gt;&quot;")
	})

	test("text from the source is escaped in the html report", async () => {
		const { result } = await analyzeFixture("plain-project")
		const [finding] = result.findings
		const html = renderHtmlReport({
			...result,
			target: "<script>alert(1)</script>",
			findings: [{ ...finding, message: "<img onerror=x>" }],
		})

		expect(html).not.toContain("<script>alert(1)")
		expect(html).not.toContain("<img onerror")
	})

	test("every report tells hidden findings from suppressed ones and from none", async () => {
		const { result } = await analyzeFixture("plain-project")
		const [finding] = result.findings
		const none = { ...result.summary, total: 0, critical: 0, high: 0, medium: 0, low: 0 }
		const some = { ...result, findings: [finding], suppressed: 4 }
		const hidden = { ...result, findings: [] }
		const suppressed = { ...result, findings: [], summary: none, suppressed: 4 }
		const clean = { ...result, findings: [], summary: none }

		for (const render of [
			renderHtmlReport,
			(item: typeof result) => renderTextReport(item, false),
		]) {
			expect(render(some)).toContain("Showing 1 of 13 findings")
			expect(render(some)).toContain("Suppressed by comments: 4")
			expect(render(hidden)).toContain("Showing 0 of 13 findings")
			expect(render(suppressed)).toContain("Suppressed by comments: 4")
			expect(render(result)).not.toContain("Showing")
			expect(render(result)).not.toContain("Suppressed by")
			expect(render(suppressed)).not.toContain("Showing")
		}

		const filterText = "No findings matched the selected severity filter."
		expect(renderHtmlReport(hidden)).toContain(filterText)
		expect(renderHtmlReport(suppressed)).not.toContain(filterText)
		expect(renderHtmlReport(suppressed)).toContain("All findings were suppressed by comments.")
		expect(renderHtmlReport(clean)).not.toContain(filterText)
		expect(renderHtmlReport(result)).not.toContain("<strong>No findings</strong>")
		expect(renderTextReport(hidden, false)).toContain("selected severity filter")
		expect(renderTextReport(suppressed, false)).toContain("All findings were suppressed")
		expect(renderTextReport(clean, false)).toContain("\nNo findings.\n")
	})

	test("the html report has the count of each severity", async () => {
		const { result } = await analyzeFixture("plain-project")
		const summary = { total: 101, critical: 102, high: 103, medium: 104, low: 105 }
		const html = renderHtmlReport({ ...result, summary })
		const counts = [...html.matchAll(/class="label">(\w+)<\/span><div class="value">(\d+)</g)]

		expect(counts.map(([, label, value]) => [label, value])).toEqual([
			["Findings", "101"],
			["Critical", "102"],
			["High", "103"],
			["Medium", "104"],
			["Low", "105"],
		])
	})

	test("the html report escapes every text from the project", async () => {
		const { result } = await analyzeFixture("plain-project")
		const [finding] = result.findings
		const evil = (name: string): string => `<${name}>"'&`
		const html = renderHtmlReport({
			...result,
			target: evil("target"),
			config: evil("config"),
			complete: false,
			warnings: [
				{ kind: "read-error", file: evil("file"), detail: evil("detail") },
				{ kind: "nested-project", file: evil("nested"), detail: evil("note") },
			],
			findings: [
				{
					...finding,
					title: evil("title"),
					message: evil("message"),
					remediation: evil("remediation"),
					contractName: evil("contract"),
					functionName: evil("function"),
					location: { ...finding.location, relativePath: evil("path") },
				},
			],
		})

		for (const name of [
			...["target", "config", "file", "detail", "nested", "note", "title", "message"],
			...["remediation", "contract", "function", "path"],
		]) {
			expect(html).toContain(`&lt;${name}&gt;&quot;&#39;&amp;`)
			expect(html).not.toContain(evil(name))
		}
	})

	test("the text report shows control characters instead of printing them", async () => {
		const { result } = await analyzeFixture("plain-project")
		const [finding] = result.findings
		const evil = "\u001B[2J\n\u009B\u202Ex"
		const shown = "\\u{1b}[2J\\u{a}\\u{9b}\\u{202e}x"
		const location = { ...finding.location, relativePath: evil }
		const text = renderTextReport(
			{
				...result,
				target: evil,
				complete: false,
				warnings: [{ kind: "read-error", file: evil, detail: evil }],
				findings: [{ ...finding, functionName: evil, contractName: evil, location }],
			},
			false,
		)

		for (const character of ["\u001B", "\u009B", "\u202E"]) {
			expect(text).not.toContain(character)
		}
		expect(text).toContain(`Target: ${shown}\n`)
		expect(text).toContain(`  ${shown}: ${shown}\n`)
		expect(text).toContain(`- ${shown}:`)
		expect(text).toContain(`Function: ${shown}\n`)
	})

	test("the json and html reports show control characters as escapes", async () => {
		const { result } = await analyzeFixture("plain-project")
		const [finding] = result.findings
		const evil = "\u001B[2J\u0085\u009B\u202E\u2028\u2029\u{E0041}x"
		const location = { ...finding.location, relativePath: evil }
		const changed = {
			...result,
			target: evil,
			complete: false,
			warnings: [{ kind: "read-error" as const, file: evil, detail: evil }],
			findings: [{ ...finding, message: evil, contractName: evil, location }],
		}
		const json = renderJsonReport(changed)
		const html = renderHtmlReport(changed)

		for (const character of evil.replace(/[\[2Jx]/g, "")) {
			expect(json).not.toContain(character)
			expect(html).not.toContain(character)
		}
		expect(JSON.parse(json)).toEqual(JSON.parse(JSON.stringify(changed)))
		expect(json).toContain("\\u001b[2J\\u0085\\u009b\\u202e\\u2028\\u2029\\udb40\\udc41x")
		expect(json.split("\n").length).toBe(JSON.stringify(changed, null, 2).split("\n").length + 1)
		expect(html).toContain("Target: \\u{1b}[2J\\u{85}\\u{9b}\\u{202e}\\u{2028}\\u{2029}\\u{e0041}x")
	})

	test("the text and html reports say what was excluded and switched off", async () => {
		const { result } = await analyzeFixture("plain-project")
		const hidden = { ...result, excludedFiles: 3, disabledRules: ["one", "two"] }

		for (const render of [
			renderHtmlReport,
			(item: typeof result) => renderTextReport(item, false),
		]) {
			expect(render(hidden)).toContain("Excluded files: 3")
			expect(render(hidden)).toContain("Disabled rules: one, two")
			expect(render(result)).not.toContain("Excluded files")
			expect(render(result)).not.toContain("Disabled rules")
		}
	})

	test("the text report names the function, or says that there is none", async () => {
		const { result } = await analyzeFixture("plain-project")
		const [finding] = result.findings
		const withName = (functionName: string | undefined): string =>
			renderTextReport({ ...result, findings: [{ ...finding, functionName }] }, false)

		expect(withName("pay")).toContain("    Function: pay\n")
		expect(withName(undefined)).toContain("    Function: n/a\n")
	})

	test("a failed rule is named, and a notice does not make a report incomplete", async () => {
		const { result } = await analyzeFixture("plain-project")
		const failed = {
			...result,
			complete: false,
			warnings: [{ kind: "rule-error" as const, file: ".", ruleId: "my-rule", detail: "boom" }],
		}
		const noted = {
			...result,
			warnings: [{ kind: "nested-project" as const, file: "sub", detail: "note" }],
		}

		expect(renderTextReport(failed, false)).toContain("  my-rule: boom\n")
		expect(renderHtmlReport(failed)).toContain("<li>my-rule: boom</li>")
		expect(renderTextReport(noted, false)).toContain("Note: sub: note\n")
		expect(renderTextReport(noted, false)).not.toContain("INCOMPLETE")
		expect(renderHtmlReport(noted)).toContain("<li>sub: note</li>")
		expect(renderHtmlReport(noted)).not.toContain("incomplete")
	})
})
