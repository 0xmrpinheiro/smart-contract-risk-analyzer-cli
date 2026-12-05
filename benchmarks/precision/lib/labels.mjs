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
	}
}

/**
 * Joins findings to labels. Returns one row per finding, the label entries that no longer
 * match a finding, and the problems that make the check fail.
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
		rows.push({ ...finding, label: entry.label, reason: entry.reason, needed })
	}

	return { rows, stale: [...byKey.values()], problems }
}

/** Writes the labels file again: keeps every label, adds new findings, moves gone ones to `resolved`. */
export function syncLabels(corpus, findings, seed, why = "no longer reported") {
	const labels = loadLabels(corpus)
	const { rows, stale } = join(findings, labels, seed)
	const old = new Map(labels.findings.map((entry) => [keyOf(entry), entry]))
	const resolved = new Map((labels.resolved ?? []).map((entry) => [keyOf(entry), entry]))

	const entries = rows.map((row) => {
		const known = old.get(keyOf(row)) ?? resolved.get(keyOf(row))
		resolved.delete(keyOf(row))
		const label =
			known && LABELS.includes(known.label) ? known.label : row.needed ? "todo" : "unsampled"
		return {
			...entryOf(row),
			label,
			...(LABELS.includes(label) ? { reason: known.reason } : {}),
		}
	})
	for (const entry of stale) {
		if (LABELS.includes(entry.label)) {
			resolved.set(keyOf(entry), { ...entry, resolvedBy: entry.resolvedBy ?? why })
		}
	}

	const next = {
		corpus: corpus.id,
		sha: corpus.sha,
		set: corpus.set,
		note: NOTE,
		sampleSeed: seed,
		...(labels.labelledAtToolCommit ? { labelledAtToolCommit: labels.labelledAtToolCommit } : {}),
		findings: entries,
		resolved: [...resolved.values()],
	}
	writeJson(labelsFile(corpus.id), next)
	return next
}
