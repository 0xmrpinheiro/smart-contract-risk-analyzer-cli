import { promises as fs } from "node:fs"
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
function failWith(method: "readFile" | "readdir" | "stat", ending: string, code = "EACCES"): void {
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
				stderr: "No Solidity files found under target: .\n",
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
					detail: "This link leads outside the repository and was not followed.",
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
			{ ".git/HEAD": "", "foundry.toml": "", "src/a.sol": BAD },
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
				stderr: "Unable to read: EACCES (.)\n",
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
			{ "foundry.toml": '[profile.default]\nlibs = "vendor/x/"', "src/A.sol": "" },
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
					["dependencies/A.sol", true],
					["node_modules/A.sol", true],
					["src/node_modules/A.sol", true],
					["../A.sol", true],
				] as const) {
					expect(isDependency(project, path.join(root, file)), file).toBe(expected)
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
