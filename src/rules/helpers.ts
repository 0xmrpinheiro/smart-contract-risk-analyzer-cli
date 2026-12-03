import type { ASTNode } from "../core/ast"
import { walkAst } from "../core/ast"
import type { ContractModel } from "../core/contract-model"
import { type Effects, collectEffects } from "../core/effects"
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
				targets.push({ file, contract: undefined, model: undefined, fn, label: fn.name })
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
		return openPaths(collectEffects(model, contract, fn))
	}

	if (!model || fn.kind !== "function") {
		return []
	}

	return model.lineage.flatMap((owner) =>
		owner.functions
			.filter(
				(candidate) =>
					candidate.kind === "function" &&
					["public", "external"].includes(candidate.visibility) &&
					reaches(model, owner, candidate, fn, new Set()),
			)
			.flatMap((candidate) => openPaths(collectEffects(model, owner, candidate))),
	)
}

function openPaths(effects: Effects): Effects[] {
	return [...(effects.guarded ? [] : [effects]), ...effects.earlyExits]
}

function reaches(
	model: ContractModel,
	contract: ContractMetadata,
	from: FunctionMetadata,
	wanted: FunctionMetadata,
	seen: Set<FunctionMetadata>,
): boolean {
	seen.add(from)
	const scope = Scope.forFunction(model, contract, from)
	let found = false

	walkAst(from.node.body, ({ node }) => {
		const called = !found && node.type === "FunctionCall" ? scope.resolve(node)?.target : undefined
		if (called) {
			found =
				called.fn === wanted ||
				(!seen.has(called.fn) && reaches(called.model, called.contract, called.fn, wanted, seen))
		}
	})

	return found
}
