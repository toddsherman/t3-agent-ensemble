---
type: evidence
title: Field notes
description: What the measured and simulated exercises can establish.
---
# When one writer won

I wanted to know if I could spend less time waiting for code and less time managing agents. Those are separate questions. I measured elapsed time on one real task. I didn’t measure my own attention.

An earlier version of this workflow tackled the same book recommendation engine twice from the same starting commit. Both runs had the same requirements and checks. Planning, integration and verification counted toward the time. The private library stayed out of the test repository.

| Run | Time to verification | Peak simultaneous agents | Result |
| --- | ---: | ---: | --- |
| One writer after planning | 80.1 s | 1 | Passed |
| Two writers and an integrator after planning | 131.2 s | 2 | Passed |

The two workers overlapped for 28.5 seconds. The team finished 51.1 seconds later. Both passed the original checks and a separate set of tests. The models differed between runs, so a single pair cannot tell us how much of the gap came from coordination.

Then I tried an extra example. The history called a series **Orbit Ⅱ** and the catalog called it **Orbit II**. One uses a single Roman numeral character. The other uses two capital letters. The team’s scorer gave credit for a series match. Its eligibility rule kept the sequel out of the list. The solo version agreed with itself.

That’s why I now ask the planner which rules have to be the same across files. Sometimes I want several agents to investigate and only one to write. Sometimes there really are two independent jobs. I’m still working out how reliably a planner can tell the difference.

## A different reason to use a team

In a separate exercise a cloud model planned a small export library. I simulated quota exhaustion after planning. Two real local OpenCode sessions implemented the pieces and a third integrated them. The result passed all 25 independent cases. That verified the handoff path under an injected failure. Real billing limits and reset messages remain a field test.

## What survived an upgrade

In a disposable Git project, two workers each made a commit. The coordinator combined them and the verifier timed out. I loaded the next workflow definition against the same T3 database, then ran the supervisor twice. It started one successor. The only agent it needed was the verifier, who checked the existing combined commit.

This used real T3 scheduling, SQLite storage and Git operations with simulated agent replies. The test covers the original v20 definition handing work to v21 and a simulated future release reading the shared format. Separate tests changed the routing policy or the record format. Neither allowed a new worker to start. See the [engine exercises](../tests/delivery.mjs) and [receipt tests](../tests/continuity.mjs).

In a separate small live exercise, Codex and Claude worked on a disposable project. A large planning message went through a private handoff, a specialist fixed an adjacent defect and the supervisor recovered from an injected interruption after integration. The final reviewer checked the inherited commit. That exercise stayed on one release. A live multi-hour project crossing an upgrade remains an open test.

## Reading that shaped the workflow

- [T3 Workflows](https://t3.codes/docs/workflows) gave the coordinator durable steps and a place for human approval.
- [pstack](https://github.com/subhan-io/pstack/blob/main/skills/poteto-mode/playbooks/orchestrate.md) informed how I write assignments and separate authors from verifiers.
- [Agent Orchestrator](https://github.com/OrchestratorInc/agent-orchestrator/blob/main/frontend/src/docs/content/guides/reactions.mdx) and [Ordewell](https://ordewell.ai/run-coding-agents-autonomously) helped frame who owns a failure and which decisions should come back to me.
- [Symphony](https://github.com/openai/symphony/blob/main/SPEC.md) influenced how the coordinator checks work already underway before dispatching more.
- [Anthropic’s compiler experiment](https://www.anthropic.com/research/building-c-compiler) and [METR’s assessment](https://metr.org/blog/2026-12-22-anthropic-alignment-assessment/) sharpened two questions. Can the workers really progress independently? What evidence should I require when a reviewer says the code works?
- [Google Cloud’s introduction](https://cloud.google.com/blog/products/data-analytics/how-the-open-knowledge-format-can-improve-data-sharing) led me to [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) for portable project notes.
