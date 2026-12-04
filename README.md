# Smart Contract Risk Analyzer (`scra`)

Flag common Solidity risk patterns before code review. `scra` runs locally on
Foundry, Hardhat, or plain Solidity projects and writes findings to the terminal,
JSON, or a standalone HTML report. It needs no account, API key, or RPC endpoint.

![Standalone HTML report for the bundled example, showing finding counts and severity filters](docs/examples/report-preview.png)

**Preview:** [Sample text report](docs/examples/plain-report.txt) ·
[Sample JSON](docs/examples/plain-report.json) ·
[HTML report source](docs/examples/plain-report.html). Download the HTML file
and open it in a browser to use the severity filters. The samples are from a
bundled test project, not a live deployment.

## Quick start

Use Node.js 22 or 24 and pnpm 10.28.2 (the version in `package.json`). If you
don't have pnpm, install it with `npm install --global pnpm@10.28.2`.
Build from source; an npm release is not available.

```sh
git clone https://github.com/0xmrpinheiro/smart-contract-risk-analyzer-cli.git
cd smart-contract-risk-analyzer-cli
pnpm install --frozen-lockfile
pnpm build
node dist/index.js analyze test/fixtures/plain-project/contracts/SafeVault.sol --no-color --html tmp/scra-report.html --json tmp/scra-report.json
```

Open `tmp/scra-report.html` in a browser. This example exercises both report
formats without findings at the default failure threshold. Installing
dependencies needs an internet connection; analyzing local code does not.

## Analyze your project

```sh
node dist/index.js analyze /path/to/project --html tmp/scra-report.html
node dist/index.js analyze /path/to/project --format json --no-color
node dist/index.js rules --no-color
```

Pass a `.sol` file or a folder; without one, the current folder is analyzed.
The `.sol` extension may be in capitals.
Install or vendor the target project's
Solidity dependencies first so imports can resolve. `--project auto` detects
Foundry and reads its remappings, detects a Hardhat project and looks for local
dependencies, or falls back to a plain Solidity layout. Override detection with
`--project foundry`, `--project hardhat`, or `--project plain`.

| Flag | Use |
| --- | --- |
| `--format text\|json` | Choose the output written to stdout (default: `text`). |
| `--json <path>` / `--html <path>` | Write a JSON or standalone HTML report. |
| `--min-severity <severity>` | Set the lowest severity shown in reports (default: `low`). |
| `--fail-on <severity>` | Set the severity that makes the command return exit code `1` (default: `critical`). |
| `--disable <rule-id>` | Switch off a rule. Can be repeated. |
| `--exclude <glob>` | Do not report files that match, such as `test` or `**/*.t.sol`. Can be repeated. Adds to the list in the config file. |
| `--include-deps` / `--no-include-deps` | Report findings in dependencies, or not. |
| `--strict` | Return exit code `2` when an import or a file could not be read, or a rule failed. |
| `--config <path>` / `--no-config` | Use another config file, or none. Only one of the two. |
| `--no-color` | Remove ANSI styling from text output. |
| `--version` | Print the version. |

Text output has color only in a terminal. `NO_COLOR` switches color off and
`FORCE_COLOR=1` switches it on. If both are set, `FORCE_COLOR` wins. `--no-color` wins
over both. Control characters and invisible characters in file names and source text are
shown as `\u{1b}` in text and HTML, and as `\u001b` in JSON.

`--json` and `--html` need two different files. They replace earlier reports and empty
files, but no other file. They never write to a `.sol` file, `scra.config.json`,
`foundry.toml`, `remappings.txt`, `package.json` or a Hardhat config.

Set `SCRA_DEBUG=1` to print the full error behind a short message to stderr. It can
contain absolute paths.

Severity levels are `low`, `medium`, `high`, and `critical`.

| Exit code | Meaning |
| --- | --- |
| `0` | No finding met the failure threshold. |
| `1` | At least one finding met it. Findings marked `low` confidence never count. |
| `2` | The command could not do its job: wrong usage or config, no code that could be parsed, output that could not be written, or an incomplete analysis with `--strict`. |

If the reader of a pipe stops early, as in `| head -1`, the rest of the output is
dropped and the exit code does not change.

### Files that are analyzed

The project root is the folder with `foundry.toml` or the Hardhat config, searched
upward from the target to the repository root (the nearest folder with `.git`). If there is
none, a folder with `remappings.txt` counts as a Foundry project. Otherwise the project
root is the analyzed folder.

Without a repository, the search stops below your home folder, the temporary folder and
the top of the disk, so that files of other projects or other people are not used.

`scra` searches the target folder for `.sol` files. It skips `node_modules` and `.git`
everywhere, and these folders when they are directly under the project root:

| Project | Skipped folders |
| --- | --- |
| Foundry | `artifacts`, `broadcast`, `cache`, `dependencies`, `out`, `script`, `test`, `lib`, and the folders in `libs`. The settings `broadcast`, `cache_path`, `out`, `script` and `test` in `foundry.toml` change these names. |
| Hardhat | `artifacts`, `cache`, `coverage`, `dependencies`, `dist`, `test` |
| Plain | `artifacts`, `cache`, `coverage`, `dependencies`, `dist`, `out` |

Folders with these names deeper in the project, such as `src/lib`, are analyzed. A folder
that holds the Foundry `src` folder is never skipped. To analyze a skipped folder, make it
the target. On Windows and macOS, upper and lower case are the same in these names.

Links to files and folders are followed, and each file is reported once. A link that
leads outside the repository is not searched and gives a warning; without a repository,
the project root is the limit. Code that is imported through a link into a dependency
folder or out of the project counts as a dependency.

The target and the settings files must be normal files or folders, not pipes or devices.

When the target folder contains other Foundry or Hardhat projects, the report names
them. Their code is reported, their dependencies are not, and the imports in them use
their own settings. For exact results, scan each of them separately.

### Dependencies and missing imports

Code in `node_modules`, `dependencies`, the Foundry `libs` folders, or outside
the project root is read to follow inherited code and helpers, but it is not
reported. Use `--include-deps` to change that.

Remappings come from `remappings.txt` and `foundry.toml`. The longest matching context
wins, then the longest prefix. The remappings of a library are used for the imports in
that library. If `FOUNDRY_PROFILE` is set, its settings replace the ones in the default
profile. Only `.sol` files are opened for an import.

When an import or a file cannot be read, or a rule fails, the rest is still analyzed and
the report says `ANALYSIS INCOMPLETE` (`"complete": false` in JSON). Use `--strict` in CI
so that this does not pass unnoticed.

### Config file

Put `scra.config.json` in the analyzed folder or in a folder above it, up to the
repository root, or up to the project root when there is no repository. The nearest one is
used, and the report names it. It must be UTF-8. All keys are optional. Command-line flags
win, except that `--exclude` adds to `exclude`.

Paths in `exclude` are relative to the folder of the config file. Paths in `--exclude` are
relative to the project root. Patterns know `*`, `**` and `?`. A pattern that cannot match,
such as `/A.sol`, `../x`, `{A,B}.sol` or `!A.sol`, is an error. On Windows and macOS,
patterns ignore upper and lower case.

```json
{
  "exclude": ["test", "**/mocks"],
  "rules": {
    "weak-randomness": "off",
    "unbounded-storage-loop": { "severity": "low" }
  },
  "failOn": "high",
  "minSeverity": "low",
  "includeDependencies": false
}
```

### Suppression comments

```solidity
// scra-disable-next-line delegatecall-usage -- the target is set once, in the constructor
(bool ok, ) = implementation.delegatecall(data);
target.call(data); // scra-disable-line unchecked-low-level-call
```

Without a rule id, the comment covers every rule on that line. Only `//` comments count,
not text inside strings or block comments. A comment with an unknown rule id gives a note.

### What reports show

Reports show how many findings were suppressed, how many files were excluded, and which
rules were switched off. In JSON, these are:

| Field | Meaning |
| --- | --- |
| `complete` | `false` when some code could not be read or a rule failed. |
| `warnings` | Problems and notes, each with `kind`, `file` and `detail`. Notes (`nested-project`, `unknown-rule`) do not change `complete`. |
| `suppressed` | Number of findings hidden by comments. |
| `excludedFiles` | Number of files that were read, but not reported because of `exclude`. |
| `disabledRules` | Ids of the rules that were switched off. |
| `summary` | Counts of all findings, also those below `--min-severity`. |
| `findings`, `rulesTriggered` | Only findings at or above `--min-severity`. |

## Scope and limitations

The rules flag source patterns for human review. They can produce false
positives or miss issues. The CLI does not verify deployed bytecode, run or prove
anything about the code, or replace a professional review.

Some rules rely on names, because source code alone does not say who is trusted:

- When the code of a modifier or a base contract is missing, names such as `onlyOwner`
  or `_checkRole` count as access checks. The names `nonReentrant`,
  `initializer` and `onlyInitializing` count even when the code is there: the first has to
  write something, the second to check and write something, the third to check something.
- Names such as `owner`, `roles` or `balances` help decide how serious a finding is, and
  whether there is one.
- A list that anyone can join still counts as a check. So does a check of the caller against
  any stored address: owning item 1 counts for code that changes item 2.
- Inherited code, internal helpers, libraries and simple assembly are followed, but only to
  a limited depth. Code beyond that may be missed or reported by mistake. Ignored
  call results and weak randomness inside assembly are mostly missed.
- Payouts to a fixed stored address are not reported, even when anyone can start them.
- When the caller pays something, the analyzer does not compare it with what the caller
  gets. Paying 1 wei for the whole balance is not reported.

The cases in [test/cases](test/cases/README.md) show what is reported today. Those marked
`gap` are known mistakes.

The parser is a third-party library. It is slow on deeply nested brackets: 100 levels
take a few seconds, 400 levels close to a minute. Code that is nested about a thousand levels
deep may take minutes or not be analyzed at all, and the output says so. A file must be
UTF-8; other encodings may not parse.

## Development

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm docs:examples
```

See [Changes](CHANGELOG.md) for what is different from earlier versions and
[Contributing](CONTRIBUTING.md) for the project layout. Licensed under
[GPL-3.0-or-later](LICENSE).