import { version } from "../../package.json"

export const TOOL_NAME = "smart-contract-risk-analyzer"
/** The build copies the version from package.json, so `--version` and reports match it. */
export const TOOL_VERSION: string = version
export const REPORT_SCHEMA_VERSION = 1 as const

export const SEVERITY_LEVELS = ["low", "medium", "high", "critical"] as const

export const DEFAULT_MIN_SEVERITY = "low"
export const DEFAULT_FAIL_ON = "critical"

export const TOOL_URL = "https://github.com/0xmrpinheiro/smart-contract-risk-analyzer-cli"
