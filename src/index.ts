import { runCli } from "./cli/program"
import { errorCode } from "./core/errors"

let outputFailed = false

// Without a handler, a full disk or a closed pipe would end the process with a stack trace.
process.stdout.on("error", (error) => {
	if (!["EPIPE", "EOF"].includes(errorCode(error)) && !outputFailed) {
		outputFailed = true
		process.exitCode = 2
		process.stderr.write(`Unable to write to stdout: ${errorCode(error)}\n`)
	}
})
process.stderr.on("error", () => {})

const exitCode = await runCli(process.argv.slice(2))
process.exitCode = outputFailed ? 2 : exitCode
