# Codex thread ID identification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Identify each Codex pane's conversation from its own terminal-title thread ID, fall back to screen matching for legacy panes, and never show a wrong conversation.

**Architecture:** `transcripts/codex.ts` gains title parsing, a state-DB thread lookup and a screen matcher; `agents/locate.ts` uses only those for Codex; `agents/service.ts` keys its cache on the title ID, drops the hook from Codex identity and strips IDs from titles; the launcher adds the title config.

**Tech Stack:** TypeScript, node:sqlite, vitest.

**Spec:** `docs/superpowers/specs/2026-12-06-herdr-web-codex-thread-id-design.md`

## Global Constraints

- Placeholders and synthetic data only in code, tests, docs and commits.
- Bounded reads: at most 20 candidate threads, 512 KiB tail each; state DB opened read-only with the existing busy timeout.
- Thread IDs never reach the phone.

## Tasks

1. **Title ID and thread lookup** (`codex.ts`): `codexTitleThreadId(title)`, `stripCodexThreadId(title)`, `findCodexThread(prefix, cwd, root)` → `found {path,id} | pending | ambiguous | busy`. Tests: full and truncated IDs, too-short prefixes, two IDs, stripping keeps other parts; lookup by prefix, continuation file via `rollout_path`, wrong cwd, non-user source, header mismatch, no row → pending, two rows → ambiguous.
2. **Screen matching** (`codex.ts`): `codexScreenPrompts(text)`, `matchCodexScreen(text, cwd, root)` → `found | none | busy`. Tests: input box ignored, wrapped lines joined, guardian/side-chat threads excluded, fork with identical history → none, fewer than 2 messages → none.
3. **Locate** (`locate.ts`, copy): Codex branch uses only rules 1–3; new reasons `codexNoConversation`, `codexNoId`; remove the hook/name/start-time code and its tests. Tests in `agents.test.ts`.
4. **Service and images** (`service.ts`, `image-files.ts`): cache key, identity without the hook, title stripping, pending re-check, `threadId` for generated images. Tests in `agents.test.ts`, `api-routes.test.ts`.
5. **Launch** (`launch/agents.ts`, `launch-routes.ts`): Codex title args for new and resume. Tests in `launch-routes.test.ts`.
6. **CLI** (`cli.ts`, `herdr/codex-title.ts`): `codex-title-status`. Tests.
7. **Docs and checks:** README zh/en section; `npm run build && npm test && npm run typecheck`, leak scan.
