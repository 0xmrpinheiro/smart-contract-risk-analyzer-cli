import type { AnalysisResult } from "../core/types"
import { escapeJsonControls } from "../core/utils"

export function renderJsonReport(result: AnalysisResult): string {
	return `${escapeJsonControls(JSON.stringify(result, null, 2))}\n`
}
