# Smart Contract Risk Analyzer (`scra`)

`scra` reads Solidity source code and flags common risk patterns, so that a person can
look at them before code review. It is a first pass before review, not an audit.

- [Sample HTML report](examples/plain-report.html): open it to try the severity filters.
  The sample is from a bundled test project, not a live deployment.
- [Sample text report](examples/plain-report.txt) and [sample JSON](examples/plain-report.json).
- [Source code, install steps and limits](https://github.com/0xmrpinheiro/smart-contract-risk-analyzer-cli)
- [Precision benchmark](precision.md): how many findings were useful on well-reviewed public
  code, recall on known-vulnerable code, and a comparison with Solhint.

## Rules

Each page says what the rule flags, what it does not flag, and shows a flagged and a
quiet example.

- [`delegatecall-usage`](rules/delegatecall-usage.md)
- [`selfdestruct-usage`](rules/selfdestruct-usage.md)
- [`external-call-before-state-update`](rules/external-call-before-state-update.md)
- [`unchecked-low-level-call`](rules/unchecked-low-level-call.md)
- [`tx-origin-auth`](rules/tx-origin-auth.md)
- [`missing-access-control`](rules/missing-access-control.md)
- [`weak-randomness`](rules/weak-randomness.md)
- [`unbounded-storage-loop`](rules/unbounded-storage-loop.md)
