import { describe, expect, test } from "vitest"

import { buildContractModels } from "../src/core/contract-model"
import type { ContractMetadata, ParsedSource } from "../src/core/types"

/** The lineage of each contract, as names, and the bases that were not found. */
function lineages(bases: Record<string, string[]>): Record<string, [string, string[]]> {
	const contracts = Object.entries(bases).map(([name, list]) => ({
		name,
		kind: "contract",
		bases: list,
		usedLibraries: [],
		stateVariables: [],
		functions: [],
	})) as unknown as ContractMetadata[]
	const file = { filePath: "a.sol", imports: [], contracts, freeFunctions: [], usedLibraries: [] }
	const models = buildContractModels([file as unknown as ParsedSource])

	return Object.fromEntries(
		[...models.values()].map(({ contract, lineage, unresolvedBases }) => [
			contract.name,
			[lineage.map(({ name }) => name).join(" "), unresolvedBases],
		]),
	)
}

describe("lineage", () => {
	test("puts the last base first and each contract before its own bases", () => {
		const result = lineages({ D: ["B", "C"], B: ["A"], C: ["A"], A: [] })
		expect(result.D).toEqual(["D C B A", []])
		expect(result.B).toEqual(["B A", []])
	})

	test("names bases that were not found, also those of a base", () => {
		const result = lineages({ C: ["B", "Gone"], B: ["Lost"] })
		expect(result.C[0]).toBe("C B")
		expect([...result.C[1]].sort()).toEqual(["Gone", "Lost"])
	})

	test("ends when contracts inherit from each other or themselves", () => {
		const result = lineages({ A: ["B"], B: ["C"], C: ["A"], S: ["S"] })
		expect(result.A[0]).toContain("A B C")
		expect(result.S).toEqual(["S", ["S"]])
	})

	test("may be thousands of contracts deep", () => {
		const names = Array.from({ length: 3000 }, (_, index) => `C${index}`)
		const result = lineages(
			Object.fromEntries(names.map((name, index) => [name, names.slice(index + 1, index + 2)])),
		)
		expect(result.C0[0].split(" ")).toHaveLength(3000)
	})
})
