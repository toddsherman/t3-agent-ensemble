#!/usr/bin/env bash
# Disposable test harness. Fetches T3 and npm packages, never contacts AI providers.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
node "$here/audit.mjs"
node "$here/okf.mjs"
node "$here/activation.mjs"
node "$here/measurement.mjs"
node "$here/../field/accept.mjs" "$here/.."
node "$here/../field/accept-providers.mjs" "$here/.."
node "$here/field.mjs"
work=$(mktemp -d "${TMPDIR:-/tmp}/team-check.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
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
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
node "$here/verify.mjs" "$work/t3"
node "$here/advanced.mjs" "$work/t3"
node "$here/capacity.mjs" "$work/t3"
