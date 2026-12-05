// Shared helpers for the precision benchmark. Plain Node.js, no dependencies beyond the
// repository's own (the Solidity parser).
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const BENCH_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
export const REPO_ROOT = path.resolve(BENCH_DIR, "..", "..")
export const LABELS_DIR = path.join(BENCH_DIR, "labels")
export const CLI = path.join(REPO_ROOT, "dist", "index.js")

export const LABELS = ["actionable", "intentional", "wrong"]
export const SEVERITIES = ["critical", "high", "medium", "low"]
/** Findings at these severities are all labelled. Lower ones are sampled. */
export const ALWAYS_LABELLED = ["critical", "high"]
export const SAMPLE_SIZE = 40

export function readJson(file) {
	return JSON.parse(readFileSync(file, "utf8"))
}

/** Writes JSON with tabs, as the repository's formatter does. */
export function writeJson(file, value) {
	mkdirSync(path.dirname(file), { recursive: true })
	writeFileSync(file, `${JSON.stringify(value, null, "\t")}\n`)
}

export function loadCorpora() {
	return readJson(path.join(BENCH_DIR, "corpora.json"))
}

/** The scratch folder for clones and results. It must be outside the repository. */
export function workDir(args) {
	const index = args.indexOf("--work")
	const chosen =
		index >= 0
			? args[index + 1]
			: process.env.SCRA_BENCH_DIR || path.join(os.tmpdir(), "scra-bench")
	const resolved = path.resolve(chosen)
	const relative = path.relative(REPO_ROOT, resolved)

	if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
		throw new Error(`The work folder must be outside the repository: ${resolved}`)
	}
	mkdirSync(resolved, { recursive: true })
	return resolved
}

export function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		maxBuffer: 1024 * 1024 * 512,
		...options,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1", ...options.env },
	})

	if (result.error) {
		throw result.error
	}
	if (!options.allowFailure && result.status !== 0) {
		throw new Error(`${command} ${args.join(" ")} failed (${result.status})\n${result.stderr}`)
	}
	return result
}

export function git(args, cwd) {
	return run("git", args, { cwd }).stdout.trim()
}

export function toPosix(file) {
	return file.split(path.sep).join("/")
}

/** True when a project-relative path is inside one of the excluded folders. */
export function isExcluded(relative, exclude) {
	return exclude.some((folder) => relative === folder || relative.startsWith(`${folder}/`))
}

/** All .sol files under a folder, as paths relative to `root`, sorted. */
export function listSolidity(root, target, skip = []) {
	const found = []
	const walk = (folder) => {
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const full = path.join(folder, entry.name)
			const relative = toPosix(path.relative(root, full))
			if (entry.isDirectory()) {
				if (![".git", "node_modules"].includes(entry.name) && !skip.includes(relative)) {
					walk(full)
				}
			} else if (entry.isFile() && /\.sol$/iu.test(entry.name)) {
				found.push(relative)
			}
		}
	}
	walk(path.join(root, target))
	return found.sort()
}

/**
 * Lines of code: lines that hold something other than white space or a comment.
 * Strings are taken into account so that "//" inside a string is not a comment.
 */
export function countCodeLines(text) {
	let count = 0
	let inBlock = false

	for (const line of text.split(/\r?\n/u)) {
		let hasCode = false
		let index = 0
		let quote = ""

		while (index < line.length) {
			const pair = line.slice(index, index + 2)
			const character = line[index]

			if (inBlock) {
				if (pair === "*/") {
					inBlock = false
					index += 2
				} else {
					index += 1
				}
			} else if (quote) {
				hasCode = true
				if (character === "\\") {
					index += 2
				} else {
					if (character === quote) {
						quote = ""
					}
					index += 1
				}
			} else if (pair === "//") {
				break
			} else if (pair === "/*") {
				inBlock = true
				index += 2
			} else {
				if (character === '"' || character === "'") {
					quote = character
				}
				if (!/\s/u.test(character)) {
					hasCode = true
				}
				index += 1
			}
		}
		if (hasCode) {
			count += 1
		}
	}
	return count
}

export function sha256(text) {
	return createHash("sha256").update(text).digest("hex")
}

/** A number from 0 to 1 that depends only on the seed and the text. */
export function seededRank(seed, text) {
	return Number.parseInt(sha256(`${seed}|${text}`).slice(0, 12), 16) / 2 ** 48
}

export function keyOf(entry) {
	return [entry.rule, entry.path, entry.contract, entry.function, entry.ordinal].join("|")
}

export function exists(file) {
	return existsSync(file)
}

export function isDirectory(file) {
	return existsSync(file) && statSync(file).isDirectory()
}

export function toolCommit() {
	const result = run("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, allowFailure: true })
	return result.status === 0 ? result.stdout.trim() : "unknown"
}

export function toolVersion() {
	return readJson(path.join(REPO_ROOT, "package.json")).version
}
