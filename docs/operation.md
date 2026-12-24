# Operating the preview

## Trust and scope

Install only after reading the workflow. T3 runs it locally with access to Git, the filesystem and configured agents. Use trusted repositories, trusted checks and repository-scoped credentials. Worktrees isolate edits but share the Git object database. Never treat them as security boundaries.

The default paths assume the standard T3 profile. For a custom profile, use the same `T3CODE_HOME` for the server and reports, and check the server's workflow directory. The optional chat enrollment helper assumes the default location. T3 must be able to find Node 26 for the pinned checks. Desktop notification requests use macOS. Look in the journal for the actual routing events.

## Choosing a split

- `strategy: "auto"` lets the planner choose. `"solo"` keeps one writer.
- `"investigate"` gives parallel readers separate questions, then one writer combines their findings.
- `"team"` assigns distinct files to several workers. Give one owner any rule whose meaning must be identical in multiple files. Depending on the plan, a later worker can start as soon as its named prerequisites are accepted.

The plan review is on by default. Ask for a revision in the review prompt and check the replacement before proceeding. `confirmPlan: false` permits unattended implementation. Start with review enabled.

## Capacity and recovery

Review the route table near the top of [the workflow](../agent-ensemble.ts). Provider instance IDs and model names must match the host. OpenCode's example target needs an existing LM Studio setup. No model or account is provisioned by this project.

Put the complete [starter policy](../examples/concurrency.json) at `~/.t3/team-pilot/concurrency.json`. Omitted keys inherit the [built-in defaults](../concurrency.json). Provider ceilings are scheduling choices, not measured account entitlements. Zero disables a provider. Adaptive scheduling adjusts effective capacity within those ceilings. The shared ceiling covers Agent Ensemble runs on this T3 server. Other tools can still use the same subscriptions.

Capacity, quota and service failures have different effects. A busy primary can send eligible work to another provider. Explicit exhaustion can place the account on cooldown. A replacement receives the accepted prerequisites and repeats the unfinished assignment in a fresh worktree. An authentication failure can stop the run. Bounded retries and dispatch limits cannot guarantee a dollar cap.

For a first trial, turn off competing implementations with `competition: "off"`. With the default `"auto"`, one difficult assignment may get competing implementations, a judge and additional review. Each takes time and can consume credits. See `budgetDefaults` for dispatch, specialist, checkpoint and time settings.

## Verification

Commit the [checker manifest](../examples/series/agent-ensemble.json) as `.t3/agent-ensemble.json` and its script in the target repository before starting. Use trusted, self-contained Node ESM scripts. Each receives a directory of the named candidate files as its first argument. Exit 0 means pass. Reserve exit 1 for failed assertions and use 2 or higher for setup failures. The script and manifest are read from the starting commit. Restricted Node permissions reduce exposure but cannot make arbitrary code safe.

Without a manifest, the workflow asks a new reviewer for evidence on the combined commit. This is weaker evidence than a measured exit code. A reproducible failure can trigger one repair. Missing or stale evidence, an unsafe repair scope or a second failed verification can stop delivery. Inspect the final independent verdict, branch and commit.

## Memory and logs

Each verified result can contribute a receipt and proposed, file-specific observations to T3's workflow store. It retains up to 24 records per canonical project path for reuse for 30 days. The workflow checks ancestry, expiration and file contents before selecting context. A candidate on a local branch can appear as pending until integrated. A squash merge can break ancestry.

A private Markdown bundle refreshes before planning and after successful verification when eligible history exists. Use `team-context.mjs --project PATH --okf-path` to locate the index. Its pages are generated copies. Edits never become instructions. A later refresh can replace them. The run report's `ensemble.snapshots` field shows the outcome. An unavailable snapshot can leave an older copy on disk.

Set `memory: false` to skip memory reads, recording and snapshot refresh for one run. This leaves earlier snapshots and T3's journal in place. Assigned providers can see selected context when memory is enabled. T3 can retain private inputs, messages, results and file names. Never publish these records, project snapshots or raw diagnostic output without reviewing them.

`pilot-report.mjs` counts requests, launches, provider turns and verification outcomes separately. The read adapter depends on the tested T3 journal schema. `pilot-time.mjs` can record explicit periods of human steering and review. Elapsed model time cannot establish how much of your time was saved.

## Optional controls

The default install starts no background work and makes no changes to ordinary chats.

- `agent-ensemble-batch` starts independent requests in separate repositories.
- `agent-ensemble-queue` polls a trusted issue source and can start work. Review label permissions before enabling it.
- `agent-ensemble-supervise` follows a named pull request and can prepare a local follow-up. GitHub line review queries require an authenticated GitHub CLI. There is no automatic push or merge.

To opt a project into coding requests from ordinary chats, copy `pilot-activation.mjs` to `~/.t3/agent-ensemble/`. In the clean main checkout run `node "$HOME/.t3/agent-ensemble/pilot-activation.mjs" enable`, inspect the change to `AGENTS.md` and commit it. The helper also sets a local checkout-specific Git setting. Use `status` to inspect or `disable` to remove enrollment and review the resulting diff.

To uninstall, first let active runs finish and disable any project enrollments. Remove only the workflow and helper files you installed. Keep the T3 database and any pre-existing profile settings intact.
