// Small helpers on top of the parser that scra itself uses.
import { parse, visit } from "@solidity-parser/parser"

export function parseSource(text) {
	return parse(text, { loc: true, range: true, tolerant: true })
}

/** The name scra gives a function: constructors (also old-style ones), fallback and receive. */
export function functionName(node, contractName) {
	if (node.isConstructor || (contractName && node.name === contractName)) {
		return "constructor"
	}
	if (node.isReceiveEther) {
		return "receive"
	}
	return node.name || "fallback"
}

/** Every function and modifier with its contract and line span. */
export function listFunctions(ast) {
	const found = []
	for (const child of ast.children ?? []) {
		if (child.type === "ContractDefinition") {
			for (const part of child.subNodes ?? []) {
				if (part.type === "FunctionDefinition" || part.type === "ModifierDefinition") {
					found.push({
						contract: child.name,
						contractKind: child.kind,
						function:
							part.type === "ModifierDefinition" ? part.name : functionName(part, child.name),
						node: part,
						start: part.loc.start.line,
						end: part.loc.end.line,
					})
				}
			}
		} else if (child.type === "FunctionDefinition") {
			found.push({
				contract: "",
				contractKind: "free",
				function: child.name,
				node: child,
				start: child.loc.start.line,
				end: child.loc.end.line,
			})
		}
	}
	return found
}

/** The function or modifier around a line, if any. */
export function functionAt(functions, line) {
	return functions.find((item) => item.start <= line && line <= item.end)
}

export function containsLoop(node) {
	let loop = false
	visit(node, {
		ForStatement: () => {
			loop = true
		},
		WhileStatement: () => {
			loop = true
		},
		DoWhileStatement: () => {
			loop = true
		},
	})
	return loop
}

export { visit }
