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
| `--exclude <glob>` | Do not report files that match, such as `test` or `**/*.t.sol`. Can be repeated. |
| `--include-deps` | Also report findings in dependencies. |
| `--strict` | Return exit code `2` when an import or a file could not be read. |
| `--config <path>` / `--no-config` | Use another config file, or none. |
| `--no-color` | Remove ANSI styling from text output. |

Severity levels are `low`, `medium`, `high`, and `critical`.

| Exit code | Meaning |
| --- | --- |
| `0` | No finding met the failure threshold. |
| `1` | At least one finding met it. Findings marked `low` confidence never count. |
| `2` | The command could not do its job: wrong usage or config, no code that could be parsed, a report that could not be written, or incomplete code with `--strict`. |

### Dependencies and missing imports

Code in `node_modules`, `dependencies`, the Foundry `libs` folders, or outside
the project root is read, so that inherited code is understood, but it is not
reported. Use `--include-deps` to change that.

When an import or a file cannot be read, the rest is still analyzed and the report
says `ANALYSIS INCOMPLETE` (`"complete": false` in JSON). Use `--strict` in CI so
that this does not pass unnoticed.

### Config file

Put `scra.config.json` in the project root (the folder with `foundry.toml` or the
Hardhat config, otherwise the folder you analyze). All keys are optional, and
command-line flags win.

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

Without a rule id, the comment covers every rule on that line. Reports show how
many findings were suppressed.

## Scope and limitations

The rules flag source patterns for human review. They can produce false
positives or miss issues. The CLI does not verify deployed bytecode, run or prove
anything about the code, or replace a professional review.

## Development

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm docs:examples
```

See [Contributing](CONTRIBUTING.md) for the project layout. Licensed under
[GPL-3.0-or-later](LICENSE).