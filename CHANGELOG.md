# Changes

## Changes from earlier versions

Read this if you used a version before the config file and `--strict` existed.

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
