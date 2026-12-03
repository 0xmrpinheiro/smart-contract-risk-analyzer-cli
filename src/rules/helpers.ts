import type { ASTNode } from "../core/ast"
import { walkAst } from "../core/ast"
import type { ContractModel } from "../core/contract-model"
import { Scope } from "../core/effects"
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
