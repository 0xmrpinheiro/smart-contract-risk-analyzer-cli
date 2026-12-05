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
pnpm docs:rules
```

## Project layout

- `src/cli`: command wiring and process-facing behavior
- `src/core`: project detection, parsing, import resolution, config, suppression comments,
  contract model, and shared types
- `src/rules`: heuristic risk rules
- `src/reporters`: text, JSON, HTML and SARIF outputs
- `test/fixtures`: Solidity fixture projects for integration coverage
- `test/fixtures/rule-examples`: one flagged and one quiet example per rule, shown in
  `docs/rules`
- `test/fixtures/sarif`: a copy of the official SARIF 2.1.0 schema, for the SARIF tests

## Contribution expectations

- Keep the tool fully free and local-first
- Prefer deterministic heuristics over network-dependent features
- Add or update tests alongside rule and pipeline changes. A rule change adds rows
  to its table in `test/rules.test.ts`, both code to report and code to leave alone
- Contracts in `test/fixtures/typical-project` must stay free of findings
- Run `pnpm build` and `pnpm docs:examples` when the output changes, and commit the
  new files in `docs/examples`
- Document rule behavior and limitations when changing findings: update the `docs` text of
  the rule, run `pnpm docs:rules`, and commit `docs/rules` and `README.md`

## Continuous integration

CI runs on pull requests, pushes to `main`, and once a week. It runs on Linux, macOS and
Windows with Node.js 22 and 24, and on Linux with Node.js 22.12. It checks lint, types, tests, the source build, the
packed package, the sample reports, the rule pages, and the README commands, run on the
packed package installed with `npm install --global`. It audits the dependencies. The
`all checks passed` job needs all the others.

## Releases

1. In one pull request, set the new version in `package.json`, run `pnpm build` and
   `pnpm docs:examples`, update the version in the README (the install and first-run output,
   and the pinned version in the code-scanning workflow), and move the `Unreleased` notes in
   `CHANGELOG.md` under the new version.
2. After it is merged, tag the merge commit, such as `git tag -a v0.2.0 -m 0.2.0`, and push
   the tag. `.github/workflows/release.yml` checks that the tag matches `package.json`, runs
   the checks and publishes to npm with trusted publishing and provenance. It skips a version
   that is already on npm.
3. Create the GitHub release from the tag, with the notes from `CHANGELOG.md`.
