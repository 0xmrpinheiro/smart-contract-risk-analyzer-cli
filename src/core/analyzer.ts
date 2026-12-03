import { promises as fs } from "node:fs"
import path from "node:path"

import { parse } from "@solidity-parser/parser"

import {
	type ASTNode,
	type FunctionDefinition,
	type ModifierDefinition,
	type SourceUnit,
	type VariableDeclaration,
	walkAst,
} from "./ast"
import { REPORT_SCHEMA_VERSION, TOOL_NAME, TOOL_VERSION } from "./constants"
import { buildContractModels } from "./contract-model"
import { AnalysisFailure } from "./errors"
import { matchesGlob } from "./glob"
import { isDependency, prepareProject, resolveImportSpecifier } from "./project"
import {
	severityMeetsThreshold,
	sortFindings,
	summarizeFindings,
	summarizeTriggeredRules,
} from "./severity"
import { isSuppressed } from "./suppressions"
import type {
	AnalysisContext,
	AnalysisResult,
	AnalysisWarning,
	AnalyzeExecution,
	AnalyzeOptions,
	Confidence,
	ContractMetadata,
	Finding,
	FunctionMetadata,
	ParsedSource,
	PreparedProject,
	RuleDefinition,
	Severity,
} from "./types"
import { dedupeFindings, displayPath, relativePath } from "./utils"

export async function analyzeTarget(
	options: AnalyzeOptions,
	rules: RuleDefinition[],
): Promise<AnalyzeExecution> {
	const cwd = options.cwd ?? process.cwd()
	const project = await prepareProject(options.targetPath, options.projectType)
	const { parsedFiles, warnings } = await parseProjectGraph(project, options)
	const context: AnalysisContext = {
		project,
		parsedFiles,
		models: buildContractModels(parsedFiles),
	}

	const byPath = new Map(parsedFiles.map((file) => [file.filePath, file]))
	const allFindings = rules
		.filter((rule) => !options.rules?.get(rule.id)?.off)
		.flatMap((rule) => rule.run(context))
		.map((finding) => {
			const severity = options.rules?.get(finding.ruleId)?.severity
			return severity ? { ...finding, severity } : finding
		})
	const uniqueFindings = dedupeFindings(sortFindings(allFindings))
	const rawFindings = uniqueFindings
		.filter((finding) => !isSuppressed(finding, byPath.get(finding.location.filePath)))
		.map((finding) => ({
			...finding,
			location: { ...finding.location, filePath: displayPath(cwd, finding.location.filePath) },
		}))
	const filteredFindings = rawFindings.filter((finding) =>
		severityMeetsThreshold(finding.severity, options.minSeverity),
	)
	const result: AnalysisResult = {
		schemaVersion: REPORT_SCHEMA_VERSION,
		tool: TOOL_NAME,
		version: TOOL_VERSION,
		target: displayPath(cwd, project.targetPath),
		projectType: project.projectType,
		projectRoot: displayPath(cwd, project.projectRoot),
		analyzedFiles: parsedFiles.map((file) => file.relativePath),
		entryFiles: project.entryFiles.map((filePath) => relativePath(project.projectRoot, filePath)),
		complete: warnings.length === 0,
		warnings,
		suppressed: uniqueFindings.length - rawFindings.length,
		summary: summarizeFindings(rawFindings),
		findings: filteredFindings,
		rulesTriggered: summarizeTriggeredRules(filteredFindings),
	}

	// Low-confidence findings are hints. They are shown but never fail a build.
	const hasFailingFindings = rawFindings.some(
		(finding) =>
			finding.confidence !== "low" && severityMeetsThreshold(finding.severity, options.failOn),
	)

	return {
		result,
		rawFindings,
		hasFailingFindings,
	}
}

async function parseProjectGraph(
	project: PreparedProject,
	options: AnalyzeOptions,
): Promise<{ parsedFiles: ParsedSource[]; warnings: AnalysisWarning[] }> {
	const parsedFiles = new Map<string, ParsedSource>()
	const warnings: AnalysisWarning[] = []
	const seen = new Set<string>()
	const entries = new Set(project.entryFiles.map((filePath) => path.normalize(filePath)))
	const queue = [...entries]

	for (const filePath of queue) {
		if (seen.has(filePath)) {
			continue
		}
		seen.add(filePath)

		const parsed = await parseFile(filePath, project, entries, options, warnings)
		if (parsed) {
			parsedFiles.set(filePath, parsed)
			queue.push(...parsed.imports.map((item) => item.resolvedPath))
		}
	}

	if (![...entries].some((filePath) => parsedFiles.has(filePath))) {
		const [first] = warnings
		throw new AnalysisFailure("parse", `${first?.detail} (${first?.file})`)
	}

	return {
		parsedFiles: [...parsedFiles.values()].sort((left, right) =>
			left.relativePath.localeCompare(right.relativePath),
		),
		warnings,
	}
}

async function parseFile(
	filePath: string,
	project: PreparedProject,
	entries: Set<string>,
	options: AnalyzeOptions,
	warnings: AnalysisWarning[],
): Promise<ParsedSource | undefined> {
	const relative = relativePath(project.projectRoot, filePath)
	const content = await fs.readFile(filePath, "utf8")
	let ast: SourceUnit

	try {
		ast = parse(content, { loc: true, range: true }) as SourceUnit
	} catch (error) {
		const reason = error instanceof Error ? error.message : "unknown error"
		warnings.push({ kind: "parse-error", file: relative, detail: `Unable to parse: ${reason}` })
		return undefined
	}

	const { imports, importAliases } = await extractImports(ast, filePath, project, warnings)
	const isExcluded = (options.exclude ?? []).some((pattern) => matchesGlob(pattern, relative))
	const isOwnCode = entries.has(filePath) || !isDependency(project, filePath)

	return {
		filePath,
		relativePath: relative,
		content,
		ast,
		imports,
		importAliases,
		contracts: extractContracts(ast),
		freeFunctions: (ast.children as ASTNode[]).flatMap((node) =>
			node.type === "FunctionDefinition" ? [describeFunction(node, "free")] : [],
		),
		isReported: !isExcluded && (isOwnCode || Boolean(options.includeDependencies)),
	}
}

async function extractImports(
	ast: SourceUnit,
	importerPath: string,
	project: PreparedProject,
	warnings: AnalysisWarning[],
): Promise<Pick<ParsedSource, "imports" | "importAliases">> {
	const imports: ParsedSource["imports"] = []
	const importAliases = new Map<string, string>()

	for (const node of ast.children as ASTNode[]) {
		if (node.type !== "ImportDirective") {
			continue
		}

		for (const [original, alias] of node.symbolAliases ?? []) {
			if (alias) {
				importAliases.set(alias, original)
			}
		}

		const resolvedPath = await resolveImportSpecifier(node.path, importerPath, project)
		if (resolvedPath) {
			imports.push({ specifier: node.path, resolvedPath: path.normalize(resolvedPath) })
		} else {
			warnings.push({
				kind: "unresolved-import",
				file: relativePath(project.projectRoot, importerPath),
				detail: `Unable to resolve import "${node.path}"`,
			})
		}
	}

	return { imports, importAliases }
}

export function extractContracts(ast: SourceUnit): ContractMetadata[] {
	const contracts: ContractMetadata[] = []

	for (const node of ast.children as ASTNode[]) {
		if (node.type !== "ContractDefinition") {
			continue
		}

		const contract: ContractMetadata = {
			name: node.name,
			kind: node.kind,
			bases: node.baseContracts.map((base) => base.baseName.namePath),
			stateVariables: [],
			functions: [],
			node,
		}

		for (const subNode of node.subNodes as ASTNode[]) {
			if (subNode.type === "StateVariableDeclaration") {
				for (const variable of subNode.variables) {
					if (variable.name) {
						contract.stateVariables.push({
							name: variable.name,
							isConstant: Boolean(variable.isDeclaredConst),
							isImmutable: Boolean(variable.isImmutable),
							typeName: (variable.typeName ?? undefined) as ASTNode | undefined,
						})
					}
				}
			}

			if (subNode.type === "FunctionDefinition") {
				contract.functions.push(describeFunction(subNode, "function", node.name))
			}

			if (subNode.type === "ModifierDefinition") {
				contract.functions.push(describeModifier(subNode))
			}
		}

		contracts.push(contract)
	}

	return contracts
}

function describeFunction(
	node: FunctionDefinition,
	kind: "function" | "free",
	contractName?: string,
): FunctionMetadata {
	// Before Solidity 0.5 a constructor was a function named like its contract.
	const isConstructor = node.isConstructor || Boolean(contractName && node.name === contractName)
	const fallbackName = node.isReceiveEther ? "receive" : "fallback"

	return {
		kind,
		name: isConstructor ? "constructor" : node.name || fallbackName,
		visibility: node.visibility === "default" && kind === "function" ? "public" : node.visibility,
		stateMutability: node.stateMutability ?? undefined,
		isConstructor,
		isFallback: node.isReceiveEther || node.isFallback || !node.name,
		modifiers: node.modifiers.map((modifier) => ({
			name: modifier.name,
			args: (modifier.arguments ?? []) as ASTNode[],
		})),
		parameters: node.parameters.map(describeParameter),
		returns: (node.returnParameters ?? []).flatMap((item) => item.name ?? []),
		locals: collectLocals(node.body),
		node,
	}
}

function describeModifier(node: ModifierDefinition): FunctionMetadata {
	return {
		kind: "modifier",
		name: node.name,
		visibility: "internal",
		isConstructor: false,
		isFallback: false,
		modifiers: [],
		parameters: (node.parameters ?? []).map(describeParameter),
		returns: [],
		locals: collectLocals(node.body),
		node,
	}
}

function describeParameter(parameter: VariableDeclaration): FunctionMetadata["parameters"][number] {
	const { typeName } = parameter
	const type = typeName?.type === "ArrayTypeName" ? typeName.baseTypeName : typeName

	return {
		name: parameter.name ?? "",
		isAddress: type?.type === "ElementaryTypeName" && type.name.startsWith("address"),
		isStorage: parameter.storageLocation === "storage",
	}
}

function collectLocals(body: ASTNode | null): Set<string> {
	const locals = new Set<string>()

	walkAst(body, ({ node }) => {
		if (node.type === "VariableDeclaration" && node.name) {
			locals.add(node.name)
		}
	})

	return locals
}

type Span = Pick<ASTNode, "range">

export function createFinding(
	file: ParsedSource,
	rule: RuleDefinition,
	node: ASTNode,
	overrides: {
		message: string
		contractName?: string
		functionName?: string
		severity?: Severity
		confidence?: Confidence
		/** Part of the source to point at. Defaults to the whole node. */
		span?: Span
	},
): Finding {
	return {
		ruleId: rule.id,
		title: rule.title,
		severity: overrides.severity ?? rule.severity,
		confidence: overrides.confidence ?? rule.confidence,
		category: rule.category,
		message: overrides.message,
		remediation: rule.remediation,
		location: {
			filePath: file.filePath,
			relativePath: file.relativePath,
			...resolveSpan(file.content, overrides.span ?? node),
		},
		contractName: overrides.contractName,
		functionName: overrides.functionName,
	}
}

/** 1-based start, and 1-based end just after the last character. */
function resolveSpan(
	content: string,
	node: Span,
): { line: number; column: number; endLine: number; endColumn: number } {
	const start = node.range?.[0] ?? 0
	const end = (node.range?.[1] ?? start) + 1
	const [line, column] = positionAt(content, start)
	const [endLine, endColumn] = positionAt(content, end)

	return { line, column, endLine, endColumn }
}

function positionAt(content: string, offset: number): [number, number] {
	const before = content.slice(0, offset)
	const line = before.split("\n").length

	return [line, offset - (before.lastIndexOf("\n") + 1) + 1]
}

/** The part before the body, such as `function f(uint a) external` or a loop header. */
export function signatureSpan(content: string, node: ASTNode): Span {
	const body = "body" in node ? (node.body as ASTNode | null) : null

	if (!node.range || !body?.range || body.range[0] <= node.range[0]) {
		return node
	}

	const text = content.slice(node.range[0], body.range[0]).trimEnd()
	return { range: [node.range[0], node.range[0] + text.length - 1] }
}
