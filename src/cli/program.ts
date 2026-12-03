import { promises as fs } from "node:fs"
import path from "node:path"

import { Command, CommanderError, Option } from "commander"

import { analyzeTarget } from "../core/analyzer"
import { CONFIG_FILE, type ScraConfig, assertRuleIds, loadConfig } from "../core/config"
import { DEFAULT_FAIL_ON, DEFAULT_MIN_SEVERITY, SEVERITY_LEVELS } from "../core/constants"
import { AnalysisFailure } from "../core/errors"
import { prepareProject } from "../core/project"
import type { ProjectType, Severity } from "../core/types"
import { renderHtmlReport } from "../reporters/html"
import { renderJsonReport } from "../reporters/json"
import { renderRulesList, renderTextReport } from "../reporters/text"
import { builtInRules } from "../rules"

export interface CliIo {
	cwd: () => string
	stdout: (message: string) => void
	stderr: (message: string) => void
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
			writeErr: (value: string) => io.stderr(value),
		})
		.exitOverride()

	program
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
		.option("--strict", "Return exit code 2 when an import or file cannot be read")
		.option("--disable <rule-id>", "Switch off a rule (repeatable)", collect)
		.option("--exclude <glob>", "Do not report matching files (repeatable)", collect)
		.option("--config <path>", `Config file (default: ${CONFIG_FILE} in the project root)`)
		.option("--no-config", "Ignore the config file")
		.option("--json <path>", "Write the JSON report to a file")
		.option("--html <path>", "Write the HTML report to a file")
		.option("--no-color", "Disable ANSI colors in text output")
		.action(async (target: string, options: AnalyzeCliOptions) => {
			exitCode = await handleAnalyze(target, options, io)
		})

	program
		.command("rules")
		.description("List all built-in rules.")
		.option("--no-color", "Disable ANSI colors in text output")
		.action((options: { color: boolean }) => {
			io.stdout(renderRulesList(builtInRules, options.color !== false))
		})

	try {
		await program.parseAsync(normalizeUserArgv(argv), { from: "user" })
		return exitCode
	} catch (error) {
		if (error instanceof AnalysisFailure) {
			io.stderr(`${error.message}\n`)
			return error.exitCode
		}

		if (error instanceof CommanderError) {
			return error.exitCode === 1 ? 2 : error.exitCode
		}

		const message = error instanceof Error ? error.message : String(error)
		io.stderr(`Unexpected error: ${message}\n`)
		if (process.env.SCRA_DEBUG && error instanceof Error) {
			io.stderr(`${error.stack}\n`)
		}
		return 2
	}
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
	const config = await readConfig(targetPath, options, io)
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
		},
		builtInRules,
	)

	const { result } = execution
	const jsonReport = renderJsonReport(result)
	io.stdout(options.format === "json" ? jsonReport : renderTextReport(result, options.color))

	// The text report lists the warnings itself.
	if (options.format === "json") {
		for (const warning of result.warnings) {
			io.stderr(`warning: ${warning.file}: ${warning.detail}\n`)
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

async function readConfig(
	targetPath: string,
	options: AnalyzeCliOptions,
	io: CliIo,
): Promise<ScraConfig> {
	if (options.config === false) {
		return { exclude: [], rules: new Map() }
	}

	if (typeof options.config === "string") {
		return loadConfig(path.resolve(io.cwd(), options.config), RULE_IDS, true)
	}

	const { projectRoot } = await prepareProject(targetPath, options.project)
	return loadConfig(path.join(projectRoot, CONFIG_FILE), RULE_IDS, false)
}

async function writeReport(filePath: string, content: string, cwd: string): Promise<void> {
	const absolutePath = path.resolve(cwd, filePath)

	try {
		await fs.mkdir(path.dirname(absolutePath), { recursive: true })
		await fs.writeFile(absolutePath, content, "utf8")
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "unknown error"
		throw new AnalysisFailure("io", `Unable to write report ${filePath}: ${code}`)
	}
}
