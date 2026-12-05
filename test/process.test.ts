import { spawn } from "node:child_process"
import { promises as fs, existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { runCli } from "../src/cli/program"
import { TOOL_VERSION } from "../src/core/constants"
import { builtInRules } from "../src/rules"
import { BAD, BAD_IDS, WARN, fixturePath, run, runIn, withTempProject } from "./helpers"

interface Output {
	code: number | null
	stderr: string
}

/** Runs the real command. `stdout` is a file to write to, or "closed". `setup` is code to run first. */
async function runProcess(args: string[], stdout: string, setup = ""): Promise<Output> {
	const file = stdout === "closed" ? undefined : await fs.open(stdout, "w")
	const preload = `data:text/javascript,${encodeURIComponent(setup)}`
	// Node itself may print warnings about tsx.
	const flags = ["--no-warnings", "--import", "tsx", "--import", preload]
	const child = spawn(process.execPath, [...flags, "src/index.ts", ...args], {
		stdio: ["ignore", file?.fd ?? "pipe", "pipe"],
	})
	let stderr = ""

	child.stdout?.destroy()
	child.stderr?.on("data", (chunk) => {
		stderr += chunk
	})
	const code = await new Promise<number | null>((resolve) => child.on("close", resolve))
	await file?.close()
	return { code, stderr }
}

/** Runs the real command with piped output. NO_COLOR and FORCE_COLOR come only from `env`. */
async function runChild(args: string[], env: Record<string, string> = {}) {
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !["NO_COLOR", "FORCE_COLOR"].includes(name)),
	)
	const child = spawn(
		process.execPath,
		["--no-warnings", "--import", "tsx", "src/index.ts", ...args],
		{
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...inherited, ...env },
		},
	)
	let stdout = ""
	let stderr = ""

	child.stdout.on("data", (chunk) => {
		stdout += chunk
	})
	child.stderr.on("data", (chunk) => {
		stderr += chunk
	})
	const code = await new Promise<number | null>((resolve) => child.on("close", resolve))
	return { code, stdout, stderr }
}

async function runPlain(args: string[], isTerminal = false) {
	let stdout = ""
	let stderr = ""
	const code = await runCli(args, {
		cwd: () => process.cwd(),
		stdout: (text) => {
			stdout += text
		},
		stderr: (text) => {
			stderr += text
		},
		isTerminal,
	})
	return { code, stdout, stderr }
}

describe("output that cannot be written", () => {
	test.skipIf(!existsSync("/dev/full"))("gives exit code 2 and one line", async () => {
		const result = await runProcess(["analyze", fixturePath("plain-project")], "/dev/full")
		expect(result).toEqual({ code: 2, stderr: "Unable to write to stdout: ENOSPC\n" })
	})

	test("a closed pipe gives no stack trace", async () => {
		const result = await runProcess(["analyze", fixturePath("plain-project")], "closed")
		expect(result).toEqual({ code: 1, stderr: "" })
	})
})

describe("output that fails before the run ends", () => {
	/** Reports an output error when the command looks for the target. */
	const failEarly = (stream: string): string => `
		import fs from "node:fs"
		const { access } = fs.promises
		fs.promises.access = async (...args) => {
			const error = Object.assign(new Error("failed"), { code: "EIO" })
			process.${stream}.emit("error", error)
			return access(...args)
		}`
	const args = ["analyze", fixturePath("plain-project")]

	test("still gives exit code 2 for stdout", async () => {
		const result = await runProcess(args, os.devNull, failEarly("stdout"))
		expect(result).toEqual({ code: 2, stderr: "Unable to write to stdout: EIO\n" })
	})

	test("changes nothing for stderr", async () => {
		const result = await runProcess(args, os.devNull, failEarly("stderr"))
		expect(result).toEqual({ code: 1, stderr: "" })
	})
})

describe("SCRA_DEBUG", () => {
	const printed = async (files: Record<string, string>, args: string[]): Promise<string> => {
		let text = ""
		const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			text += chunk
			return true
		})
		await run(files, args)
		write.mockRestore()
		return text
	}
	const cases: [string, Record<string, string>, string[]][] = [
		["a config file", { "a.sol": BAD, "scra.config.json/x": "" }, []],
		["a source file", { "a.sol": BAD, "b.sol": 'contract B { string s = "x' }, []],
		["a report", { "a.sol": BAD }, [".", "--json", "a.sol/r.json"]],
		["an option", { "a.sol": BAD }, [".", "--disable", "x"]],
	]

	afterEach(() => {
		vi.unstubAllEnvs()
	})

	test.each(cases)("shows the full error for %s", async (_name, files, args) => {
		vi.stubEnv("SCRA_DEBUG", "")
		expect(await printed(files, args)).toBe("")
		vi.stubEnv("SCRA_DEBUG", "1")
		expect(await printed(files, args)).toMatch(/\n\s+at /u)
	})
})

describe("general flags", () => {
	test("--help and --version give exit code 0", async () => {
		const help = await runPlain(["--help"])
		expect(help).toMatchObject({ code: 0, stderr: "" })
		expect(help.stdout).toContain("analyze")
		expect((await runPlain(["analyze", "--help"])).code).toBe(0)
		expect(await runPlain(["--version"])).toEqual({
			code: 0,
			stdout: `${TOOL_VERSION}\n`,
			stderr: "",
		})
	})

	test("package.json has the same version, and no library entry", async () => {
		const manifest = JSON.parse(await fs.readFile("package.json", "utf8"))
		expect(manifest.version).toBe(TOOL_VERSION)
		expect(manifest).not.toHaveProperty("main")
		expect(manifest).not.toHaveProperty("types")
	})

	test("the real command prints the package.json version", async () => {
		const manifest = JSON.parse(await fs.readFile("package.json", "utf8"))

		for (const flag of ["--version", "-V"]) {
			expect(await runChild([flag])).toEqual({
				code: 0,
				stdout: `${manifest.version}\n`,
				stderr: "",
			})
		}
	})

	test("package.json builds before packing and names the Node.js versions", async () => {
		const manifest = JSON.parse(await fs.readFile("package.json", "utf8"))
		expect(manifest.scripts.prepack).toBe("tsup")
		expect(manifest.engines).toEqual({ node: ">=22.12" })
		expect(manifest.license).toBe("GPL-3.0-or-later")
	})

	test("an unexpected error gives exit code 2 and a message", async () => {
		const run = async (error: unknown) => {
			let stderr = ""
			const code = await runCli(["analyze"], {
				cwd: () => {
					throw error
				},
				stdout: () => {},
				stderr: (text) => {
					stderr += text
				},
			})
			return { code, stderr }
		}

		expect(await run(new Error("boom"))).toEqual({ code: 2, stderr: "Unexpected error: boom\n" })
		expect(await run(new Error("\u001B[2J\u202E"))).toEqual({
			code: 2,
			stderr: "Unexpected error: \\u{1b}[2J\\u{202e}\n",
		})
		const fileError = Object.assign(new Error("EIO: i/o error, open '/home/me/a.sol'"), {
			code: "EIO",
			syscall: "open",
		})
		expect(await run(fileError)).toEqual({ code: 2, stderr: "Unexpected error: EIO\n" })
	})
})

describe("colors", () => {
	beforeEach(() => {
		vi.stubEnv("NO_COLOR", "")
		vi.stubEnv("FORCE_COLOR", "")
	})
	afterEach(() => {
		vi.unstubAllEnvs()
	})

	const hasColor = async (args: string[], isTerminal: boolean): Promise<boolean> =>
		(await runPlain(args, isTerminal)).stdout.includes("\u001B[")

	test.each([["rules"], ["analyze", fixturePath("plain-project")]])("%s %s", async (...args) => {
		expect(await hasColor(args, true)).toBe(true)
		expect(await hasColor(args, false)).toBe(false)
		expect(await hasColor([...args, "--no-color"], true)).toBe(false)

		vi.stubEnv("NO_COLOR", "1")
		expect(await hasColor(args, true)).toBe(false)

		vi.stubEnv("FORCE_COLOR", "1")
		expect(await hasColor(args, false)).toBe(true)
		expect(await hasColor([...args, "--no-color"], true)).toBe(false)

		vi.stubEnv("NO_COLOR", "")
		vi.stubEnv("FORCE_COLOR", "0")
		expect(await hasColor(args, true)).toBe(false)
	})

	test("the real command reads NO_COLOR, FORCE_COLOR and --no-color", async () => {
		const colored = async (args: string[], env: Record<string, string>) =>
			(await runChild(args, env)).stdout.includes("\u001B[")

		expect(await colored(["rules"], {})).toBe(false)
		expect(await colored(["rules"], { NO_COLOR: "1" })).toBe(false)
		expect(await colored(["rules"], { FORCE_COLOR: "1" })).toBe(true)
		expect(await colored(["rules", "--no-color"], { FORCE_COLOR: "1" })).toBe(false)
	})
})

describe("report paths", () => {
	test.each([
		[["--json", "a.sol"], "--json must not write to a .sol file: a.sol"],
		[["--html", "./src/B.SOL"], "--html must not write to a .sol file: ./src/B.SOL"],
		[["--json", "r.txt", "--html", "./r.txt"], "must write to different files"],
	])("%s is refused before anything is written", async (args, message) => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD, "src/B.SOL": BAD }, async (root) => {
			const result = await runIn(root, [".", ...args])
			expect(result).toMatchObject({ code: 2, stdout: "" })
			expect(result.stderr).toContain(message)
			expect(await fs.readFile(path.join(root, "a.sol"), "utf8")).toBe(BAD)
			expect(await fs.readFile(path.join(root, "src", "B.SOL"), "utf8")).toBe(BAD)
			expect(existsSync(path.join(root, "r.txt"))).toBe(false)
		})
	})

	test.each([
		["scra.config.json", "{}"],
		["package.json", "{}"],
		["Package.JSON", "{}"],
		["foundry.toml", ""],
		["remappings.txt", ""],
		["hardhat.config.ts", ""],
	])("%s is never written", async (name, content) => {
		for (const flag of ["--json", "--html"]) {
			const missing = await run({ "a.sol": BAD }, [".", "--no-config", flag, name])
			expect(missing).toMatchObject({
				code: 2,
				stderr: `${flag} must not write to a project file: ${name}\n`,
			})
		}
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD, [name]: content }, async (root) => {
			expect((await runIn(root, [".", "--no-config", "--json", name])).code).toBe(2)
			expect(await fs.readFile(path.join(root, name), "utf8")).toBe(content)
		})
	})

	test("another file is not replaced, an earlier report is", async () => {
		const files = {
			".git/HEAD": "",
			"a.sol": BAD,
			"data.json": '{ "name": "x" }',
			"empty.json": "",
		}
		await withTempProject(files, async (root) => {
			expect(await runIn(root, [".", "--json", "data.json"])).toMatchObject({
				code: 2,
				stdout: "",
				stderr: "--json must not replace a file that is not a scra report: data.json\n",
			})
			expect(await fs.readFile(path.join(root, "data.json"), "utf8")).toBe('{ "name": "x" }')

			const old = `{\n  "tool": "smart-contract-risk-analyzer",\n  "version": "0.1.0",\n  "score": 1\n}`
			await fs.writeFile(path.join(root, "old.json"), old)
			for (const args of [
				["--json", "empty.json", "--html", "r.html"],
				["--json", "empty.json", "--html", "r.html"],
				["--json", "old.json"],
				["--json", "r.html", "--html", "old.json"],
			]) {
				expect((await runIn(root, [".", ...args])).code, args.join(" ")).toBe(1)
			}
		})
	})

	test("a hard link to source code is refused", async () => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD }, async (root) => {
			await fs.link(path.join(root, "a.sol"), path.join(root, "r.json"))
			expect((await runIn(root, [".", "--json", "r.json"])).code).toBe(2)
			expect(await fs.readFile(path.join(root, "a.sol"), "utf8")).toBe(BAD)
		})
	})

	test("two hard links to one file are refused", async () => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD, "r.json": "" }, async (root) => {
			await fs.link(path.join(root, "r.json"), path.join(root, "r.html"))
			const result = await runIn(root, [".", "--json", "r.json", "--html", "r.html"])
			expect(result).toMatchObject({ code: 2, stdout: "" })
			expect(await fs.readFile(path.join(root, "r.json"), "utf8")).toBe("")
		})
	})

	test("new files that a linked folder makes the same are refused", async () => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD, "out/x": "" }, async (root) => {
			await fs.symlink(path.join(root, "out"), path.join(root, "link"), "junction")
			for (const [json, html] of [
				["out/r", "link/r"],
				["link/new/r", "out/new/r"],
			]) {
				const result = await runIn(root, [".", "--json", json, "--html", html])
				expect(result).toMatchObject({ code: 2, stdout: "" })
				expect(result.stderr).toContain("must write to different files")
			}
			expect(await fs.readdir(path.join(root, "out"))).toEqual(["x"])
		})
	})

	test.skipIf(process.platform === "win32")("links to new files are followed", async () => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD, "out/x": "" }, async (root) => {
			await fs.symlink("out/r.json", path.join(root, "one.json"))
			await fs.symlink("one.json", path.join(root, "two.json"))
			await fs.symlink("new.sol", path.join(root, "source.json"))
			await fs.symlink("loop.json", path.join(root, "loop.json"))
			for (const args of [
				["--json", "one.json", "--html", "two.json"],
				["--json", "out/r.json", "--html", "two.json"],
				["--json", "source.json"],
				["--json", "loop.json"],
			]) {
				expect((await runIn(root, [".", ...args])).code, args.join(" ")).toBe(2)
			}
			expect(existsSync(path.join(root, "new.sol"))).toBe(false)
		})
	})

	test.runIf(["win32", "darwin"].includes(process.platform))(
		"names that differ only in letter case are the same",
		async () => {
			await withTempProject({ ".git/HEAD": "", "a.sol": BAD }, async (root) => {
				const result = await runIn(root, [".", "--json", "new/r.json", "--html", "New/R.JSON"])
				expect(result).toMatchObject({ code: 2, stdout: "" })
				expect(existsSync(path.join(root, "new"))).toBe(false)
			})
		},
	)

	test("a second report never replaces the first, even when the names look different", async () => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD }, async (root) => {
			const { writeFile } = fs
			const one = path.join(root, "r.json")
			vi.spyOn(fs, "writeFile").mockImplementation(async (file, ...rest) => {
				await writeFile(file, ...rest)
				if (file === one) {
					await fs.link(one, path.join(root, "r.html"))
				}
			})
			const result = await runIn(root, [".", "--json", "r.json", "--html", "r.html"])
			vi.restoreAllMocks()
			expect(result.code).toBe(2)
			expect(result.stderr).toContain("must write to different files")
			expect(JSON.parse(await fs.readFile(one, "utf8")).tool).toBeDefined()
		})
	})

	test.skipIf(process.platform === "win32")("links to them are refused too", async () => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD, "r.html": "" }, async (root) => {
			await fs.symlink("a.sol", path.join(root, "source.json"))
			await fs.symlink("r.html", path.join(root, "r.json"))
			expect((await runIn(root, [".", "--json", "source.json"])).code).toBe(2)
			expect((await runIn(root, [".", "--json", "r.json", "--html", "r.html"])).code).toBe(2)
			expect((await runIn(root, [".", "--json", "r.html", "--html", "r.json"])).code).toBe(2)
			expect(await fs.readFile(path.join(root, "a.sol"), "utf8")).toBe(BAD)
		})
	})
})

describe("config file", () => {
	const off = '{ "rules": { "selfdestruct-usage": "off" } }'
	const usedConfig = (stdout: string): string | undefined => JSON.parse(stdout).config

	test("is the nearest one up to the repository root, and the report names it", async () => {
		const files = {
			"scra.config.json": '{ "rules": { "missing-access-control": "off" } }',
			"packages/a/scra.config.json": off,
			"packages/a/foundry.toml": "",
			"packages/a/src/A.sol": BAD,
			"packages/b/foundry.toml": "",
			"packages/b/src/B.sol": BAD,
		}
		const near = await run(files, ["packages/a/src/A.sol"])
		expect(near.ids).toEqual(["src/A.sol missing-access-control"])
		expect(usedConfig(near.stdout)).toBe("packages/a/scra.config.json")

		const far = await run(files, ["packages/b"])
		expect(far.ids).toEqual(["src/B.sol selfdestruct-usage"])
		expect(usedConfig(far.stdout)).toBe("scra.config.json")

		const none = await run(files, ["packages/b", "--no-config"])
		expect(none.ids).toEqual(BAD_IDS("src/B.sol"))
		expect(usedConfig(none.stdout)).toBeUndefined()
	})

	test("is not searched outside the repository", async () => {
		const files = { "scra.config.json": off, "repo/.git/HEAD": "", "repo/a.sol": BAD }
		expect((await run(files, ["repo"])).ids).toEqual(BAD_IDS("a.sol"))
	})

	test("is also used with --project plain", async () => {
		const files = { "foundry.toml": "", "scra.config.json": off, "src/a.sol": BAD }
		expect((await run(files, ["src", "--project", "plain"])).ids).toEqual([
			"a.sol missing-access-control",
		])
	})

	test("is named in the text report", async () => {
		await withTempProject(
			{ ".git/HEAD": "", "scra.config.json": off, "a.sol": BAD },
			async (root) => {
				let stdout = ""
				const write = (text: string) => {
					stdout += text
				}
				await runCli(["analyze"], { cwd: () => root, stdout: write, stderr: write })
				expect(stdout).toContain("\nConfig: scra.config.json\n")
			},
		)
	})

	test("cannot be given together with --no-config", async () => {
		for (const args of [
			["--config", "scra.config.json", "--no-config"],
			["--no-config", "--config", "scra.config.json"],
		]) {
			const result = await run({ "a.sol": BAD, "scra.config.json": off }, args)
			expect(result).toMatchObject({ code: 2, stdout: "" })
			expect(result.stderr).toContain("--config and --no-config")
		}
	})

	test("does not beat flags", async () => {
		const config = (value: unknown) => ({
			"a.sol": WARN,
			"scra.config.json": JSON.stringify(value),
		})
		const ids = ["a.sol missing-access-control"]
		expect((await run(config({ minSeverity: "critical" }), [])).ids).toEqual([])
		expect((await run(config({ minSeverity: "critical" }), ["--min-severity", "low"])).ids).toEqual(
			ids,
		)
	})

	test("can include dependencies, unless --no-include-deps is given", async () => {
		const files = {
			"scra.config.json": '{ "includeDependencies": true }',
			"a.sol": 'import "./node_modules/b.sol";',
			"node_modules/b.sol": BAD,
		}
		expect((await run(files, [])).files).toEqual(["node_modules/b.sol"])
		expect((await run(files, ["--no-include-deps"])).files).toEqual([])
		expect((await run(files, ["--no-config"])).files).toEqual([])
	})

	test("and --exclude add up", async () => {
		const files = { "a.sol": BAD, "b.sol": BAD, "c.sol": BAD }
		const config = { ...files, "scra.config.json": '{ "exclude": ["a.sol"] }' }
		expect((await run(config, [".", "--exclude", "b.sol"])).files).toEqual(["c.sol"])
	})

	test("that cannot be read is an error", async () => {
		const result = await run({ "a.sol": BAD, "scra.config.json/x": "" }, [])
		expect(result).toMatchObject({
			code: 2,
			stderr: "Unable to read config file scra.config.json: it is not a normal file\n",
		})
	})

	test.each([
		['{ "rules": { "selfdestruct-usage": false } }', 'must be "off"'],
		['{ "rules": { "selfdestruct-usage": null } }', 'must be "off"'],
		['{ "rules": { "selfdestruct-usage": { "severity": "low", "x": 1 } } }', 'must be "off"'],
		['{ "rules": [] }', '"rules" must be an object'],
		['{ "rules": "off" }', '"rules" must be an object'],
		['{ "exclude": [1] }', "list of strings"],
		["null", "JSON object"],
	])("rejects %s", async (text, message) => {
		const result = await run({ "a.sol": BAD, "scra.config.json": text }, [])
		expect(result.code).toBe(2)
		expect(result.stderr).toContain(message)
	})
})

describe("warnings", () => {
	test("go to stderr when stdout is json", async () => {
		const result = await run({ "a.sol": 'import "./gone.sol"; contract A {}' }, [])
		expect(result.stderr).toBe('warning: a.sol: Unable to resolve import "./gone.sol"\n')
	})

	test("show control characters from imports instead of printing them", async () => {
		const files = { "a.sol": 'import "./\u001B[2J‮.sol"; contract A {}' }
		const result = await run(files, [])
		expect(result.stderr).toBe(
			'warning: a.sol: Unable to resolve import "./\\u{1b}[2J\\u{202e}.sol"\n',
		)
	})

	test("errors show control characters from arguments too", async () => {
		const missing = await run({ "a.sol": BAD }, ["\u001B[2J\n.sol"])
		expect(missing.stderr).toBe("Target does not exist: \\u{1b}[2J\\u{a}.sol\n")
		const unknown = await run({ "a.sol": BAD }, ["--project", "\u001B[2J"])
		expect(unknown.code).toBe(2)
		expect(unknown.stderr).not.toContain("\u001B")
	})
})

describe("source text", () => {
	const inBytes = async (bytes: Buffer, args: string[] = []) =>
		run({ "a.sol": BAD }, args, (root) => fs.writeFile(path.join(root, "b.sol"), bytes))

	test("a UTF-8 byte order mark does not count as a column", async () => {
		const source = "contract B { function kill() external { selfdestruct(payable(msg.sender)); } }"
		const at = async (text: string) => {
			const { stdout } = await run({ "b.sol": text }, [])
			return JSON.parse(stdout).findings.map((item: { location: unknown }) => item.location)
		}
		expect((await at(`﻿${source}`)).length).toBeGreaterThan(0)
		expect(await at(`﻿${source}`)).toEqual(await at(source))
	})

	test.each([
		["UTF-16", Buffer.from("﻿contract B {}", "utf16le"), "It may be UTF-16 or binary."],
		["other bytes", Buffer.from([0x63, 0xff, 0xfe]), "the file is not valid UTF-8."],
		["an open string", Buffer.from('contract B { string s = "x'), "syntax is not valid."],
		["a syntax error", Buffer.from("contract B {"), "(1:12)"],
	])("%s gives a clear message", async (_name, bytes, message) => {
		const result = await inBytes(bytes)
		expect(result).toMatchObject({ files: ["a.sol"], complete: false })
		expect(result.warnings).toMatchObject([{ kind: "parse-error", file: "b.sol" }])
		expect(result.warnings[0].detail).toContain(message)
		expect(result.warnings[0].detail).not.toContain("Cannot read properties")
	})

	test("an empty file is not a problem", async () => {
		expect(await inBytes(Buffer.alloc(0))).toMatchObject({ files: ["a.sol"], warnings: [] })
	})

	test("a file with other bytes in a comment is still analyzed", async () => {
		const bytes = Buffer.concat([Buffer.from("// "), Buffer.from([0xe9]), Buffer.from(`\n${BAD}`)])
		expect(await inBytes(bytes)).toMatchObject({ files: ["a.sol", "b.sol"], warnings: [] })
	})

	test.each([
		["CR", "\r"],
		["CRLF", "\r\n"],
		["LF", "\n"],
	])("%s ends a line", async (_name, end) => {
		const { stdout } = await run({ "a.sol": BAD.replaceAll("\n", end) }, [])
		const lines = JSON.parse(stdout).findings.map(
			(item: { location: { line: number; column: number } }) => [
				item.location.line,
				item.location.column,
			],
		)
		expect(lines.sort()).toEqual([
			[2, 1],
			[3, 1],
		])
	})
})

describe("rules command", () => {
	test("lists every rule", async () => {
		const { stdout } = await runPlain(["rules"])
		for (const { id } of builtInRules) {
			expect(stdout).toContain(id)
		}
	})
})
