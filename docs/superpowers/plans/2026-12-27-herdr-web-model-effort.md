# 选择模型和 effort Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在手机对话页查看并切换 Codex、Claude、agy 的模型和 effort。

**Architecture:** 网关新增 `src/server/models/`：列出模型、从对话记录读当前值、拼指令并从画面确认结果。一个 GET 和一个 POST 接口，写操作复用现有的回执和目标校验。手机在长按菜单里加一个面板。

**Tech Stack:** TypeScript、Fastify、Preact、vitest。不加依赖。

**Spec:** `docs/superpowers/specs/2026-12-27-herdr-web-model-effort-design.md`

## Global Constraints

- 指令、成功和失败的文字以 spec 的实测表为准。
- 只在 `idle` 或 `done` 时发送；模型和级别必须在列表里。
- 前一条指令没有确认成功，不发下一条。
- 测试、文档用合成数据。

## Review Focus

- 重复切到同一个模型：画面上已有一条相同的旧结果，不能当成这次成功。（Task 2）
- Claude 弹出确认时不能继续发 `/effort`，否则会打进确认框。（Task 3）
- 用户在确认卡片上选「否」：effort 不能再被改掉。（Task 3）
- 当前模型不在列表里（旧版本或被隐藏）：仍显示名称，但不预选。（Task 1、4）
- 换到不支持当前 effort 的模型：自动落到该模型支持的级别。（Task 4）

---

### Task 1: 模型列表和当前值

**Files:** Create `src/server/models/catalog.ts`、`src/server/models/current.ts`、`src/server/models/worker.ts`; Modify `src/shared/types.ts`、`src/server/usage/user-task.ts`; Test `test/server/models.test.ts`

**Interfaces — Produces:**
- `ModelChoice { id; label; efforts: string[]; defaultEffort?: string }`
- `ModelInfo { models: ModelChoice[]; current: { id: string | null; label: string; effort: string | null } | null; scope: 'session' | 'default' }`
- `codexModels(json: unknown): ModelChoice[]`、`agyModels(text: string): ModelChoice[]`、`CLAUDE_MODELS`
- `class ModelCatalog { list(kind: LaunchKind): Promise<ModelChoice[]> }`
- `readCurrentModel(opened: OpenTranscript, format): Promise<{ model: string; effort: string | null; at: number | null } | null>`
- `describeCurrent(kind, raw, models): ModelInfo['current']`

- [x] 先写测试：隐藏的 Codex 模型不出现；agy 的四个级别合成一项，没有级别的单独一项；Claude 完整 ID 映射到别名并显示「Opus 5.6」；`<synthetic>` 和子 agent 的回复不算当前值；agy 列表 10 分钟内只查一次，过期后先用旧列表，失败时很快重试。
- [x] 确认失败，实现，确认通过，提交。

### Task 2: 拼指令和识别结果

**Files:** Create `src/server/models/switch.ts`; Test `test/server/models.test.ts`

**Interfaces — Produces:**
- `modelCommands(kind, current: { id: string | null } | null, choice: ModelChoice, effort: string | null): string[]`
- `replies(kind, screen: string): Array<{ ok: boolean; line: string }>`
- `newReply(before, after): { ok: boolean; line: string } | undefined`

- [x] 先写测试：用 spec 实测表里的画面；Claude 只改 effort 时不发 `/model`；旧的相同结果不算新结果。
- [x] 确认失败，实现，确认通过，提交。

### Task 3: 接口

**Files:** Create `src/server/http/model-actions.ts`; Modify `src/server/http/api-routes.ts`、`src/server/http/agent-writes.ts`、`src/server/main.ts`; Test `test/server/model-routes.test.ts`

**Interfaces — Produces:**
- `GET /api/agents/:paneId/model` → `ModelInfo`（请求头 `X-Herdr-Agent`）
- `POST /api/agents/:paneId/model` `{ model: string, effort: string | null }` → `{ ok: true, state: 'done' | 'confirm' | 'sent' }`
- 错误码：`model_rejected`、`effort_rejected`、`agent_not_ready`、`bad_request`

- [x] 先写测试：三家各自发出的指令；运行中拒绝；列表外的模型拒绝；Claude 确认框出现时返回 `confirm` 且不发 `/effort`；在卡片上同意后接着发 `/effort`，选「否」则不发；同一操作 ID 重试不重复发送。
- [x] 确认失败，实现，确认通过，提交。

### Task 4: 手机面板

**Files:** Create `src/web/components/ModelPanel.tsx`; Modify `src/web/components/ChatActions.tsx`、`src/web/api.ts`、`src/web/messages.ts`、`src/web/styles/app.css`、README 两份; Test `test/web/model-panel.test.tsx`

- [x] 先写测试：显示当前值并预选；换模型时 effort 落到支持的级别；没有改动时按钮不可用；运行中不可用；结果提示；侧边对话里没有入口；没有列表时可以打开 `/model`。
- [x] 确认失败，实现，确认通过，更新 README，提交。

### Task 5: 真实验证

- [x] 在独立 herdr 会话里用真实的三个 CLI 验证接口发出的指令和结果识别，只切到当前值；结束后核对三家的设置文件没有变化。
- [x] 全量测试、类型检查、泄漏检查。
