import type { ASTNode } from "./ast"
import type { ContractMetadata, FunctionMetadata, ParsedSource, StateVariableInfo } from "./types"

/** A contract together with everything it inherits. */
export interface ContractModel {
	contract: ContractMetadata
	/** The contract first, then its bases, most derived to most basic. */
	lineage: ContractMetadata[]
	unresolvedBases: string[]
	stateVariables: Map<string, StateVariableInfo>
}

export type ContractModels = Map<ContractMetadata, ContractModel>

export function buildContractModels(parsedFiles: ParsedSource[]): ContractModels {
	const byPath = new Map(parsedFiles.map((file) => [file.filePath, file]))
	const owner = new Map<ContractMetadata, ParsedSource>()

	for (const file of parsedFiles) {
		for (const contract of file.contracts) {
			owner.set(contract, file)
		}
	}

	const closures = new Map<ParsedSource, ParsedSource[]>()
	const closureOf = (file: ParsedSource): ParsedSource[] => {
		const known = closures.get(file)
		if (known) {
			return known
		}

		const seen = new Set<ParsedSource>([file])
		const queue = [file]
		for (const current of queue) {
			for (const imported of current.imports) {
				const next = byPath.get(imported.resolvedPath)
				if (next && !seen.has(next)) {
					seen.add(next)
					queue.push(next)
				}
			}
		}

		closures.set(file, queue)
		return queue
	}

	const resolveBase = (baseName: string, file: ParsedSource): ContractMetadata | undefined => {
		const localName = baseName.split(".").at(-1) ?? baseName
		const name = file.importAliases.get(localName) ?? localName
		const nearest = file.contracts.find((contract) => contract.name === localName)

		if (nearest) {
			return nearest
		}

		for (const candidate of closureOf(file)) {
			const found = candidate.contracts.find((contract) => contract.name === name)
			if (found) {
				return found
			}
		}

		return undefined
	}

	const models: ContractModels = new Map()

	for (const contract of owner.keys()) {
		const unresolved = new Set<string>()
		const visited: ContractMetadata[] = []

		const visit = (current: ContractMetadata, path: ContractMetadata[]): void => {
			if (path.includes(current)) {
				return
			}

			visited.push(current)
			const file = owner.get(current)

			for (const baseName of [...current.bases].reverse()) {
				const base = file ? resolveBase(baseName, file) : undefined
				if (base) {
					visit(base, [...path, current])
				} else {
					unresolved.add(baseName)
				}
			}
		}

		visit(contract, [])
		// A base shared by several parents belongs after all of them: keep its last position.
		const lineage = visited.filter((item, index) => visited.lastIndexOf(item) === index)
		const stateVariables = new Map<string, StateVariableInfo>()

		for (const ancestor of lineage) {
			for (const variable of ancestor.stateVariables) {
				if (!stateVariables.has(variable.name)) {
					stateVariables.set(variable.name, variable)
				}
			}
		}

		models.set(contract, {
			contract,
			lineage,
			unresolvedBases: [...unresolved],
			stateVariables,
		})
	}

	return models
}

export interface CallTarget {
	fn: FunctionMetadata
	contract: ContractMetadata
}

/** Finds the function a call inside the contract runs: `f()`, `super.f()` or `Base.f()`. */
export function resolveInternalCall(
	model: ContractModel,
	callee: ASTNode,
	argumentCount: number,
	from: ContractMetadata,
): CallTarget | undefined {
	let candidates = model.lineage
	let name: string

	if (callee.type === "Identifier") {
		name = callee.name
	} else if (callee.type === "MemberAccess" && callee.expression.type === "Identifier") {
		name = callee.memberName
		const receiver = callee.expression.name

		if (receiver === "super") {
			candidates = model.lineage.slice(model.lineage.indexOf(from) + 1)
		} else {
			const index = model.lineage.findIndex((contract) => contract.name === receiver)
			if (index < 0 || model.stateVariables.has(receiver)) {
				return undefined
			}
			candidates = model.lineage.slice(index)
		}
	} else {
		return undefined
	}

	let withoutBody: CallTarget | undefined

	for (const contract of candidates) {
		const fn = contract.functions.find(
			(candidate) =>
				candidate.kind === "function" &&
				candidate.name === name &&
				candidate.parameters.length === argumentCount,
		)

		if (fn?.node.body) {
			return { fn, contract }
		}
		if (fn && !withoutBody) {
			withoutBody = { fn, contract }
		}
	}

	return withoutBody
}

export function resolveModifier(model: ContractModel, name: string): CallTarget | undefined {
	for (const contract of model.lineage) {
		const fn = contract.functions.find(
			(candidate) =>
				candidate.kind === "modifier" && candidate.name === name && candidate.node.body,
		)

		if (fn) {
			return { fn, contract }
		}
	}

	return undefined
}
