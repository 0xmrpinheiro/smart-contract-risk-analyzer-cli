import { createFinding } from "../core/analyzer"
import type { ASTNode } from "../core/ast"
import type { Finding, RuleDefinition } from "../core/types"
import { findingTarget, getFunctionTargets, openPathsTo, walkFunction } from "./helpers"

const NAMES = ["selfdestruct", "suicide"]

export const selfdestructUsageRule: RuleDefinition = {
	id: "selfdestruct-usage",
	title: "selfdestruct usage",
	summary: "Flags selfdestruct, which sends away the contract's whole ether balance.",
	severity: "critical",
	confidence: "high",
	category: "destructive-operation",
	remediation:
		"Remove selfdestruct patterns unless the shutdown flow is intentionally designed and reviewed.",
	docs: {
		flags: [
			"Every call to `selfdestruct` or `suicide`, also in inline assembly.",
			"Critical when anyone can reach it. Medium when an access check guards every path to it.",
		],
		ignores: [
			"Code that does not call `selfdestruct`.",
			"It does not check who receives the ether. Since EIP-6780, `selfdestruct` deletes the code only in the transaction that created the contract; the finding still applies because the ether leaves.",
		],
	},
	run(context) {
		const findings: Finding[] = []

		for (const target of getFunctionTargets(context)) {
			walkFunction(target, ({ node }) => {
				if (isSelfdestruct(node)) {
					const isOpen = openPathsTo(target).some((path) => path.selfdestruct)

					findings.push(
						createFinding(target.file, selfdestructUsageRule, node, {
							...findingTarget(target),
							severity: isOpen ? "critical" : "medium",
							message: `Function ${target.label} uses selfdestruct, which sends the whole ether balance away. Since EIP-6780 it deletes the code only in the transaction that created the contract.`,
						}),
					)
				}
			})
		}

		return findings
	},
}

function isSelfdestruct(node: ASTNode): boolean {
	if (node.type === "AssemblyCall") {
		return NAMES.includes(node.functionName)
	}

	return (
		node.type === "FunctionCall" &&
		node.expression.type === "Identifier" &&
		NAMES.includes(node.expression.name)
	)
}
