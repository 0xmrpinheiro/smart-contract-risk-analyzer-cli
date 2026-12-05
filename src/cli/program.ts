import path from "node:path"

import { Command, CommanderError, Option } from "commander"

import { analyzeTarget } from "../core/analyzer"
import {
	CONFIG_FILE,
	EMPTY_CONFIG,
	assertPatterns,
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
import { AnalysisFailure, debugError, errorCode } from "../core/errors"
import { checkTarget } from "../core/project"
import type { ProjectType, Severity } from "../core/types"
import { describeWarning, escapeControls, isNotice } from "../core/utils"
import { renderHtmlReport } from "../reporters/html"
import { renderJsonReport } from "../reporters/json"
import { renderSarifReport } from "../reporters/sarif"
import { renderRulesList, renderTextReport } from "../reporters/text"
import { builtInRules } from "../rules"
import { assertReportPaths, writeReport } from "./reports"

export interface CliIo {
	cwd: () => string
	stdout: (message: string) => void
	stderr: (message: string) => void
	/** True when stdout is a terminal. */
	isTerminal?: boolean
}

interface AnalyzeCliOptions {
	project: ProjectType
	format: "text" | "json" | "sarif"
	minSeverity?: Severity
	failOn?: Severity
	json?: string
	html?: string
	sarif?: string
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
			new Option("--format <format>", "Stdout format")
				.choices(["text", "json", "sarif"])
				.default("text"),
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
		.option("--sarif <path>", "Write a SARIF 2.1.0 report to a file, for GitHub code scanning")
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
			debugError(error)
			io.stderr(`${escapeControls(error.message)}\n`)
			return error.exitCode
		}

		if (error instanceof CommanderError) {
			return error.exitCode === 1 ? 2 : error.exitCode
		}

		io.stderr(`Unexpected error: ${escapeControls(describeError(error))}\n`)
		debugError(error)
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
	assertNotEmpty([
		["The target", target],
		["--config", options.config],
		["--json", options.json],
		["--html", options.html],
		["--sarif", options.sarif],
	])
	const cwd = io.cwd()
	const targetPath = path.resolve(cwd, target)
	const reports = await assertReportPaths(options, cwd)
	const { isFile } = await checkTarget(targetPath, cwd)
	const configPath = await findConfig(targetPath, isFile, options, cwd)
	const config = configPath ? await loadConfig(configPath, RULE_IDS) : EMPTY_CONFIG
	const rules = new Map(config.rules)
	const disabled = options.disable ?? []
	const exclude = options.exclude ?? []
	assertRuleIds(disabled, RULE_IDS, "--disable")
	assertPatterns(exclude, "--exclude")

	for (const id of disabled) {
		rules.set(id, { off: true })
	}

	const execution = await analyzeTarget(
		{
			targetPath,
			projectType: options.project,
			minSeverity: options.minSeverity ?? config.minSeverity ?? DEFAULT_MIN_SEVERITY,
			failOn: options.failOn ?? config.failOn ?? DEFAULT_FAIL_ON,
			cwd,
			exclude,
			excludeFrom: configPath
				? { folder: path.dirname(configPath), patterns: config.exclude }
				: undefined,
			includeDependencies: options.includeDeps ?? config.includeDependencies ?? false,
			rules,
			configPath,
		},
		builtInRules,
	)

	const { result } = execution
	const render = {
		"--json": () => renderJsonReport(result),
		"--html": () => renderHtmlReport(result),
		"--sarif": () => renderSarifReport(result, builtInRules),
	}
	io.stdout(
		options.format === "text"
			? renderTextReport(result, wantsColor(options.color, io))
			: render[`--${options.format}`](),
	)

	for (const warning of result.warnings) {
		// The text report already lists the problems. A notice is easy to miss there.
		if (options.format !== "text" || isNotice(warning)) {
			io.stderr(`warning: ${escapeControls(describeWarning(warning))}\n`)
		}
	}

	for (const report of reports) {
		await writeReport(report, render[report.flag](), reports)
	}

	if (options.strict && !result.complete) {
		io.stderr("Analysis incomplete, and --strict is set.\n")
		return 2
	}

	return execution.hasFailingFindings ? 1 : 0
}

/** An empty path, often an unset variable in a script, would stand for the current folder. */
function assertNotEmpty(values: [name: string, value: unknown][]): void {
	for (const [name, value] of values) {
		if (value === "") {
			throw new AnalysisFailure("usage", `${name} must not be empty.`)
		}
	}
}

async function findConfig(
	targetPath: string,
	isFile: boolean,
	options: AnalyzeCliOptions,
	cwd: string,
): Promise<string | undefined> {
	if (options.config === false) {
		return undefined
	}

	return typeof options.config === "string"
		? path.resolve(cwd, options.config)
		: findConfigFile(targetPath, isFile, options.project)
}
