# 选择模型和 effort

日期：2026-12-27。状态：已确认（简短设计）。

## 为什么

在手机上换模型或 effort，不用回到电脑，也不用在手机上操作 agent 自己的选择菜单。支持 Codex、Claude Code 和 Antigravity CLI（agy）。

## 方案

| 方案 | 内容 | 取舍 |
|---|---|---|
| **A（选定）** | 直接发带参数的指令 | 稳定，三家做法一致；Claude 和 agy 会同时改掉新会话的默认值 |
| B | 替用户操作选择菜单，只改当前会话 | 依赖菜单布局，改版容易失效；agy 的菜单也会存为默认，做不到 |

用户选 A。面板上要写明「也会成为新会话的默认」。

## 用户看到什么

长按菜单里增加「模型与 effort」（Codex 侧边对话里不显示）。点开后显示当前值、模型列表、所选模型支持的 effort 和「切换」按钮。

- 空闲或已完成时才能切换，下一条消息生效。
- 切换后面板显示结果：已切换、被拒绝，或「已发送，但没能确认结果」。
- Claude 在对话缓存还有效时会问「Switch model?」。这时 Herdr 报告等待确认，手机照常显示确认卡片。用户同意后，网关接着设 effort；拒绝就不再设。
- 拿不到模型列表时，提供「在当前窗格打开 /model」。

## 2026-12-27 实测（Codex 0.180.0、Claude Code 2.1.358、agy 1.6.4）

| | 指令 | 成功时 | 失败时 |
|---|---|---|---|
| Codex | `/model <slug> --reasoning=<级别>` | `• Model changed to … for this session only` | `■ …` |
| Claude | `/model <别名>`，`/effort <级别>` | `⎿ Set model to …`、`⎿ Set effort level to …` | `⎿ Model '…' not found`、`⎿ Unknown option: …`；拒绝确认后为 `⎿ Kept model as …` |
| agy | `/model <slug>`，slug 自带级别 | `⎿ Model set to …`、`⎿ Model already set to …` | `⎿ Invalid model …` |

## 数据来源

- **模型列表**：Codex 读 `models_cache.json`（只取 `visibility: list`）；agy 运行 `agy models`，约需 6 秒，10 分钟后再打开时先显示旧列表并在后台更新；Claude 用官方别名 fable、opus、sonnet、haiku，级别 low 到 max。
- **当前值**：对话记录里最近一次回复。刚切换、还没有新回复时，用网关记住的结果。

## 约束

- 模型和级别必须在列表里，指令由网关拼，不接受手机传来的任意文字。
- 前一条指令没有确认成功，就不发下一条。
- 不改 agent 的配置文件，不涉及 VPS，不增加常驻进程。

## 不做

Fast 模式、Claude 的 ultracode 和 opusplan、新建 agent 时选模型、给每个会话单独存偏好。
