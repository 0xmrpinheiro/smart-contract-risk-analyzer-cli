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
	/** The config file that was used, if any. */
	config?: string
	/** False when some code could not be read, or a rule failed. */
	complete: boolean
	warnings: AnalysisWarning[]
	/** Findings hidden by comments. */
	suppressed: number
	/** Analyzed files whose findings are hidden by `exclude`. */
	excludedFiles: number
	/** Rules that were switched off. */
	disabledRules: string[]
	summary: SummaryCounts
	findings: Finding[]
	rulesTriggered: TriggeredRuleSummary[]
}

export interface AnalysisWarning {
	kind:
		| "unresolved-import"
		| "parse-error"
		| "read-error"
		| "rule-error"
		| "nested-project"
		| "unknown-rule"
	file: string
	/** Set for `rule-error`. */
	ruleId?: string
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
	/** Patterns for paths relative to the project root. */
	exclude?: string[]
	/** Patterns for paths relative to another folder. */
	excludeFrom?: { folder: string; patterns: string[] }
	includeDependencies?: boolean
	rules?: Map<string, RuleOverride>
	/** Shown in the reports. */
	configPath?: string
}

export interface RuleDefinition {
	id: string
	title: string
	summary: string
	severity: Severity
	confidence: Confidence
	category: string
	remediation: string
	/**
	 * Text for docs/rules, written by `pnpm docs:rules`. The examples for it are in
	 * test/fixtures/rule-examples/<id>, and the tests check them.
	 */
	docs?: RuleDocs
	run: (context: AnalysisContext) => Finding[]
}

export interface RuleDocs {
	/** What the rule reports, and how it picks the severity. */
	flags: string[]
	/** What it leaves alone on purpose, and what it is known to miss. */
	ignores: string[]
}

export interface ResolvedImport {
	specifier: string
	resolvedPath: string
	/** Original name and local name, for `import { A as B }`. */
	symbols?: Array<[original: string, local: string]>
	/** `M` in `import "./a.sol" as M`. */
	unitAlias?: string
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
	/** The value of a constant. */
	value?: ASTNode
}

export interface ContractMetadata {
	name: string
	kind: string
	bases: string[]
	/** Libraries named in `using L for T`. */
	usedLibraries: string[]
	stateVariables: StateVariableInfo[]
	functions: FunctionMetadata[]
	node: ContractDefinition
}

/** A `// scra-disable-line` or `// scra-disable-next-line` comment. */
export interface DisableComment {
	/** The line it covers. */
	line: number
	/** The line it is on. */
	ownLine: number
	/** Empty means every rule. */
	ruleIds: string[]
}

export interface ParsedSource {
	filePath: string
	relativePath: string
	content: string
	/** The offset where each line of `content` starts. */
	lineStarts: number[]
	ast: SourceUnit
	imports: ResolvedImport[]
	contracts: ContractMetadata[]
	freeFunctions: FunctionMetadata[]
	/** Libraries named in `using L for T` outside a contract. */
	usedLibraries: string[]
	disableComments: DisableComment[]
	/** Matches an `exclude` pattern. */
	isExcluded: boolean
	/** False for dependencies and excluded files: they are read but not reported. */
	isReported: boolean
}

export interface Remapping {
	/** Start of the paths, relative to the folder that has the mapping, that it applies to. */
	context?: string
	prefix: string
	target: string
}

/** A folder with its own import settings: the project, a library, or a nested project. */
export interface ImportScope {
	root: string
	remappings: Remapping[]
	/** Absolute paths. */
	libraryDirs: string[]
	/** Folders with tests, scripts and build output, relative to `root`. */
	skippedDirs?: string[]
}

export interface PreparedProject {
	projectRoot: string
	/** `projectRoot` without links. */
	realRoot: string
	targetPath: string
	projectType: ResolvedProjectType
	entryFiles: string[]
	remappings: Remapping[]
	/** Absolute paths of the Foundry `libs` folders. */
	libraryDirs: string[]
	/** Project-relative folders that hold other people's code. */
	dependencyDirs: string[]
	/** The folder with `.git`. Without one, the highest folder that a search looks in. */
	repositoryRoot: string
	hasRepository: boolean
	/** Folders directly under the root that are not searched. */
	skippedDirs: string[]
	/** Problems found while preparing the project and resolving its imports. */
	warnings: AnalysisWarning[]
	/** Import settings by folder. Undefined means that the folder has none. */
	scopes: Map<string, ImportScope | undefined>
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
