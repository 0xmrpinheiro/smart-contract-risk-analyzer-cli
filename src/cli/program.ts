import { promises as fs } from "node:fs"
import path from "node:path"

import { Command, CommanderError, Option } from "commander"

import { analyzeTarget } from "../core/analyzer"
import {
	CONFIG_FILE,
	EMPTY_CONFIG,
	assertRuleIds,
	findConfigFile,
	loadConfig,
} from "../core/config"
import {
	DEFAULT_FAIL_ON,
	DEFAULT_MIN_SEVERITY,
	SEVERITY_LEVELS,
	TOOL_VERSION,
} from "../core/constants"
import { AnalysisFailure, errorCode } from "../core/errors"
import { realPath } from "../core/project"
import type { ProjectType, Severity } from "../core/types"
import { describeWarning, escapeControls, isNotice, isSolidityFile } from "../core/utils"
import { renderHtmlReport } from "../reporters/html"
import { renderJsonReport } from "../reporters/json"
import { renderRulesList, renderTextReport } from "../reporters/text"
import { builtInRules } from "../rules"

export interface CliIo {
	cwd: () => string
	stdout: (message: string) => void
	stderr: (message: string) => void
	/** True when stdout is a terminal. */
	isTerminal?: boolean
}

interface AnalyzeCliOptions {
	project: ProjectType
	format: "text" | "json"
	minSeverity?: Severity
	failOn?: Severity
	json?: string
	html?: string
	color: boolean
	includeDeps?: boolean
	strict?: boolean
	disable?: string[]
	exclude?: string[]
	/** A path, or false for --no-config. */
	config?: string | boolean
}

const RULE_IDS = builtInRules.map((rule) => rule.id)

const collect = (value: string, previous: string[] = []): string[] => [...previous, value]

const DEFAULT_IO: CliIo = {
	cwd: () => process.cwd(),
	stdout: (message) => process.stdout.write(message),
	stderr: (message) => process.stderr.write(message),
	isTerminal: process.stdout.isTTY,
}

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
	const program = new Command()
	let exitCode = 0

	program
		.name("scra")
		.description("Smart Contract Risk Analyzer")
		.showHelpAfterError()
		.configureOutput({
			writeOut: (value: string) => io.stdout(value),
			writeErr: (value: string) => io.stderr(value.split("\n").map(escapeControls).join("\n")),
		})
		.version(TOOL_VERSION)
		.exitOverride()

	const configFlags = new Set<string>()
	const analyze = program
		.command("analyze")
		.description("Analyze a Solidity file or project directory.")
		.argument("[target]", "File or directory to analyze", ".")
		.addOption(
			new Option("--project <type>", "Project layout to use")
				.choices(["auto", "foundry", "hardhat", "plain"])
				.default("auto"),
		)
		.addOption(
			new Option("--format <format>", "Stdout format").choices(["text", "json"]).default("text"),
		)
		.addOption(
			new Option(
				"--min-severity <severity>",
				`Minimum severity to include in reports (default: ${DEFAULT_MIN_SEVERITY})`,
			).choices([...SEVERITY_LEVELS]),
		)
		.addOption(
			new Option(
				"--fail-on <severity>",
				`Return exit code 1 when findings meet this threshold (default: ${DEFAULT_FAIL_ON})`,
			).choices([...SEVERITY_LEVELS]),
		)
		.option("--include-deps", "Also report findings in dependencies")
		.option("--no-include-deps", "Do not report them, even if the config file says so")
		.option("--strict", "Return exit code 2 when an import or file cannot be read")
		.option("--disable <rule-id>", "Switch off a rule (repeatable)", collect)
		.option(
			"--exclude <glob>",
			"Do not report matching files (repeatable, adds to the config file)",
			collect,
		)
		.option("--config <path>", `Config file (default: the nearest ${CONFIG_FILE})`)
		.option("--no-config", "Ignore the config file")
		.option("--json <path>", "Write the JSON report to a file")
		.option("--html <path>", "Write the HTML report to a file")
		.option("--no-color", "Disable ANSI colors in text output")
		.action(async (target: string, options: AnalyzeCliOptions) => {
			if (configFlags.size > 1) {
				throw new AnalysisFailure("usage", "--config and --no-config cannot be used together.")
			}
			exitCode = await handleAnalyze(target, options, io)
		})

	for (const name of ["config", "no-config"]) {
		analyze.on(`option:${name}`, () => configFlags.add(name))
	}

	program
		.command("rules")
		.description("List all built-in rules.")
		.option("--no-color", "Disable ANSI colors in text output")
		.action((options: { color: boolean }) => {
			io.stdout(renderRulesList(builtInRules, wantsColor(options.color, io)))
		})

	try {
		await program.parseAsync(normalizeUserArgv(argv), { from: "user" })
		return exitCode
	} catch (error) {
		if (error instanceof AnalysisFailure) {
			io.stderr(`${escapeControls(error.message)}\n`)
			return error.exitCode
		}

		if (error instanceof CommanderError) {
			return error.exitCode === 1 ? 2 : error.exitCode
		}

		io.stderr(`Unexpected error: ${escapeControls(describeError(error))}\n`)
		if (process.env.SCRA_DEBUG && error instanceof Error) {
			io.stderr(`${error.stack}\n`)
		}
		return 2
	}
}

function describeError(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error)
	}

	// The message of a file error contains an absolute path.
	return "syscall" in error ? errorCode(error) : error.message
}

/** `--no-color` wins, then FORCE_COLOR, then NO_COLOR. Otherwise only a terminal gets colors. */
function wantsColor(option: boolean, io: CliIo): boolean {
	const { FORCE_COLOR, NO_COLOR } = process.env

	if (!option) {
		return false
	}

	if (FORCE_COLOR) {
		return FORCE_COLOR !== "0"
	}

	return !NO_COLOR && Boolean(io.isTerminal)
}

function normalizeUserArgv(argv: string[]): string[] {
	let startIndex = 0

	while (argv[startIndex] === "--") {
		startIndex += 1
	}

	return argv.slice(startIndex)
}

async function handleAnalyze(
	target: string,
	options: AnalyzeCliOptions,
	io: CliIo,
): Promise<number> {
	const targetPath = path.resolve(io.cwd(), target)
	await assertReportPaths(options, io.cwd())
	const configPath = await findConfig(targetPath, options, io)
	const config = configPath ? await loadConfig(configPath, RULE_IDS) : EMPTY_CONFIG
	const rules = new Map(config.rules)
	const disabled = options.disable ?? []
	assertRuleIds(disabled, RULE_IDS, "--disable")

	for (const id of disabled) {
		rules.set(id, { off: true })
	}

	const execution = await analyzeTarget(
		{
			targetPath,
			projectType: options.project,
			minSeverity: options.minSeverity ?? config.minSeverity ?? DEFAULT_MIN_SEVERITY,
			failOn: options.failOn ?? config.failOn ?? DEFAULT_FAIL_ON,
			cwd: io.cwd(),
			exclude: [...config.exclude, ...(options.exclude ?? [])],
			includeDependencies: options.includeDeps ?? config.includeDependencies ?? false,
			rules,
			configPath,
		},
		builtInRules,
	)

	const { result } = execution
	const jsonReport = renderJsonReport(result)
	io.stdout(
		options.format === "json"
			? jsonReport
			: renderTextReport(result, wantsColor(options.color, io)),
	)

	for (const warning of result.warnings) {
		// The text report already lists the problems. A notice is easy to miss there.
		if (options.format === "json" || isNotice(warning)) {
			io.stderr(`warning: ${escapeControls(describeWarning(warning))}\n`)
		}
	}

	if (options.json !== undefined) {
		await writeReport(options.json, jsonReport, io.cwd())
	}

	if (options.html !== undefined) {
		await writeReport(options.html, renderHtmlReport(result), io.cwd())
	}

	if (options.strict && !result.complete) {
		io.stderr("Analysis incomplete, and --strict is set.\n")
		return 2
	}

	return execution.hasFailingFindings ? 1 : 0
}

async function findConfig(
	targetPath: string,
	options: AnalyzeCliOptions,
	io: CliIo,
): Promise<string | undefined> {
	if (options.config === false) {
		return undefined
	}

	return typeof options.config === "string"
		? path.resolve(io.cwd(), options.config)
		: findConfigFile(targetPath)
}

/** A typing mistake must not replace source code, or one report with the other. */
async function assertReportPaths(options: AnalyzeCliOptions, cwd: string): Promise<void> {
	const seen = new Set<string>()

	for (const [flag, filePath] of [
		["--json", options.json],
		["--html", options.html],
	]) {
		if (filePath === undefined) {
			continue
		}

		const absolutePath = path.resolve(cwd, filePath)
		const real = await realPath(absolutePath)
		if (isSolidityFile(absolutePath) || isSolidityFile(real)) {
			throw new AnalysisFailure("usage", `${flag} must not write to a .sol file: ${filePath}`)
		}

		if (seen.has(absolutePath) || seen.has(real)) {
			throw new AnalysisFailure("usage", "--json and --html must write to different files.")
		}
		seen.add(absolutePath).add(real)
	}
}

async function writeReport(filePath: string, content: string, cwd: string): Promise<void> {
	const absolutePath = path.resolve(cwd, filePath)

	try {
		await fs.mkdir(path.dirname(absolutePath), { recursive: true })
		await fs.writeFile(absolutePath, content, "utf8")
	} catch (error) {
		throw new AnalysisFailure("io", `Unable to write report ${filePath}: ${errorCode(error)}`)
	}
}
