// Writes docs/precision.md from the results in the work folder and the committed labels.
import { LABELS, run } from "./common.mjs"
import { summarizeRecall } from "./recall.mjs"
import { CATEGORIES, compare } from "./solhint.mjs"

const pct = (part, whole) => (whole === 0 ? "n/a" : `${((100 * part) / whole).toFixed(0)}%`)
const per1k = (count, lines) => (lines === 0 ? "n/a" : ((1000 * count) / lines).toFixed(2))
const code = (text) => `\`${text}\``

/** Default severity of each rule, from `scra rules`. */
export function defaultSeverities(cli) {
	const { stdout } = run(process.execPath, [cli, "rules", "--no-color"])
	const map = {}
	for (const match of stdout.matchAll(/^- (CRITICAL|HIGH|MEDIUM|LOW) ([a-z-]+):/gmu)) {
		map[match[2]] = match[1].toLowerCase()
	}
	return map
}

/** Counts per rule: findings, labelled, and each label. */
function perRule(rows) {
	const rules = new Map()
	for (const row of rows) {
		const entry = rules.get(row.rule) ?? {
			rule: row.rule,
			findings: 0,
			labelled: 0,
			actionable: 0,
			intentional: 0,
			wrong: 0,
		}
		entry.findings += 1
		if (LABELS.includes(row.label)) {
			entry.labelled += 1
			entry[row.label] += 1
		}
		rules.set(row.rule, entry)
	}
	return [...rules.values()].sort((a, b) => a.rule.localeCompare(b.rule))
}

/** Label counts for all findings: exact when every finding is labelled, else scaled per rule. */
function estimate(rules) {
	const total = { actionable: 0, intentional: 0, wrong: 0, sampled: false }
	for (const entry of rules) {
		const scale = entry.labelled === 0 ? 0 : entry.findings / entry.labelled
		total.sampled ||= entry.labelled < entry.findings
		for (const label of LABELS) {
			total[label] += entry[label] * scale
		}
	}
	return total
}

function sumRules(list) {
	const merged = new Map()
	for (const entry of list.flat()) {
		const known = merged.get(entry.rule) ?? {
			rule: entry.rule,
			findings: 0,
			labelled: 0,
			actionable: 0,
			intentional: 0,
			wrong: 0,
		}
		for (const field of ["findings", "labelled", ...LABELS]) {
			known[field] += entry[field]
		}
		merged.set(entry.rule, known)
	}
	return [...merged.values()].sort((a, b) => a.rule.localeCompare(b.rule))
}

function fmt(value, sampled) {
	return sampled ? `about ${value}` : value
}

function headline(data) {
	const lines = data.reduce((sum, item) => sum + item.result.codeLines, 0)
	const files = data.reduce((sum, item) => sum + item.result.files, 0)
	const clean = data.reduce(
		(sum, item) => sum + item.result.files - item.result.filesWithFindings,
		0,
	)
	const findings = data.reduce((sum, item) => sum + item.rows.length, 0)
	const split = estimate(sumRules(data.map((item) => perRule(item.rows))))
	return { lines, files, clean, findings, split }
}

function headlineTable(title, data) {
	const h = headline(data)
	const s = h.split.sampled
	return [
		`| ${title} | Value |`,
		"| --- | --- |",
		`| Lines of code | ${h.lines} |`,
		`| Findings | ${h.findings} |`,
		`| Findings per 1,000 lines | ${per1k(h.findings, h.lines)} |`,
		`| Actionable per 1,000 lines | ${fmt(per1k(h.split.actionable, h.lines), s)} |`,
		`| Intentional per 1,000 lines | ${fmt(per1k(h.split.intentional, h.lines), s)} |`,
		`| Wrong per 1,000 lines | ${fmt(per1k(h.split.wrong, h.lines), s)} |`,
		`| Files with no finding | ${h.clean} of ${h.files} (${pct(h.clean, h.files)}) |`,
	].join("\n")
}

function corpusTable(data) {
	const rows = data.map(({ corpus, result, rows: found }) => {
		const tag = corpus.tag ? code(corpus.tag) : "none"
		const excluded = corpus.exclude.map(code).join(", ") || "none"
		const labelled = found.filter((row) => LABELS.includes(row.label)).length
		const problems = result.warnings.filter(
			(warning) =>
				warning.kind !== "nested-project" &&
				!corpus.exclude.some((folder) => warning.file?.startsWith(`${folder}/`)),
		).length
		return `| ${corpus.name} | ${tag} | ${code(corpus.sha.slice(0, 12))} | ${code(corpus.target)} minus ${excluded} | ${result.files} | ${result.codeLines} | ${found.length} | ${labelled} | ${result.files - result.filesWithFindings} | ${problems} |`
	})
	return [
		"| Corpus | Tag | Commit | Analyzed | Files | Lines of code | Findings | Labelled | Files with no finding | Read problems in analyzed files |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
		...rows,
	].join("\n")
}

function ruleTable(found, severities) {
	const empty = (rule) => ({
		rule,
		findings: 0,
		labelled: 0,
		actionable: 0,
		intentional: 0,
		wrong: 0,
	})
	const rules = Object.keys(severities).map(
		(rule) => found.find((entry) => entry.rule === rule) ?? empty(rule),
	)
	return [
		"| Rule | Default severity | Findings | Labelled | Actionable | Intentional | Wrong | Actionable share |",
		"| --- | --- | --- | --- | --- | --- | --- | --- |",
		...rules.map(
			(entry) =>
				`| ${code(entry.rule)} | ${severities[entry.rule] ?? "?"} | ${entry.findings} | ${entry.labelled} | ${entry.actionable} | ${entry.intentional} | ${entry.wrong} | ${pct(entry.actionable, entry.labelled)} |`,
		),
	].join("\n")
}

function labelCountTable(data) {
	const lines = [
		"| Corpus | Rule | Findings | Labelled | Actionable | Intentional | Wrong |",
		"| --- | --- | --- | --- | --- | --- | --- |",
	]
	for (const { corpus, rows } of data) {
		for (const entry of perRule(rows)) {
			lines.push(
				`| ${corpus.id} | ${code(entry.rule)} | ${entry.findings} | ${entry.labelled} | ${entry.actionable} | ${entry.intentional} | ${entry.wrong} |`,
			)
		}
	}
	return lines.join("\n")
}

function findingList(data) {
	const lines = []
	for (const { corpus, rows } of data) {
		for (const row of rows.filter((item) => LABELS.includes(item.label))) {
			lines.push(
				`| ${corpus.id} | ${code(row.rule)} | ${code(`${row.path}:${row.line}`)} | ${code(`${row.contract}.${row.function}`)} | ${row.severity} | ${row.label} | ${row.reason.replaceAll("|", "\\|")} |`,
			)
		}
	}
	if (lines.length === 0) {
		return "No findings."
	}
	return [
		"| Corpus | Rule | Where | Function | Severity | Label | Reason |",
		"| --- | --- | --- | --- | --- | --- | --- |",
		...lines,
	].join("\n")
}

function resolvedList(data) {
	const lines = []
	for (const { corpus, labels } of data) {
		for (const entry of labels.resolved ?? []) {
			lines.push(
				`| ${corpus.id} | ${code(entry.rule)} | ${code(`${entry.contract}.${entry.function}`)} | ${entry.label} | ${entry.resolvedBy} |`,
			)
		}
	}
	return lines.length === 0
		? "None."
		: [
				"| Corpus | Rule | Function | Label before | Why it is gone |",
				"| --- | --- | --- | --- | --- |",
				...lines,
			].join("\n")
}

function recallSection(recall) {
	if (!recall) {
		return "Not measured in this run."
	}
	const rows = summarizeRecall(recall)
	const inScope = rows.reduce((sum, row) => sum + row.inScope, 0)
	const detected = rows.reduce((sum, row) => sum + row.detected, 0)
	const outside = rows.reduce((sum, row) => sum + row.outOfScope, 0)
	return [
		`${recall.samples} samples, ${recall.units.length} annotated vulnerable functions (or lines outside a function), one per category and function. A function counts as found when one of the category's rules reports it, or reports one of its annotated lines. ${recall.failures.length} samples could not be fully analyzed.`,
		"",
		"| SmartBugs category | scra rules | Annotated | In scope | Found | Recall | Outside any rule's scope |",
		"| --- | --- | --- | --- | --- | --- | --- |",
		...rows.map(
			(row) =>
				`| ${row.category} | ${row.rules.map(code).join(", ") || "none"} | ${row.units} | ${row.inScope} | ${row.detected} | ${pct(row.detected, row.inScope)} | ${row.outOfScope} |`,
		),
		`| all | | ${recall.units.length} | ${inScope} | ${detected} | ${pct(detected, inScope)} | ${outside} |`,
		"",
		"Denial of service counts as in scope only when the annotated function has a loop: the loop rule does not look for a failing `send`. Categories with no rule (arithmetic, front running, short addresses, time manipulation, other) are outside every rule's scope.",
		"",
		"Missed in-scope functions:",
		"",
		...recall.units
			.filter((unit) => unit.inScope && !unit.detected)
			.map((unit) => `- ${unit.category}: ${code(unit.path)} ${code(unit.unit)}`),
	].join("\n")
}

function mutationSection(mutation) {
	if (!mutation) {
		return "Not measured in this run."
	}
	const { mutants } = mutation
	const byCorpus = new Map()
	for (const mutant of mutants) {
		byCorpus.set(mutant.corpus, [...(byCorpus.get(mutant.corpus) ?? []), mutant])
	}
	const row = (id, list) => {
		const before = list.filter((mutant) => mutant.flaggedBefore).length
		const fresh = list.filter((mutant) => !mutant.flaggedBefore)
		const found = fresh.filter((mutant) => mutant.flagged).length
		return `| ${id} | ${list.length} | ${before} | ${fresh.length} | ${found} | ${pct(found, fresh.length)} |`
	}
	return [
		"| Corpus | Functions with a removed check | Already reported with the check | Not reported with the check | Reported after removal | Mutation recall |",
		"| --- | --- | --- | --- | --- | --- |",
		...[...byCorpus].map(([id, list]) => row(id, list)),
		row("all", mutants),
		"",
		"Functions that were already reported with their check in place (findings labelled wrong) do not count toward the recall.",
		"",
		"Not reported after the check was removed (the rule only reports functions that change settings or move funds, so some of these are expected):",
		"",
		...mutants
			.filter((mutant) => !mutant.flagged && !mutant.flaggedBefore)
			.map(
				(mutant) =>
					`- ${code(`${mutant.contract}.${mutant.function}`)} in ${code(mutant.file)}, removed ${mutant.removed.map(code).join(", ")}`,
			),
	].join("\n")
}

function solhintSection(solhint, heldOut) {
	if (!solhint) {
		return { text: "Not measured in this run.", lacking: [] }
	}
	const scraRows = heldOut.flatMap((item) =>
		item.rows.map((row) => ({ ...row, corpus: item.corpus.id })),
	)
	const hintRows = heldOut.flatMap((item) =>
		(solhint.corpora[item.corpus.id] ?? []).map((row) => ({ ...row, corpus: item.corpus.id })),
	)
	const tag = (row) => ({ ...row, path: `${row.corpus}/${row.path}` })
	const table = compare(scraRows.map(tag), hintRows.map(tag))
	const fixtures = new Map(solhint.fixtures.map((item) => [item.scra, item.solhintRules]))
	const lacking = CATEGORIES.filter((entry) => (fixtures.get(entry.scra) ?? []).length === 0).map(
		(entry) => entry.scra,
	)
	const split = (labels) => `${labels.actionable}/${labels.intentional}/${labels.wrong}`
	const others = new Map()
	const covered = new Set(CATEGORIES.flatMap((entry) => entry.solhint))
	for (const row of hintRows) {
		if (!covered.has(row.rule) || row.rule === "avoid-low-level-calls") {
			others.set(row.rule, (others.get(row.rule) ?? 0) + 1)
		}
	}

	const text = [
		`Solhint ${solhint.version}, installed from npm in a scratch folder, with every rule of its security group except ${code("compiler-version")}, on the same held-out files. Functions are compared: a Solhint warning and a scra finding of the same category in the same function count as both.`,
		"",
		"| Risk | scra rule | Solhint rules | scra findings | Solhint warnings | Both | Only scra (actionable/intentional/wrong) | Only Solhint (functions) | Solhint warns on the rule's flagged example |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
		...table.map((row) => {
			const example = fixtures.get(row.scra) ?? []
			return `| ${row.category} | ${code(row.scra)} | ${row.solhint.map(code).join(", ") || "none"} | ${row.scraFindings} | ${row.solhintFindings} | ${row.both} | ${row.onlyScra} (${split(row.onlyScraLabels)}) | ${row.onlySolhintFunctions} | ${example.length > 0 ? `yes (${example.map(code).join(", ")})` : "no"} |`
		}),
		"",
		`Solhint obeys the projects' own ${code("solhint-disable")} comments: ${Object.entries(
			solhint.disables ?? {},
		)
			.map(([id, count]) => `${id} has ${count}`)
			.join(
				", ",
			)} in the analyzed files. scra has its own suppression comments and none of these projects use them.`,
		"",
		`For ${code("delegatecall")}, only ${code("avoid-low-level-calls")} warnings on a line with ${code("delegatecall")} or ${code("callcode")} count. Solhint's ${code("reentrancy")} rule only follows ${code("send")} and ${code("transfer")}, and ${code("avoid-suicide")} only the old name ${code("suicide")}.`,
		"",
		`scra rules with no Solhint equivalent, measured as "Solhint gives no warning of that risk on the rule's own flagged example": ${lacking.map(code).join(", ") || "none"}.`,
		"",
		"Other Solhint security warnings on the held-out files, with no scra rule:",
		"",
		...[...others].sort().map(([rule, count]) => `- ${code(rule)}: ${count}`),
	].join("\n")
	return { text, lacking }
}

/** Rules whose default severity was lowered after the freeze, from `freeze.json`. */
function loweredSeverities(freeze) {
	return new Map(
		(freeze?.afterFreeze ?? []).flatMap((item) =>
			(item.severities ?? []).map((change) => [change.rule, { ...change, date: item.date }]),
		),
	)
}

function gateSection(heldOutRules, severities, lacking, freeze) {
	const lines = []
	const lowered = loweredSeverities(freeze)
	const qualifying = heldOutRules.filter(
		(entry) =>
			lacking.includes(entry.rule) &&
			entry.labelled > 0 &&
			entry.actionable / entry.labelled >= 0.5,
	)
	lines.push(
		`Criterion: publish only if at least one rule that Solhint lacks is at least 50% actionable on the held-out set. Rules that Solhint lacks: ${lacking.map(code).join(", ") || "none"}.`,
		"",
		"| Rule Solhint lacks | Held-out findings | Labelled | Actionable | Actionable share | Meets 50% |",
		"| --- | --- | --- | --- | --- | --- |",
	)
	for (const rule of lacking) {
		const entry = heldOutRules.find((item) => item.rule === rule)
		lines.push(
			entry
				? `| ${code(rule)} | ${entry.findings} | ${entry.labelled} | ${entry.actionable} | ${pct(entry.actionable, entry.labelled)} | ${entry.labelled > 0 && entry.actionable / entry.labelled >= 0.5 ? "yes" : "no"} |`
				: `| ${code(rule)} | 0 | 0 | 0 | n/a | no |`,
		)
	}
	lines.push(
		"",
		`Result on this data: ${qualifying.length > 0 ? `met by ${qualifying.map((entry) => code(entry.rule)).join(", ")}` : "not met"}. This page reports the data; the decision is the owner's.`,
		"",
		"Default-high and default-critical rules on the held-out set, and rules whose default was lowered after it (a rule with fewer than half of its findings actionable is a candidate for a lower default severity):",
		"",
		"| Rule | Default severity | Held-out findings | Actionable share | Proposal |",
		"| --- | --- | --- | --- | --- |",
	)
	for (const [rule, severity] of Object.entries(severities)) {
		const change = lowered.get(rule)
		const isHigh = ["high", "critical"].includes(severity)
		if (!isHigh && !change) {
			continue
		}
		const entry = heldOutRules.find((item) => item.rule === rule)
		const share = entry && entry.labelled > 0 ? entry.actionable / entry.labelled : undefined
		const open = `lower the default to ${severity === "critical" ? "high or medium" : "medium"}`
		const proposal = change
			? `lowered from ${change.from} to ${change.to} on ${change.date} (applied)${isHigh && share !== undefined && share < 0.5 ? `; ${open} (not applied)` : ""}`
			: share === undefined
				? "no held-out findings: no data"
				: share >= 0.5
					? "keep"
					: `${open} (not applied)`
		lines.push(
			`| ${code(rule)} | ${change ? `${severity} (was ${change.from})` : severity} | ${entry?.findings ?? 0} | ${share === undefined ? "n/a" : pct(entry.actionable, entry.labelled)} | ${proposal} |`,
		)
	}
	return lines.join("\n")
}

function afterFreezeSection(freeze) {
	const changes = freeze?.afterFreeze ?? []
	if (changes.length === 0) {
		return "None. The rules are the ones of the freeze commit."
	}
	return [
		...changes.map(
			(item) => `- ${item.date}, commit ${code(item.commit)}: ${item.change} ${item.heldOut}`,
		),
		"",
		"To check this again, build the commit named at the top of this page and run:",
		"",
		"```sh",
		"node benchmarks/precision/run.mjs analyze --work <folder outside the repository>",
		"node benchmarks/precision/run.mjs check --work <same folder>",
		"```",
		"",
		"`check` fails when a labelled finding is gone or changed its severity or message, so the same counts with a passing `check` mean the same findings.",
	].join("\n")
}

function secondLabellingSection(second) {
	if (!second) {
		return "Not done yet."
	}
	const { published, second: other } = second.totals
	return [
		`${second.method} The two labellings agree on ${second.agreed} of ${second.findings} findings.`,
		"",
		"| Labelling | Actionable | Intentional | Wrong |",
		"| --- | --- | --- | --- |",
		`| Published | ${published.actionable} | ${published.intentional} | ${published.wrong} |`,
		`| Second | ${other.actionable} | ${other.intentional} | ${other.wrong} |`,
		"",
		`Neither labelling has an actionable finding, so the publish criterion below gives the same result with either. They differ on ${second.disagreements.length} findings:`,
		"",
		"| Corpus | Rule | Function | Published label | Second label |",
		"| --- | --- | --- | --- | --- |",
		...second.disagreements.map(
			(item) =>
				`| ${item.corpus} | ${code(item.rule)} | ${code(`${item.contract}.${item.function}`)} | ${item.published} | ${item.second} |`,
		),
		"",
		"The published labels were not changed.",
	].join("\n")
}

function heldOutUse(freeze) {
	const count = loweredSeverities(freeze).size
	return count === 0
		? "The held-out set was not used to change any rule."
		: `The held-out set was not used to change what any rule finds. After it was labelled, the default severity of ${count} rules was lowered because of it (see [Changes after the freeze](#changes-after-the-freeze)).`
}

export function buildReport({
	corpora,
	data,
	recall,
	mutation,
	solhint,
	freeze,
	second,
	tool,
	severities,
	date,
}) {
	const tuning = data.filter((item) => item.corpus.set === "tuning")
	const heldOut = data.filter((item) => item.corpus.set === "held-out")
	const heldOutRules = sumRules(heldOut.map((item) => perRule(item.rows)))
	const tuningRules = sumRules(tuning.map((item) => perRule(item.rows)))
	const hint = solhintSection(solhint, heldOut)
	const shas = (list) =>
		list
			.flatMap(({ corpus, result }) => [
				`- ${corpus.name}: ${corpus.url.replace(/\.git$/u, "")} at ${code(corpus.sha)}${corpus.tag ? ` (tag ${code(corpus.tag)})` : ""}`,
				...(result.submodules ?? []).map(
					(sub) => `  - submodule ${code(sub.path)} at ${code(sub.sha)}`,
				),
			])
			.join("\n")

	return `# Precision benchmark

<!-- Generated by node benchmarks/precision/run.mjs report. Do not edit. -->

This page measures how much of what \`scra\` reports on well-reviewed public code is useful, and how much
of known-vulnerable code it finds. The script in \`benchmarks/precision\` clones each project at a pinned
commit, runs the built CLI with \`--format json\`, and joins every finding to a hand-written label.

**No label on this page is a vulnerability claim about the named project.** The projects are well
reviewed. A label only says whether a \`scra\` finding would help a reviewer of that code.

- Tool: \`scra\` ${tool.version}, commit ${code(tool.commit)}
- Rules frozen at commit ${code(freeze?.toolCommit ?? "not frozen yet")}${freeze?.frozenOn ? ` on ${freeze.frozenOn}` : ""}
- Held-out set labelled once, after the freeze${freeze?.heldOutLabelledOn ? `, on ${freeze.heldOutLabelledOn}` : ""}
- Rule changes after the freeze: ${freeze?.afterFreeze?.length ?? 0} commit(s) (see [Changes after the freeze](#changes-after-the-freeze))
- Generated on ${date}

## Headline: held-out set

${heldOutUse(freeze)}

${headlineTable("Held-out set", heldOut)}

## Changes after the freeze

${afterFreezeSection(freeze)}

## Second labelling of the held-out set

${secondLabellingSection(second)}

## How the labels work

- **actionable**: what the finding says is true, and a reviewer should act on it or consciously accept it.
- **intentional**: what the finding says is true, but the design is deliberate, for example the delegatecall of a proxy.
- **wrong**: what the finding says is false, for example a check exists that the tool did not recognise.

Every label has a one-line reason that someone else can check against the code. Every critical and high
finding is labelled. For medium and low findings, each rule gets a seeded random sample of at most
${corpora.sampleSize} per corpus (seed ${code(corpora.sampleSeed)}); the tables show how many were labelled.
The labels are in \`benchmarks/precision/labels\`. Anyone can dispute an entry.

Order of work: run the tuning set, label it, change rules only for findings labelled wrong (each change
with a test), freeze the rules, then run and label the held-out set once. Problems seen on the held-out
set are listed for the owner, not fixed.

Lines of code are lines with something other than white space or a comment, in the analyzed files
(dependencies and excluded folders do not count).

## Corpora

${corpusTable(data)}

${shas(data)}
- ${corpora.recall.name}: ${corpora.recall.url.replace(/\.git$/u, "")} at ${code(corpora.recall.sha)}

## Held-out set: per rule

${ruleTable(heldOutRules, severities)}

## Tuning set

${headlineTable("Tuning set", tuning)}

${ruleTable(tuningRules, severities)}

Findings that the rule changes removed from the tuning set (they were labelled before the change):

${resolvedList(tuning)}

## Recall on SmartBugs Curated

${recallSection(recall)}

SmartBugs Curated was also used during tuning, to add support for \`var\` declarations of Solidity before
0.5, so these numbers are not held out.

## Guard-removal mutation test

In a scratch copy of each tuning corpus, every public or external state-changing function with its own
owner or role check (a modifier such as \`onlyOwner\`, \`onlyRole(..)\`, \`requiresAuth\` or \`restricted\`,
or a leading \`_checkOwner()\`-style call or caller check) loses that check, one function per file at a
time. The table counts how many of them \`missing-access-control\` then reports.

${mutationSection(mutation)}

## Side by side with Solhint

${hint.text}

## Publish criterion and default severities

${gateSection(heldOutRules, severities, hint.lacking, freeze)}

## Labels per rule and corpus

${labelCountTable(data)}

## Every labelled finding

${findingList(data)}

## Reproduce

\`\`\`sh
pnpm build
node benchmarks/precision/run.mjs analyze --work <folder outside the repository>
node benchmarks/precision/run.mjs check --work <same folder>
node benchmarks/precision/run.mjs recall --work <same folder>
node benchmarks/precision/run.mjs mutation --work <same folder>
node benchmarks/precision/run.mjs solhint --solhint-dir <folder with solhint installed> --work <same folder>
node benchmarks/precision/run.mjs report --work <same folder>
\`\`\`

See [benchmarks/precision/README.md](https://github.com/0xmrpinheiro/smart-contract-risk-analyzer-cli/blob/main/benchmarks/precision/README.md).
`
}
