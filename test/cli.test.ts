import { promises as fs } from "node:fs"
import path from "node:path"

import { describe, expect, test } from "vitest"

import { runCli } from "../src/cli/program"
import { fixturePath, withTempProject } from "./helpers"

function createIo(cwd = process.cwd()) {
	let stdout = ""
	let stderr = ""

	return {
		io: {
			cwd: () => cwd,
			stdout: (message: string) => {
				stdout += message
			},
			stderr: (message: string) => {
				stderr += message
			},
		},
		stdout: () => stdout,
		stderr: () => stderr,
	}
}

describe("cli", () => {
	test("returns exit code 1 when findings meet the fail-on threshold", async () => {
		const streams = createIo()
		const exitCode = await runCli(
			["analyze", fixturePath("plain-project"), "--no-color", "--fail-on", "high"],
			streams.io,
		)

		expect(exitCode).toBe(1)
		expect(streams.stdout()).toContain("Severity summary:")
	})

	test("supports json stdout output with severity filtering", async () => {
		const streams = createIo()
		const exitCode = await runCli(
			[
				"analyze",
				fixturePath("plain-project"),
				"--format",
				"json",
				"--min-severity",
				"critical",
				"--fail-on",
				"critical",
			],
			streams.io,
		)

		expect(exitCode).toBe(1)
		const parsed = JSON.parse(streams.stdout())
		expect(
			parsed.findings.every((finding: { severity: string }) => finding.severity === "critical"),
		).toBe(true)
	})

	test("writes json and html report files", async () => {
		await withTempProject({}, async (tempRoot) => {
			const outputRoot = path.join(tempRoot, "reports")
			const streams = createIo()
			const exitCode = await runCli(
				[
					"analyze",
					fixturePath("plain-project", "contracts", "SafeVault.sol"),
					"--no-color",
					"--json",
					path.join(outputRoot, "report.json"),
					"--html",
					path.join(outputRoot, "report.html"),
				],
				streams.io,
			)

			expect(exitCode).toBe(0)
			await expect(fs.readFile(path.join(outputRoot, "report.json"), "utf8")).resolves.toContain(
				'"tool": "smart-contract-risk-analyzer"',
			)
			await expect(fs.readFile(path.join(outputRoot, "report.html"), "utf8")).resolves.toContain(
				"Smart Contract Risk Analyzer",
			)
		})
	})

	test("reports an unresolved import as a warning, and fails on it with --strict", async () => {
		await withTempProject(
			{
				"contracts/Broken.sol": `pragma solidity ^0.8.20;\nimport "./Missing.sol";\ncontract Broken { function x() external { selfdestruct(payable(msg.sender)); } }`,
			},
			async (tempRoot) => {
				const target = path.join(tempRoot, "contracts")
				const lenient = createIo()
				expect(await runCli(["analyze", target, "--no-color"], lenient.io)).toBe(1)
				expect(lenient.stdout()).toContain("ANALYSIS INCOMPLETE")
				expect(lenient.stdout()).toContain("selfdestruct-usage")
				expect(lenient.stdout()).toContain('Unable to resolve import "./Missing.sol"')

				const strict = createIo()
				expect(await runCli(["analyze", target, "--no-color", "--strict"], strict.io)).toBe(2)
			},
		)
	})

	test("accepts a leading separator in forwarded script args", async () => {
		const streams = createIo()
		const exitCode = await runCli(["--", "rules", "--no-color"], streams.io)

		expect(exitCode).toBe(0)
		expect(streams.stdout()).toContain("Built-in Rules")
	})

	test("the first run in README.md prints what the README shows", async () => {
		const readme = (await fs.readFile("README.md", "utf8")).replaceAll("\r\n", "\n")
		const section = readme.slice(readme.indexOf("## First run"))
		const contract = section.match(/<!-- first-run-contract -->\n```solidity\n([\s\S]*?)```/u)?.[1]
		const args = section.match(/```sh\nscra (.+)\n```/u)?.[1].split(" ") ?? []
		const output = section.match(/<!-- first-run-output -->\n```text\n([\s\S]*?)```/u)?.[1]

		expect(contract).toBeDefined()
		expect(args).toEqual(["analyze", "Bank.sol"])
		// The README asks for the contract in an empty folder, and runs scra from there.
		await withTempProject({ "Bank.sol": contract ?? "" }, async (root) => {
			const streams = createIo(root)

			expect(await runCli(args, streams.io)).toBe(0)
			expect(streams.stdout()).toBe(output)
			expect(await runCli([...args, "--fail-on", "high"], createIo(root).io)).toBe(0)
			expect(await runCli([...args, "--fail-on", "medium"], createIo(root).io)).toBe(1)
		})
	})
})
