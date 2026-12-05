#!/usr/bin/env node
// Precision benchmark for scra. See benchmarks/precision/README.md. Build first: pnpm build.
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

import { analyzeCorpus } from "./lib/analyze.mjs"
import { cloneCorpus, submoduleCommits } from "./lib/clone.mjs"
import {
	BENCH_DIR,
	CLI,
	LABELS,
	REPO_ROOT,
	SAMPLE_SIZE,
	exists,
	loadCorpora,
	readJson,
	run,
	toolCommit,
	toolVersion,
	workDir,
	writeJson,
} from "./lib/common.mjs"
import { join, loadLabels, syncLabels } from "./lib/labels.mjs"
import { runMutants } from "./lib/mutation.mjs"
import { measureRecall, summarizeRecall } from "./lib/recall.mjs"
import { buildReport, defaultSeverities } from "./lib/report.mjs"
import { CATEGORIES, runSolhint, solhintVersion } from "./lib/solhint.mjs"

const [command = "help", ...args] = process.argv.slice(2)
const corpora = loadCorpora()
const BASELINE = path.join(BENCH_DIR, "baseline.json")
const FREEZE = path.join(BENCH_DIR, "freeze.json")
const today = () => new Date().toISOString().slice(0, 10)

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

	/** Recall on SmartBugs Curated, per category. */
	recall() {
		const work = workDir(args)
		const dir = cloneCorpus(work, corpora.recall)
		const result = measureRecall(dir)
		result.toolCommit = toolCommit()
		writeJson(resultFile(work, "recall"), result)
		for (const row of summarizeRecall(result)) {
			console.log(
				`${row.category}: ${row.detected}/${row.inScope} detected, ${row.outOfScope} outside the rules' scope`,
			)
		}
		console.log(`${result.failures.length} samples not fully analyzed`)
	},

	/** Guard-removal mutation test on the tuning set. */
	mutation() {
		const work = workDir(args)
		const all = []
		for (const corpus of corpora.precision.filter((item) => item.set === "tuning")) {
			const dir = cloneCorpus(work, corpus)
			const { fileList } = loadResult(work, corpus)
			const mutants = runMutants(work, dir, corpus, fileList)
			all.push(...mutants.map((mutant) => ({ corpus: corpus.id, ...mutant })))
			const flagged = mutants.filter((mutant) => mutant.flagged).length
			console.log(
				`${corpus.id}: ${flagged} of ${mutants.length} mutants reported by missing-access-control`,
			)
		}
		writeJson(resultFile(work, "mutation"), { toolCommit: toolCommit(), mutants: all })
	},

	/**
	 * Runs Solhint's security rules on the analyzed files of the chosen corpora (default: the
	 * held-out set), and on the flagged rule examples of this repository.
	 */
	solhint() {
		const work = workDir(args)
		const solhintDir = option("--solhint-dir")
		if (!solhintDir) {
			throw new Error("Pass --solhint-dir: a folder with solhint installed (see README.md).")
		}
		const version = solhintVersion(solhintDir)
		const list =
			args.includes("--tuning") || option("--corpus")
				? selected()
				: selected().filter((corpus) => corpus.set === "held-out")
		const corporaRows = {}
		const disables = {}
		for (const corpus of list) {
			const dir = cloneCorpus(work, corpus)
			const { fileList } = loadResult(work, corpus)
			corporaRows[corpus.id] = runSolhint(solhintDir, dir, fileList, work)
			// Solhint obeys the project's own disable comments.
			disables[corpus.id] = fileList
				.map(
					(file) =>
						(readFileSync(path.join(dir, file), "utf8").match(/solhint-disable/gu) ?? []).length,
				)
				.reduce((sum, count) => sum + count, 0)
			console.log(`${corpus.id}: ${corporaRows[corpus.id].length} Solhint warnings`)
		}

		// Does Solhint warn on the example that each scra rule flags?
		const examples = path.join(REPO_ROOT, "test", "fixtures", "rule-examples")
		const fixtures = CATEGORIES.map((entry) => {
			const file = `test/fixtures/rule-examples/${entry.scra}/bad.sol`
			const rows = exists(path.join(examples, entry.scra, "bad.sol"))
				? runSolhint(solhintDir, REPO_ROOT, [file], work)
				: []
			const matching = rows.filter(
				(row) =>
					entry.solhint.includes(row.rule) &&
					(!entry.solhintLine || entry.solhintLine.test(row.source)),
			)
			return { scra: entry.scra, file, solhintRules: [...new Set(matching.map((row) => row.rule))] }
		})
		writeJson(resultFile(work, "solhint"), { version, corpora: corporaRows, disables, fixtures })
		for (const item of fixtures) {
			console.log(`${item.scra} example: Solhint ${item.solhintRules.join(", ") || "says nothing"}`)
		}
	},

	/** Records the commit whose rules the held-out set is measured with. */
	freeze() {
		const status = run("git", ["status", "--porcelain", "src"], { cwd: REPO_ROOT }).stdout.trim()
		if (status) {
			throw new Error(`Commit the rule changes first:
${status}`)
		}
		const known = exists(FREEZE) ? readJson(FREEZE) : {}
		const next = args.includes("--labelled")
			? { ...known, heldOutLabelledOn: today() }
			: {
					note: "The rules were frozen at this commit before the held-out set was run. Do not tune rules on held-out findings.",
					toolCommit: toolCommit(),
					frozenOn: today(),
				}
		writeJson(FREEZE, next)
		console.log(JSON.stringify(next))
	},

	/** Writes docs/precision.md. */
	report() {
		const work = workDir(args)
		const optional = (name) =>
			exists(resultFile(work, name)) ? readJson(resultFile(work, name)) : undefined
		const data = corpora.precision.map((corpus) => {
			const result = loadResult(work, corpus)
			const labels = loadLabels(corpus)
			const { rows } = join(result.findings, labels, corpora.sampleSeed)
			return { corpus, result, labels, rows }
		})
		const text = buildReport({
			corpora: { ...corpora, sampleSize: SAMPLE_SIZE },
			data,
			recall: optional("recall"),
			mutation: optional("mutation"),
			solhint: optional("solhint"),
			freeze: exists(FREEZE) ? readJson(FREEZE) : undefined,
			tool: { version: toolVersion(), commit: toolCommit() },
			severities: defaultSeverities(CLI),
			date: option("--date") ?? today(),
		})
		const target = path.join(REPO_ROOT, "docs", "precision.md")
		writeFileSync(target, text)
		console.log(`Wrote ${target}`)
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
		const wrong = exists(BASELINE) ? readJson(BASELINE).wrong : {}
		for (const corpus of selected()) {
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
  recall     measure recall on SmartBugs Curated
  mutation   remove owner and role checks on the tuning set and count what is reported
  solhint    run Solhint's security rules (needs --solhint-dir)
  freeze     record the commit whose rules the held-out set uses (--labelled: add the date)
  report     write docs/precision.md

Options:
  --work DIR        scratch folder outside the repository (default: <tmp>/scra-bench,
                    or SCRA_BENCH_DIR)
  --corpus a,b      only these corpora
  --tuning          only the tuning set
  --held-out        only the held-out set
  --solhint-dir DIR folder where solhint is installed (solhint command)
  --date YYYY-MM-DD date to print in the report (report command)`)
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
