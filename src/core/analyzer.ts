import { promises as fs } from "node:fs"
import path from "node:path"

import { ParserError, parse } from "@solidity-parser/parser"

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
import { AnalysisFailure, debugError, describeError, errorCode } from "./errors"
import { matchesGlob } from "./glob"
import { isDependency, prepareProject, realPath, resolveImportSpecifier } from "./project"
import {
	severityMeetsThreshold,
	sortFindings,
	summarizeFindings,
	summarizeTriggeredRules,
} from "./severity"
import { createSuppressionCheck, readDisableComments } from "./suppressions"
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
import {
	compareText,
	dedupeFindings,
	displayPath,
	findLineStarts,
	isNotice,
	isSolidityFile,
	positionAt,
	relativePath,
	toPosixPath,
} from "./utils"

export async function analyzeTarget(
	options: AnalyzeOptions,
	rules: RuleDefinition[],
): Promise<AnalyzeExecution> {
	const cwd = options.cwd ?? process.cwd()
	const project = await prepareProject(options.targetPath, options.projectType, cwd)
	const { warnings } = project
	const parsedFiles = await parseProjectGraph(project, options)
	const context: AnalysisContext = {
		project,
		parsedFiles,
		models: buildContractModels(parsedFiles),
	}

	noteUnknownRules(
		parsedFiles,
		rules.map((rule) => rule.id),
		warnings,
	)
	const isSuppressed = createSuppressionCheck(parsedFiles)
	const allFindings = rules
		.filter((rule) => !options.rules?.get(rule.id)?.off)
		.flatMap((rule) => runRule(rule, context))
		.map((finding) => {
			const severity = options.rules?.get(finding.ruleId)?.severity
			return severity ? { ...finding, severity } : finding
		})
	const uniqueFindings = dedupeFindings(sortFindings(allFindings))
	const rawFindings = uniqueFindings
		.filter((finding) => !isSuppressed(finding))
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
		config: options.configPath && displayPath(cwd, options.configPath),
		complete: warnings.every(isNotice),
		warnings,
		suppressed: uniqueFindings.length - rawFindings.length,
		excludedFiles: parsedFiles.filter((file) => file.isExcluded).length,
		disabledRules: rules.map(({ id }) => id).filter((id) => options.rules?.get(id)?.off),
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

/** A rule that fails must not hide what the other rules found. */
function runRule(rule: RuleDefinition, context: AnalysisContext): Finding[] {
	try {
		return rule.run(context)
	} catch (error) {
		debugError(error)
		context.project.warnings.push({
			kind: "rule-error",
			file: ".",
			ruleId: rule.id,
			detail: `This rule failed, so its findings are missing: ${describeError(error)}`,
		})
		return []
	}
}

/** A typing mistake in a comment would otherwise look like a finding that cannot be hidden. */
function noteUnknownRules(
	files: ParsedSource[],
	ruleIds: string[],
	warnings: AnalysisWarning[],
): void {
	const known = new Set(ruleIds)

	for (const { relativePath: file, disableComments, isReported } of files) {
		for (const comment of isReported ? disableComments : []) {
			const unknown = comment.ruleIds.filter((id) => !known.has(id))
			if (unknown.length > 0) {
				warnings.push({
					kind: "unknown-rule",
					file,
					detail: `The disable comment in line ${comment.ownLine} names unknown rules: ${unknown.join(", ")}. A reason needs "--" in front of it.`,
				})
			}
		}
	}
}

async function parseProjectGraph(
	project: PreparedProject,
	options: AnalyzeOptions,
): Promise<ParsedSource[]> {
	const parsedFiles = new Map<string, ParsedSource>()
	const seen = new Set<string>()
	const entries = new Set(project.entryFiles.map((filePath) => path.normalize(filePath)))
	/** Links can give one file several paths. The first path seen is used for all of them. */
	const pathByRealPath = new Map<string, string>()
	const canonicalPath = async (filePath: string): Promise<string> => {
		const real = await realPath(filePath)
		const known = pathByRealPath.get(real) ?? filePath
		pathByRealPath.set(real, known)
		return known
	}

	for (const filePath of entries) {
		await canonicalPath(filePath)
	}

	const queue = [...entries]

	for (const filePath of queue) {
		if (seen.has(filePath)) {
			continue
		}
		seen.add(filePath)

		const parsed = await parseFile(filePath, project, entries, options)
		if (parsed) {
			for (const item of parsed.imports) {
				item.resolvedPath = await canonicalPath(item.resolvedPath)
			}
			parsedFiles.set(filePath, parsed)
			queue.push(...parsed.imports.map((item) => item.resolvedPath))
		}
	}

	if (![...entries].some((filePath) => parsedFiles.has(filePath))) {
		const names = [...entries].map((filePath) => displayPath(project.projectRoot, filePath))
		const first = project.warnings.find(({ file }) => names.includes(file))
		throw new AnalysisFailure("parse", `${first?.detail} (${first?.file})`)
	}

	return [...parsedFiles.values()].sort((left, right) =>
		compareText(left.relativePath, right.relativePath),
	)
}

async function parseFile(
	filePath: string,
	project: PreparedProject,
	entries: Set<string>,
	options: AnalyzeOptions,
): Promise<ParsedSource | undefined> {
	const relative = displayPath(project.projectRoot, filePath)
	let bytes: Buffer

	try {
		bytes = await fs.readFile(filePath)
	} catch (error) {
		debugError(error)
		const detail = `Unable to read: ${errorCode(error)}`
		project.warnings.push({ kind: "read-error", file: relative, detail })
		return undefined
	}

	const content = bytes.toString("utf8").replace(/^\uFEFF/u, "")
	let syntax: Pick<
		ParsedSource,
		"ast" | "contracts" | "freeFunctions" | "usedLibraries" | "disableComments"
	>
	const lineStarts = findLineStarts(content)

	try {
		syntax = parseSyntax(content, lineStarts)
	} catch (error) {
		debugError(error)
		const detail = `Unable to parse: ${explainParseError(error, bytes)}`
		project.warnings.push({ kind: "parse-error", file: relative, detail })
		return undefined
	}

	const imports = await extractImports(syntax.ast, filePath, project)
	const isOwnCode = entries.has(filePath) || !(await isDependency(project, filePath))
	const canBeReported = isOwnCode || Boolean(options.includeDependencies)
	const isExcluded = canBeReported && matchesExclude(options, filePath, relative)

	return {
		filePath,
		relativePath: relative,
		content,
		lineStarts,
		...syntax,
		imports,
		isExcluded,
		isReported: canBeReported && !isExcluded,
	}
}

function matchesExclude(options: AnalyzeOptions, filePath: string, relative: string): boolean {
	const { folder, patterns } = options.excludeFrom ?? { folder: "", patterns: [] }
	const inFolder = toPosixPath(path.relative(folder, filePath))

	return (
		(options.exclude ?? []).some((pattern) => matchesGlob(pattern, relative)) ||
		patterns.some((pattern) => matchesGlob(pattern, inFolder))
	)
}

function parseSyntax(
	content: string,
	lineStarts: number[],
): Pick<ParsedSource, "ast" | "contracts" | "freeFunctions" | "usedLibraries" | "disableComments"> {
	const { tokens, ...ast } = parse(content, { loc: true, range: true, tokens: true })

	return {
		ast: ast as SourceUnit,
		contracts: extractContracts(ast as SourceUnit),
		freeFunctions: (ast.children as ASTNode[]).flatMap((node) =>
			node.type === "FunctionDefinition" ? [describeFunction(node, "free")] : [],
		),
		usedLibraries: findUsedLibraries(ast.children as ASTNode[]),
		disableComments: readDisableComments(tokens ?? [], lineStarts),
	}
}

/** The parser's own message is not useful for a wrong encoding, or when the parser itself fails. */
function explainParseError(error: unknown, bytes: Buffer): string {
	const text = bytes.toString("utf8")

	if (text.includes("\0")) {
		return "the file is not UTF-8 text. It may be UTF-16 or binary."
	}

	if (text.includes("\uFFFD")) {
		return "the file is not valid UTF-8."
	}

	if (error instanceof ParserError || error instanceof RangeError) {
		return describeError(error)
	}

	return "the Solidity syntax is not valid."
}

async function extractImports(
	ast: SourceUnit,
	importerPath: string,
	project: PreparedProject,
): Promise<ParsedSource["imports"]> {
	const imports: ParsedSource["imports"] = []

	for (const node of ast.children as ASTNode[]) {
		if (node.type !== "ImportDirective") {
			continue
		}

		const resolvedPath = await resolveImportSpecifier(node.path, importerPath, project)
		if (resolvedPath) {
			imports.push({
				specifier: node.path,
				resolvedPath: path.normalize(resolvedPath),
				symbols: node.symbolAliases?.map(([original, alias]) => [original, alias ?? original]),
				unitAlias: node.unitAlias ?? undefined,
			})
		} else {
			project.warnings.push({
				kind: "unresolved-import",
				file: displayPath(project.projectRoot, importerPath),
				detail: `Unable to resolve import "${node.path}"${isSolidityFile(node.path) ? "" : " to a .sol file"}`,
			})
		}
	}

	return imports
}

function findUsedLibraries(nodes: ASTNode[]): string[] {
	return nodes.flatMap((node) =>
		node.type === "UsingForDeclaration" && node.libraryName ? [node.libraryName] : [],
	)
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
			usedLibraries: findUsedLibraries(node.subNodes as ASTNode[]),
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
							value: variable.isDeclaredConst
								? ((subNode.initialValue ?? undefined) as ASTNode | undefined)
								: undefined,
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
			...resolveSpan(file.lineStarts, overrides.span ?? node),
		},
		contractName: overrides.contractName,
		functionName: overrides.functionName,
	}
}

/** 1-based start, and 1-based end just after the last character. */
function resolveSpan(
	lineStarts: number[],
	node: Span,
): { line: number; column: number; endLine: number; endColumn: number } {
	const start = node.range?.[0] ?? 0
	const end = (node.range?.[1] ?? start) + 1
	const [line, column] = positionAt(lineStarts, start)
	const [endLine, endColumn] = positionAt(lineStarts, end)

	return { line, column, endLine, endColumn }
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
