# Changes

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). No version has
been released yet: there is no git tag and no npm package. `package.json` says `0.1.0`.

## Unreleased

### Added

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
