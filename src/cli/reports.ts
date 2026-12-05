import { promises as fs } from "node:fs"
import path from "node:path"

import { CONFIG_FILE } from "../core/config"
import { TOOL_NAME, TOOL_URL } from "../core/constants"
import { AnalysisFailure, debugError, errorCode } from "../core/errors"
import { HARDHAT_CONFIG_FILES } from "../core/project"
import { foldCase, isSolidityFile } from "../core/utils"

export interface ReportFile {
	flag: "--json" | "--html" | "--sarif"
	/** As the user typed it. */
	name: string
	absolutePath: string
}

const PROJECT_FILES = [
	CONFIG_FILE,
	"foundry.toml",
	"package.json",
	"remappings.txt",
	...HARDHAT_CONFIG_FILES,
]

/** Near the start of every report, also of reports from earlier versions. */
const REPORT_MARKS = [
	`"tool": "${TOOL_NAME}"`,
	"<title>scra report</title>",
	`"informationUri": "${TOOL_URL}"`,
]

/** A typing mistake must not replace other files, or one report with the other. */
export async function assertReportPaths(
	options: { json?: string; html?: string; sarif?: string },
	cwd: string,
): Promise<ReportFile[]> {
	const reports: ReportFile[] = []
	const seen = new Set<string>()

	for (const [flag, name] of [
		["--json", options.json],
		["--html", options.html],
		["--sarif", options.sarif],
	] as const) {
		if (name === undefined) {
			continue
		}

		const absolutePath = path.resolve(cwd, name)
		const written = await resolveWritten(absolutePath)
		const names = [absolutePath, written].map((file) => path.basename(file).toLowerCase())
		if (names.some(isSolidityFile)) {
			throw new AnalysisFailure("usage", `${flag} must not write to a .sol file: ${name}`)
		}
		if (names.some((file) => PROJECT_FILES.includes(file))) {
			throw new AnalysisFailure("usage", `${flag} must not write to a project file: ${name}`)
		}
		if (!(await canReplace(absolutePath))) {
			throw new AnalysisFailure(
				"usage",
				`${flag} must not replace a file that is not a scra report: ${name}`,
			)
		}

		const key = foldCase(written)
		if (seen.has(key) || (await isSameAsAny(reports, absolutePath))) {
			throw sameFileFailure()
		}
		seen.add(key)
		reports.push({ flag, name, absolutePath })
	}

	return reports
}

export async function writeReport(
	report: ReportFile,
	content: string,
	reports: ReportFile[],
): Promise<void> {
	const { name, absolutePath } = report

	try {
		await fs.mkdir(path.dirname(absolutePath), { recursive: true })
	} catch (error) {
		throw writeFailure(name, error)
	}

	// Two names that looked different may still be one file, once the first report is there.
	if (await isSameAsAny(reports.slice(0, reports.indexOf(report)), absolutePath)) {
		throw sameFileFailure()
	}

	try {
		await fs.writeFile(absolutePath, content, "utf8")
	} catch (error) {
		throw writeFailure(name, error)
	}
}

function writeFailure(name: string, error: unknown): AnalysisFailure {
	debugError(error)
	return new AnalysisFailure("io", `Unable to write report ${name}: ${errorCode(error)}`)
}

function sameFileFailure(): AnalysisFailure {
	return new AnalysisFailure("usage", "--json, --html and --sarif must write to different files.")
}

/** The file that a write would reach. It and its folders may not be there yet. */
async function resolveWritten(filePath: string, links = 0): Promise<string> {
	try {
		return await fs.realpath(filePath)
	} catch {
		const parent = path.dirname(filePath)
		if (parent === filePath) {
			return filePath
		}

		const realParent = await resolveWritten(parent, links)
		const link = await fs.readlink(filePath).catch(() => undefined)
		return link !== undefined && links < 40
			? resolveWritten(path.resolve(realParent, link), links + 1)
			: path.join(realParent, path.basename(filePath))
	}
}

async function isSameAsAny(reports: ReportFile[], filePath: string): Promise<boolean> {
	for (const report of reports) {
		if (await isSameFile(report.absolutePath, filePath)) {
			return true
		}
	}
	return false
}

async function isSameFile(left: string, right: string): Promise<boolean> {
	const [one, two] = await Promise.all(
		[left, right].map((file) => fs.stat(file, { bigint: true }).catch(() => undefined)),
	)
	return Boolean(one && two && one.isFile() && one.ino === two.ino && one.dev === two.dev)
}

/** True for new and empty files, earlier reports, and things like /dev/null. */
async function canReplace(filePath: string): Promise<boolean> {
	let file: fs.FileHandle | undefined

	try {
		const stats = await fs.stat(filePath)
		if (!stats.isFile() || stats.size === 0) {
			return true
		}

		file = await fs.open(filePath, "r")
		const { buffer, bytesRead } = await file.read(Buffer.alloc(1000), 0, 1000, 0)
		const start = buffer.toString("utf8", 0, bytesRead)
		return REPORT_MARKS.some((mark) => start.includes(mark))
	} catch {
		// Not there yet, or the write will say what is wrong.
		return true
	} finally {
		await file?.close()
	}
}
