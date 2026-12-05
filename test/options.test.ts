import { promises as fs } from "node:fs"
import path from "node:path"

import { describe, expect, test } from "vitest"

import { runCli } from "../src/cli/program"
import { findGlobProblem, matchesGlob } from "../src/core/glob"
import { BAD, BAD_IDS, WARN, run, runIn, withTempProject } from "./helpers"

describe("command line", () => {
	test("analyzes the current folder by default", async () => {
		expect((await run({ "a.sol": BAD }, [])).ids).toEqual(BAD_IDS("a.sol"))
	})

	test("--disable switches off one rule, and can be repeated", async () => {
		expect((await run({ "a.sol": BAD }, ["--disable", "selfdestruct-usage"])).ids).toEqual([
			"a.sol missing-access-control",
		])
		const both = ["--disable", "selfdestruct-usage", "--disable", "missing-access-control"]
		expect(await run({ "a.sol": BAD }, both)).toMatchObject({ code: 0, ids: [] })
	})

	test("--exclude hides files but still reads them", async () => {
		const files = {
			"mocks/Base.sol": "contract Base { uint256 fee; }",
			"src/T.sol":
				'import "../mocks/Base.sol";\ncontract T is Base {\nfunction setFee(uint256 f) external { fee = f; } }',
			"mocks/Bad.sol": BAD,
		}
		expect(await run(files, [".", "--exclude", "mocks"])).toMatchObject({
			code: 0,
			ids: ["src/T.sol missing-access-control"],
		})
	})

	test("--min-severity hides findings, but --fail-on still counts them", async () => {
		const result = await run({ "a.sol": WARN }, [
			"--min-severity",
			"critical",
			"--fail-on",
			"medium",
		])
		expect(result).toMatchObject({ code: 1, ids: [] })
	})

	test("exit code 2 for mistakes, with one line and no stack", async () => {
		const cases: [Record<string, string>, string[], string][] = [
			[{ "a.sol": BAD }, ["--disable", "selfdestruct"], 'Unknown rule "selfdestruct"'],
			[{ "a.sol": BAD }, ["--fail-on", "huge"], "fail-on"],
			[{ "a.sol": BAD }, ["missing"], "missing"],
			[{ "a.sol": BAD }, ["--config", "none.json"], "none.json"],
			[
				{ "a.sol": BAD, "out/x": "" },
				[".", "--json", "a.sol/report.json"],
				"Unable to write report",
			],
			[{ "a.sol": "contract {" }, [], "Unable to parse"],
			[{ "readme.txt": "" }, [], "No Solidity"],
			[{ "a.sol": BAD, "foundry.toml": "[profile" }, [], "foundry.toml"],
		]

		for (const [files, args, message] of cases) {
			const result = await run(files, args)
			expect(result, args.join(" ")).toMatchObject({ code: 2 })
			expect(result.stderr).toContain(message)
			expect(result.stderr).not.toMatch(/\n\s+at /u)
		}
	})

	test("one broken file does not hide findings in the others", async () => {
		const files = { "a.sol": BAD, "broken.sol": "contract {" }
		const lenient = await run(files, [])
		expect(lenient).toMatchObject({ code: 1, ids: BAD_IDS("a.sol") })
		expect(JSON.parse(lenient.stdout)).toMatchObject({
			complete: false,
			warnings: [{ kind: "parse-error", file: "broken.sol" }],
		})
		expect((await run(files, ["--strict"])).code).toBe(2)
	})

	test("--strict changes nothing when all code could be read", async () => {
		expect((await run({ "a.sol": WARN }, ["--strict"])).code).toBe(0)
	})

	test("an unresolved import in a dependency also marks the report incomplete", async () => {
		const files = {
			"foundry.toml": "",
			"src/T.sol": 'import "dep/D.sol"; contract T {}',
			"lib/dep/src/D.sol": 'import "./gone.sol"; contract D {}',
		}
		expect((await run(files, ["--strict"])).code).toBe(2)
	})
})

describe("dependencies", () => {
	const files = {
		"foundry.toml": '[profile.default]\nlibs = ["vendor"]\n',
		"src/T.sol": 'import "dep/Bad.sol"; contract T is Bad {}',
		"lib/dep/Bad.sol": "contract Unused {}",
		"vendor/dep/Bad.sol": BAD,
		"remappings.txt": "dep/=vendor/dep/",
	}

	test("are read but not reported", async () => {
		expect(await run(files, [])).toMatchObject({ code: 0, ids: [], stderr: "" })
	})

	test("are reported with --include-deps", async () => {
		expect(await run(files, ["--include-deps"])).toMatchObject({
			code: 1,
			ids: BAD_IDS("vendor/dep/Bad.sol"),
		})
	})

	test("are reported when they are the target", async () => {
		expect((await run(files, ["vendor/dep/Bad.sol"])).ids).toEqual(BAD_IDS("vendor/dep/Bad.sol"))
	})
})

describe("config file", () => {
	const config = (value: unknown) => ({ "a.sol": BAD, "scra.config.json": JSON.stringify(value) })

	test("sets rules, excludes and thresholds", async () => {
		const off = { rules: { "selfdestruct-usage": "off" } }
		expect((await run(config(off), [])).ids).toEqual(["a.sol missing-access-control"])

		const lower = { rules: { "selfdestruct-usage": { severity: "low" } }, minSeverity: "medium" }
		expect(await run(config(lower), [])).toMatchObject({
			code: 0,
			ids: ["a.sol missing-access-control"],
		})
		expect((await run(config({ ...lower, failOn: "medium" }), [])).code).toBe(1)
		expect((await run(config({ exclude: ["*.sol"] }), [])).ids).toEqual([])
	})

	test("is found from a sub-folder, and the command line wins", async () => {
		const files = {
			"foundry.toml": "",
			"src/a.sol": BAD,
			"scra.config.json": '{ "failOn": "low", "rules": { "selfdestruct-usage": "off" } }',
		}
		expect((await run(files, ["src"])).ids).toEqual(["src/a.sol missing-access-control"])
		expect((await run(files, ["src"])).code).toBe(1)
		expect((await run(files, ["src", "--fail-on", "critical"])).code).toBe(0)
		expect((await run(files, ["src", "--no-config"])).ids).toEqual(BAD_IDS("src/a.sol"))
	})

	test("has exclude paths relative to its own folder", async () => {
		const files = {
			"scra.config.json": '{ "exclude": ["pkg/mocks", "**/*.t.sol"] }',
			"pkg/foundry.toml": "",
			"pkg/mocks/M.sol": BAD,
			"pkg/src/A.sol": BAD,
			"pkg/src/A.t.sol": BAD,
			"mocks/M.sol": BAD,
		}
		for (const target of ["pkg", "pkg/src", "pkg/src/A.sol"]) {
			expect((await run(files, [target])).files).toEqual(["src/A.sol"])
		}
		expect((await run(files, ["pkg/mocks/M.sol"])).files).toEqual([])
		expect((await run(files, ["."])).files).toContain("mocks/M.sol")

		const other = { "a.sol": BAD, "ci/scra.json": '{ "exclude": ["a.sol"] }' }
		expect((await run(other, ["--config", "ci/scra.json"])).files).toEqual(["a.sol"])
	})

	test("may start with a byte order mark", async () => {
		const files = { "a.sol": BAD, "scra.config.json": '\uFEFF{ "exclude": ["a.sol"] }' }
		expect(await run(files, [])).toMatchObject({ code: 0, ids: [], stderr: "" })
	})

	test("in UTF-16 gets an error that names the encoding", async () => {
		const result = await run({ "a.sol": BAD }, [], (root) =>
			fs.writeFile(path.join(root, "scra.config.json"), "\uFEFF{}", "utf16le"),
		)
		expect(result).toMatchObject({
			code: 2,
			stderr:
				"Unable to read config file scra.config.json: the file is UTF-16 or binary. Save it as UTF-8\n",
		})
	})

	test("can be another file", async () => {
		const files = { "a.sol": BAD, "ci.json": '{ "exclude": ["a.sol"] }' }
		expect((await run(files, ["--config", "ci.json"])).ids).toEqual([])
	})

	test.each([
		["not json", "not valid JSON"],
		["[]", "JSON object"],
		['{ "exclud": [] }', 'unknown key "exclud"'],
		['{ "exclude": "x" }', "list of strings"],
		['{ "exclude": null }', "list of strings"],
		['{ "exclude": ["/a.sol"] }', 'Pattern "/a.sol" in "exclude" in scra.config.json must be'],
		['{ "rules": null }', '"rules" must be an object'],
		['{ "failOn": "huge" }', '"failOn" must be one of'],
		['{ "includeDependencies": 1 }', "true or false"],
		['{ "rules": { "nope": "off" } }', 'Unknown rule "nope"'],
		['{ "rules": { "selfdestruct-usage": "on" } }', 'must be "off"'],
		['{ "rules": { "selfdestruct-usage": { "severity": "x" } } }', "must be one of"],
	])("rejects %s", async (text, message) => {
		const result = await run({ "a.sol": BAD, "scra.config.json": text }, [])
		expect(result.code).toBe(2)
		expect(result.stderr).toContain(message)
	})
})

describe("suppression comments", () => {
	const kill = (before: string, after = ""): Record<string, string> => ({
		"a.sol": `contract Bad {\n// scra-disable-next-line missing-access-control\nfunction kill() external {\n${before}\nselfdestruct(payable(msg.sender)); ${after}\n} }`,
	})

	test.each([
		["// scra-disable-next-line", ""],
		["// scra-disable-next-line selfdestruct-usage", ""],
		["// scra-disable-next-line weak-randomness, selfdestruct-usage -- planned shutdown", ""],
		["", "// scra-disable-line selfdestruct-usage"],
	])("%s %s hides the finding and is counted", async (before, after) => {
		const result = await run(kill(before, after), [])
		expect(result).toMatchObject({ code: 0, ids: [] })
		expect(JSON.parse(result.stdout).suppressed).toBe(2)
	})

	test.each([
		["// scra-disable-next-line weak-randomness", ""],
		["// scra-disable-line", ""],
		["", "// scra-disable-next-line"],
	])("%s %s does not hide it", async (before, after) => {
		expect((await run(kill(before, after), [])).ids).toEqual(["a.sol selfdestruct-usage"])
	})
})

describe("suppression comments must be line comments", () => {
	const kill = (line: string, end = "\n"): Record<string, string> => ({
		"a.sol": ["contract Bad {", "function kill() external {", line, "} }"].join(end),
	})
	const CALL = "selfdestruct(payable(msg.sender));"
	const hides = async (files: Record<string, string>): Promise<boolean> =>
		!(await run(files, [])).ids.includes("a.sol selfdestruct-usage")

	test.each([
		`string memory s = "// scra-disable-line selfdestruct-usage "; ${CALL}`,
		`string memory s = unicode'// scra-disable-line selfdestruct-usage '; ${CALL}`,
		`/* // scra-disable-line selfdestruct-usage */ ${CALL}`,
		`/*\n// scra-disable-next-line\n*/ ${CALL}`,
		`string memory s = "\\"// scra-disable-line selfdestruct-usage "; ${CALL}`,
		`// scra-disable-next-line -- selfdestruct-usage\n\n${CALL}`,
		`// scra-disable-next-line selfdestruct\n${CALL}`,
		`// scra-disable-next-line weak-randomness -- selfdestruct-usage\n${CALL}`,
		`// scra-disable-next-lines\n${CALL}`,
	])("%s does not hide the finding", async (line) => {
		expect(await hides(kill(line))).toBe(false)
	})

	test.each([
		`${CALL} // scra-disable-line`,
		`string memory s = "//"; ${CALL} // scra-disable-line`,
		`${CALL} /* x */ // scra-disable-line selfdestruct-usage,weak-randomness`,
		`// scra-disable-next-line selfdestruct-usage , weak-randomness\n${CALL}`,
		`// scra-disable-next-line selfdestruct-usage--planned\n${CALL}`,
		`// scra-disable-next-line -- weak-randomness\n${CALL}`,
		`// \u{1F600}\n// scra-disable-next-line\n${CALL}`,
	])("%s hides it", async (line) => {
		expect(await hides(kill(line))).toBe(true)
	})

	test("count lines that end with CR alone", async () => {
		expect(await hides(kill(`// scra-disable-next-line\r${CALL}`, "\r"))).toBe(true)
		expect(await hides(kill(`// scra-disable-next-line\r\r${CALL}`, "\r"))).toBe(false)
	})

	test("may be in the first line of a file with a byte order mark", async () => {
		const source = `// scra-disable-next-line\ncontract Bad { function kill() external { ${CALL} } }`
		expect((await run({ "a.sol": `\uFEFF${source}` }, [])).ids).toEqual([])
	})
})

describe("report files", () => {
	test("do not depend on the folder the command ran in", async () => {
		await withTempProject({ "contracts/a.sol": BAD }, async (root) => {
			const io = { cwd: () => root, stdout: () => {}, stderr: () => {} }
			await runCli(["analyze", root, "--json", "out/r.json", "--html", "out/r.html"], io)

			for (const name of ["r.json", "r.html"]) {
				const report = await fs.readFile(path.join(root, "out", name), "utf8")
				expect(report).toContain("contracts/a.sol")
				expect(report).not.toContain(path.basename(root))
			}
		})
	})
})

describe("command line values", () => {
	test.each([
		[[""], "The target must not be empty."],
		[[".", "--json", ""], "--json must not be empty."],
		[[".", "--html", ""], "--html must not be empty."],
		[[".", "--config", ""], "--config must not be empty."],
		[[".", "--exclude", "/a.sol"], 'Pattern "/a.sol" in --exclude must be a relative path.'],
	])("%j gives a clear error", async (args, message) => {
		expect(await run({ "a.sol": BAD }, args)).toMatchObject({
			code: 2,
			stdout: "",
			stderr: `${message}\n`,
		})
	})
})

describe("unknown rules in comments", () => {
	const CALL = "selfdestruct(payable(msg.sender));"
	const withLine = (line: string): Record<string, string> => ({
		"a.sol": `contract Bad {\nfunction kill() external {\n${line}\n} }`,
	})

	test.each([
		[`// scra-disable-next-line selfdestruct\n${CALL}`, "selfdestruct"],
		[`${CALL} // scra-disable-line because it is fine`, "because, it, is, fine"],
		[`${CALL} // scra-disable-line-foo`, "-foo"],
	])("%s gives a note", async (line, names) => {
		const result = await run(withLine(line), ["--strict"])
		expect(result).toMatchObject({ code: 1, complete: true })
		expect(result.ids).toContain("a.sol selfdestruct-usage")
		expect(result.warnings).toEqual([
			{
				kind: "unknown-rule",
				file: "a.sol",
				detail: `The disable comment in line 3 names unknown rules: ${names}. A reason needs "--" in front of it.`,
			},
		])
	})

	test("the known rules next to them still count", async () => {
		const result = await run(withLine(`${CALL} // scra-disable-line nope, selfdestruct-usage`), [])
		expect(result.ids).toEqual(["a.sol missing-access-control"])
		expect(result.warnings).toHaveLength(1)
	})

	test("give no note in dependencies, or when the rule is switched off", async () => {
		const dependency = {
			"a.sol": 'import "./node_modules/d.sol";',
			"node_modules/d.sol": "// scra-disable-line nope\ncontract D {}",
		}
		expect((await run(dependency, [])).warnings).toEqual([])
		const off = withLine(`${CALL} // scra-disable-line selfdestruct-usage`)
		expect((await run(off, [".", "--disable", "selfdestruct-usage"])).warnings).toEqual([])
	})

	test("a longer word is not a comment of this kind", async () => {
		const result = await run(withLine(`${CALL} // scra-disable-lineselfdestruct-usage`), [])
		expect(result.ids).toContain("a.sol selfdestruct-usage")
	})
})

describe("what was hidden", () => {
	test("is part of the json report", async () => {
		const files = {
			"a.sol": `import "./node_modules/mocks/d.sol"; ${BAD}`,
			"mocks/b.sol": BAD,
			"mocks/c.sol": BAD,
			"node_modules/mocks/d.sol": "contract D {}",
			"scra.config.json": '{ "exclude": ["**/mocks"], "rules": { "tx-origin-auth": "off" } }',
		}
		const report = JSON.parse((await run(files, [".", "--disable", "weak-randomness"])).stdout)
		expect(report).toMatchObject({
			excludedFiles: 2,
			disabledRules: expect.arrayContaining(["tx-origin-auth", "weak-randomness"]),
		})
		expect(report.disabledRules).toHaveLength(2)

		const plain = JSON.parse((await run({ "a.sol": BAD }, [])).stdout)
		expect(plain).toMatchObject({ excludedFiles: 0, disabledRules: [] })
	})
})

describe("large input", () => {
	test("30,000 disable comments take little time", { timeout: 60_000 }, async () => {
		const comments = "// scra-disable-next-line tx-origin-auth\n".repeat(30_000)
		await withTempProject({ ".git/HEAD": "", "a.sol": `${comments}${BAD}` }, async (root) => {
			const start = performance.now()
			const result = await runIn(root, ["."])
			expect(result.ids).toEqual(BAD_IDS("a.sol"))
			// About 1 second. It was about 50 before.
			expect(performance.now() - start).toBeLessThan(10_000)
		})
	})

	test(
		"an inheritance chain of 3,000 contracts does not end the run",
		{ timeout: 60_000 },
		async () => {
			// The contracts come derived first, so that the whole chain is open at once.
			const contracts = Array.from(
				{ length: 3000 },
				(_, index) => `contract C${index} is C${index + 1} {}`,
			)
			const source = `${contracts.join("\n")}\ncontract C3000 {}\n${BAD}`
			const result = await run({ "a.sol": source }, [])
			expect(result).toMatchObject({ code: 1, stderr: "", complete: true })
			expect(result.ids).toEqual(BAD_IDS("a.sol"))
		},
	)

	test("code that is nested too deeply is called that", { timeout: 60_000 }, async () => {
		const blocks = `contract C { function f() public ${"{".repeat(6000)}${"}".repeat(6000)} }`
		const result = await run({ "a.sol": BAD, "b.sol": blocks }, [])
		expect(result).toMatchObject({ code: 1, complete: false })
		expect(result.warnings).toEqual([
			{
				kind: "parse-error",
				file: "b.sol",
				detail: "Unable to parse: the code is too deeply nested.",
			},
		])
	})
})

describe("patterns that cannot match", () => {
	test.each(["", "./", ".", "/A.sol", "a//", "a//b", "a/./b", "../x", "a/../b"])(
		"%j",
		(pattern) => {
			expect(findGlobProblem(pattern)).toBeDefined()
		},
	)

	test.each(["C:\\x\\A.sol", "c:/x", "\\A.sol", "{A,B}.sol", "src/{a,b}/*.sol", "!A.sol"])(
		"%j",
		(pattern) => {
			expect(findGlobProblem(pattern)).toBeDefined()
		},
	)

	test.each([
		"A.sol",
		"./A.sol",
		"test/",
		"**",
		"**/",
		"*.t.sol",
		"a\\b.sol",
		"[a].sol",
		"..a",
		"{a}",
	])("%j can match", (pattern) => {
		expect(findGlobProblem(pattern)).toBeUndefined()
	})
})

describe("glob patterns", () => {
	test("with many stars are matched quickly", () => {
		const start = performance.now()
		expect(matchesGlob("*a*a*a*a*a*a*a*b", `${"a".repeat(200)}.sol`)).toBe(false)
		expect(matchesGlob("**/a**/a**/**/**/a**b", `${"a/".repeat(100)}c.sol`)).toBe(false)
		expect(performance.now() - start).toBeLessThan(1000)
	})

	test("can ignore letter case", () => {
		expect(matchesGlob("SRC/*.SOL", "src/a.sol", true)).toBe(true)
		expect(matchesGlob("SRC/*.SOL", "src/a.sol", false)).toBe(false)
	})

	test.each([
		["**", "a/b.sol", true],
		["a/**/b.sol", "a/b.sol", true],
		["a/**/b.sol", "a/x/y/b.sol", true],
		["a/**/b.sol", "a/xb.sol", false],
		["**/b", "ab/c.sol", false],
		["a**c", "a/b/c", true],
		["a**", "b/a.sol", false],
		["*", "a/b.sol", true],
		["*.sol", "a/b.sol", false],
		["?.sol", "\u{1F600}.sol", true],
		["a*b*c.sol", "axxbxxc.sol", true],
		["a*b*c.sol", "axxcxxb.sol", false],
		["src", "src", true],
		["src/a", "src", false],
	])("%s on %s is %s, as before", (pattern, file, expected) => {
		expect(matchesGlob(pattern, file)).toBe(expected)
	})

	test.each([
		["test", "test/a/b.sol", true],
		["test/", "test/a.sol", true],
		["test", "contest/a.sol", false],
		["**/mocks", "a/b/mocks/c.sol", true],
		["**/*.t.sol", "a.t.sol", true],
		["**/*.t.sol", "src/atxsol", false],
		["src/*.sol", "src/a/b.sol", false],
		["src\\?.sol", "src/a.sol", true],
		["a+b(1).sol", "a+b(1).sol", true],
	])("%s on %s is %s", (pattern, file, expected) => {
		expect(matchesGlob(pattern, file)).toBe(expected)
	})
})
