import { createFinding } from "../core/analyzer"
import type { ASTNode } from "../core/ast"
import type { Origin } from "../core/scope"
import { getLowLevelCall } from "../core/syntax"
import type { Finding, RuleDefinition, Severity } from "../core/types"
import {
	type FunctionTarget,
	findingTarget,
	getFunctionTargets,
	isExternallyReachable,
	openPathsTo,
	scopeOf,
	walkFunction,
} from "./helpers"

export const delegatecallUsageRule: RuleDefinition = {
	id: "delegatecall-usage",
	title: "delegatecall usage",
	summary: "Flags delegatecall usage because it executes foreign code in the current context.",
	severity: "critical",
	confidence: "high",
	category: "execution-context",
	remediation:
		"Avoid delegatecall unless the storage layout and trust boundary are explicitly controlled.",
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			const scope = scopeOf(target)

			walkFunction(target, ({ node }) => {
				let called: Origin | undefined
				const call = getLowLevelCall(node)

				if (call?.kind === "delegatecall") {
					called = scope.originOf(call.target)
				} else if (
					node.type === "AssemblyCall" &&
					["delegatecall", "callcode"].includes(node.functionName)
				) {
					const address = node.arguments[1] as ASTNode | undefined
					const name =
						address?.type === "AssemblyCall" && address.arguments.length === 0
							? address.functionName
							: ""
					called = scope.originOf({ type: "Identifier", name } as ASTNode)
				}

				if (called) {
					findings.push(
						createFinding(target.file, delegatecallUsageRule, node, {
							...findingTarget(target),
							severity: rate(target, called),
							message: `Function ${target.label} uses delegatecall, which can expose storage and execution-context risk.`,
						}),
					)
				}
			})
		}

		return findings
	},
}

function rate(target: FunctionTarget, called: Origin): Severity {
	if (["self", "constant"].includes(called.kind)) {
		return "low"
	}

	const paths = openPathsTo(target)
	const isChosen = isExternallyReachable(target)
		? called.kind === "param"
		: paths.some((path) =>
				path.calls.some((call) => call.kind === "delegatecall" && call.target.kind === "param"),
			)

	if (paths.length > 0 && isChosen) {
		return "critical"
	}
	return paths.length > 0 || isExternallyReachable(target) ? "high" : "medium"
}
