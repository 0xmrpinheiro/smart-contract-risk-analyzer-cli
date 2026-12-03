export class AnalysisFailure extends Error {
	readonly exitCode: number
	readonly reason: "usage" | "parse" | "config" | "io"

	constructor(reason: "usage" | "parse" | "config" | "io", message: string) {
		super(message)
		this.name = "AnalysisFailure"
		this.reason = reason
		this.exitCode = 2
	}
}
