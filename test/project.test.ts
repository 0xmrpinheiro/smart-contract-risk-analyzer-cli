import path from "node:path"

import { describe, expect, test } from "vitest"

import { prepareProject, resolveImportSpecifier } from "../src/core/project"
import { fixturePath, withHardhatFixture, withTempProject } from "./helpers"

describe("project preparation", () => {
	test("detects a plain Solidity folder", async () => {
		const project = await prepareProject(fixturePath("plain-project"), "auto")

		expect(project.projectType).toBe("plain")
		expect(project.entryFiles).toHaveLength(2)
	})

	test("detects a Foundry project and loads remappings", async () => {
		const project = await prepareProject(fixturePath("foundry-project"), "auto")

		expect(project.projectType).toBe("foundry")
		expect(project.remappings).toContainEqual({
			prefix: "openzeppelin-contracts/",
			target: "lib/openzeppelin-contracts/contracts/",
		})
	})

	test("detects a Hardhat project", async () => {
		const project = await prepareProject(fixturePath("hardhat-project"), "auto")

		expect(project.projectType).toBe("hardhat")
		expect(project.entryFiles).toEqual([
			path.join(fixturePath("hardhat-project"), "contracts", "HardhatVault.sol"),
		])
	})

	test("resolves Foundry remapped imports", async () => {
		const project = await prepareProject(fixturePath("foundry-project"), "auto")
		const importer = path.join(fixturePath("foundry-project"), "src", "FoundryToken.sol")
		const resolved = await resolveImportSpecifier(
			"openzeppelin-contracts/token/ERC20/ERC20.sol",
			importer,
			project,
		)

		expect(resolved).toBe(
			path.join(
				fixturePath("foundry-project"),
				"lib",
				"openzeppelin-contracts",
				"contracts",
				"token",
				"ERC20",
				"ERC20.sol",
			),
		)
	})

	test("resolves Hardhat node_modules imports", async () => {
		await withHardhatFixture(async (root) => {
			const project = await prepareProject(root, "auto")
			const importer = path.join(root, "contracts", "HardhatVault.sol")
			const specifier = "@openzeppelin/contracts/token/ERC20/ERC20.sol"
			const resolved = await resolveImportSpecifier(specifier, importer, project)

			expect(resolved).toBe(path.join(root, "node_modules", specifier))
		})
	})

	test("stops looking for a project at the repository boundary", async () => {
		await withTempProject(
			{ "foundry.toml": "", "nested/.git/HEAD": "", "nested/src/A.sol": "contract A {}" },
			async (root) => {
				const project = await prepareProject(path.join(root, "nested", "src"), "auto")
				expect(project.projectType).toBe("plain")
				expect(project.projectRoot).toBe(path.join(root, "nested", "src"))
			},
		)
	})

	test("finds the project above a sub-folder, also when its type is given", async () => {
		await withTempProject(
			{ ".git/HEAD": "", "foundry.toml": "", "src/deep/A.sol": "contract A {}" },
			async (root) => {
				for (const type of ["auto", "foundry"] as const) {
					const project = await prepareProject(path.join(root, "src", "deep"), type)
					expect(project).toMatchObject({ projectType: "foundry", projectRoot: root })
				}
			},
		)
	})

	test("a folder named lib alone does not make a Foundry project", async () => {
		await withTempProject({ ".git/HEAD": "", "lib/A.sol": "", "B.sol": "" }, async (root) => {
			expect((await prepareProject(root, "auto")).projectType).toBe("plain")
		})
	})

	test("finds packages that a monorepo keeps above the project", async () => {
		await withTempProject(
			{
				".git/HEAD": "",
				"packages/app/hardhat.config.ts": "",
				"packages/app/contracts/A.sol": "",
				"node_modules/dep/D.sol": "",
			},
			async (root) => {
				const importer = path.join(root, "packages", "app", "contracts", "A.sol")
				const project = await prepareProject(path.join(root, "packages", "app"), "auto")
				expect(await resolveImportSpecifier("dep/D.sol", importer, project)).toBe(
					path.join(root, "node_modules", "dep", "D.sol"),
				)
				expect(await resolveImportSpecifier("dep/E.sol", importer, project)).toBeUndefined()
			},
		)
	})

	test("finds OpenZeppelin as forge installs it, without a mapping", async () => {
		const file = "lib/openzeppelin-contracts/contracts/access/Ownable.sol"
		await withTempProject({ "foundry.toml": "", "src/A.sol": "", [file]: "" }, async (root) => {
			const project = await prepareProject(root, "auto")
			const importer = path.join(root, "src", "A.sol")
			const specifier = "@openzeppelin/contracts/access/Ownable.sol"
			expect(await resolveImportSpecifier(specifier, importer, project)).toBe(path.join(root, file))
		})
	})

	test("the longest mapping wins", async () => {
		await withTempProject(
			{
				"foundry.toml": 'remappings = ["@x/=lib/one/", "@x/y/=lib/two/"]',
				"src/A.sol": "",
				"lib/one/y/B.sol": "",
				"lib/two/B.sol": "",
			},
			async (root) => {
				const project = await prepareProject(root, "auto")
				const importer = path.join(root, "src", "A.sol")
				expect(await resolveImportSpecifier("@x/y/B.sol", importer, project)).toBe(
					path.join(root, "lib", "two", "B.sol"),
				)
			},
		)
	})
})
