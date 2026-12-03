import { promises as fs } from "node:fs"
import path from "node:path"

import { describe, expect, test } from "vitest"

import { runCli } from "../src/cli/program"
import { matchesGlob } from "../src/core/glob"
import { BAD, BAD_IDS, WARN, run, withTempProject } from "./helpers"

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
		const result = await run({ "a.sol": WARN }, ["--min-severity", "critical", "--fail-on", "high"])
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

		const lower = { rules: { "selfdestruct-usage": { severity: "low" } }, minSeverity: "high" }
		expect(await run(config(lower), [])).toMatchObject({
			code: 0,
			ids: ["a.sol missing-access-control"],
		})
		expect((await run(config({ ...lower, failOn: "high" }), [])).code).toBe(1)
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

	test("can be another file", async () => {
		const files = { "a.sol": BAD, "ci.json": '{ "exclude": ["a.sol"] }' }
		expect((await run(files, ["--config", "ci.json"])).ids).toEqual([])
	})

	test.each([
		["not json", "not valid JSON"],
		["[]", "JSON object"],
		['{ "exclud": [] }', 'unknown key "exclud"'],
		['{ "exclude": "x" }', "list of strings"],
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

describe("glob patterns", () => {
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
