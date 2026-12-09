import { promises as fs, readFileSync } from "node:fs"
import path from "node:path"

import Ajv from "ajv-draft-04"
import addFormats from "ajv-formats"
import { describe, expect, test } from "vitest"

import { runCli } from "../src/cli/program"
import { analyzeTarget } from "../src/core/analyzer"
import { TOOL_VERSION } from "../src/core/constants"
import type { AnalysisResult } from "../src/core/types"
import { renderJsonReport } from "../src/reporters/json"
import { RULE_PAGES_URL, renderSarifReport } from "../src/reporters/sarif"
import { builtInRules } from "../src/rules"
import { BAD, analyzeFixture, analyzeSource, fixturePath, runIn, withTempProject } from "./helpers"

const schema = JSON.parse(readFileSync(fixturePath("sarif", "sarif-schema-2.1.0.json"), "utf8"))
const ajv = new Ajv({ allErrors: true, strict: false })
addFormats(ajv)
const validateSchema = ajv.compile(schema)

interface Region {
	startLine: number
	startColumn: number
	endLine: number
	endColumn?: number
}

interface SarifResult {
	ruleId: string
	ruleIndex: number
	level: string
	message: { text: string }
	locations: { physicalLocation: { artifactLocation: { uri: string }; region: Region } }[]
	properties: { severity: string; confidence: string }
}

interface SarifRule {
	id: string
	shortDescription: { text: string }
	fullDescription: { text: string }
	help: { text: string; markdown: string }
	helpUri: string
	defaultConfiguration: { level: string }
	properties: Record<string, unknown> & { tags: string[] }
}

interface SarifLog {
	$schema: string
	version: string
	runs: {
		tool: { driver: { name: string; semanticVersion: string; rules: SarifRule[] } }
		invocations: {
			executionSuccessful: boolean
			toolExecutionNotifications: {
				level: string
				message: { text: string }
				properties: { kind: string }
			}[]
		}[]
		results: SarifResult[]
	}[]
}

/** Renders, checks against the schema and GitHub's needs, and parses. */
function sarifOf(result: AnalysisResult): SarifLog {
	const text = renderSarifReport(result, builtInRules)
	const log = JSON.parse(text)
	expectValid(log)
	expectGitHubFields(log)
	return log
}

function expectValid(log: unknown): void {
	const valid = validateSchema(log)
	expect(validateSchema.errors ?? [], JSON.stringify(validateSchema.errors, null, 2)).toEqual([])
	expect(valid).toBe(true)
}

/** The fields that GitHub code scanning reads or requires. */
function expectGitHubFields(log: SarifLog): void {
	expect(log.version).toBe("2.1.0")
	expect(log.$schema).toMatch(/^https:\/\//)
	expect(log.runs).toHaveLength(1)

	const [run] = log.runs
	const { driver } = run.tool
	expect(driver.name).toBe("scra")
	expect(driver.semanticVersion).toBe(TOOL_VERSION)

	const ids = driver.rules.map((rule) => rule.id)
	expect(new Set(ids).size).toBe(ids.length)
	for (const rule of driver.rules) {
		expect(rule.id).toMatch(/^[a-z-]+(\/(low|medium|high|critical))?$/)
		expect(rule.shortDescription.text.length).toBeGreaterThan(0)
		expect(rule.fullDescription.text.length).toBeGreaterThan(0)
		expect(rule.help.text.length).toBeGreaterThan(0)
		expect(rule.help.markdown).toContain(`${RULE_PAGES_URL}/${rule.id.split("/")[0]}.html`)
		expect(["error", "warning", "note"]).toContain(rule.defaultConfiguration.level)
		expect(rule.properties.tags).toContain("security")
		expect(["very-high", "high", "medium", "low"]).toContain(rule.properties.precision)
		expect(["error", "warning", "recommendation"]).toContain(rule.properties["problem.severity"])
		const score = Number(rule.properties["security-severity"])
		expect(score).toBeGreaterThan(0)
		expect(score).toBeLessThanOrEqual(10)
	}

	for (const result of run.results) {
		expect(result.ruleId).toBe(driver.rules[result.ruleIndex].id)
		expect(["error", "warning", "note"]).toContain(result.level)
		expect(result.message.text.length).toBeGreaterThan(0)
		expect(result.locations).toHaveLength(1)
		const { artifactLocation, region } = result.locations[0].physicalLocation
		// Relative to the repository root: no scheme, no leading slash, no backslash.
		expect(artifactLocation.uri).not.toMatch(/^[a-z][a-z0-9+.-]*:|^\/|\\/i)
		expect(region.startLine).toBeGreaterThanOrEqual(1)
		expect(region.startColumn).toBeGreaterThanOrEqual(1)
		// A pull request shows an alert only when all of its lines are in the diff.
		expect(region.endLine).toBe(region.startLine)
		if (region.endColumn !== undefined) {
			expect(region.endColumn).toBeGreaterThan(region.startColumn)
		}
	}
}

/** The source text that a region covers. */
function regionText(source: string, region: Region): string {
	const line = source.split(/\r?\n/)[region.startLine - 1]
	return line.slice(region.startColumn - 1, region.endColumn ? region.endColumn - 1 : undefined)
}

describe("sarif report", () => {
	test("the vendored schema is the official SARIF 2.1.0 schema", () => {
		expect(schema.id).toBe(
			"https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json",
		)
		// The checks below would pass for anything if the schema accepted anything.
		expect(validateSchema({ version: "2.1.0", runs: [{}] })).toBe(false)
		expect(validateSchema({ version: "2.0.0", runs: [] })).toBe(false)
	})

	test("the bundled example gives a valid log with one rule per built-in rule", async () => {
		const { result } = await analyzeFixture("plain-project")
		const log = sarifOf(result)
		const [run] = log.runs
		const ids = run.tool.driver.rules.map((rule) => rule.id)

		expect(ids.slice(0, builtInRules.length)).toEqual(builtInRules.map((rule) => rule.id))
		expect(run.results).toHaveLength(result.findings.length)
		expect(run.invocations).toEqual([{ executionSuccessful: true, toolExecutionNotifications: [] }])
		expect(
			new Set(run.results.map((item) => item.locations[0].physicalLocation.artifactLocation.uri)),
		).toEqual(new Set(["test/fixtures/plain-project/contracts/VulnerableVault.sol"]))
		expect(JSON.stringify(log)).not.toContain(JSON.stringify(process.cwd()).slice(1, -1))
	})

	test("rule metadata maps severity and confidence to GitHub's fields", async () => {
		const log = sarifOf(await analyzeSource("contract Empty {}"))
		const rules = new Map(log.runs[0].tool.driver.rules.map((rule) => [rule.id, rule]))

		expect(rules.get("delegatecall-usage")).toMatchObject({
			shortDescription: { text: "delegatecall usage" },
			helpUri: `${RULE_PAGES_URL}/delegatecall-usage.html`,
			defaultConfiguration: { level: "error" },
			properties: {
				tags: ["security", "execution-context"],
				precision: "high",
				"problem.severity": "error",
				"security-severity": "8.0",
			},
		})
		expect(rules.get("missing-access-control")?.properties).toMatchObject({
			precision: "medium",
			"problem.severity": "warning",
			"security-severity": "5.5",
		})
		expect(rules.get("selfdestruct-usage")?.properties).toMatchObject({
			"problem.severity": "error",
			"security-severity": "9.5",
		})
		expect(rules.get("weak-randomness")).toMatchObject({
			defaultConfiguration: { level: "warning" },
			properties: { "problem.severity": "warning", "security-severity": "5.5" },
		})
		for (const rule of builtInRules) {
			const descriptor = rules.get(rule.id)
			expect(descriptor?.fullDescription.text).toBe(rule.summary)
			expect(descriptor?.help.text).toContain(rule.remediation)
			expect(descriptor?.help.markdown).toContain(rule.remediation)
		}
		expect(rules.get("missing-access-control")?.help.text).toContain("It does not flag:")
		expect(rules.get("missing-access-control")?.help.markdown).toContain("**It does not flag:**")
		expect(log.runs[0].results).toEqual([])
	})

	test("a finding rated below its rule's default gets a rule id for that severity", async () => {
		const result = await analyzeSource(
			"contract T { function f(address impl) internal { assembly {\nlet ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0) } } }\ncontract K { function kill() external { selfdestruct(payable(msg.sender)); } }",
		)
		const delegatecall = result.findings.find((finding) => finding.ruleId === "delegatecall-usage")
		expect(delegatecall?.severity).toBe("medium")

		const log = sarifOf(result)
		const [run] = log.runs
		const item = run.results.find((entry) => entry.ruleId.startsWith("delegatecall-usage"))
		expect(item).toMatchObject({ ruleId: "delegatecall-usage/medium", level: "warning" })
		expect(run.tool.driver.rules[item?.ruleIndex ?? -1]).toMatchObject({
			id: "delegatecall-usage/medium",
			shortDescription: { text: "delegatecall usage (medium)" },
			defaultConfiguration: { level: "warning" },
			properties: { "security-severity": "5.5" },
		})
		expect(run.tool.driver.rules[item?.ruleIndex ?? -1].fullDescription.text).toContain(
			"rated medium; the rule's default is high",
		)

		// The default tier keeps the plain id.
		const selfdestruct = run.results.find((entry) => entry.ruleId.startsWith("selfdestruct"))
		expect(selfdestruct).toMatchObject({ ruleId: "selfdestruct-usage", level: "error" })
	})

	test("levels follow the severity of each finding", async () => {
		const source = [
			"contract Loop {",
			"address[] list;",
			"function add(address a) external { list.push(a); }",
			"function count() external view returns (uint256 n) {",
			"for (uint256 i = 0; i < list.length; i++) { n++; } } }",
		].join("\n")
		const result = await analyzeSource(source)
		const log = sarifOf(result)
		const loop = log.runs[0].results.find((item) => item.ruleId.startsWith("unbounded"))
		expect(loop).toMatchObject({ ruleId: "unbounded-storage-loop/low", level: "note" })
		expect(log.runs[0].tool.driver.rules[loop?.ruleIndex ?? -1].properties).toMatchObject({
			"problem.severity": "recommendation",
			"security-severity": "3.0",
		})
	})

	describe("each rule points at the line a reviewer should read", () => {
		const expected: Record<string, [line: number, text: string]> = {
			"delegatecall-usage": [6, "target.delegatecall(data)"],
			"external-call-before-state-update": [13, 'msg.sender.call{value: amount}("")'],
			"missing-access-control": [13, "function setFee(uint256 newFee) external"],
			"selfdestruct-usage": [6, "selfdestruct(payable(msg.sender))"],
			"tx-origin-auth": [12, "tx.origin"],
			"unbounded-storage-loop": [13, "for (uint256 i = 0; i < members.length; i++)"],
			"unchecked-low-level-call": [14, 'payable(msg.sender).call{value: amount}("")'],
			"weak-randomness": [
				12,
				"uint256(keccak256(abi.encodePacked(block.timestamp))) % players.length",
			],
		}

		test("every rule has a case", () => {
			expect(Object.keys(expected).sort()).toEqual(builtInRules.map((rule) => rule.id).sort())
		})

		test.each(Object.entries(expected))("%s", async (ruleId, [line, text]) => {
			const file = fixturePath("rule-examples", ruleId, "bad.sol")
			const { result } = await analyzeTarget(
				{ targetPath: file, projectType: "plain", minSeverity: "low", failOn: "critical" },
				builtInRules,
			)
			const log = sarifOf(result)
			const item = log.runs[0].results.find((entry) => entry.ruleId.split("/")[0] === ruleId)
			const { artifactLocation, region } = item?.locations[0].physicalLocation ?? {}

			expect(artifactLocation?.uri).toBe(`test/fixtures/rule-examples/${ruleId}/bad.sol`)
			expect(region).toMatchObject({ startLine: line, endLine: line })
			expect(regionText(await fs.readFile(file, "utf8"), region as Region)).toBe(text)
		})
	})

	test("a span over several lines is cut to its first line", async () => {
		const source = [
			"contract Market {",
			"    uint256 public fee;",
			"    function setFee(",
			"        uint256 newFee",
			"    ) external {",
			"        fee = newFee;",
			"    }",
			"    function pay(address target, bytes calldata data) external {",
			"        target.delegatecall(",
			"            data",
			"        );",
			"    }",
			"}",
		].join("\n")
		const result = await analyzeSource(source)
		const find = (ruleId: string, functionName: string) =>
			result.findings.find(
				(finding) => finding.ruleId === ruleId && finding.functionName === functionName,
			)
		// The JSON report keeps the full span.
		expect(find("missing-access-control", "setFee")?.location).toMatchObject({
			line: 3,
			endLine: 5,
		})
		expect(find("delegatecall-usage", "pay")?.location).toMatchObject({ line: 9, endLine: 11 })

		const log = sarifOf(result)
		const regionOf = (ruleId: string, line: number) =>
			log.runs[0].results
				.map((item) => ({ id: item.ruleId, ...item.locations[0].physicalLocation }))
				.find(({ id, region }) => id.split("/")[0] === ruleId && region.startLine === line)?.region
		expect(regionOf("missing-access-control", 3)).toEqual({
			startLine: 3,
			startColumn: 5,
			endLine: 3,
		})
		expect(regionText(source, regionOf("missing-access-control", 3) as Region)).toBe(
			"function setFee(",
		)
		expect(regionOf("delegatecall-usage", 9)).toEqual({ startLine: 9, startColumn: 9, endLine: 9 })
		expect(regionText(source, regionOf("delegatecall-usage", 9) as Region)).toBe(
			"target.delegatecall(",
		)
	})

	test("columns count UTF-16 code units, as columnKind says", async () => {
		const source = [
			"contract Shop {",
			'function close() external { string memory s = "\u{1F600}é"; selfdestruct(payable(msg.sender)); }',
			"}",
		].join("\n")
		const log = sarifOf(await analyzeSource(source))
		const item = log.runs[0].results.find((entry) => entry.ruleId === "selfdestruct-usage")
		const region = item?.locations[0].physicalLocation.region as Region

		expect(log.runs[0]).toMatchObject({ columnKind: "utf16CodeUnits" })
		expect(region.startColumn).toBe(source.split("\n")[1].indexOf("selfdestruct") + 1)
		expect(regionText(source, region)).toBe("selfdestruct(payable(msg.sender))")
	})

	test("suppressed findings and findings below --min-severity are left out", async () => {
		const source = [
			"contract Shop {",
			"uint256 fee;",
			"function setFee(uint256 f) external { fee = f; }",
			"function close() external {",
			"// scra-disable-next-line selfdestruct-usage",
			"selfdestruct(payable(msg.sender)); } }",
		].join("\n")
		const result = await analyzeSource(source)
		expect(result.suppressed).toBe(1)
		const ids = sarifOf(result).runs[0].results.map((item) => item.ruleId)
		expect(ids).not.toContain("selfdestruct-usage")
		expect(ids).toContain("missing-access-control")

		await withTempProject({ "contracts/T.sol": source }, async (root) => {
			const { result: filtered } = await analyzeTarget(
				{ targetPath: root, projectType: "plain", minSeverity: "critical", failOn: "critical" },
				builtInRules,
			)
			expect(sarifOf(filtered).runs[0].results).toEqual([])
		})
	})

	test("an incomplete analysis is a failed execution with a notification", async () => {
		await withTempProject(
			{
				"contracts/Broken.sol": `pragma solidity ^0.8.20;\nimport "./Missing.sol";\n${BAD}`,
			},
			async (root) => {
				const { result } = await analyzeTarget(
					{ targetPath: root, projectType: "plain", minSeverity: "low", failOn: "critical" },
					builtInRules,
				)
				expect(result.complete).toBe(false)
				const [run] = sarifOf(result).runs

				expect(run.invocations).toEqual([
					{
						executionSuccessful: false,
						toolExecutionNotifications: [
							{
								level: "error",
								message: { text: 'contracts/Broken.sol: Unable to resolve import "./Missing.sol"' },
								properties: { kind: "unresolved-import" },
							},
						],
					},
				])
				// The rest is still reported.
				expect(run.results.map((item) => item.ruleId)).toContain("selfdestruct-usage")
			},
		)
	})

	test("a notice is a note and the run still counts as successful", async () => {
		await withTempProject(
			{
				"contracts/T.sol": `pragma solidity ^0.8.20;
contract T {
// scra-disable-next-line no-such-rule
function f() external {}
}`,
			},
			async (root) => {
				const { result } = await analyzeTarget(
					{ targetPath: root, projectType: "plain", minSeverity: "low", failOn: "critical" },
					builtInRules,
				)
				expect(result.complete).toBe(true)
				const [invocation] = sarifOf(result).runs[0].invocations
				expect(invocation.executionSuccessful).toBe(true)
				expect(invocation.toolExecutionNotifications).toHaveLength(1)
				expect(invocation.toolExecutionNotifications[0]).toMatchObject({
					level: "note",
					properties: { kind: "unknown-rule" },
				})
			},
		)
	})

	test("file names become URI references", async () => {
		await withTempProject({ "My Vault #1.sol": BAD }, async (root) => {
			const { result } = await analyzeTarget(
				{
					targetPath: root,
					projectType: "plain",
					minSeverity: "low",
					failOn: "critical",
					cwd: root,
				},
				builtInRules,
			)
			const [run] = sarifOf(result).runs
			expect(
				new Set(run.results.map((item) => item.locations[0].physicalLocation.artifactLocation.uri)),
			).toEqual(new Set(["My%20Vault%20%231.sol"]))
		})
	})
})

describe("sarif on the command line", () => {
	async function capture(args: string[], cwd: string) {
		let stdout = ""
		let stderr = ""
		const code = await runCli(args, {
			cwd: () => cwd,
			stdout: (text) => {
				stdout += text
			},
			stderr: (text) => {
				stderr += text
			},
		})
		return { code, stdout, stderr }
	}

	test("--sarif writes the log next to the other reports", async () => {
		await withTempProject({ ".git/HEAD": "", "src/A.sol": BAD }, async (root) => {
			const result = await runIn(root, [
				".",
				"--json",
				"out/r.json",
				"--html",
				"out/r.html",
				"--sarif",
				"out/r.sarif",
			])
			expect(result.code).toBe(1)

			const log = JSON.parse(await fs.readFile(path.join(root, "out", "r.sarif"), "utf8"))
			expectValid(log)
			expectGitHubFields(log)
			expect(
				log.runs[0].results.map(
					(item: SarifResult) => item.locations[0].physicalLocation.artifactLocation.uri,
				),
			).toEqual(["src/A.sol", "src/A.sol"])

			// A second run replaces the earlier log.
			expect((await runIn(root, [".", "--sarif", "out/r.sarif"])).code).toBe(1)
		})
	})

	test("--format sarif writes the log to stdout and warnings to stderr", async () => {
		await withTempProject(
			{ ".git/HEAD": "", "a.sol": `import "./missing.sol";\n${BAD}` },
			async (root) => {
				const { code, stdout, stderr } = await capture(["analyze", ".", "--format", "sarif"], root)
				expect(code).toBe(1)
				const log = JSON.parse(stdout)
				expectValid(log)
				expect(log.runs[0].invocations[0].executionSuccessful).toBe(false)
				expect(stderr).toContain('warning: a.sol: Unable to resolve import "./missing.sol"')
			},
		)
	})

	test("the sarif report keeps the json report's findings", async () => {
		const { result } = await analyzeFixture("plain-project")
		const json = JSON.parse(renderJsonReport(result))
		const log = sarifOf(result)
		expect(log.runs[0].results.map((item) => item.message.text)).toEqual(
			json.findings.map((finding: { message: string }) => finding.message),
		)
	})

	test.each([
		[["--sarif", "a.sol"], "--sarif must not write to a .sol file: a.sol"],
		[["--sarif", "foundry.toml"], "--sarif must not write to a project file: foundry.toml"],
		[
			["--sarif", "data.json"],
			"--sarif must not replace a file that is not a scra report: data.json",
		],
		[["--json", "r.txt", "--sarif", "./r.txt"], "must write to different files"],
		[["--html", "r.txt", "--sarif", "./r.txt"], "must write to different files"],
		[["--sarif", ""], "--sarif must not be empty."],
	])("%s is refused before anything is written", async (args, message) => {
		const files = { ".git/HEAD": "", "a.sol": BAD, "data.json": '{ "name": "x" }' }
		await withTempProject(files, async (root) => {
			const result = await runIn(root, [".", ...args])
			expect(result).toMatchObject({ code: 2, stdout: "" })
			expect(result.stderr).toContain(message)
			expect(await fs.readFile(path.join(root, "a.sol"), "utf8")).toBe(BAD)
			expect(await fs.readFile(path.join(root, "data.json"), "utf8")).toBe('{ "name": "x" }')
			expect(await fs.readdir(root)).not.toContain("r.txt")
		})
	})

	test("the third report is compared with both earlier ones", async () => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD, "r.html": "" }, async (root) => {
			await fs.link(path.join(root, "r.html"), path.join(root, "r.sarif"))
			const result = await runIn(root, [
				".",
				"--json",
				"r.json",
				"--html",
				"r.html",
				"--sarif",
				"r.sarif",
			])
			expect(result).toMatchObject({ code: 2, stdout: "" })
			expect(result.stderr).toContain("must write to different files")
			expect(await fs.readFile(path.join(root, "r.html"), "utf8")).toBe("")
			expect(await fs.readdir(root)).not.toContain("r.json")
		})
	})

	test("--sarif may replace an earlier json or html report, and they may replace it", async () => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD }, async (root) => {
			for (const args of [
				["--json", "one"],
				["--sarif", "one"],
				["--html", "one"],
				["--sarif", "one"],
				["--json", "one"],
			]) {
				expect((await runIn(root, [".", ...args])).code, args.join(" ")).toBe(1)
			}
		})
	})
})
