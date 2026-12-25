---
type: guide
title: Operating Agent Ensemble
description: Installation, safe recovery and verification for the public preview.
---
# Operating the preview

## Trust and scope

Install only after reading the workflow. T3 runs it locally with access to Git, the filesystem and configured agents. Use trusted repositories, trusted checks and repository-scoped credentials. Worktrees isolate edits but share the Git object database. Never treat them as security boundaries.

The default paths assume the standard T3 profile. For a custom profile, use the same `T3CODE_HOME` for the server and reports, and check the server's workflow directory. The optional chat enrollment helper assumes the default location. T3 must be able to find Node 26 for the pinned checks. Desktop notification requests use macOS. Look in the journal for the actual routing events.

## Install

Use a clean checkout of `main`. Enable **Settings → Labs → Workflows** in T3. Review the model and provider IDs at the top of [agent-ensemble.ts](../agent-ensemble.ts) and adjust them to match the accounts you want to use. The [starter policy](../examples/concurrency.json) enables Codex and Claude Agent only, with a shared ceiling of two. Set unwanted providers to zero. An enabled provider may receive files and project context.

From the repository root, use these commands for a **fresh default profile**. They refuse an existing definition, helper directory or policy. Keep the older `team-pilot` directory name for the scheduler settings.

```sh
/bin/sh <<'INSTALL_ENSEMBLE'
  set -eu
  umask 077
  root="$HOME/.t3"
  for file in "$root"/workflows/agent-ensemble*.ts "$root"/workflows/ensemble-21 \
    "$root"/team-pilot/concurrency.json "$root"/agent-ensemble
  do
    if test -e "$file" || test -L "$file"; then
      echo "Review the existing installation at $file" >&2
      exit 1
    fi
  done
  mkdir -p "$root/workflows/ensemble-21" "$root/team-pilot" "$root/agent-ensemble/lib"
  cp examples/concurrency.json "$root/team-pilot/concurrency.json"
  cp lib/*.mjs "$root/workflows/ensemble-21/"
  cp lib/activity.mjs lib/continuity.mjs "$root/agent-ensemble/lib/"
  cp lib/batches.mjs lib/local-pool.mjs lib/capabilities.mjs pilot-activation.mjs "$root/agent-ensemble/"
  sed 's|"\./lib/|"./ensemble-21/|g' agent-ensemble.ts >"$root/workflows/.ensemble-21.tmp"
  mv "$root/workflows/.ensemble-21.tmp" "$root/workflows/agent-ensemble-v21.ts"
INSTALL_ENSEMBLE
```

Check for `agent-ensemble` version 21 and `agent-ensemble-watch` version 6 in T3. An idle sweep uses no agents. See [Continuing across upgrades](#continuing-across-upgrades) before updating an existing profile.

For the optional [chat skill](../skills/ensemble/SKILL.md), install the `ensemble` folder under the skills directory of your chosen agent, for example `~/.codex/skills/ensemble/SKILL.md` for Codex. Start a fresh T3 chat in a clean registered Git project and select **/skill:ensemble**. A one-off request leaves project enrollment unchanged. You can also [start from the CLI](../README.md#try-it-on-a-disposable-project).

## Choosing a split

- `strategy: "auto"` lets the planner choose. `"solo"` keeps one writer.
- `"investigate"` gives parallel readers separate questions, then one writer combines their findings.
- `"team"` assigns distinct files to several workers. Give one owner any rule whose meaning must be identical in multiple files. Depending on the plan, a later worker can start as soon as its named prerequisites are accepted.

The plan review is on by default. Ask for a revision in the review prompt and check the replacement before proceeding. `confirmPlan: false` permits unattended implementation. Start with review enabled.

## Capabilities and local tools

Before approval, review what each assignment and the final check need. The workflow combines declared capabilities with hints from the goal and checks. It lists candidate execution paths, alternatives, estimated memory reservations and missing capabilities. It checks the actual route again at dispatch. A tool on the host still needs permission in the agent session. If access is missing, unrelated work can continue. A change to the approved evidence requires a decision.

The [inventory](../lib/capabilities.mjs) distinguishes native model access from host tools and local inference. A local code model behind OpenCode and a local tool an agent can call are separate paths. For example, automated transcription can provide words. Speaker matching, signal measurements, direct audio interpretation and human listening each require their own evidence.

The optional local inventory reads `$T3CODE_HOME/agent-ensemble/MODELS.md` (default `~/.t3/agent-ensemble/MODELS.md`). Put one model directory name in the first column of each Markdown table row. It checks working copies under `~/Local Models` on the internal device. A listing alone cannot enable inference. No model is downloaded or served by setup.

The [offline speech probe](../lib/probe-local.mjs) is specific to a pinned Parakeet model, oMLX installation and public whisper.cpp speech fixture on macOS. Review those prerequisites in the inventory before running `node lib/probe-local.mjs` from the repository. An exact match demonstrates English transcription of that fixture. Adding `--record` permits on-demand renewal of that same check after 24 hours. Removing the private `parakeet-probe.json` grant under the profile’s `agent-ensemble` directory revokes renewal. The scheduler accounts for local memory reservations, but other applications can still change memory pressure.

Additional operator-tested routes use an optional private `agent-ensemble/capabilities.json` under the T3 profile. Use an owner-only file and check the [synthetic examples](../tests/capabilities.mjs) for the target, proof, expiry and fingerprint requirements. Treat unverified paths as unavailable. Never commit actual receipts.

## Capacity and recovery

Review the route table near the top of [the workflow](../agent-ensemble.ts). Provider instance IDs and model names must match the host. OpenCode's example target needs an existing LM Studio setup. No model or account is provisioned by this project.

Put the complete [starter policy](../examples/concurrency.json) at `~/.t3/team-pilot/concurrency.json`. Omitted keys inherit the [built-in defaults](../concurrency.json). Provider ceilings are scheduling choices, not measured account entitlements. Zero disables a provider. Adaptive scheduling adjusts effective capacity within those ceilings. The shared ceiling covers Agent Ensemble runs on this T3 server. Other tools can still use the same subscriptions.

Capacity, quota and service failures have different effects. A busy primary can send eligible work to another provider. Explicit exhaustion can place the account on cooldown. A replacement receives accepted prerequisites and the unfinished scope. A saved commit can be checked without rewriting it. An uncertain worktree stays isolated. An authentication failure can stop the run. Bounded retries and dispatch limits cannot guarantee a dollar cap.

For a first trial, turn off competing implementations with `competition: "off"`. With the default `"auto"`, one difficult assignment may get competing implementations, a judge and additional review. Each takes time and can consume credits. See `budgetDefaults` for dispatch, specialist, checkpoint and time settings.

The default recovery policy permits two report corrections, one transient continuation, up to two productive extensions and two fresh attempts per affected stage. Assignment repairs and final repairs each default to two. A stalled turn can trigger a different strategy, including a read-only diagnostic task, a more narrowly scoped repair or a different qualified worker. T3 sets the deadline of a live turn at launch. An extension uses another metered turn.

A standalone run can have up to two linked successors when an approved recovery record exists. The supervisor rechecks the original plan, checkout, commit ancestry, eligibility and remaining resources. An unattended request needs explicit `recovery.allowSuccessor` authorization to continue without another review. A refusal, hold, cancellation or exhausted limit cannot authorize a restart. Batch and tracker children use in-place recovery. Never resubmit a stopped run’s goal as a substitute for a validated successor.

From an active chat, follow a run with `node "$HOME/.t3/agent-ensemble/pilot-activation.mjs" watch RUN_ID`. Repeat with the returned cursor as the last argument for a short wait. The output includes a link when T3 exposes the environment ID. If a command needs permission, check the identified agent step. Plan approval does not grant command permission. If a link opens the general Workflows view, select the matching run. T3 controls panel placement and cannot silently append status messages to an idle chat through this workflow.

## Continuing across upgrades

T3 keeps an active run on the code that started it. If an eligible standalone run stops with recovery pending, the minute supervisor can hand unfinished work to the newer release. No chat prompt is needed. A stopped workflow with no eligible recovery request stays stopped.

- The reader understands pending v20 records under the original routing policy and the shared recovery format introduced in v21. Older formats require separate review. A future release must explicitly support the saved format.
- The supervisor checks the original decision, plan, strategy, limits and receipts. The receiving run checks again, including Git ancestry, project identity and the current policy. Accepted work, verified partial results and final checks remain separate. A changed checkout can stop recovery before any worker runs.
- One key per parent prevents duplicate children across rescans. The child inherits time and calls already spent. An approval covers only its original scope. T3 can still require an individual operation decision.
- The launcher follows a version change only after T3 records the parent link and both release numbers. Keep the original run link until the new link is confirmed. A cancellation, explicit hold, denial, unknown record format or exhausted allowance cannot authorize continuation.

For an upgrade, back up the definitions, imported modules, launcher and skills. Keep each original workflow file and its helper imports available for replay. Stage the new version with its own helper directory as above. Preserve your provider settings, replace the launcher together with its matching helpers and install the workflow file last. Check the new monitor after registration. For rollback, let new work and its recovery settle, then restore the backed-up helpers and remove only the new definitions. Preserve the journal.

## Preparing assignments and checking permissions

A plan can name a preparation step, a verified artifact or a specific clearance as a prerequisite. The coordinator checks for missing owners and circular dependencies. A missing original baseline cannot be recreated after processing. A corrective worker can test a defect on isolated fixtures while real-data verification waits for explicit access.

The scheduler accounts for available memory and current local reservations. A tool on the host can complement a model when the requested method allows it. Native understanding, transcription, signal analysis, speaker matching and human review remain distinct. An authorized offline probe can renew its own evidence. Other tools need a current receipt.

For a pending permission, follow the agent link alongside the workflow link. T3 controls which card and buttons are available. A delivered approval and a completed operation are separate events. Pinned source snapshots reduce requests for routine Git inspection. This workflow cannot grant blanket command permissions.

## Verification

Commit the [checker manifest](../examples/series/agent-ensemble.json) as `.t3/agent-ensemble.json` and its script in the target repository before starting. Use trusted, self-contained Node ESM scripts. Each receives a directory of the named candidate files as its first argument. Exit 0 means pass. Reserve exit 1 for failed assertions and use 2 or higher for setup failures. The script and manifest are read from the starting commit. Restricted Node permissions reduce exposure but cannot make arbitrary code safe.

Without a manifest, the workflow asks a new reviewer for evidence on the combined commit. This is weaker evidence than a measured exit code. For several acceptance lines, each independent reviewer must map passing checks to the criteria they cover. A reproducible failure can trigger a bounded repair and a fresh check of the integrated commit. Missing or stale evidence, an unsafe scope or exhausted recovery prevents acceptance. Inspect the final independent verdict, branch and commit.

## Memory and logs

Each verified result can contribute a receipt and proposed, file-specific observations to T3's workflow store. It retains up to 24 records per canonical project path for reuse for 30 days. The workflow checks ancestry, expiration and file contents before selecting context. A candidate on a local branch can appear as pending until integrated. A squash merge can break ancestry.

A private Markdown bundle refreshes before planning and after successful verification when eligible history exists. Use `team-context.mjs --project PATH --okf-path` to locate the index. Its pages are generated copies. Edits never become instructions. A later refresh can replace them. The run report's `ensemble.snapshots` field shows the outcome. An unavailable snapshot can leave an older copy on disk.

Set `memory: false` to skip memory reads, recording and snapshot refresh for one run. This leaves earlier snapshots and T3's journal in place. Assigned providers can see selected context when memory is enabled. T3 can retain private inputs, messages, results and file names. Never publish these records, project snapshots or raw diagnostic output without reviewing them.

`pilot-report.mjs` counts requests, launches, provider turns and verification outcomes separately. The read adapter depends on the tested T3 journal schema. `pilot-time.mjs` can record explicit periods of human steering and review. Elapsed model time cannot establish how much of your time was saved.

## Optional controls

The recovery monitor runs once a minute while T3 is running. Idle sweeps use no model turns. The following workflows require a separate start.

- `agent-ensemble-batch` starts independent requests in separate repositories.
- `agent-ensemble-queue` polls a trusted issue source and can start work. Review label permissions before enabling it.
- `agent-ensemble-supervise` follows a named pull request and can prepare a local follow-up. GitHub line review queries require an authenticated GitHub CLI. There is no automatic push or merge.

To enroll a project for coding requests from ordinary chats, use the launcher and activity helper installed above. In the clean main checkout run `node "$HOME/.t3/agent-ensemble/pilot-activation.mjs" enable`, inspect the change to `AGENTS.md` and commit it. The helper also sets a local checkout-specific Git setting. Use `status` to inspect or `disable` to remove enrollment and review the resulting diff.

To uninstall, first let active runs finish and disable any project enrollments. Remove only the workflow and helper files you installed. Keep the T3 database and any pre-existing profile settings intact.
