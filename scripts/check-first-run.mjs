// Checks that the "First run" output in README.md matches real output, saved to the given file.
// CI runs the command from the README, saves what it prints, and calls this script.
import { readFileSync } from "node:fs"

const MARK = "<!-- first-run-output -->"
const normalize = (text) => text.replaceAll("\r\n", "\n").trimEnd()

const [file] = process.argv.slice(2)
if (!file) {
	throw new Error("Usage: node scripts/check-first-run.mjs <saved-output>")
}

const readme = normalize(readFileSync("README.md", "utf8"))
const block = readme.slice(readme.indexOf(MARK)).match(/```text\n([\s\S]*?)\n```/u)
if (!readme.includes(MARK) || !block) {
	throw new Error(`README.md needs ${MARK} followed by a text block`)
}

const expected = normalize(block[1])
const actual = normalize(readFileSync(file, "utf8"))

if (actual !== expected) {
	console.error("The first run output in README.md is out of date. Real output:\n")
	console.error(actual)
	process.exit(1)
}
console.log("The first run output in README.md matches.")
