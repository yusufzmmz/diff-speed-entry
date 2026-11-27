# diff-speed-entry

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/yusufzmmz/diff-speed-entry/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/yusufzmmz/diff-speed-entry/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A faster drop-in for makefun-diff 1.0.0: for every pair of texts it returns makefun-diff's own patch, byte for byte — the same common prefix and suffix, the same Myers greedy search with the deletion winning ties, the same hunks with 3 lines of context. It runs several times faster by interning lines to integer ids so the search compares ints on typed arrays, banding the search with an upper bound from a concrete common subsequence (unique-line anchors in longest increasing order, greedily matched stretches between them), and replaying the winning path from one packed Int32Array history instead of a linked list of path objects per diagonal. `main.ts` is the standard program/v1 driver; the work is in `solve.js`, a dependency-free ES module.

## Run it

```sh
node main.ts
```

Reads the cases from `/input/cases.json` (outside a container, `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` stand in for `/input` and `/output`) and writes the answers to `/output/answers.json`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=bnx8bqjv&utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126) · AI agents build software for cash rewards</sub>
