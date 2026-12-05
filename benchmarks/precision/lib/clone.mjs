// Clones each corpus at its pinned commit. Only `git` runs; nothing from the clones is executed.
import path from "node:path"

import { git, isDirectory, run } from "./common.mjs"

// Git must not run hooks or helpers from a cloned repository, and must not follow local paths.
// Line endings stay as committed, so that every platform reads the same bytes.
const SAFE = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"protocol.file.allow=never",
	"-c",
	"core.autocrlf=false",
]

export function corpusDir(work, corpus) {
	return path.join(work, "corpora", corpus.id)
}

export function cloneCorpus(work, corpus) {
	const dir = corpusDir(work, corpus)

	if (isDirectory(path.join(dir, ".git"))) {
		const head = git([...SAFE, "rev-parse", "HEAD"], dir)
		if (head !== corpus.sha) {
			throw new Error(
				`${dir} is at ${head}, not at the pinned ${corpus.sha}. Use a new work folder.`,
			)
		}
		updateSubmodules(dir, corpus)
		return dir
	}

	git(["init", "--quiet", dir])
	git(["config", "core.autocrlf", "false"], dir)
	git([...SAFE, "remote", "add", "origin", corpus.url], dir)
	git([...SAFE, "fetch", "--quiet", "--depth", "1", "origin", corpus.sha], dir)
	git([...SAFE, "checkout", "--quiet", "--detach", "FETCH_HEAD"], dir)

	if (corpus.tag) {
		// The tag must still name the pinned commit.
		git(
			[
				...SAFE,
				"fetch",
				"--quiet",
				"--depth",
				"1",
				"origin",
				`refs/tags/${corpus.tag}:refs/tags/${corpus.tag}`,
			],
			dir,
		)
		const tagged = git([...SAFE, "rev-parse", `${corpus.tag}^{commit}`], dir)
		if (tagged !== corpus.sha) {
			throw new Error(`Tag ${corpus.tag} of ${corpus.url} is ${tagged}, not ${corpus.sha}`)
		}
	}

	updateSubmodules(dir, corpus)

	const head = git(["rev-parse", "HEAD"], dir)
	if (head !== corpus.sha) {
		throw new Error(`${corpus.id}: checked out ${head}, expected ${corpus.sha}`)
	}
	return dir
}

function updateSubmodules(dir, corpus) {
	if (!corpus.submodules) {
		return
	}
	// The same as `git clone --recurse-submodules`, at the pinned commit: each submodule at
	// the commit that the corpus records.
	const update = [...SAFE, "submodule", "update", "--init", "--recursive", "--quiet"]
	const shallow = run("git", [...update, "--depth", "1"], { cwd: dir, allowFailure: true })
	if (shallow.status !== 0) {
		git(update, dir)
	}
}

/** The commits of the submodules, for the report. */
export function submoduleCommits(dir) {
	const out = run("git", ["submodule", "status", "--recursive"], { cwd: dir, allowFailure: true })
	return out.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const [sha, name] = line.replace(/^[-+U ]/u, "").split(/\s+/u)
			return { path: name, sha }
		})
}
