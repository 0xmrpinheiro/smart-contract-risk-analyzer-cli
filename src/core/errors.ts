import { escapeControls } from "./utils"

/** Only these mean that a file is not there. Any other error means that it could not be read. */
export function isMissing(error: unknown): boolean {
	return ["ENOENT", "ENOTDIR"].includes(errorCode(error))
}

/** The short code of a file error, because its message would contain an absolute path. */
export function errorCode(error: unknown): string {
	const { code, message } = Object(error) as Partial<NodeJS.ErrnoException>
	return code ?? message ?? String(error)
}

/** The parser and the rules follow nested code with nested calls, which can use up the stack. */
export function describeError(error: unknown): string {
	if (error instanceof RangeError && /call stack/u.test(error.message)) {
		return "the code is too deeply nested."
	}

	return errorCode(error)
}

/** With SCRA_DEBUG set, shows the full error that a short message stands for. */
export function debugError(error: unknown): void {
	if (process.env.SCRA_DEBUG) {
		const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
		process.stderr.write(`${text.split("\n").map(escapeControls).join("\n")}\n`)
	}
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
