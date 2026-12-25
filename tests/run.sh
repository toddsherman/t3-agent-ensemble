#!/usr/bin/env bash
# Disposable test harness. Fetches T3 and npm packages, never contacts AI providers.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
node "$here/audit.mjs"
node "$here/continuity.mjs"
if [[ -f "$here/objective.mjs" ]]; then node "$here/objective.mjs"; fi
if [[ -f "$here/activity.mjs" ]]; then node "$here/activity.mjs"; fi
if [[ -f "$here/capabilities.mjs" ]]; then node "$here/capabilities.mjs"; fi
if [[ -f "$here/okf.mjs" ]]; then node "$here/okf.mjs"; fi
if [[ -f "$here/activation.mjs" ]]; then node "$here/activation.mjs"; fi
# Historical B22 proposal copies include only the original workflow and report.
if [[ -f "$here/../pilot-time.mjs" ]]; then
  node "$here/measurement.mjs"
  node "$here/../field/accept.mjs" "$here/.."
  node "$here/../field/accept-providers.mjs" "$here/.."
  node "$here/field.mjs"
fi
engine=""
if [[ -n "${AE_PINNED_ENGINE:-}" ]]; then
  # Optional repeated local test runs can reuse a checkout from this exact
  # bootstrap. Never install into it, write test logs there, or remove it.
  engine=$(cd "$AE_PINNED_ENGINE" && pwd -P)
  test "$(git -C "$engine" rev-parse HEAD)" = 7d83e0cad934e53da313b1e4e410695d9706669d
  test -z "$(git -C "$engine" status --porcelain)"
  test -f "$engine/evals/workflow-authoring/grade.ts"
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/team-check.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
if [[ -z "${engine:-}" ]]; then
engine="$work/t3"
git -c advice.detachedHead=false clone --quiet --filter=blob:none --depth=1 --sparse \
  --branch v0.1.17 https://github.com/pingdotgg/t3code.git t3
test "$(git -C t3 rev-parse HEAD)" = 7d83e0cad934e53da313b1e4e410695d9706669d
git -C t3 sparse-checkout set apps/server/src packages evals/workflow-authoring
npm install --prefix "$work" --ignore-scripts --no-audit --no-fund --no-save \
  @effect/platform-node@4.2.0 @effect/platform-node-shared@4.2.0 effect@4.2.0 \
  @ff-labs/fff-node@0.11.0 @noble/hashes@1.8.0 get-east-asian-width@1.6.0 \
  character-entities@2.0.2 character-entities-legacy@3.0.0 micromark-util-decode-string@2.0.1 \
  proper-lockfile@4.1.2 remark-gfm@4.0.1 remark-parse@11.0.0 tar@7.5.22 \
  unicode-segmenter@0.17.3 unified@11.0.5
mkdir -p node_modules/@t3tools
for folder in "$PWD"/t3/packages/*; do
  if [[ -f "$folder/package.json" ]]; then
    pkg=$(node -p 'require(process.argv[1]).name' "$folder/package.json")
    case "$pkg" in
      @t3tools/*|effect-acp|effect-codex-app-server) ln -s "$folder" "node_modules/$pkg" ;;
    esac
  fi
done
fi
if [[ -f "$here/coordination.mjs" ]]; then node "$here/coordination.mjs" "$engine"; fi
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
# Each file owns its own temporary T3 profile. Keep serialized execution as
# the default for small hosts and allow independent suites on larger hosts.
run_suites() {
  for name in "$@"; do
    if [[ -f "$here/$name.mjs" ]]; then node "$here/$name.mjs" "$engine" || return 1; fi
  done
}
if [[ "${AE_TEST_PARALLEL:-0}" == 1 ]]; then
  run_suites verify >verify.log 2>&1 & p1=$!
  run_suites capacity recovery >capacity.log 2>&1 & p2=$!
  run_suites advanced resilience delivery >delivery.log 2>&1 & p3=$!
  status=0
  for pid in "$p1" "$p2" "$p3"; do wait "$pid" || status=1; done
  cat verify.log capacity.log delivery.log
  exit "$status"
fi
run_suites verify advanced capacity recovery resilience delivery
