import type {
	ASTNode,
	ContractDefinition,
	FunctionDefinition,
	ModifierDefinition,
	SourceUnit,
} from "./ast"
import type { ContractModels } from "./contract-model"

export type Severity = "low" | "medium" | "high" | "critical"
export type Confidence = "low" | "medium" | "high"
export type ProjectType = "auto" | "foundry" | "hardhat" | "plain"
export type ResolvedProjectType = Exclude<ProjectType, "auto">

export interface SourceLocation {
	filePath: string
	relativePath: string
	line: number
	column: number
	endLine: number
	endColumn: number
}

export interface Finding {
	ruleId: string
	title: string
	severity: Severity
	confidence: Confidence
	category: string
	message: string
	remediation: string
	location: SourceLocation
	contractName?: string
	functionName?: string
}

export interface SummaryCounts {
	total: number
	critical: number
	high: number
	medium: number
	low: number
}

export interface TriggeredRuleSummary {
	ruleId: string
	title: string
	severity: Severity
	category: string
	count: number
}

export interface AnalysisResult {
	schemaVersion: 1
	tool: string
	version: string
	target: string
	projectType: ResolvedProjectType
	projectRoot: string
	analyzedFiles: string[]
	entryFiles: string[]
	/** False when an import or file could not be read. */
	complete: boolean
	warnings: AnalysisWarning[]
	suppressed: number
	summary: SummaryCounts
	findings: Finding[]
	rulesTriggered: TriggeredRuleSummary[]
}

export interface AnalysisWarning {
	kind: "unresolved-import" | "parse-error"
	file: string
	detail: string
}

export interface RuleOverride {
	severity?: Severity
	off?: boolean
}

export interface AnalyzeOptions {
	targetPath: string
	projectType: ProjectType
	minSeverity: Severity
	failOn: Severity
	cwd?: string
	exclude?: string[]
	includeDependencies?: boolean
	rules?: Map<string, RuleOverride>
}

export interface RuleDefinition {
	id: string
	title: string
	summary: string
	severity: Severity
	confidence: Confidence
	category: string
	remediation: string
	run: (context: AnalysisContext) => Finding[]
}

export interface ResolvedImport {
	specifier: string
	resolvedPath: string
}

export interface ParameterInfo {
	name: string
	isAddress: boolean
	isStorage: boolean
}

export interface ModifierUse {
	name: string
	args: ASTNode[]
}

export interface FunctionMetadata {
	kind: "function" | "modifier" | "free"
	name: string
	visibility: string
	stateMutability?: string
	isConstructor: boolean
	isFallback: boolean
	modifiers: ModifierUse[]
	parameters: ParameterInfo[]
	returns: string[]
	/** Names declared inside the body. */
	locals: Set<string>
	node: FunctionDefinition | ModifierDefinition
}

export interface StateVariableInfo {
	name: string
	isConstant: boolean
	isImmutable: boolean
	typeName?: ASTNode
}

export interface ContractMetadata {
	name: string
	kind: string
	bases: string[]
	stateVariables: StateVariableInfo[]
	functions: FunctionMetadata[]
	node: ContractDefinition
}

export interface ParsedSource {
	filePath: string
	relativePath: string
	content: string
	ast: SourceUnit
	imports: ResolvedImport[]
	/** Local name to original name, for `import { A as B }`. */
	importAliases: Map<string, string>
	contracts: ContractMetadata[]
	freeFunctions: FunctionMetadata[]
	/** False for dependencies and excluded files: they are read but not reported. */
	isReported: boolean
}

export interface Remapping {
	prefix: string
	target: string
}

export interface PreparedProject {
	projectRoot: string
	targetPath: string
	projectType: ResolvedProjectType
	entryFiles: string[]
	remappings: Remapping[]
	/** Project-relative folders that hold other people's code. */
	dependencyDirs: string[]
	/** Where a search for node_modules stops. */
	repositoryRoot: string
}

export interface AnalysisContext {
	project: PreparedProject
	parsedFiles: ParsedSource[]
	models: ContractModels
}

export interface AnalyzeExecution {
	result: AnalysisResult
	rawFindings: Finding[]
	hasFailingFindings: boolean
}
