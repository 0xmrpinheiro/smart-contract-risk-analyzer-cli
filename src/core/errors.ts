/** Only these mean that a file is not there. Any other error means that it could not be read. */
export function isMissing(error: unknown): boolean {
	return ["ENOENT", "ENOTDIR"].includes(errorCode(error))
}

/** The short code of a file error. Its message would contain an absolute path. */
export function errorCode(error: unknown): string {
	return (error as NodeJS.ErrnoException).code ?? "unknown error"
}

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
