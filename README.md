# T3 Agent Ensemble

**v0.1 · Work in progress** · An independent workflow for [T3 Code](https://t3.codes/docs/workflows).

Give one coordinator a coding task. Review its plan. Get back a local Git branch with evidence that the pieces work together.

I wanted to use my coding agents across providers without spending my time relaying instructions, checking who was waiting on whom, and stitching patches together. I also wanted to know when one agent would have been faster.

On a book recommendation task, the solo run finished in 80 seconds. Two workers and an integrator took 131 seconds. Both passed the original checks. A later example exposed a disagreement about how to recognize two spellings of the same series. That changed how the workflow divides work. [Read the experiment and its limits](docs/field-notes.md).

## What happens on a run

1. **Plan.** The coordinator inspects a clean starting commit and proposes a solo change, parallel research with one writer, or multiple writers. You can revise the plan before implementation.
2. **Assign.** Each writer gets a separate Git worktree and named files. Ready jobs can start as dependencies finish. Routes consider difficulty, confidence, risk, provider capacity and cooldowns.
3. **Integrate.** The lead combines accepted commits and checks their ancestry and scope. When a provider reports exhausted credits, eligible replacements can continue unfinished work.
4. **Verify.** Run project-owned checks on the combined commit or ask a fresh reviewer. A scoped failure can go back to its owner for one repair and a fresh check. The workflow leaves merging and publication to you.
5. **Inspect.** Read the local run report. With memory on, T3 keeps verification results and file-specific observations and generates a private [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) snapshot.

## Try it on a disposable project

Tested on macOS with T3 Code v0.1.17, Node 26 and Git with `merge-tree --write-tree`. T3 Workflows is a Labs feature. The internal workflow version is 14. **v0.1** is the first repository release.

**Review the provider list first.** The [workflow](agent-ensemble.ts) names concrete model IDs for Codex, Claude Agent, Antigravity, Cursor and OpenCode. Edit them to match your T3 instances. Check the endpoints behind local models. Each enabled provider may receive project files and selected context. A run can spend credits on more than one account.

1. Enable **Settings → Labs → Workflows** in T3 Code. Review the [starter limits](examples/concurrency.json). They allow two slots each for Codex and Claude, with a combined ceiling of two. Set every unwanted provider to zero. The [built-in fallback limits](concurrency.json) apply if the profile has no configuration.
2. From this repository, install into a fresh default T3 profile with the commands below. For an existing installation, compare files first. These commands skip existing files. The historical `team-pilot` directory name keeps older settings working.

```sh
mkdir -p "$HOME/.t3/workflows/lib" "$HOME/.t3/team-pilot"
cp -n examples/concurrency.json "$HOME/.t3/team-pilot/concurrency.json"
cp -n lib/okf.mjs "$HOME/.t3/workflows/lib/okf.mjs"
cp -n agent-ensemble.ts "$HOME/.t3/workflows/agent-ensemble.ts"
```

3. In T3, open Workflows and confirm that `agent-ensemble` is loaded. Create an empty Git repository for this [small exercise](examples/series/README.md), or choose a clean, trusted Git repository already registered in T3.
4. In that project's T3 chat, ask the lead to run the installed workflow, or use its CLI. Replace the path and goal for your project. Use a new key for each distinct request and the same key to retry a submission.

```sh
t3 workflow start agent-ensemble --key series-demo-01 --input '{
  "project": "/absolute/path/to/series-demo",
  "goal": "Make seriesKey trim whitespace, lowercase titles and treat Unicode Roman numerals like their Latin equivalents. Change only series.mjs.",
  "confirmPlan": true,
  "competition": "off",
  "budget": { "maxDispatches": 10, "maxMinutes": 20 }
}'
```

Review the plan in Workflows. Inspect the candidate branch and final check before merging. The first planning turn can use a provider before you approve the plan.

## Inspect a run

Run the reporting commands from this repository on the machine hosting the T3 profile.

```sh
node pilot-report.mjs --latest
node pilot-report.mjs --summary --json
node pilot-report.mjs --capacity
node team-context.mjs --project /absolute/path/to/series-demo --okf-path
```

See [operation, privacy and limits](docs/operation.md) for optional enrollment, verification, recovery, memory and the other workflow commands.

## Development

Run `node tests/audit.mjs` for an offline check. Run `./tests/run.sh` for the full suite. It downloads a pinned T3 checkout and npm dependencies into a temporary folder and uses simulated agents with real Git and SQLite. No provider login is required for the suite.

This preview includes code, documentation and synthetic tests. Private journals, saved prompts, personal project data and generated memory are excluded. Please use synthetic examples when reporting a problem.

## License

T3 Agent Ensemble, including the v0.1 preview, is available under the [MIT License](LICENSE). Copyright (c) 2026 Todd Sherman.
