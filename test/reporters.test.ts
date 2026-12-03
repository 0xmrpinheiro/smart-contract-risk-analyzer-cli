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
})
