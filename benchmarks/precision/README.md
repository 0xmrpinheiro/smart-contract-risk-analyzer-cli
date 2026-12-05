# Precision benchmark

This folder measures how useful `scra` findings are on well-reviewed public code, and how much
of known-vulnerable code it finds. The results are in [docs/precision.md](../../docs/precision.md).

No label in this folder is a vulnerability claim about the named project. A label only says
whether a `scra` finding would help a reviewer of that code.

## Files

| File | What it holds |
| --- | --- |
| `corpora.json` | Each project: git URL, tag, commit, the folder to analyze, excluded folders, and whether it is in the tuning or the held-out set. Also SmartBugs Curated for recall. |
| `labels/<corpus>.json` | One entry per finding, keyed by rule id, path, contract, function and ordinal, with the finding's severity and message, a label and a one-line reason. `resolved` lists labelled findings that a rule change removed. |
| `baseline.json` | The number of findings labelled `wrong` per corpus and rule. The check fails when it rises. |
| `freeze.json` | The commit whose rules the held-out set was measured with, and any rule change made after it. |
| `second-labelling.json` | The result of a second, blind labelling of the held-out findings. |
| `run.mjs`, `lib/` | The script. Plain Node.js; it uses the Solidity parser that `scra` itself uses. |

## Run it

Build first. The work folder holds the clones and must be outside the repository. Nothing in
it is committed.

```sh
pnpm build
node benchmarks/precision/run.mjs analyze --work ../scra-bench
node benchmarks/precision/run.mjs check --work ../scra-bench
```

`analyze` clones each project at its pinned commit (only `git clone`, `git fetch` and
`git submodule update`; nothing from the clones is built, installed or run) and runs
`node dist/index.js analyze <target> --format json --no-config --exclude <folder>...` in it.
Uniswap v4-core is cloned with its `lib/` submodules and analyzed as a whole Foundry project,
so remappings and the dependency rules are used.

`check` fails when:

- a finding has no entry in its labels file;
- a critical or high finding (or a medium or low finding in the sample) has no label;
- a labelled finding is no longer reported (it also says when the analysis was incomplete,
  `complete=false`, which can explain it);
- a finding keeps its key but its severity or message changed, so the label may belong to
  another finding (for example when a new finding earlier in the same function shifts the
  ordinals);
- the number of `wrong` findings of a rule rises above `baseline.json`.

A finding that only moved to another line keeps its label.

The workflow `.github/workflows/precision.yml` runs `analyze` and `check` every week and on pull
requests. It only reports: the `all checks passed` job in `ci.yml` does not need it, so a failing
run does not block a merge.

The full report needs three more measurements:

```sh
node benchmarks/precision/run.mjs recall --work ../scra-bench
node benchmarks/precision/run.mjs mutation --work ../scra-bench
node benchmarks/precision/run.mjs solhint --solhint-dir ../solhint --work ../scra-bench
node benchmarks/precision/run.mjs report --work ../scra-bench
```

Solhint is not a dependency of this repository. Install the version the report names into its
own folder first:

```sh
mkdir ../solhint
cd ../solhint
npm init -y
npm install --ignore-scripts solhint@6.2.5
```

## Labels

- `actionable`: what the finding says is true, and a reviewer should act on it or consciously
  accept it.
- `intentional`: what the finding says is true, but the design is deliberate.
- `wrong`: what the finding says is false, for example a check exists that the tool did not
  recognise.

Every label needs a `reason` of one line that someone else can check against the code. Every
critical and high finding is labelled. For medium and low findings, each rule gets a seeded
random sample of at most 40 per corpus; findings outside the sample have the label `unsampled`.

A second labeller labelled the 27 held-out findings blind, without the published labels or
reasons. The two agree on 21 of 27. Both have 0 actionable, 20 intentional and 7 wrong, so the
publish criterion in the report gives the same result with either. They differ on six
`missing-access-control` findings, three each way. The second labeller said intentional where the published label is
wrong for Uniswap v3-core `UniswapV3Pool.flash` and Uniswap v4-core `PoolManager.take` and
`mint`. It said wrong where the published label is intentional for Uniswap v4-core
`PoolManager.modifyLiquidity`, `swap` and `donate`. The published labels were not changed.
`second-labelling.json` holds the result.

When a rule change adds or removes findings:

```sh
node benchmarks/precision/run.mjs analyze --work ../scra-bench
node benchmarks/precision/run.mjs sync --work ../scra-bench --why "what changed"
```

`sync` adds new findings with the label `todo` (or `unsampled`) and moves labelled findings
that are gone to `resolved`. It stops and writes nothing when a labelled finding changed its
severity or message. Then run it again with `--relabel`: those findings get the label `todo`,
and the old label is kept under `previous` to help the relabelling. Replace each `todo`, then
run `check`. If a change adds findings
labelled `wrong`, update `baseline.json` with `baseline` in the same pull request, so that the
rise is visible in review.

## Order of work

The tuning set (OpenZeppelin Contracts and Solmate) may be used to change rules. The held-out
set (Uniswap v3-core, Safe smart account and Uniswap v4-core) was run and labelled once, after
the rules were frozen at the commit in `freeze.json`. Do not change rules because of a held-out
finding; list the problem for the owner instead. When the rules change later, the held-out
numbers in the report are no longer held out: say so, or add a new held-out project.

One rule change came after the freeze, from a code review with made-up contracts, not from a
held-out finding: a caller check in a loop body no longer covers the body when `break`,
`continue` or `return` can leave it before the check, and a pre-0.5 `var` of a contract type
is a copy, not a storage pointer. `freeze.json` lists it under `afterFreeze`. `analyze` and
`check` on all five corpora give the same findings as at the freeze, so the held-out numbers
did not change.

Later, with the owner's approval, three default severities were lowered because the held-out set
had no actionable finding for them: `missing-access-control` high to medium (its less-sure findings
medium to low), `external-call-before-state-update` high to medium, and `delegatecall-usage`
critical to high. The findings themselves did not change, only their severity. The `severity`
fields in `labels/` were updated to match, and `freeze.json` lists the change under `afterFreeze`,
with the old and new defaults under `severities`. The report shows them in its default severity table.
