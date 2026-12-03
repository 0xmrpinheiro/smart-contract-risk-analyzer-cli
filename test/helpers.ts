import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { runCli } from "../src/cli/program"
import { analyzeTarget } from "../src/core/analyzer"
import type { AnalysisResult, AnalysisWarning } from "../src/core/types"
import { builtInRules } from "../src/rules"

export const fixturesRoot = path.resolve(process.cwd(), "test", "fixtures")

export function fixturePath(...segments: string[]): string {
	return path.join(fixturesRoot, ...segments)
}

export async function analyzeFixture(
	fixtureName: string,
	overrides: Partial<{
		targetPath: string
		projectType: "auto" | "foundry" | "hardhat" | "plain"
		minSeverity: "low" | "medium" | "high" | "critical"
		failOn: "low" | "medium" | "high" | "critical"
	}> = {},
) {
	return analyzeTarget(
		{
			targetPath: overrides.targetPath ?? fixturePath(fixtureName),
			projectType: overrides.projectType ?? "auto",
			minSeverity: overrides.minSeverity ?? "low",
			failOn: overrides.failOn ?? "critical",
		},
		builtInRules,
	)
}

export async function withTempProject(
	files: Record<string, string>,
	callback: (root: string) => Promise<void>,
): Promise<void> {
	// The temporary folder itself may be a link or a short name.
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "scra-")))

	try {
		for (const [relativeFilePath, content] of Object.entries(files)) {
			const absolutePath = path.join(root, relativeFilePath)
			await fs.mkdir(path.dirname(absolutePath), { recursive: true })
			await fs.writeFile(absolutePath, content, "utf8")
		}

		await callback(root)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
}

export async function withHardhatFixture(callback: (root: string) => Promise<void>): Promise<void> {
	const [config, contract, dependency] = await Promise.all([
		fs.readFile(fixturePath("hardhat-project", "hardhat.config.js"), "utf8"),
		fs.readFile(fixturePath("hardhat-project", "contracts", "HardhatVault.sol"), "utf8"),
		fs.readFile(
			fixturePath(
				"foundry-project",
				"lib",
				"openzeppelin-contracts",
				"contracts",
				"token",
				"ERC20",
				"ERC20.sol",
			),
			"utf8",
		),
	])
	await withTempProject(
		{
			"hardhat.config.js": config,
			"contracts/HardhatVault.sol": contract,
			"node_modules/@openzeppelin/contracts/token/ERC20/ERC20.sol": dependency,
		},
		callback,
	)
}

/** Analyzes one Solidity source as a plain project. */
export async function analyzeSource(source: string): Promise<AnalysisResult> {
	let result: AnalysisResult | undefined

	await withTempProject({ "contracts/T.sol": source }, async (root) => {
		const execution = await analyzeTarget(
			{ targetPath: root, projectType: "plain", minSeverity: "low", failOn: "critical" },
			builtInRules,
		)
		result = execution.result
	})

	return result as AnalysisResult
}

export const BAD =
	"contract Bad {\nfunction kill() external {\nselfdestruct(payable(msg.sender)); } }"
export const WARN =
	"contract Warn {\nuint256 fee;\nfunction setFee(uint256 f) external { fee = f; } }"

export const BAD_IDS = (file: string): string[] => [
	`${file} missing-access-control`,
	`${file} selfdestruct-usage`,
]

export interface RunOutcome {
	code: number
	stdout: string
	stderr: string
	/** `file rule-id`, sorted. */
	ids: string[]
	/** Files with a finding, each once. */
	files: string[]
	warnings: AnalysisWarning[]
	complete?: boolean
}

/** Runs `scra analyze --format json` in a folder. */
export async function runIn(root: string, args: string[]): Promise<RunOutcome> {
	let stdout = ""
	let stderr = ""
	const code = await runCli(["analyze", ...args, "--format", "json"], {
		cwd: () => root,
		stdout: (text) => {
			stdout += text
		},
		stderr: (text) => {
			stderr += text
		},
	})
	const report: Partial<AnalysisResult> = stdout.startsWith("{") ? JSON.parse(stdout) : {}
	const findings = report.findings ?? []

	return {
		code,
		stdout,
		stderr,
		ids: findings.map(({ location, ruleId }) => `${location.relativePath} ${ruleId}`).sort(),
		files: [...new Set(findings.map(({ location }) => location.relativePath))].sort(),
		warnings: report.warnings ?? [],
		complete: report.complete,
	}
}

/** The same in a temporary repository with these files. */
export async function run(
	files: Record<string, string>,
	args: string[],
	prepare: (root: string) => Promise<void> = async () => {},
): Promise<RunOutcome> {
	let outcome: RunOutcome | undefined

	await withTempProject({ ".git/HEAD": "", ...files }, async (root) => {
		await prepare(root)
		outcome = await runIn(root, args)
	})

	return outcome as RunOutcome
}
