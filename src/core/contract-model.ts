import type { ASTNode } from "./ast"
import type { ContractMetadata, FunctionMetadata, ParsedSource, StateVariableInfo } from "./types"

/** A contract together with everything it inherits. */
export interface ContractModel {
	contract: ContractMetadata
	/** The contract first, then its bases, most derived to most basic. */
	lineage: ContractMetadata[]
	unresolvedBases: string[]
	stateVariables: Map<string, StateVariableInfo>
	/** Finds the model of a library that this contract's file can see. */
	findLibrary(name: string): ContractModel | undefined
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
	const orders = new Map<ContractMetadata, ContractMetadata[]>()
	const missing = new Map<ContractMetadata, Set<string>>()

	/** The order in which Solidity looks for functions, most derived first. */
	const orderOf = (current: ContractMetadata): ContractMetadata[] => {
		const known = orders.get(current)
		if (known) {
			return known
		}

		// Stops a contract that inherits from itself.
		orders.set(current, [current])
		const file = owner.get(current)
		const unresolved = new Set<string>()
		const bases: ContractMetadata[] = []

		for (const baseName of [...current.bases].reverse()) {
			const base = file && resolveBase(baseName, file)
			if (base && base !== current) {
				bases.push(base)
			} else {
				unresolved.add(baseName)
			}
		}

		const order = [current, ...mergeOrders([...bases.map(orderOf), bases])]
		for (const ancestor of order) {
			for (const name of missing.get(ancestor) ?? []) {
				unresolved.add(name)
			}
		}
		orders.set(current, order)
		missing.set(current, unresolved)
		return order
	}

	for (const contract of owner.keys()) {
		const lineage = orderOf(contract)
		const unresolved = missing.get(contract) ?? []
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
			findLibrary(name) {
				const file = owner.get(contract)
				const found = file && resolveBase(name, file)
				return found?.kind === "library" ? models.get(found) : undefined
			},
		})
	}

	return models
}

/** Merges base orders so that every contract comes before its own bases (C3). */
function mergeOrders(lists: ContractMetadata[][]): ContractMetadata[] {
	const rest = lists.map((list) => [...list]).filter((list) => list.length > 0)
	const merged: ContractMetadata[] = []

	while (rest.length > 0) {
		const next =
			rest.map(([head]) => head).find((head) => !rest.some((list) => list.indexOf(head) > 0)) ??
			rest[0][0]
		merged.push(next)

		for (const list of rest) {
			const index = list.indexOf(next)
			if (index >= 0) {
				list.splice(index, 1)
			}
		}
		rest.splice(0, rest.length, ...rest.filter((list) => list.length > 0))
	}

	return merged
}

export interface CallTarget {
	fn: FunctionMetadata
	contract: ContractMetadata
	model: ContractModel
}

/** Finds the function a call inside the contract runs: `f()`, `super.f()` or `Base.f()`. */
export function resolveInternalCall(
	model: ContractModel,
	callee: ASTNode,
	argumentCount: number,
	from: ContractMetadata,
	looksLikeAddress: boolean[] = [],
): CallTarget | undefined {
	let candidates = model.lineage
	let owner = model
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
			const library =
				index < 0 && !model.stateVariables.has(receiver) ? model.findLibrary(receiver) : undefined

			if (library) {
				candidates = library.lineage
				owner = library
			} else if (index < 0 || model.stateVariables.has(receiver)) {
				return undefined
			} else {
				candidates = model.lineage.slice(index)
			}
		}
	} else {
		return undefined
	}

	let withoutBody: CallTarget | undefined

	for (const contract of candidates) {
		const overloads = contract.functions.filter(
			(candidate) =>
				candidate.kind === "function" &&
				candidate.name === name &&
				candidate.parameters.length === argumentCount,
		)
		// With several overloads, take the one whose address parameters fit best.
		const misfits = (candidate: FunctionMetadata): number =>
			candidate.parameters.filter(
				(parameter, index) => parameter.isAddress !== Boolean(looksLikeAddress[index]),
			).length
		const [fn] = overloads.sort((left, right) => misfits(left) - misfits(right))

		if (fn?.node.body) {
			return { fn, contract, model: owner }
		}
		if (fn && !withoutBody) {
			withoutBody = { fn, contract, model: owner }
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
			return { fn, contract, model }
		}
	}

	return undefined
}
