# Contributing

Thanks for helping improve `scra`.

## Local setup

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm docs:examples
```

## Project layout

- `src/cli`: command wiring and process-facing behavior
- `src/core`: project detection, parsing, import resolution, config, suppression comments,
  contract model, and shared types
- `src/rules`: heuristic risk rules
- `src/reporters`: text, JSON, and HTML outputs
- `test/fixtures`: Solidity fixture projects for integration coverage

## Contribution expectations

- Keep the tool fully free and local-first
- Prefer deterministic heuristics over network-dependent features
- Add or update tests alongside rule and pipeline changes. A rule change adds rows
  to its table in `test/rules.test.ts`, both code to report and code to leave alone
- Contracts in `test/fixtures/typical-project` must stay free of findings
- Run `pnpm build` and `pnpm docs:examples` when the output changes, and commit the
  new files in `docs/examples`
- Document rule behavior and limitations when changing findings

## Continuous integration

CI runs on pull requests and pushes to `main`. It checks lint, types, tests,
the source build, the sample reports, and the documented quickstart. It does not publish to npm.
