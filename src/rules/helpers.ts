import type { ASTNode } from "../core/ast"
import { walkAst } from "../core/ast"
import {
	type CallTarget,
	type ContractModel,
	type ContractModels,
	resolveModifier,
} from "../core/contract-model"
import { type Effects, effectsOf } from "../core/effects"
import { Scope } from "../core/scope"
import { getCallName } from "../core/syntax"
import type {
	AnalysisContext,
	ContractMetadata,
	FunctionMetadata,
	ParsedSource,
} from "../core/types"

export interface FunctionTarget {
	file: ParsedSource
	/** Undefined for free functions. */
	contract: ContractMetadata | undefined
	model: ContractModel | undefined
	models: ContractModels
	fn: FunctionMetadata
	label: string
}

/** Every function, modifier and free function the report should cover. */
export function getFunctionTargets(context: AnalysisContext): FunctionTarget[] {
	const targets: FunctionTarget[] = []

	for (const file of context.parsedFiles) {
		if (!file.isReported) {
			continue
		}

		for (const fn of file.freeFunctions) {
			if (fn.node.body) {
				targets.push({
					file,
					contract: undefined,
					model: undefined,
					models: context.models,
					fn,
					label: fn.name,
				})
			}
		}

		for (const contract of file.contracts) {
			if (contract.kind === "interface") {
				continue
			}

			for (const fn of contract.functions) {
				if (fn.node.body) {
					targets.push({
						file,
						contract,
						model: context.models.get(contract),
						models: context.models,
						fn,
						label: `${contract.name}.${fn.name}`,
					})
				}
			}
		}
	}

	return targets
}

export function walkFunction(target: FunctionTarget, visitor: Parameters<typeof walkAst>[1]): void {
	walkAst(target.fn.node.body, visitor)
}

/** A scope that knows every local variable of the function. */
export function scopeOf(target: FunctionTarget): Scope {
	const scope = Scope.forFunction(target.model, target.contract, target.fn)
	walkFunction(target, ({ node }) => {
		scope.declare(node)
		// `uint256 n; n = users.length;`
		if (
			node.type === "BinaryOperation" &&
			node.operator === "=" &&
			node.left.type === "Identifier"
		) {
			const { name } = node.left
			const local = scope.locals.get(name)
			if (local?.startsEmpty || local?.origin.kind === "constant") {
				scope.assign(name, scope.originOf(node.right as ASTNode), node.right as ASTNode)
			}
		}
	})
	return scope
}

export function isExternallyReachable(target: FunctionTarget): boolean {
	return target.fn.kind === "function" && ["public", "external"].includes(target.fn.visibility)
}

export function isMutableFunction(target: FunctionTarget): boolean {
	return !["view", "pure", "constant"].includes(target.fn.stateMutability ?? "")
}

export function findingTarget(target: FunctionTarget): {
	contractName: string | undefined
	functionName: string
} {
	return { contractName: target.contract?.name, functionName: target.fn.name }
}

export function isComparison(node: ASTNode): boolean {
	return (
		node.type === "BinaryOperation" && ["==", "!=", "<", ">", "<=", ">="].includes(node.operator)
	)
}

/**
 * The function as its own contract runs it, and as contracts run it that inherit it and change
 * something it uses.
 */
export function viewsOf(target: FunctionTarget): FunctionTarget[] {
	const { model, contract, fn, models } = target
	if (!model || !contract || contract.kind === "library") {
		return [target]
	}

	const { heirs, shared } = findHeirs(models)
	if (shared.size === 0) {
		return [target]
	}
	const used = [...namesUsedBy({ fn, contract, model })].filter((name) => shared.has(name))
	if (used.length === 0) {
		return [target]
	}

	const changes = (heirs.get(contract) ?? []).flatMap((heir) => {
		const newer = heir.lineage
			.slice(0, heir.lineage.indexOf(contract))
			.flatMap((item) => item.functions)
		const isReplaced = newer.some(
			(other) => other.name === fn.name && other.parameters.length === fn.parameters.length,
		)
		const changed = newer.filter((other) => used.includes(other.name))
		return isReplaced || changed.length === 0 ? [] : [{ heir, changed }]
	})
	// Contracts that share the same changes behave the same. The shortest code checks the least.
	const different = new Map(changes.map((change) => [change.changed.map(idOf).join(), change]))
	const size = ({ changed }: { changed: FunctionMetadata[] }): number =>
		changed.reduce((sum, { node }) => sum + ((node.range?.[1] ?? 0) - (node.range?.[0] ?? 0)), 0)
	const views = [...different.values()]
		.sort((left, right) => size(left) - size(right))
		.slice(0, MAX_HEIRS)
		.map(({ heir }) => ({
			...target,
			model: heir,
			label: `${target.label} (inherited by ${heir.contract.name})`,
		}))

	// An unfinished contract cannot be used on its own.
	const isUnfinished =
		contract.kind === "abstract" &&
		used.some((name) => {
			const written = model.lineage.flatMap((item) =>
				item.functions.filter((other) => other.name === name),
			)
			return written.length > 0 && written.every((other) => !other.node.body)
		})
	return isUnfinished && views.length > 0 ? views : [target, ...views]
}

const MAX_HEIRS = 20

const functionIds = new WeakMap<FunctionMetadata, number>()
let lastFunctionId = 0

function idOf(fn: FunctionMetadata): number {
	const id = functionIds.get(fn) ?? ++lastFunctionId
	functionIds.set(fn, id)
	return id
}

interface Heirs {
	/** The contracts that inherit from each contract. */
	heirs: Map<ContractMetadata, ContractModel[]>
	/** Names of functions that several contracts declare. */
	shared: Set<string>
}

const heirCache = new WeakMap<ContractModels, Heirs>()

function findHeirs(models: ContractModels): Heirs {
	const known = heirCache.get(models)
	if (known) {
		return known
	}

	const heirs = new Map<ContractMetadata, ContractModel[]>()
	const seen = new Set<string>()
	const shared = new Set<string>()

	for (const [contract, model] of models) {
		for (const name of new Set(contract.functions.map((fn) => fn.name))) {
			;(seen.has(name) ? shared : seen).add(name)
		}
		for (const base of model.lineage.slice(1)) {
			const list = heirs.get(base) ?? []
			list.push(model)
			heirs.set(base, list)
		}
	}

	const found = { heirs, shared }
	heirCache.set(models, found)
	return found
}

interface Uses {
	names: Set<string>
	callees: CallTarget[]
}

// The same function may use other code in a contract that inherits it.
const usesCache = new WeakMap<ContractModel, Map<FunctionMetadata, Uses>>()

/** Functions and modifiers that a function uses, directly or through others. */
function namesUsedBy(target: CallTarget): Set<string> {
	const names = new Set<string>()
	const queue = [target]
	const seen = new Set([target.fn])

	for (const current of queue) {
		const uses = usesOf(current)
		for (const name of uses.names) {
			names.add(name)
		}
		for (const callee of uses.callees) {
			if (!seen.has(callee.fn)) {
				seen.add(callee.fn)
				queue.push(callee)
			}
		}
	}

	return names
}

function usesOf(target: CallTarget): Uses {
	const { fn, contract, model } = target
	const cache = usesCache.get(model) ?? new Map<FunctionMetadata, Uses>()
	usesCache.set(model, cache)
	const known = cache.get(fn)
	if (known) {
		return known
	}

	const names = new Set<string>()
	const addCalls = (body: unknown): void =>
		walkAst(body, ({ node }) => {
			const name = node.type === "FunctionCall" ? getCallName(node) : undefined
			if (name) {
				names.add(name)
			}
		})
	addCalls(fn.node.body)
	for (const { name } of fn.modifiers) {
		names.add(name)
		addCalls(resolveModifier(model, name)?.fn.node.body)
	}

	const uses = { names, callees: findCallees({ fn, contract, model }) }
	cache.set(fn, uses)
	return uses
}

/** What outside callers can reach in this function, directly or through the functions that use it. */
export function openPathsTo(target: FunctionTarget): Effects[] {
	const { model, contract, fn } = target
	if (isExternallyReachable(target)) {
		return openPaths(effectsOf(model, contract, fn))
	}

	return (findEntries(target.models).get(fn) ?? []).flatMap((entry) =>
		openPaths(effectsOf(entry.model, entry.contract, entry.fn)),
	)
}

function openPaths(effects: Effects): Effects[] {
	return [...(effects.guarded ? [] : [effects]), ...effects.earlyExits]
}

const entryCache = new WeakMap<ContractModels, Map<FunctionMetadata, CallTarget[]>>()

/** For every function, the public functions that reach it. */
function findEntries(models: ContractModels): Map<FunctionMetadata, CallTarget[]> {
	const known = entryCache.get(models)
	if (known) {
		return known
	}

	const entries = new Map<FunctionMetadata, CallTarget[]>()
	for (const model of models.values()) {
		const callees = new Map<FunctionMetadata, CallTarget[]>()

		for (const contract of model.lineage) {
			for (const fn of contract.functions) {
				if (fn.kind !== "function" || !["public", "external"].includes(fn.visibility)) {
					continue
				}

				const entry = { fn, contract, model }
				const queue: CallTarget[] = [entry]
				const seen = new Set([fn])
				for (const current of queue) {
					const called = callees.get(current.fn) ?? findCallees(current)
					callees.set(current.fn, called)

					for (const next of called) {
						if (!seen.has(next.fn)) {
							seen.add(next.fn)
							queue.push(next)
							entries.set(next.fn, [...(entries.get(next.fn) ?? []), entry])
						}
					}
				}
			}
		}
	}

	entryCache.set(models, entries)
	return entries
}

function findCallees({ fn, contract, model }: CallTarget): CallTarget[] {
	const scope = Scope.forFunction(model, contract, fn)
	const found: CallTarget[] = []

	walkAst(fn.node.body, ({ node }) => {
		const target = node.type === "FunctionCall" ? scope.resolve(node)?.target : undefined
		if (target) {
			found.push(target)
		}
	})

	return found
}
