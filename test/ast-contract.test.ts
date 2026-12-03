import { parse } from "@solidity-parser/parser"
import { describe, expect, test } from "vitest"

import { type ASTNode, walkAst } from "../src/core/ast"
import { getLowLevelCall, getWriteTargets } from "../src/core/effects"

// The rules depend on these shapes. The parser's types changed names before without a failing test.

function nodesOf(body: string): ASTNode[] {
	const nodes: ASTNode[] = []
	walkAst(
		parse(`contract T { function f(address a) external { ${body} } }`) as ASTNode,
		(visit) => {
			nodes.push(visit.node)
		},
	)
	return nodes
}

describe("parser contract", () => {
	test.each(["x = 1;", "x += 1;", "x -= 1;", "x |= 1;", "x <<= 1;", "x++;", "--x;", "delete x;"])(
		"%s is a write",
		(statement) => {
			expect(nodesOf(statement).flatMap(getWriteTargets)).toHaveLength(1)
		},
	)

	test.each(["x == 1;", "x < 1;", "x + 1;", "!x;", "x;", "-x;"])(
		"%s is not a write",
		(statement) => {
			expect(nodesOf(statement).flatMap(getWriteTargets)).toEqual([])
		},
	)

	test("loops keep their end in conditionExpression and condition", () => {
		expect(
			nodesOf("for (uint i; i < 3; i++) {}").find((n) => n.type === "ForStatement"),
		).toMatchObject({ conditionExpression: { type: "BinaryOperation", operator: "<" } })
		expect(nodesOf("while (a != a) {}").find((n) => n.type === "WhileStatement")).toMatchObject({
			condition: { type: "BinaryOperation", operator: "!=" },
		})
	})

	test("function parameters are an array", () => {
		const fn = nodesOf("").find((node) => node.type === "FunctionDefinition")
		expect(fn).toMatchObject({ parameters: [{ name: "a", typeName: { name: "address" } }] })
	})

	test.each([
		['a.call("");', "call"],
		['a.call{value: 1}("");', "call"],
		['a.call.value(1)("");', "call"],
		['a.call.value(1).gas(2)("");', "call"],
		['a.delegatecall("");', "delegatecall"],
		['a.staticcall("");', "staticcall"],
		["payable(a).send(1);", "send"],
	])("%s is one low-level call", (statement, kind) => {
		const calls = nodesOf(statement).flatMap((node) => getLowLevelCall(node) ?? [])
		expect(calls.map((call) => call.kind)).toEqual([kind])
	})

	test("the last ancestor is the parent", () => {
		walkAst(parse("contract T { function f() external { x = 1; } }") as ASTNode, (visit) => {
			if (visit.node.type === "BinaryOperation") {
				expect(visit.ancestors.at(-1)?.type).toBe("ExpressionStatement")
				expect(visit.ancestors.at(0)?.type).toBe("SourceUnit")
			}
		})
	})
})
