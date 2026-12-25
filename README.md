# T3 Agent Ensemble

**Work in progress** · [Project overview](https://www.todd.sh/t3agentensemble) · [Setup and controls](docs/operation.md) · [MIT license](LICENSE)

Give one coordinator a coding task in [T3 Code](https://t3.codes/docs/workflows). Review the proposed work, let agents across providers carry it out, and inspect one local branch with the checks that ran on its exact commit. You decide what to merge.

## What it can do

| Capability | How it works |
| --- | --- |
| Plan the work | Choose a single writer, parallel researchers with one writer, or separate implementation jobs. Review ownership, dependencies, tools and acceptance criteria before approving or requesting a revision. |
| Choose agents | Match difficulty, risk, required capabilities and available slots across Codex, Claude Agent, Antigravity, Cursor and OpenCode. An eligible local model can participate through OpenCode. |
| Run in parallel | Give writers isolated Git worktrees and specific files. Start dependent work as soon as its prerequisites pass. For a hard problem, compare competing implementations and ask independent reviewers to judge the result. |
| Share verified inputs | Prepare and check a common baseline before dependent work starts. Send only the relevant files and instructions. Large messages travel in private, digest-checked chunks. |
| Schedule expensive work | Queue jobs that compete for local memory. Resume an interrupted batch from checked results when the inputs, processing recipe and evidence still match. |
| Repair the right files | An agent can request a narrowly scoped fix. The coordinator checks approved ownership, routes the change to the right writer and requires independent review. |
| Recover from setbacks | Preserve accepted commits. Distinguish productive work, stalled agents and permission requests. Correct invalid reports, retry transient failures, reassign unfinished work and route around confirmed provider exhaustion within the approved limits. |
| Check the combined result | Run checks from the starting commit or use a fresh reviewer. Send a reproducible defect back to its owner, then recheck the integrated commit against the acceptance criteria. A failing alternative can be set aside if another passes the required checks. |
| Inspect and reuse evidence | See which models ran, how much they overlapped and what passed. Optional project memory keeps relevant observations and verified results with their sources. Browse a private [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) snapshot as linked Markdown. |

The [Ensemble skill](skills/ensemble/SKILL.md) follows a request in an active T3 chat and shares a workflow link when a decision is needed. A one-minute supervisor runs while the T3 server is available. It can start a linked recovery for an eligible standalone run. A compatible upgrade can finish pending work from v20 or later. The supervisor checks the saved evidence and original authority, then starts a single linked run for the unfinished work. The time limit and dispatch budget carry over. [How upgrades work](docs/operation.md#continuing-across-upgrades) explains when it must stop. An idle chat cannot receive a passive update from this workflow.

## Try it on a disposable project

This is an independent workflow for T3 Code. The source on `main` uses workflow version **21**, tested on macOS with T3 Code v0.1.17, Node 26 and Git with `merge-tree --write-tree`. The [v0.1 release](https://github.com/toddsherman/t3-agent-ensemble/releases/tag/v0.1) is a separate, fixed preview. Use the source on `main` for these instructions.

1. [Review the routes and install the workflow](docs/operation.md#install). The starter policy enables two providers with two slots total. Each enabled provider can receive code and consume credits. The planner can run before approval.
2. Follow [One rule, two spellings](examples/series/README.md) to create a small Git project with a deliberately failing test. Register it in T3.
3. If you installed the optional skill, choose **/skill:ensemble** in the chat’s slash menu and enter the request below.

> Make seriesKey trim whitespace, lowercase titles and treat Unicode Roman numerals like their Latin equivalents. Change only series.mjs.

Or start the same task from your terminal. Replace the path with the absolute path to the project. Use a fresh key for a new request. If submission is uncertain, check the existing run and reuse its key.

```sh
t3 workflow start agent-ensemble --key series-demo-01 --input '{
  "project": "/absolute/path/to/series-demo",
  "goal": "Make seriesKey trim whitespace, lowercase titles and treat Unicode Roman numerals like their Latin equivalents. Change only series.mjs.",
  "confirmPlan": true,
  "competition": "off",
  "budget": { "maxDispatches": 10, "maxMinutes": 20 }
}'
```

Open **Workflows → Needs you** to review the plan. When the run finishes, look for the independent verdict and the candidate commit. In this example, the two spellings `Orbit Ⅱ` and `Orbit II` should produce the same key.

## Inspect a run

Run these commands from this repository on the machine hosting T3.

```sh
node pilot-report.mjs --latest
node pilot-report.mjs --summary --json
node pilot-report.mjs --capacity
node team-context.mjs --project /absolute/path/to/series-demo --okf-path
```

The [operating guide](docs/operation.md) covers recovery limits, local tools, privacy, chat enrollment, batches, issue intake and pull request supervision. The [field notes](docs/field-notes.md) describe where one writer can be faster and how to interpret a handoff test.

## Development

Run `node tests/audit.mjs` for an offline report check. Run `./tests/run.sh` for the full suite. It downloads a pinned T3 checkout and npm dependencies into a temporary directory. Controlled agent responses exercise the T3 engine with real Git histories and SQLite journals. These tests require no provider login.

See the [project index](index.md) for requirements, decisions and open questions. Please use synthetic examples in reports. Keep private journals, credentials, prompts, local model files and generated memory out of the repository.

## License

T3 Agent Ensemble is available under the [MIT License](LICENSE). Copyright (c) 2026 Todd Sherman.
