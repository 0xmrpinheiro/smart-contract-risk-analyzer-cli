// Writes docs/examples from the bundled test project. Build first; CI checks the result.
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"

const { status, stdout, stderr } = spawnSync(
	process.execPath,
	[
		"dist/index.js",
		"analyze",
		"test/fixtures/plain-project",
		"--no-color",
		"--json",
		"docs/examples/plain-report.json",
		"--html",
		"docs/examples/plain-report.html",
	],
	{ encoding: "utf8" },
)

// The example has critical findings, so exit code 1 is the expected result.
if (status !== 1) {
	throw new Error(`Expected exit code 1, got ${status}\n${stderr}`)
}

writeFileSync("docs/examples/plain-report.txt", stdout)
