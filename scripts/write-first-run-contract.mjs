// Writes the "First run" contract from README.md to <folder>/Bank.sol, as the README asks the
// reader to do. CI uses it before it runs the README commands in that folder.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const MARK = "<!-- first-run-contract -->"

const [folder] = process.argv.slice(2)
if (!folder) {
	throw new Error("Usage: node scripts/write-first-run-contract.mjs <folder>")
}

const readme = readFileSync("README.md", "utf8").replaceAll("\r\n", "\n")
const block = readme.slice(readme.indexOf(MARK)).match(/```solidity\n([\s\S]*?)```/u)
if (!readme.includes(MARK) || !block) {
	throw new Error(`README.md needs ${MARK} followed by a solidity block`)
}

mkdirSync(folder, { recursive: true })
writeFileSync(path.join(folder, "Bank.sol"), block[1])
console.log(`Wrote ${path.join(folder, "Bank.sol")}`)
