# One rule, two spellings

The starter implementation deliberately fails the check. It lowercases a series title, but it misses leading spaces and the difference between the single character Ⅱ and the two letters II.

From the root of this repository, create a **new** project alongside it. Use a fresh name if the destination exists.

```sh
(
  set -eu
  mkdir ../series-demo
  mkdir ../series-demo/.t3
  cp examples/series/agent-ensemble.json ../series-demo/.t3/
  cp examples/series/*.mjs ../series-demo/
  cd ../series-demo
  git init -q -b main
  git add -- .t3/agent-ensemble.json series.mjs check-series.mjs
  git commit -m "Pin the series checks and starter code"
)
```

Open the new project in T3. The [first-run command](../../README.md#try-it-on-a-disposable-project) asks for a change to `series.mjs` alone. It leaves the starter branch intact. Inspect the returned branch and its final verification. Run `node check-series.mjs .` in a checkout of the candidate to repeat the assertions.
