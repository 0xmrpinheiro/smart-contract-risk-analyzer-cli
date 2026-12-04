# Contract cases

Each case is a small contract with the findings that the analyzer should report for it:

```
=== name | ac:setOwner@high ~re:withdraw@medium
```

- The word before the colon is the rule, the word after it is the function.
- `~` marks a low-confidence finding. `@high` is the severity.
- `| gap` at the end marks a case the analyzer gets wrong today. The findings listed there are the right ones.

Rules: `ac` missing-access-control, `re` external-call-before-state-update, `sd` selfdestruct-usage,
`dc` delegatecall-usage, `txo` tx-origin-auth, `loop` unbounded-storage-loop,
`unc` unchecked-low-level-call, `rnd` weak-randomness.
