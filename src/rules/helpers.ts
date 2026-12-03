import type { ASTNode } from "../core/ast"
import { walkAst } from "../core/ast"
import type { CallTarget, ContractModel, ContractModels } from "../core/contract-model"
import { type Effects, effectsOf } from "../core/effects"
import { Scope } from "../core/scope"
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
	walkFunction(target, ({ node }) => scope.declare(node))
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
