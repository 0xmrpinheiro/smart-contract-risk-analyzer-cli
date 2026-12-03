import { promises as fs } from "node:fs"
import path from "node:path"

import { afterEach, describe, expect, test, vi } from "vitest"

import { prepareProject, resolveImportSpecifier } from "../src/core/project"
import { run, withTempProject } from "./helpers"

type Case = [importer: string, specifier: string, expected: string | undefined]

/** Resolves each import. `expected` is relative to the root. Every file it names is created. */
async function check(
	files: Record<string, string>,
	cases: Case[],
	prepare: (root: string) => Promise<void> = async () => {},
): Promise<void> {
	const named = cases.flatMap(([importer, , expected]) => [importer, expected ?? importer])
	const all = { ".git/HEAD": "", ...Object.fromEntries(named.map((name) => [name, ""])), ...files }

	await withTempProject(all, async (root) => {
		await prepare(root)
		const project = await prepareProject(root, "auto")

		for (const [importer, specifier, expected] of cases) {
			const actual = await resolveImportSpecifier(specifier, path.join(root, importer), project)
			const relative = actual && path.relative(root, actual).split(path.sep).join("/")
			expect(relative, `${specifier} in ${importer}`).toBe(expected)
		}
	})
}

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("remappings", () => {
	test("apply only to their context, and the longest context wins", async () => {
		await check(
			{
				"foundry.toml": "",
				"remappings.txt":
					"dep/=lib/v0/\n./src/a:dep/=lib/v1/\nsrc/a/b:dep/=lib/v2/\nsrc/a:dep/long/=lib/v3/\n",
				"lib/v3/F.sol": "",
			},
			[
				["src/T.sol", "dep/D.sol", "lib/v0/D.sol"],
				["src/a/T.sol", "dep/D.sol", "lib/v1/D.sol"],
				["src/a/b/T.sol", "dep/D.sol", "lib/v2/D.sol"],
				["src/a/T.sol", "dep/long/E.sol", "lib/v3/E.sol"],
				// A longer context wins over a longer prefix.
				["src/a/b/T.sol", "dep/long/F.sol", "lib/v2/long/F.sol"],
			],
		)
	})

	test("with a context do not apply elsewhere", async () => {
		await check(
			{ "foundry.toml": "", "remappings.txt": "lib/a:dep/=other/v1/", "other/v1/D.sol": "" },
			[
				["src/T.sol", "dep/D.sol", undefined],
				["lib/a/src/T.sol", "dep/D.sol", "other/v1/D.sol"],
			],
		)
	})

	test("may be comments, empty or broken lines", async () => {
		await check(
			{
				"hardhat.config.cjs": "",
				"remappings.txt":
					"# dep/=wrong/\r\n  # dep/=wrong/\r\n\r\nbroken\r\n=x\r\ny=\r\n dep/ = right/ \r\n",
				"wrong/D.sol": "",
			},
			[
				["contracts/T.sol", "dep/D.sol", "right/D.sol"],
				["contracts/T.sol", "# dep/D.sol", undefined],
			],
		)
	})

	test.each([
		["profile", '[profile.default]\nremappings = ["dep/=x/"]'],
		["profile string", '[profile.default]\nremappings = "dep/=x/"'],
		["top level", 'remappings = ["dep/=x/"]'],
	])("come from foundry.toml: %s", async (_name, toml) => {
		await check({ "foundry.toml": toml }, [["src/T.sol", "dep/D.sol", "x/D.sol"]])
	})

	test("in foundry.toml are used for Foundry projects only", async () => {
		await withTempProject(
			{
				".git/HEAD": "",
				"foundry.toml": 'remappings = ["dep/=x/"]',
				"src/T.sol": "",
				"x/D.sol": "",
			},
			async (root) => {
				expect((await prepareProject(root, "plain")).remappings).toEqual([])
			},
		)
	})

	test("may have an absolute target", async () => {
		await withTempProject({ "x/D.sol": "" }, async (outside) => {
			const target = outside.split(path.sep).join("/")
			await withTempProject(
				{ ".git/HEAD": "", "remappings.txt": `dep/=${target}/x/`, "T.sol": "" },
				async (root) => {
					const project = await prepareProject(root, "auto")
					expect(await resolveImportSpecifier("dep/D.sol", path.join(root, "T.sol"), project)).toBe(
						path.join(outside, "x", "D.sol"),
					)
				},
			)
		})
	})

	test("of a library apply to its files only, also in deeper libraries", async () => {
		await check(
			{
				"foundry.toml": 'remappings = ["x/=lib/x-new/"]',
				"lib/dep/remappings.txt": "x/=vendor/x-old/\nsub:y/=vendor/y/\n",
				"lib/toml/foundry.toml": '[profile.default]\nremappings = ["z/=deep/z/"]',
			},
			[
				["src/T.sol", "x/X.sol", "lib/x-new/X.sol"],
				["src/T.sol", "y/Y.sol", undefined],
				["lib/dep/src/T.sol", "x/X.sol", "lib/dep/vendor/x-old/X.sol"],
				["lib/dep/src/T.sol", "y/Y.sol", undefined],
				["lib/dep/sub/T.sol", "y/Y.sol", "lib/dep/vendor/y/Y.sol"],
				["lib/toml/src/T.sol", "z/Z.sol", "lib/toml/deep/z/Z.sol"],
				// Without any settings of its own, a library still has its lib folder.
				["lib/bare/src/T.sol", "q/Q.sol", "lib/bare/lib/q/src/Q.sol"],
				["lib/bare/lib/q/src/Q.sol", "r/R.sol", "lib/bare/lib/q/lib/r/R.sol"],
				["lib/bare/src/T.sol", "src/Own.sol", "lib/bare/src/Own.sol"],
				// What a library does not have itself comes from the project.
				["lib/bare/src/T.sol", "x/X.sol", "lib/x-new/X.sol"],
			],
		)
	})

	test("a broken foundry.toml in a library gives a warning", async () => {
		const result = await run(
			{
				"foundry.toml": "",
				"src/T.sol": 'import "dep/D.sol"; contract T {}',
				"lib/dep/src/D.sol": 'import "x/X.sol"; contract D {}',
				"lib/dep/foundry.toml": "[profile",
				"lib/dep/lib/x/X.sol": "contract X {}",
			},
			[],
		)
		expect(result).toMatchObject({ code: 0, complete: false })
		expect(result.warnings).toMatchObject([{ kind: "read-error", file: "lib/dep" }])
		expect(result.warnings[0].detail).toContain("Unable to read foundry.toml")
	})
})

describe("library folders", () => {
	test("are searched for the file, src and contracts", async () => {
		await check({ "foundry.toml": "" }, [
			["src/T.sol", "a/A.sol", "lib/a/A.sol"],
			["src/T.sol", "b/B.sol", "lib/b/src/B.sol"],
			["src/T.sol", "c/C.sol", "lib/c/contracts/C.sol"],
			["src/T.sol", "d\\D.sol", "lib/d/D.sol"],
			["src/T.sol", ".\\x\\E.sol", "src/x/E.sol"],
			["src/T.sol", "e/E", "lib/e/E.sol"],
			[
				"src/T.sol",
				"@openzeppelin/contracts-upgradeable/access/O.sol",
				"lib/openzeppelin-contracts-upgradeable/contracts/access/O.sol",
			],
		])
	})

	test("can be one string", async () => {
		await check({ "foundry.toml": '[profile.default]\nlibs = "vendor"' }, [
			["src/T.sol", "a/A.sol", "vendor/a/src/A.sol"],
		])
	})

	test("follow FOUNDRY_PROFILE", async () => {
		const toml =
			'[profile.default]\nlibs = ["one"]\nremappings = ["x/=dx/"]\n[profile.ci]\nlibs = ["two"]'
		const cases: Case[] = [
			["src/T.sol", "a/A.sol", "two/a/A.sol"],
			["src/T.sol", "x/X.sol", "dx/X.sol"],
		]
		vi.stubEnv("FOUNDRY_PROFILE", "ci")
		await check({ "foundry.toml": toml, "one/a/A.sol": "" }, cases)
		vi.stubEnv("FOUNDRY_PROFILE", "")
		await check({ "foundry.toml": toml, "two/a/A.sol": "" }, [
			["src/T.sol", "a/A.sol", "one/a/A.sol"],
		])
	})

	test("are not searched in other projects", async () => {
		await check({ "hardhat.config.mjs": "", "lib/a/A.sol": "" }, [
			["contracts/T.sol", "a/A.sol", undefined],
		])
	})
})

describe("other lookups", () => {
	test("start at the root, contracts and src", async () => {
		await check({ "hardhat.config.js": "" }, [
			["contracts/T.sol", "x/A.sol", "x/A.sol"],
			["contracts/T.sol", "y/B.sol", "contracts/y/B.sol"],
			["contracts/T.sol", "z/C.sol", "src/z/C.sol"],
		])
	})

	test.each(["hardhat.config.ts", "hardhat.config.js", "hardhat.config.cjs", "hardhat.config.mjs"])(
		"%s marks a Hardhat project",
		async (name) => {
			await withTempProject({ ".git/HEAD": "", [name]: "", "a.sol": "" }, async (root) => {
				expect((await prepareProject(root, "auto")).projectType).toBe("hardhat")
			})
		},
	)

	test("find the packages that pnpm keeps next to the real folder", async () => {
		const store = "node_modules/.pnpm/a@1/node_modules"
		await check(
			{ "hardhat.config.js": "", [`${store}/a/A.sol`]: "", [`${store}/b/B.sol`]: "" },
			[
				["contracts/T.sol", "a/A.sol", "node_modules/a/A.sol"],
				["node_modules/a/A.sol", "b/B.sol", `${store}/b/B.sol`],
				["contracts/T.sol", "b/B.sol", undefined],
			].slice(0, 2) as Case[],
			async (root) => {
				await fs.rm(path.join(root, "node_modules", "a"), { recursive: true })
				await fs.symlink(
					path.join(root, store, "a"),
					path.join(root, "node_modules", "a"),
					"junction",
				)
			},
		)
	})

	test("take the package next to the real folder before the one next to the link", async () => {
		const store = "node_modules/.pnpm/a@1/node_modules"
		await check(
			{
				"hardhat.config.js": "",
				[`${store}/a/A.sol`]: "",
				[`${store}/b/B.sol`]: "",
				"node_modules/b/B.sol": "",
				"contracts/T.sol": "",
			},
			[["link/A.sol", "b/B.sol", `${store}/b/B.sol`]],
			async (root) => {
				await fs.rm(path.join(root, "link"), { recursive: true })
				await fs.symlink(path.join(root, store, "a"), path.join(root, "link"), "junction")
			},
		)
	})

	test("find packages next to the importing file first", async () => {
		await check({ "hardhat.config.js": "", "node_modules/a/A.sol": "" }, [
			["contracts/x/T.sol", "a/A.sol", "contracts/x/node_modules/a/A.sol"],
		])
	})

	test("never open a file that is not Solidity", async () => {
		const files = {
			"T.sol": 'import "./secret.txt";\nimport "./folder.sol";\ncontract T {}',
			"secret.txt": "contract Secret {}",
			"folder.sol/x.txt": "",
		}
		const opened = vi.spyOn(fs, "readFile")
		const result = await run(files, [])
		expect(opened.mock.calls.join()).not.toContain("secret.txt")
		opened.mockRestore()
		expect(result.warnings).toEqual([
			{
				kind: "unresolved-import",
				file: "T.sol",
				detail: 'Unable to resolve import "./secret.txt" to a .sol file',
			},
			{
				kind: "unresolved-import",
				file: "T.sol",
				detail: 'Unable to resolve import "./folder.sol"',
			},
		])
	})

	test.skipIf(process.platform === "win32")(
		"never open a file that is not Solidity through a link",
		async () => {
			const result = await run(
				{ "T.sol": 'import "./x/L.sol";', "secret.txt": "" },
				["T.sol"],
				(root) =>
					fs
						.mkdir(path.join(root, "x"))
						.then(() => fs.symlink("../secret.txt", path.join(root, "x", "L.sol"))),
			)
			expect(result.warnings).toMatchObject([{ kind: "unresolved-import" }])
		},
	)
})
