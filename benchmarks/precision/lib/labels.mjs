// Joins findings to the hand-written labels in benchmarks/precision/labels/<corpus>.json.
import path from "node:path"

import {
	ALWAYS_LABELLED,
	LABELS,
	LABELS_DIR,
	SAMPLE_SIZE,
	exists,
	keyOf,
	readJson,
	seededRank,
	writeJson,
} from "./common.mjs"

export const NOTE =
	"Labels say whether a finding of scra is useful to a reviewer. No label is a claim that the named project has a vulnerability."

export function labelsFile(id) {
	return path.join(LABELS_DIR, `${id}.json`)
}

export function loadLabels(corpus) {
	const file = labelsFile(corpus.id)
	if (!exists(file)) {
		return {
			corpus: corpus.id,
			sha: corpus.sha,
			set: corpus.set,
			note: NOTE,
			findings: [],
			resolved: [],
		}
	}
	return readJson(file)
}

/**
 * Which findings must carry a label: every critical or high finding, and for each rule a
 * seeded random sample of at most SAMPLE_SIZE of the medium and low ones. The rank of a
 * finding depends only on the seed and its key, so adding one finding moves at most one other
 * out of the sample.
 */
export function mustLabel(findings, seed) {
	const chosen = new Set()
	const byRule = new Map()

	for (const finding of findings) {
		if (ALWAYS_LABELLED.includes(finding.severity)) {
			chosen.add(keyOf(finding))
		} else {
			byRule.set(finding.rule, [...(byRule.get(finding.rule) ?? []), finding])
		}
	}
	for (const group of byRule.values()) {
		const ranked = group
			.map((finding) => ({ key: keyOf(finding), rank: seededRank(seed, keyOf(finding)) }))
			.sort((a, b) => a.rank - b.rank)
		for (const { key } of ranked.slice(0, SAMPLE_SIZE)) {
			chosen.add(key)
		}
	}
	return chosen
}

function entryOf(finding) {
	return {
		rule: finding.rule,
		path: finding.path,
		contract: finding.contract,
		function: finding.function,
		ordinal: finding.ordinal,
		line: finding.line,
		severity: finding.severity,
		message: finding.message,
	}
}

/**
 * How a finding differs from the label entry with the same key. The key does not hold the
 * line, so a moved finding keeps its label. A new severity or message means that the label
 * may belong to another finding, for example when a new finding of the same rule earlier in
 * the function shifts the ordinals.
 */
export function changesOf(entry, finding) {
	const changes = []
	if (entry.severity !== finding.severity) {
		changes.push(`severity was ${entry.severity}, now ${finding.severity}`)
	}
	if (entry.message !== finding.message) {
		changes.push(`message was "${entry.message ?? "(none)"}", now "${finding.message}"`)
	}
	return changes
}

/**
 * Joins findings to labels. Returns one row per finding, the label entries that no longer
 * match a finding, and the problems that make the check fail: a finding without a label
 * entry, a missing label or reason, a finding whose severity or message changed, and a label
 * entry whose finding is gone.
 */
export function join(findings, labels, seed) {
	const byKey = new Map(labels.findings.map((entry) => [keyOf(entry), entry]))
	const required = mustLabel(findings, seed)
	const rows = []
	const problems = []

	for (const finding of findings) {
		const key = keyOf(finding)
		const entry = byKey.get(key)
		const needed = required.has(key)
		byKey.delete(key)

		if (!entry) {
			problems.push(`no label entry: ${key} (${finding.severity}, line ${finding.line})`)
			rows.push({ ...finding, label: needed ? "todo" : "unsampled", needed })
			continue
		}
		const changes = changesOf(entry, finding)
		if (changes.length > 0) {
			problems.push(
				`changed finding: ${key} (${changes.join("; ")}). Check that the label still fits, then run sync --relabel.`,
			)
		}
		const isLabelled = LABELS.includes(entry.label)
		if (needed && !isLabelled) {
			problems.push(`needs a label: ${key} (${finding.severity}, line ${finding.line})`)
		}
		if (isLabelled && !entry.reason) {
			problems.push(`label without a reason: ${key}`)
		}
		if (!isLabelled && entry.label !== "unsampled" && entry.label !== "todo") {
			problems.push(`unknown label "${entry.label}": ${key}`)
		}
		rows.push({ ...finding, label: entry.label, reason: entry.reason, needed, changes })
	}

	const stale = [...byKey.values()]
	for (const entry of stale) {
		problems.push(
			`no longer reported: ${keyOf(entry)} (${entry.label}). Run sync to move it to resolved.`,
		)
	}
	return { rows, stale, problems }
}

/**
 * Checks one corpus: the join problems, a rise of `wrong` findings over the baseline, and
 * findings that are gone while the analysis was incomplete.
 */
export function checkCorpus(result, labels, seed, baseline = {}) {
	const { rows, stale, problems } = join(result.findings, labels, seed)
	const wrong = wrongCounts(rows)
	for (const [rule, count] of Object.entries(wrong)) {
		const before = baseline[rule] ?? 0
		if (count > before) {
			problems.push(`${rule}: ${count} wrong findings, the baseline allows ${before}`)
		}
	}
	if (!result.complete && stale.length > 0) {
		problems.push(
			`${stale.length} label entries have no finding and the analysis was incomplete (complete=false). Fix the read problems first.`,
		)
	}
	const counts = Object.fromEntries(
		[...LABELS, "unsampled"].map((label) => [
			label,
			rows.filter((row) => row.label === label).length,
		]),
	)
	return { rows, stale, problems, counts }
}

/** Findings labelled `wrong`, per rule. */
export function wrongCounts(rows) {
	const counts = {}
	for (const row of rows.filter((item) => item.label === "wrong")) {
		counts[row.rule] = (counts[row.rule] ?? 0) + 1
	}
	return counts
}

/**
 * The next labels file: keeps every label, adds new findings, and moves labelled findings that
 * are gone to `resolved`. A finding whose severity or message changed may not be the finding
 * that was labelled, so this fails for it; with `relabel`, its label becomes `todo` (or
 * `unsampled`) and the old label is kept under `previous` for the person who relabels it.
 */
export function nextLabels(
	corpus,
	labels,
	findings,
	seed,
	{ why = "no longer reported", relabel = false } = {},
) {
	const { rows, stale } = join(findings, labels, seed)
	const old = new Map(labels.findings.map((entry) => [keyOf(entry), entry]))
	const resolved = new Map((labels.resolved ?? []).map((entry) => [keyOf(entry), entry]))

	const changed = rows.filter((row) => row.changes?.length > 0)
	if (changed.length > 0 && !relabel) {
		const list = changed.map((row) => `  ${keyOf(row)}: ${row.changes.join("; ")}`)
		throw new Error(
			[
				`${corpus.id}: ${changed.length} findings changed severity or message, so their labels may belong to other findings:`,
				...list,
				"Nothing was written. Run sync again with --relabel to set them to todo, then label them.",
			].join("\n"),
		)
	}

	const entries = rows.map((row) => {
		const key = keyOf(row)
		const current = old.get(key)
		const back = current ? undefined : resolved.get(key)
		let known
		let previous
		if (current && changesOf(current, row).length > 0) {
			// Only reached with relabel.
			previous = LABELS.includes(current.label)
				? {
						label: current.label,
						reason: current.reason,
						severity: current.severity,
						message: current.message,
					}
				: current.previous
		} else if (current) {
			known = current
			previous = current.previous
		} else if (back && changesOf(back, row).length === 0) {
			// A finding that came back as it was gets its old label back.
			known = back
			resolved.delete(key)
		}
		const label =
			known && LABELS.includes(known.label) ? known.label : row.needed ? "todo" : "unsampled"
		if (LABELS.includes(label)) {
			previous = undefined
		}
		return {
			...entryOf(row),
			label,
			...(LABELS.includes(label) ? { reason: known.reason } : {}),
			...(previous ? { previous } : {}),
		}
	})
	for (const entry of stale) {
		if (LABELS.includes(entry.label)) {
			resolved.set(keyOf(entry), { ...entry, resolvedBy: entry.resolvedBy ?? why })
		}
	}

	return {
		corpus: corpus.id,
		sha: corpus.sha,
		set: corpus.set,
		note: NOTE,
		sampleSeed: seed,
		...(labels.labelledAtToolCommit ? { labelledAtToolCommit: labels.labelledAtToolCommit } : {}),
		findings: entries,
		resolved: [...resolved.values()],
	}
}

/** Writes the labels file again. See nextLabels. */
export function syncLabels(corpus, findings, seed, options) {
	const next = nextLabels(corpus, loadLabels(corpus), findings, seed, options)
	writeJson(labelsFile(corpus.id), next)
	return next
}
