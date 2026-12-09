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
	/** Finds a contract, interface or library that this contract's file can see. */
	findContract(name: string): ContractMetadata | undefined
	/** Finds a function outside contracts that this contract's file can see. */
	findFreeFunction(name: string, argumentCount: number): FunctionMetadata | undefined
	/** The first value of an enum, which is also what unset entries hold. */
	firstOfEnum(name: string): string | undefined
	/** Whether a type name stands for a struct, not a contract, enum or value type. */
	isStruct(name: string): boolean
	/** Libraries whose functions can be called on values. */
	usedLibraries: string[]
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

	/** Follows the imports of a file to the declaration a name stands for. */
	const lookup = <T>(
		file: ParsedSource,
		name: string,
		pick: (file: ParsedSource, name: string) => T | undefined,
		seen = new Set<ParsedSource>(),
	): T | undefined => {
		const own = pick(file, name)
		if (own || seen.has(file)) {
			return own
		}
		seen.add(file)

		const [first, ...rest] = name.split(".")
		for (const { resolvedPath, symbols, unitAlias } of file.imports) {
			const imported = byPath.get(resolvedPath)
			const inside = symbols
				? symbols.find(([, local]) => local === name)?.[0]
				: unitAlias
					? unitAlias === first && rest.length > 0
						? rest.join(".")
						: undefined
					: name
			const found = imported && inside ? lookup(imported, inside, pick, seen) : undefined
			if (found) {
				return found
			}
		}

		return undefined
	}

	const resolveBase = (name: string, file: ParsedSource): ContractMetadata | undefined => {
		const byName = (source: ParsedSource, wanted: string): ContractMetadata | undefined =>
			source.contracts.find((contract) => contract.name === wanted)
		const found = lookup(file, name, byName)
		if (found) {
			return found
		}

		const simpleName = name.split(".").at(-1) ?? name
		for (const candidate of closureOf(file)) {
			const match = byName(candidate, simpleName)
			if (match) {
				return match
			}
		}

		return undefined
	}

	const models: ContractModels = new Map()
	const orders = new Map<ContractMetadata, ContractMetadata[]>()
	const missing = new Map<ContractMetadata, Set<string>>()
	const unresolvedOf = new Map<ContractMetadata, Set<string>>()

	/** The order in which Solidity looks for functions, most derived first. */
	const orderOf = (start: ContractMetadata): ContractMetadata[] => {
		// No nested calls: a chain of thousands of contracts would use up the stack.
		const pending = [start]
		const basesOf = new Map<ContractMetadata, ContractMetadata[]>()

		for (let current = pending.at(-1); current; current = pending.at(-1)) {
			const knownBases = basesOf.get(current)

			if (knownBases) {
				pending.pop()
				if (!missing.has(current)) {
					finishOrder(current, knownBases)
				}
			} else if (orders.has(current)) {
				pending.pop()
			} else {
				// Stops a contract that inherits from itself.
				orders.set(current, [current])
				const bases = findBases(current)
				basesOf.set(current, bases)
				pending.push(...bases.filter((base) => !orders.has(base)).reverse())
			}
		}

		return orders.get(start) ?? [start]
	}

	const findBases = (current: ContractMetadata): ContractMetadata[] => {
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

		unresolvedOf.set(current, unresolved)
		return bases
	}

	const finishOrder = (current: ContractMetadata, bases: ContractMetadata[]): void => {
		const baseOrders = bases.map((base) => orders.get(base) ?? [base])
		const merged = bases.length === 1 ? baseOrders[0] : mergeOrders([...baseOrders, bases])
		const order = [current, ...merged]
		const unresolved = unresolvedOf.get(current) ?? new Set()

		for (const ancestor of order) {
			for (const name of missing.get(ancestor) ?? []) {
				unresolved.add(name)
			}
		}
		orders.set(current, order)
		missing.set(current, unresolved)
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
			findContract(name) {
				const file = owner.get(contract)
				return file && resolveBase(name, file)
			},
			findFreeFunction(name, argumentCount) {
				const file = owner.get(contract)
				return (
					file &&
					lookup(file, name, (source, wanted) =>
						source.freeFunctions.find(
							(fn) => fn.name === wanted && fn.parameters.length === argumentCount,
						),
					)
				)
			},
			firstOfEnum(name) {
				const file = owner.get(contract)
				const inside = lineage.map(({ node }) => findEnum(node.subNodes, name)).find(Boolean)
				return (
					inside ?? (file && lookup(file, name, (source) => findEnum(source.ast.children, name)))
				)
			},
			isStruct(name) {
				const file = owner.get(contract)
				const [first, ...rest] = name.split(".")
				if (rest.length === 1) {
					const holder = file && resolveBase(first, file)
					if (holder && findStruct(holder.node.subNodes, rest[0])) {
						return true
					}
				}
				return Boolean(
					lineage.some(({ node }) => findStruct(node.subNodes, name)) ||
						(file && lookup(file, name, (source) => findStruct(source.ast.children, name))),
				)
			},
			usedLibraries: [
				...new Set([
					...lineage.flatMap((item) => item.usedLibraries),
					...(owner.get(contract)?.usedLibraries ?? []),
				]),
			],
		})
	}

	return models
}

function findEnum(nodes: unknown[], name: string): string | undefined {
	const found = (nodes as ASTNode[]).find(
		(node) => node.type === "EnumDefinition" && node.name === name,
	)
	return found?.type === "EnumDefinition" ? found.members[0]?.name : undefined
}

function findStruct(nodes: unknown[], name: string): true | undefined {
	return (nodes as ASTNode[]).some((node) => node.type === "StructDefinition" && node.name === name)
		? true
		: undefined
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
	/** Called on a value that becomes the first argument: `value.f(x)`. */
	takesReceiver?: boolean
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
	} else if (callee.type === "MemberAccess") {
		name = callee.memberName
		const receiver = callee.expression.type === "Identifier" ? callee.expression.name : ""

		if (receiver === "super") {
			candidates = model.lineage.slice(model.lineage.indexOf(from) + 1)
		} else {
			const isValue = receiver === "" || receiver === "this" || model.stateVariables.has(receiver)
			const index = isValue ? -1 : model.lineage.findIndex((contract) => contract.name === receiver)
			const library = isValue || index >= 0 ? undefined : model.findLibrary(receiver)

			if (library) {
				candidates = library.lineage
				owner = library
			} else if (index >= 0) {
				candidates = model.lineage.slice(index)
			} else {
				return resolveOnValue(model, name, argumentCount)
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

	if (!withoutBody && callee.type === "Identifier") {
		const fn = model.findFreeFunction(name, argumentCount)
		return fn && { fn, contract: from, model }
	}

	return withoutBody
}

/** `value.f(x)` with `using L for T`, when only one library function fits. */
function resolveOnValue(
	model: ContractModel,
	name: string,
	argumentCount: number,
): CallTarget | undefined {
	const found = model.usedLibraries.flatMap((libraryName) => {
		const library = model.findLibrary(libraryName)
		const functions = library?.contract.functions.filter(
			(fn) => fn.name === name && fn.node.body && fn.parameters.length === argumentCount + 1,
		)
		return (functions ?? []).map((fn) => ({ fn, library: library as ContractModel }))
	})

	if (found.length !== 1) {
		return undefined
	}

	const [{ fn, library }] = found
	return { fn, contract: library.contract, model: library, takesReceiver: true }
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
