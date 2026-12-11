# Changes

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Each version
is a git tag with a GitHub release. From 0.1.1, each version is also on npm as
[`smart-contract-risk-analyzer`](https://www.npmjs.com/package/smart-contract-risk-analyzer).

## Unreleased

### Fixed

- `missing-access-control` no longer reports a token's `transfer` and `transferFrom` that use
  the contract's own math helpers, as in `_balances[from] = safeSub(_balances[from], amount)`:
  a helper that subtracts now counts as a subtraction, as `x.sub(y)` of a library did. A
  function that runs once also counts as checked when a modifier checks the flag, as in
  `modifier onlyOwnerOrBeforeInit { require(msg.sender == owner || !initialized); _; }`, or
  when it sets the flag inside `if (!initialized)`. A function that only sets that flag, as
  `pause() whenNotPaused { paused = true; }` does, is still reported. Found on the KlaytnToken
  bridge contract, which had 7 wrong findings.

## 0.2.0 - 2026-12-10

Fewer missed problems and fewer wrong findings. Most of the known gap cases now pass, and
`missing-access-control` recognises more access checks and compares what the caller pays
with what the caller gets.

### Fixed

- Most of the known gap cases in `test/cases` now pass (#13). `unchecked-low-level-call`
  reports a call result that inline assembly pops or never reads. `weak-randomness` follows
  block values through helpers and inline assembly, and reports a hash of them that is
  stored, returned, compared or shifted. `tx-origin-auth` follows `tx.origin` through helpers
  and modifier arguments. `external-call-before-state-update` no longer counts a counter it
  never checks as a lock, and `unbounded-storage-loop` accepts a list whose every push is
  capped. `missing-access-control` tells an access check from a test that checks nobody,
  reports rights given to others, `_mint` and `_burn` of a missing standard token, payouts
  from a record the caller picks, a check in a loop over a list that may be empty, a
  `_msgSender()` that reads the sender from the calldata, and the facets of a diamond. A
  payout of the caller's own record and a check inside a loop before a `break` are no longer
  reported.
- `missing-access-control` recognises more access checks (#14): one of several results of a
  helper such as `canCall`, a named role check that lets anyone in for a public role, an
  operation that the caller scheduled or that a timelock has ready, an account that agrees
  through a callback that is told who calls (an ERC-3156 flash loan), an allowance kept in a
  transient slot or worked out by `allowance()`, a check passed to a helper that only joins
  what it is given (MakerDAO's `either`), a loop that an earlier check makes run, and a swap
  that keeps the contract's balances above its stored reserves. Checks are followed through
  eight helpers instead of six. The 11 findings in OpenZeppelin that were labelled wrong are
  no longer reported.
- `missing-access-control` compares what the caller pays with what the caller gets (#15). A
  payment covers only an amount that is made of it, so paying 1 wei for the whole balance, a
  fee followed by an amount the caller picks, and a fee that lets the payer pick a setting
  such as `price` are reported. A batch whose values have to add up to `msg.value` stays
  covered, as in OpenZeppelin's `ERC2771Forwarder.executeBatch`, and so does a prize that a
  draw of block values decides. Sending the whole balance only when it is less than an amount
  owed counts as sending that amount, as MasterChef's `safeSushiTransfer` does.
- `missing-access-control` reports, as a low finding, a payout to a stored address that anyone
  can start and send again (#15): an amount that the caller picks, or one worked out from
  stored values that the function does not update, such as fees that are never zeroed.

## 0.1.1 - 2026-12-05

The first release on npm. The analyzer is the same as in 0.1.0: only the version it reports
changed.

### Added

- The package is on npm as `smart-contract-risk-analyzer`. `npm install --global
  smart-contract-risk-analyzer` installs the `scra` command, and `npx
  smart-contract-risk-analyzer` runs it without installing. The npm package named `scra` is
  a different project.
- `.github/workflows/release.yml` publishes a version tag to npm with trusted publishing and
  provenance, after it checks that the tag matches `package.json`.

### Changed

- The README installs `scra` from npm, keeps building from source as an option, and the
  first run analyzes a contract that the reader saves as `Bank.sol`. The code-scanning
  workflow runs a pinned version from npm instead of building from source.
- CI installs the packed package with `npm install --global` and runs the README commands
  with it.

## 0.1.0 - 2026-12-05

The first release.

### Added

- A precision benchmark in `benchmarks/precision` and its results in `docs/precision.md`. It
  clones pinned public projects, runs the CLI on them and joins each finding to a hand-written
  label (actionable, intentional or wrong). OpenZeppelin Contracts and Solmate were used to tune
  the rules; Uniswap v3-core, Safe smart account and Uniswap v4-core were labelled once after the
  rules were frozen. It also measures recall on SmartBugs Curated, removes owner and role checks
  to see whether `missing-access-control` notices, and compares with Solhint's security rules.
  A separate workflow runs it every week and on pull requests. It only reports: its own run
  fails when a finding has no label, a labelled finding changed or is gone, or the number of
  wrong findings rises, but it is not part of `all checks passed`, so it does not block a merge.
- SARIF 2.1.0 output for GitHub code scanning: `--sarif <path>` writes a file and
  `--format sarif` writes to stdout. Each rule has its summary, suggested fix, a link to
  its rule page and a `security-severity`. A finding whose severity differs from the
  rule's default (from the rule or a config override) gets the rule id `<rule-id>/<severity>`. Each finding points at one line,
  such as the function signature or the loop header. An incomplete analysis sets
  `executionSuccessful` to `false` and lists the problems. Tests check the output against
  the official SARIF 2.1.0 schema. The README shows a workflow that uploads the file; an
  upload has not been tested yet.
- A page for each rule in `docs/rules`, and a rules table in the README. `pnpm docs:rules`
  writes them from the rules' own text and from small example contracts in
  `test/fixtures/rule-examples`. Tests check that each flagged example gives a finding of
  its rule and that each other example gives none. CI fails when the pages are out of date.
- A "First run" section in the README. CI checks that its output stays the same.
- Issue forms for false positives and missed problems, and a link for private security
  reports.
- CI runs on Linux, macOS and Windows with Node.js 22 and 24, and on Linux with Node.js
  22.12. It runs the README commands, audits the dependencies, and runs every week. One
  job, `all checks passed`, needs all the others.
- Dependabot updates for npm packages and GitHub Actions, once a week, in groups.
- `prepack` builds the command, so a packed package always has `dist`.

### Changed

- **Three rules have a lower default severity.** `missing-access-control` is now `medium`
  (was `high`), and its less-sure findings, with `low` confidence, are now `low` (were
  `medium`), so they stay one step below. `external-call-before-state-update` is now
  `medium` (was `high`). `delegatecall-usage` is now `high` (was `critical`); its
  findings keep their own ratings, so a delegatecall to an address the caller picks, which
  anyone can reach, is still `critical`. Why: on the held-out set of the precision
  benchmark, none of their findings was actionable (0 of 18, 0 of 4 and 0 of 4). The rules
  find the same code as before; only the severity changed. Effects:
  - The default `--fail-on critical` gives the same exit code as before.
  - `--fail-on high` (or `"failOn": "high"`) no longer fails on `missing-access-control`
    or `external-call-before-state-update` findings. Use `--fail-on medium` for that.
  - `--min-severity high` now hides those findings, and `--min-severity medium` hides the
    less-sure `missing-access-control` findings.
  - SARIF: the rules `missing-access-control` and `external-call-before-state-update` keep
    their ids, with a lower level and `security-severity`. Some findings get a new rule id:
    less-sure `missing-access-control` findings are now `missing-access-control/low` (was
    `missing-access-control/medium`), a `delegatecall-usage` finding rated `high` is now
    `delegatecall-usage` (was `delegatecall-usage/high`), and one rated `critical` is now
    `delegatecall-usage/critical` (was `delegatecall-usage`). GitHub tracks alerts by rule
    id, so after the next upload, alerts under an old id close and open again under the new
    one.
- `missing-access-control` no longer reports two kinds of checked functions that it reported
  before. A check of the caller inside a loop body now covers what that body does, as in
  `for (..) { _burn(id, msg.sender); token.transfer(to, id); }`, unless `break`, `continue`
  or `return` in the body can leave it without the check. Then the body is still reported,
  also when the check comes first (a known false positive). A test that the caller is not
  zero no longer hides the rest of a condition, as in OpenZeppelin's
  `auth != address(0) && owner != auth && ..`. Both were found by the precision benchmark.
- Before Solidity 0.5, `var x = s[k]` made `x` point into storage when `s[k]` is a struct,
  array or mapping, and a copy for other values, such as a contract. The rules now read it that
  way, so `external-call-before-state-update` reports a write through such a `var` after a
  low-level call.
- The tests use three new development tools, `ajv`, `ajv-draft-04` and `ajv-formats`, to
  check the SARIF output. `pnpm audit` still reports no known advisories.
- `--version` prints the version from `package.json`. Before, it was a copy in the code.
- The development tools are newer: vitest 5, vite 8, tsup 9 and tsx 4.23. `pnpm audit`
  reports no known advisories. The runtime dependencies did not change.
- `LICENSE` now holds the full text of the GNU GPL version 3. The license is still
  `GPL-3.0-or-later`.
- The README is rebuilt around what the tool flags, its limits, installing from source,
  a first run, and the supported Node.js versions. The note on parser speed now names the
  slow case, deeply nested round brackets.
- Node.js 22.12 or newer is required. Before, `engines` said 22, but the build fails on
  22.0.

### Changes on main since the first scaffold

Read this if you used the code from the first scaffold, before the config file and
`--strict` existed.

What is new:

- The rules work on the parser's real syntax tree. Before, they looked for node names
  that the parser does not produce, so plain assignments were never seen and every `for`
  loop was reported. They now share one model of state writes, caller checks, inheritance
  and internal calls.
- A config file (`scra.config.json`), suppression comments, and the flags `--strict`,
  `--disable`, `--exclude`, `--include-deps`, `--config`, `--no-config` and `--version`.
- `NO_COLOR`, `FORCE_COLOR` and `SCRA_DEBUG`.
- CI checks that the sample reports in `docs/examples` are up to date.

Check your CI first:

- **A missing import or a broken file no longer gives exit code `2`.** The rest is
  analyzed, the report says `ANALYSIS INCOMPLETE`, and the exit code is `0` or `1`. CI that
  relied on `2` will now pass. Add `--strict` to get `2` again.
- Findings with `low` confidence never give exit code `1`.
- Findings in dependencies are not reported. Use `--include-deps` to see them.
- `--json` and `--html` refuse to write to a `.sol` file or a project file, and to replace
  a file that is not a scra report.
- Node.js 22 or newer is required.

The JSON report:

- `score` is gone.
- `summary` counts all findings, also those that `--min-severity` hides.
- `target`, `projectRoot` and `filePath` are relative paths, not absolute ones.
- New fields: `schemaVersion`, `config`, `complete`, `warnings`, `suppressed`,
  `excludedFiles` and `disabledRules`. Findings have `endLine` and `endColumn`.

Which files are analyzed:

- Folders such as `test` and `lib` are skipped only directly under the project root.
  Deeper ones, such as `src/lib`, are now analyzed. `node_modules` and `.git` are skipped
  everywhere.
- The search for the project root stops at the repository. Without a repository, it stops
  below the home folder, the temporary folder and the top of the disk.
- `--project foundry` and `--project hardhat` also search upward for the project root.
- Links to files and folders are followed.
- The folder names in `foundry.toml` are used.

Other changes:

- Text output has color only in a terminal.
- The package has no `main` and `types` anymore. It is a command, not a library.
- Error messages do not contain absolute paths.
