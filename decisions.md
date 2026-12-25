---
type: decisions
title: Decisions
description: Implementation choices for the public preview and their rationale.
---
# Decisions

These implementation choices were made by the coding assistant.

## D1

For [R1](requirements.md#r1) and [R4](requirements.md#r4), use T3 workflow steps with Git worktrees rooted at a common commit. A set of agent summaries cannot show that independent changes were integrated.

## D2

For [R2](requirements.md#r2) and [R3](requirements.md#r3), track scheduling capacity and service cooldowns separately. Treating every slow request as credit exhaustion could route work to the wrong account.

## D3

For [R4](requirements.md#r4), pin project-owned checks to the original commit. Allow a fresh reviewer when no checks were configured and label the evidence accordingly. Requiring a manifest would exclude most new projects.

## D4

For [R5](requirements.md#r5) and [R8](requirements.md#r8), keep the local journal, validated memory store and generated Markdown separate. Reading edits from a snapshot as instructions would let unverified observations become policy.

## D5

For [R9](requirements.md#r9), start a clean Git history with an explicit selection of source, synthetic tests and documentation. Publishing an existing research directory could expose raw transcripts, private paths and records. The release tag v0.1 is independent of T3's internal replay version.

## D6

For [R10](requirements.md#r10), include the license at the repository root and attach a copy to the [v0.1 release](https://github.com/toddsherman/t3-agent-ensemble/releases/tag/v0.1). Moving the published tag would change the source commit for existing downloads.

## D7

For [R11](requirements.md#r11), use a profile-local model catalog and time-limited probe results. This makes tool access explicit without relying on the author’s storage layout or inferring capabilities from model names.

## D8

For [R12](requirements.md#r12)–[R13](requirements.md#r13), use a one-minute T3 supervisor for recovery and a read-only launcher for chat updates. Polling an idle chat with new model calls would spend credits.

## D9

For [R9](requirements.md#r9), describe the working source on the default branch and keep the fixed preview tag separate. Link to the measurements in the field notes so the overview stays focused on what users can do.

## D10

For [R14](requirements.md#r14), keep the recovery format separate from the workflow version. A reader for the earlier format allows a bounded transition. Replacing the old definition would change how T3 replays active work.

## D11

For [R15](requirements.md#r15), send digest-checked chunks and typed prerequisites. Cutting a prompt at a character limit could lose acceptance criteria or restrictions.
