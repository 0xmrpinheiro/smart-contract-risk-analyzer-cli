#!/usr/bin/env node
// Precision benchmark for scra. See benchmarks/precision/README.md. Build first: pnpm build.
import path from "node:path"

import { analyzeCorpus } from "./lib/analyze.mjs"
import { cloneCorpus, corpusDir, submoduleCommits } from "./lib/clone.mjs"
import {
	BENCH_DIR,
	LABELS,
	exists,
	loadCorpora,
	readJson,
	toolCommit,
	workDir,
	writeJson,
} from "./lib/common.mjs"
import { join, loadLabels, syncLabels } from "./lib/labels.mjs"

const [command = "help", ...args] = process.argv.slice(2)
const corpora = loadCorpora()
const BASELINE = path.join(BENCH_DIR, "baseline.json")

function option(name) {
	const index = args.indexOf(name)
	return index >= 0 ? args[index + 1] : undefined
}

function selected() {
	const only = option("--corpus")?.split(",")
	const set = args.includes("--tuning")
		? "tuning"
		: args.includes("--held-out")
			? "held-out"
			: undefined
	return corpora.precision.filter(
		(corpus) => (!only || only.includes(corpus.id)) && (!set || corpus.set === set),
	)
}

function resultFile(work, id) {
	return path.join(work, "results", `${id}.json`)
}

function loadResult(work, corpus) {
	const file = resultFile(work, corpus.id)
	if (!exists(file)) {
		throw new Error(`No result for ${corpus.id}. Run the analyze command first.`)
	}
	return readJson(file)
}

function wrongCounts(rows) {
	const counts = {}
	for (const row of rows.filter((item) => item.label === "wrong")) {
		counts[row.rule] = (counts[row.rule] ?? 0) + 1
	}
	return counts
}

const commands = {
	clone() {
		const work = workDir(args)
		const list = args.includes("--no-recall") ? selected() : [...selected(), corpora.recall]
		for (const corpus of list) {
			const dir = cloneCorpus(work, corpus)
			console.log(`${corpus.id}: ${corpus.sha} in ${dir}`)
		}
	},

	analyze() {
		const work = workDir(args)
		for (const corpus of selected()) {
			const dir = cloneCorpus(work, corpus)
			const result = analyzeCorpus(dir, corpus)
			result.submodules = corpus.submodules ? submoduleCommits(dir) : []
			result.toolCommit = toolCommit()
			writeJson(resultFile(work, corpus.id), result)
			console.log(
				`${corpus.id}: ${result.findings.length} findings, ${result.files} files, ${result.codeLines} lines of code, ${result.seconds.toFixed(1)} s, complete=${result.complete}`,
			)
		}
	},

	/** Adds new findings to the labels files and moves gone ones to `resolved`. Keeps every label. */
	sync() {
		const work = workDir(args)
		const why = option("--why") ?? "no longer reported"
		for (const corpus of selected()) {
			const { findings } = loadResult(work, corpus)
			const labels = syncLabels(corpus, findings, corpora.sampleSeed, why)
			const todo = labels.findings.filter((entry) => entry.label === "todo").length
			console.log(
				`${corpus.id}: ${labels.findings.length} entries, ${todo} to label, ${labels.resolved.length} resolved`,
			)
		}
	},

	/** Fails when a finding has no label entry, a needed label is missing, or `wrong` rose. */
	check() {
		const work = workDir(args)
		const baseline = exists(BASELINE) ? readJson(BASELINE).wrong : {}
		let failed = false

		for (const corpus of selected()) {
			const { findings, complete } = loadResult(work, corpus)
			const { rows, stale, problems } = join(findings, loadLabels(corpus), corpora.sampleSeed)
			const wrong = wrongCounts(rows)
			for (const [rule, count] of Object.entries(wrong)) {
				const before = baseline[corpus.id]?.[rule] ?? 0
				if (count > before) {
					problems.push(`${rule}: ${count} wrong findings, the baseline allows ${before}`)
				}
			}
			const counts = Object.fromEntries(
				[...LABELS, "unsampled"].map((label) => [
					label,
					rows.filter((row) => row.label === label).length,
				]),
			)
			console.log(
				`${corpus.id}: ${rows.length} findings ${JSON.stringify(counts)}, ${stale.length} labels without a finding, complete=${complete}`,
			)
			for (const entry of stale) {
				console.log(
					`  note: no longer reported: ${entry.rule} ${entry.path} ${entry.contract}.${entry.function} (${entry.label})`,
				)
			}
			for (const problem of problems) {
				console.log(`  FAIL: ${problem}`)
			}
			failed ||= problems.length > 0
		}

		if (failed) {
			console.log(
				"Label new findings with: node benchmarks/precision/run.mjs sync, then edit the labels file.",
			)
			process.exitCode = 1
		}
	},

	/** Writes the current `wrong` counts to baseline.json. */
	baseline() {
		const work = workDir(args)
		const wrong = {}
		for (const corpus of corpora.precision) {
			const { findings } = loadResult(work, corpus)
			wrong[corpus.id] = wrongCounts(join(findings, loadLabels(corpus), corpora.sampleSeed).rows)
		}
		writeJson(BASELINE, {
			note: "The check fails when a corpus has more findings labelled wrong for a rule than this.",
			wrong,
		})
	},

	help() {
		console.log(`Usage: node benchmarks/precision/run.mjs <command> [options]

Commands:
  clone      clone the corpora at their pinned commits
  analyze    run the built CLI on the corpora
  sync       add new findings to the labels files
  check      fail when a finding has no label or the wrong count rose
  baseline   write the current wrong counts to baseline.json

Options:
  --work DIR        scratch folder outside the repository (default: <tmp>/scra-bench,
                    or SCRA_BENCH_DIR)
  --corpus a,b      only these corpora
  --tuning          only the tuning set
  --held-out        only the held-out set`)
	},
}

if (!commands[command]) {
	console.error(`Unknown command: ${command}`)
	commands.help()
	process.exit(2)
}

try {
	await commands[command]()
} catch (error) {
	console.error(error instanceof Error ? error.message : error)
	process.exit(2)
}

export { corpusDir }
