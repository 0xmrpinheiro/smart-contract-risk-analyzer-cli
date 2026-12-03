import { execFileSync } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { afterEach, describe, expect, test, vi } from "vitest"

import { runCli } from "../src/cli/program"
import { isDependency, prepareProject } from "../src/core/project"
import { BAD, BAD_IDS, run, runIn, withTempProject } from "./helpers"

const onWindows = process.platform === "win32"

/** A junction needs no special rights on Windows. */
async function linkFolder(target: string, link: string): Promise<void> {
	await fs.mkdir(path.dirname(link), { recursive: true })
	await fs.symlink(target, link, "junction")
}

/** Makes one file system call fail for paths that end like this. */
function failWith(
	method: "access" | "readFile" | "readdir" | "stat",
	ending: string,
	code = "EACCES",
): void {
	const original = fs[method] as (...args: any[]) => Promise<any>
	vi.spyOn(fs, method).mockImplementation((async (target: any, ...rest: any[]) => {
		if (String(target).endsWith(path.normalize(ending))) {
			throw Object.assign(new Error(`${code}: ${target}`), { code, syscall: method })
		}
		return original(target, ...rest)
	}) as any)
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe("ignored folders", () => {
	test.each([
		["foundry", "foundry.toml", ["src/lib", "src/test", "src/script", "src/out", "src/cache"]],
		["hardhat", "hardhat.config.ts", ["contracts/test", "contracts/dist", "contracts/coverage"]],
		["plain", "readme.txt", ["contracts/out", "contracts/dist", "a/cache", "a/coverage"]],
	])("are only ignored under the root of a %s project", async (_type, marker, folders) => {
		const files = Object.fromEntries(folders.map((folder) => [`${folder}/A.sol`, BAD]))
		const result = await run({ [marker]: "", ...files }, [])
		expect(result.files).toEqual(folders.map((folder) => `${folder}/A.sol`).sort())
		expect(result).toMatchObject({ code: 1, warnings: [] })
	})

	test.each([
		[
			"foundry",
			"foundry.toml",
			["artifacts", "broadcast", "cache", "dependencies", "lib", "out", "script", "test"],
		],
		[
			"hardhat",
			"hardhat.config.cjs",
			["artifacts", "cache", "coverage", "dependencies", "dist", "test"],
		],
		["plain", "readme.txt", ["artifacts", "cache", "coverage", "dependencies", "dist", "out"]],
	])("under the root of a %s project", async (_type, marker, folders) => {
		const files = Object.fromEntries(folders.map((folder) => [`${folder}/A.sol`, BAD]))
		const others = { "a/node_modules/A.sol": BAD, "a/.git/A.sol": BAD, "A.sol": BAD }
		expect((await run({ [marker]: "", ...files, ...others }, [])).files).toEqual(["A.sol"])
	})

	test("the extension may be in capitals", async () => {
		const result = await run({ "a.SOL": BAD, "b.sol": 'import "./c.Sol";', "c.Sol": BAD }, [])
		expect(result).toMatchObject({ files: ["a.SOL", "c.Sol"], warnings: [] })
		expect((await run({ "a.SOL": BAD }, ["a.SOL"])).files).toEqual(["a.SOL"])
	})

	test("a folder name may start with two dots", async () => {
		expect((await run({ "..b/A.sol": BAD, "c.sol": "contract C {}" }, [])).files).toEqual([
			"..b/A.sol",
		])

		const files = { "foundry.toml": "", "src/A.sol": 'import "../..b/B.sol";', "..b/B.sol": BAD }
		expect((await run(files, ["src"])).files).toEqual(["..b/B.sol"])
	})

	test("files are listed in code unit order", async () => {
		const files = { "b.sol": BAD, "C.sol/x.sol": BAD, "a/Z.sol": BAD, "a-b.sol": BAD, "ä.sol": BAD }
		const report = JSON.parse((await run(files, [])).stdout)
		const expected = ["C.sol/x.sol", "a-b.sol", "a/Z.sol", "b.sol", "ä.sol"]
		expect(report.entryFiles).toEqual(expected)
		expect(report.analyzedFiles).toEqual(expected)
	})

	test("the target must be there and must be a Solidity file", async () => {
		await withTempProject({ ".git/HEAD": "", "a.txt": "" }, async (root) => {
			const wrong = await runIn(root, ["a.txt"])
			expect(wrong).toMatchObject({
				code: 2,
				stderr: "Target file must be a Solidity file: a.txt\n",
			})
			const missing = await runIn(root, ["b.sol"])
			expect(missing).toMatchObject({ code: 2, stderr: "Target does not exist: b.sol\n" })
			const empty = await runIn(root, ["."])
			expect(empty).toMatchObject({
				code: 2,
				stderr:
					"No Solidity files found under target: . (skipped in a plain project: artifacts, cache, coverage, dependencies, dist, node_modules, out; to analyze a skipped folder, make it the target)\n",
			})
		})
	})
})

describe("links", () => {
	test("to a folder are followed, and each file is reported once", async () => {
		const result = await run(
			{ "shared/A.sol": BAD, "src/B.sol": "contract B {}" },
			["src"],
			async (root) => {
				await linkFolder(path.join(root, "shared"), path.join(root, "src", "shared"))
				await linkFolder(path.join(root, "shared"), path.join(root, "src", "again"))
			},
		)
		expect(result.ids).toEqual(BAD_IDS("again/A.sol"))
	})

	test("do not lead into a loop, and code keeps its own path", async () => {
		const result = await run({ "src/A.sol": BAD }, [], async (root) => {
			await linkFolder(root, path.join(root, "src", "loop"))
			await linkFolder(path.join(root, "src"), path.join(root, "a-link"))
		})
		expect(result).toMatchObject({ ids: BAD_IDS("src/A.sol"), warnings: [] })
	})

	test("do not give one file two identities", async () => {
		const files = {
			"shared/Base.sol": "contract Base { uint256 fee; }",
			"src/T.sol":
				'import "../shared/Base.sol";\nimport "./linked/Base.sol";\ncontract T is Base {\nfunction setFee(uint256 f) external { fee = f; } }',
		}
		await withTempProject({ ".git/HEAD": "", ...files }, async (root) => {
			await linkFolder(path.join(root, "shared"), path.join(root, "src", "linked"))
			const result = await runIn(root, ["."])
			expect(result.ids).toEqual(["src/T.sol missing-access-control"])
			expect(JSON.parse(result.stdout).analyzedFiles).toEqual(["shared/Base.sol", "src/T.sol"])
		})
	})

	test("out of the repository are not followed and give a warning", async () => {
		await withTempProject({ "A.sol": BAD }, async (outside) => {
			const result = await run({ "B.sol": "contract B {}" }, ["--strict"], async (root) => {
				await linkFolder(outside, path.join(root, "src", "out"))
			})
			expect(result).toMatchObject({ code: 2, ids: [], complete: false })
			expect(result.warnings).toEqual([
				{
					kind: "read-error",
					file: "src/out",
					detail:
						"This link leads outside the repository. Files behind it are only read when they are imported, as dependencies.",
				},
			])
		})
	})

	test("without a repository, may not leave the project", async () => {
		await withTempProject({ "x/A.sol": BAD, "p/B.sol": "contract B {}" }, async (root) => {
			await linkFolder(path.join(root, "x"), path.join(root, "p", "x"))
			const result = await runIn(root, ["p"])
			expect(result.warnings).toMatchObject([{ kind: "read-error", file: "x" }])
		})
	})

	test("into a dependency folder stay a dependency", async () => {
		const files = { "foundry.toml": "", "src/B.sol": "contract B {}", "lib/dep/A.sol": BAD }
		for (const target of ["lib", "lib/dep"]) {
			const result = await run(files, [], async (root) => {
				await linkFolder(path.join(root, target), path.join(root, "src", "dep"))
			})
			expect(result, target).toMatchObject({ ids: [], warnings: [] })
		}
	})

	test.each([
		["a library", "foundry.toml", "lib/dep"],
		["a package", "readme.txt", "node_modules/dep"],
	])("to %s do not make imported code the project's own", async (_name, marker, folder) => {
		const files = {
			[marker]: "",
			[`${folder}/L.sol`]: BAD,
			"src/A.sol": 'import "./link/L.sol"; contract A is Bad {}',
		}
		const link = (root: string) =>
			linkFolder(path.join(root, folder), path.join(root, "src", "link"))

		for (const target of [".", "src/A.sol"]) {
			expect(await run(files, [target], link)).toMatchObject({ code: 0, ids: [], warnings: [] })
			const all = await run(files, [target, "--include-deps"], link)
			expect(all.ids.join()).toContain("selfdestruct-usage")
		}
	})

	test("to the project itself keep its code", async () => {
		const files = {
			"p/foundry.toml": "",
			"p/src/A.sol": 'import "./B.sol"; contract A {}',
			"p/src/B.sol": BAD,
		}
		const result = await run(files, ["q/src/A.sol"], (root) =>
			linkFolder(path.join(root, "p"), path.join(root, "q")),
		)
		expect(result.ids).toEqual(BAD_IDS("src/B.sol"))
	})

	test("out of the repository lead to dependencies when they are imported", async () => {
		await withTempProject({ "A.sol": BAD }, async (outside) => {
			const files = { "src/B.sol": 'import "./out/A.sol"; contract B is Bad {}' }
			const link = (root: string) => linkFolder(outside, path.join(root, "src", "out"))
			const result = await run(files, [], link)
			expect(result.ids).toEqual([])
			expect(JSON.parse(result.stdout).analyzedFiles).toEqual(["src/B.sol", "src/out/A.sol"])
			expect((await run(files, ["--include-deps"], link)).files).toEqual(["src/out/A.sol"])
		})
	})

	test("may stay in a target folder that a link leads to", async () => {
		await withTempProject({ "x/A.sol": "contract A {}", "y/B.sol": BAD }, async (outside) => {
			const result = await run({ "R.sol": "contract R {}" }, ["out"], async (root) => {
				await linkFolder(path.join(outside, "y"), path.join(outside, "x", "y"))
				await linkFolder(outside, path.join(root, "out"))
			})
			expect(result).toMatchObject({ ids: BAD_IDS("y/B.sol"), warnings: [] })
		})
	})

	test.skipIf(onWindows)("that go in a circle give a warning", async () => {
		const result = await run({ "a.sol": BAD }, [], (root) =>
			fs.symlink("circle", path.join(root, "circle")),
		)
		expect(result).toMatchObject({ files: ["a.sol"], complete: false })
		expect(result.warnings).toEqual([
			{ kind: "read-error", file: "circle", detail: "Unable to read: ELOOP" },
		])
	})

	test.skipIf(onWindows)("to a file are followed, and a broken one gives a warning", async () => {
		const result = await run({ "x/A.sol": BAD, "src/B.sol": BAD }, ["src"], async (root) => {
			await fs.symlink("../x/A.sol", path.join(root, "src", "A.sol"))
			await fs.symlink("B.sol", path.join(root, "src", "Again.sol"))
			await fs.symlink("gone", path.join(root, "src", "Broken.sol"))
			await fs.symlink("gone", path.join(root, "src", "notes"))
		})
		expect(result.files).toEqual(["A.sol", "B.sol"])
		expect(result.warnings).toEqual([
			{ kind: "read-error", file: "Broken.sol", detail: "Unable to read: ENOENT" },
		])
	})
})

describe("code that cannot be read", () => {
	const files = {
		"a.sol": BAD,
		"locked.sol": BAD,
		"closed/b.sol": BAD,
		"c.sol": 'import "./locked.sol";\nimport "dep/d.sol";',
	}

	test.each([
		["a file", "readFile", "locked.sol", "locked.sol", "a.sol"],
		["a folder", "readdir", "closed", "closed", "locked.sol"],
	] as const)("%s becomes a warning", async (_name, method, ending, file, stillFound) => {
		await withTempProject({ ".git/HEAD": "", ...files }, async (root) => {
			failWith(method, ending)
			const result = await runIn(root, ["."])
			expect(result.files).toContain(stillFound)
			expect(result.files.join()).not.toContain(file)
			expect(result).toMatchObject({ code: 1, complete: false })
			expect(result.warnings).toContainEqual({
				kind: "read-error",
				file,
				detail: "Unable to read: EACCES",
			})
			expect(result.stdout + result.stderr).not.toContain(path.basename(root))
			expect((await runIn(root, [".", "--strict"])).code).toBe(2)
		})
	})

	test("an import becomes a warning", async () => {
		await withTempProject({ ".git/HEAD": "", ...files }, async (root) => {
			failWith("stat", "node_modules/dep/d.sol")
			const result = await runIn(root, ["."])
			expect(result.files).toContain("a.sol")
			expect(result.warnings).toEqual([
				{
					kind: "read-error",
					file: "c.sol",
					detail: 'Unable to read import "dep/d.sol": EACCES',
				},
				{
					kind: "unresolved-import",
					file: "c.sol",
					detail: 'Unable to resolve import "dep/d.sol"',
				},
			])
		})
	})

	test.each(["foundry.toml", "remappings.txt"])("%s becomes a warning", async (name) => {
		await withTempProject(
			{ ".git/HEAD": "", "foundry.toml": "", "remappings.txt": "", "src/a.sol": BAD },
			async (root) => {
				failWith("readFile", name)
				const result = await runIn(root, ["."])
				expect(result).toMatchObject({ files: ["src/a.sol"], complete: false })
				expect(result.warnings).toEqual([
					{ kind: "read-error", file: name, detail: "Unable to read: EACCES" },
				])
			},
		)
	})

	test("a project file that cannot be opened still marks the project", async () => {
		await withTempProject(
			{ ".git/HEAD": "", "foundry.toml": "", "src/a.sol": BAD },
			async (root) => {
				failWith("stat", "foundry.toml")
				expect((await prepareProject(root, "auto")).projectType).toBe("foundry")
			},
		)
	})

	test("the error names the target, not the settings file", async () => {
		const locked = { ".git/HEAD": "", "foundry.toml": "", "src/a.sol": BAD }
		await withTempProject(locked, async (root) => {
			vi.spyOn(fs, "readFile").mockRejectedValue(Object.assign(new Error(), { code: "EACCES" }))
			expect((await runIn(root, ["src", "--no-config"])).stderr).toBe(
				"Unable to read: EACCES (src/a.sol)\n",
			)
		})
	})

	test("a target folder that cannot be searched is named, not the config file in it", async () => {
		await withTempProject({ ".git/HEAD": "", "p/a.sol": BAD }, async (root) => {
			failWith("access", "p")
			failWith("stat", "p/scra.config.json")
			expect(await runIn(root, ["p"])).toMatchObject({
				code: 2,
				stderr: "Unable to read target p: EACCES\n",
			})
		})
	})

	test("the target itself gives exit code 2 without an absolute path", async () => {
		await withTempProject({ ".git/HEAD": "", "a.sol": BAD }, async (root) => {
			failWith("readFile", "a.sol")
			expect(await runIn(root, ["."])).toMatchObject({
				code: 2,
				stderr: "Unable to read: EACCES (a.sol)\n",
			})
			vi.restoreAllMocks()
			failWith("readdir", path.basename(root))
			expect(await runIn(root, ["."])).toMatchObject({
				code: 2,
				stderr: "Unable to read target .: EACCES\n",
			})
			vi.restoreAllMocks()
			failWith("stat", "a.sol")
			expect(await runIn(root, ["a.sol"])).toMatchObject({
				code: 2,
				stderr: "Unable to read target a.sol: EACCES\n",
			})
		})
	})
})

describe("special files", () => {
	const skip = onWindows
	const makePipe = async (root: string, name: string): Promise<void> => {
		execFileSync("mkfifo", [path.join(root, name)])
	}

	test.skipIf(skip)("cannot be the target", async () => {
		const result = await run({}, ["p.sol"], (root) => makePipe(root, "p.sol"))
		expect(result).toMatchObject({
			code: 2,
			stderr: "Target is not a file or folder: p.sol\n",
		})
		expect((await run({}, ["/dev/zero"])).stderr).toContain("Target is not a file or folder")
		expect((await run({}, ["/dev/null"])).stderr).toContain("Target is not a file or folder")
	})

	test.skipIf(skip)("are not searched or imported", async () => {
		const result = await run({ "a.sol": 'import "./p.sol"; contract A {}' }, [], (root) =>
			makePipe(root, "p.sol"),
		)
		expect(result.warnings).toMatchObject([{ kind: "unresolved-import", file: "a.sol" }])
	})

	test.skipIf(skip)("are not read as settings", async () => {
		const config = await run({ "a.sol": BAD }, [], (root) => makePipe(root, "scra.config.json"))
		expect(config).toMatchObject({
			code: 2,
			stderr: "Unable to read config file scra.config.json: it is not a normal file\n",
		})

		for (const name of ["remappings.txt", "foundry.toml"]) {
			const result = await run({ "src/a.sol": BAD }, [], (root) => makePipe(root, name))
			expect(result).toMatchObject({ files: ["src/a.sol"], complete: false })
			expect(result.warnings).toEqual([
				{ kind: "read-error", file: name, detail: "Unable to read: it is not a normal file" },
			])
		}
	})
})

describe("project detection", () => {
	test("remappings.txt alone marks a Foundry project", async () => {
		const files = {
			"remappings.txt": "d/=lib/d/",
			"src/A.sol": 'import "d/L.sol"; contract A is Bad {}',
			"lib/d/L.sol": BAD,
			"test/T.sol": BAD,
		}
		const result = await run(files, ["src"])
		expect(result).toMatchObject({ ids: [], warnings: [] })
		expect(JSON.parse(result.stdout)).toMatchObject({ projectType: "foundry", projectRoot: "." })
		expect((await run(files, ["."])).files).toEqual([])

		const plain = await run(files, [".", "--project", "plain"])
		expect(plain.files).toContain("test/T.sol")
	})

	test("another config file counts more than remappings.txt", async () => {
		const files = { "hardhat.config.js": "", "c/remappings.txt": "", "c/A.sol": BAD }
		const { stdout } = await run(files, ["c"])
		expect(JSON.parse(stdout)).toMatchObject({ projectType: "hardhat", projectRoot: "." })
	})

	test("without a repository stops below the home and temporary folders", async () => {
		const files = {
			"foundry.toml": "",
			"scra.config.json": '{ "rules": { "selfdestruct-usage": "off" } }',
			"p/a.sol": BAD,
		}
		await withTempProject(files, async (root) => {
			expect(await prepareProject(path.join(root, "p"), "auto")).toMatchObject({
				projectType: "foundry",
				repositoryRoot: root,
				hasRepository: false,
			})

			vi.spyOn(os, "homedir").mockReturnValue(root)
			const result = await runIn(root, ["p"])
			expect(result.ids).toEqual(BAD_IDS("a.sol"))
			expect(JSON.parse(result.stdout)).toMatchObject({ projectType: "plain", projectRoot: "p" })
		})
	})

	test("without a repository looks for the config file up to the project root", async () => {
		const off = '{ "rules": { "selfdestruct-usage": "off" } }'
		const files = { "scra.config.json": off, "p/hardhat.config.js": "", "p/src/a.sol": BAD }
		await withTempProject(files, async (root) => {
			expect((await runIn(root, ["p/src"])).ids).toEqual(BAD_IDS("src/a.sol"))
			await fs.writeFile(path.join(root, "p", "scra.config.json"), off)
			expect((await runIn(root, ["p/src"])).ids).toEqual(["src/a.sol missing-access-control"])
		})
	})
})

describe("foundry folders", () => {
	const all = ["contracts", "deploy", "script", "test", "tests", "build"]
	const files = Object.fromEntries(all.map((folder) => [`${folder}/A.sol`, BAD]))
	const filesWith = async (toml: string): Promise<string[]> =>
		(await run({ "foundry.toml": `[profile.default]\n${toml}`, ...files }, [])).files

	test("are skipped as foundry.toml names them", async () => {
		expect(await filesWith('src="contracts"\ntest="tests"\nscript="deploy"\nout="build"')).toEqual([
			"contracts/A.sol",
			"script/A.sol",
			"test/A.sol",
		])
	})

	test("with the project's own code are never skipped", async () => {
		expect(await filesWith('src="script"')).toContain("script/A.sol")
		expect(await filesWith('src="test/../contracts"\ntest="contracts"')).toContain(
			"contracts/A.sol",
		)
		expect(await filesWith('src="contracts"\nlibs=["contracts"]')).toContain("contracts/A.sol")
		expect(await filesWith('libs=["."]')).toContain("contracts/A.sol")
	})

	test("of a nested project are skipped too", async () => {
		const result = await run(
			{
				"n/foundry.toml": '[profile.default]\ntest="checks"',
				"n/checks/T.sol": BAD,
				"n/src/A.sol": BAD,
			},
			[],
		)
		expect(result.files).toEqual(["n/src/A.sol"])
	})
})

describe("nested projects", () => {
	const files = {
		"one/foundry.toml": '[profile.default]\nlibs = ["vendor"]',
		"one/remappings.txt": "dep/=vendor/dep/",
		"one/src/A.sol": 'import "dep/D.sol";\nimport "own/O.sol";',
		"one/vendor/dep/D.sol": BAD,
		"one/lib/own/src/O.sol": BAD,
		"one/test/T.sol": BAD,
		"two/hardhat.config.mjs": "",
		"two/contracts/A.sol": 'import "pkg/P.sol";\nimport "contracts/B.sol";',
		"two/contracts/B.sol": BAD,
		"two/node_modules/pkg/P.sol": BAD,
		"two/dependencies/x/X.sol": BAD,
	}

	test("are noted, their dependencies are not reported and their imports resolve", async () => {
		const result = await run(files, ["--strict"])
		expect(result.files).toEqual(["two/contracts/B.sol"])
		expect(result).toMatchObject({ code: 1, complete: true })
		expect(result.warnings).toMatchObject([
			{ kind: "nested-project", file: "one" },
			{ kind: "nested-project", file: "two" },
		])
		expect(result.stderr).toContain("warning: one: This folder is a foundry project of its own.")
		expect(JSON.parse(result.stdout).analyzedFiles).toEqual([
			"one/lib/own/src/O.sol",
			"one/src/A.sol",
			"one/vendor/dep/D.sol",
			"two/contracts/A.sol",
			"two/contracts/B.sol",
			"two/node_modules/pkg/P.sol",
		])
	})

	test("are also noted on stderr next to a text report", async () => {
		await withTempProject({ ".git/HEAD": "", ...files }, async (root) => {
			let stderr = ""
			const write = (text: string) => {
				stderr += text
			}
			await runCli(["analyze"], { cwd: () => root, stdout: () => {}, stderr: write })
			expect(stderr).toContain("warning: one: This folder is a foundry project of its own.")
		})
	})

	test("give no note when one of them is the target", async () => {
		const result = await run(files, ["one"])
		expect(result).toMatchObject({ files: [], warnings: [] })
	})
})

describe("dependencies", () => {
	test("are packages, library folders and code outside the root", async () => {
		await withTempProject(
			{
				"foundry.toml": "[profile.default]\nlibs = ['vendor/x/', './own//libs', 'win\\libs']",
				"src/A.sol": "",
			},
			async (root) => {
				const project = await prepareProject(root, "auto")
				for (const [file, expected] of [
					["src/A.sol", false],
					["library/A.sol", false],
					["..b/A.sol", false],
					["src/lib/A.sol", false],
					["lib/A.sol", true],
					["vendor/x/A.sol", true],
					["vendor/y/A.sol", false],
					["own/libs/A.sol", true],
					["win/libs/A.sol", true],
					["dependencies/A.sol", true],
					["node_modules/A.sol", true],
					["src/node_modules/A.sol", true],
					["../A.sol", true],
				] as const) {
					expect(await isDependency(project, path.join(root, file)), file).toBe(expected)
				}
			},
		)
	})

	test("outside the root are read but not reported", async () => {
		const files = {
			"p/hardhat.config.js": "",
			"p/contracts/A.sol": 'import "../../x.sol";',
			"x.sol": BAD,
		}
		expect(await run(files, ["p"])).toMatchObject({ code: 0, ids: [], warnings: [] })
		expect((await run(files, ["p", "--include-deps"])).files).toEqual(["../x.sol"])
	})
})

describe.runIf(["win32", "darwin"].includes(process.platform))("letter case", () => {
	test("does not matter for skipped folders, excludes and dependencies", async () => {
		const files = {
			"hardhat.config.js": "",
			"Test/T.sol": BAD,
			"Node_Modules/p/N.sol": BAD,
			"contracts/Mocks/M.sol": BAD,
			"contracts/A.sol": 'import "../node_modules/p/n.sol"; contract A {}',
		}
		expect((await run(files, [".", "--exclude", "CONTRACTS/mocks"])).files).toEqual([])
	})
})
