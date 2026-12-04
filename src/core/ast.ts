import type { ASTNode } from "@solidity-parser/parser/dist/src/ast-types"

export type {
	ASTNode,
	BaseASTNode,
	BinaryOperation,
	ContractDefinition,
	FunctionCall,
	FunctionDefinition,
	IfStatement,
	ImportDirective,
	ModifierDefinition,
	SourceUnit,
	VariableDeclaration,
} from "@solidity-parser/parser/dist/src/ast-types"

export interface AstVisitorContext {
	node: ASTNode
	parent: ASTNode | null
	/** Outermost first. The last entry is the parent. */
	ancestors: readonly ASTNode[]
}

/** Positions, and identifiers that repeat a name already stored as a string. */
const SKIPPED_KEYS = new Set([
	"loc",
	"range",
	"comments",
	"identifier",
	"identifiers",
	"pathLiteral",
	"unitAliasIdentifier",
	"symbolAliasesIdentifiers",
])

export function isAstNode(value: unknown): value is ASTNode {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { type?: unknown }).type === "string"
	)
}

export function walkAst(
	value: unknown,
	visitor: (context: AstVisitorContext) => void,
	ancestors: readonly ASTNode[] = [],
): void {
	if (Array.isArray(value)) {
		for (const item of value) {
			walkAst(item, visitor, ancestors)
		}
		return
	}

	if (!isAstNode(value)) {
		return
	}

	visitor({ node: value, parent: ancestors.at(-1) ?? null, ancestors })
	const childAncestors = [...ancestors, value]

	for (const [key, child] of Object.entries(value)) {
		if (child && typeof child === "object" && !SKIPPED_KEYS.has(key)) {
			walkAst(child, visitor, childAncestors)
		}
	}
}

/** Drops brackets that only group one expression: `(x)` becomes `x`. */
export function unwrapParens(node: ASTNode): ASTNode {
	if (node.type === "TupleExpression" && !node.isArray && node.components.length === 1) {
		const [only] = node.components
		return only ? unwrapParens(only as ASTNode) : node
	}

	return node
}
