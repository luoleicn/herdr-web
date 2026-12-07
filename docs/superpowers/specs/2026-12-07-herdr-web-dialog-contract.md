# 确认框识别：保证、核对流程和结构化数据的评估

## 为什么

手机上的确认卡片靠解析终端画面得到：网关读窗格的可见画面，`src/server/dialog.ts` 从中找出标题、说明、编号选项、光标位置和按键方式。这依赖 agent 界面上的文字和布局，agent 一升级就可能认错。2026-12-07 的两个问题都是这样来的：

1. Claude Code 带预览框的单选题，按数字只移动光标、回车才选中，手机点了等于没选。
2. 同一种题，右侧预览框的内容被拼进了按钮文字，预览里的编号列表还被当成了选项。

## 现在的保证

下面的做法都在 Claude Code 2.1.337 的真实界面上，经网关的实际接口端到端试过。

- **选择后核对画面。** 网关发出按键后读画面，题目离开画面（答完，或换成下一题）才算选中。题目还在时，手机保留选项，提示「没有选上」并给出终端入口，不会再显示「已发送」却什么都没选。
- **按键方式按题型区分。**

  | 题型 | 处理 |
  |---|---|
  | 权限确认框、普通单选题 | 按数字直接选中 |
  | Claude 带预览框的单选题（画面底部提示 `n to add notes`） | 先按数字，等画面显示光标到位，再按回车。两个键一起发，回车可能落在旧光标上 |
  | Claude 选择题的 `Type something.`（自己写回答） | 在卡片下方的输入框写。网关按数字把光标移到这一项，打字，等画面显示出打的字再按回车，跟在电脑上作答一样 |
  | Claude 多选题（选项前有 `[ ]`） | 点选项只切换勾选，以画面上勾选状态变了为准。按数字只切换勾选、光标不动，所以网关移动光标只用方向键，每一步等画面确认。卡片下方写的补充答案：光标移到「Type something」行打字（会自动勾上）。点「提交」：光标移到 Submit 行按回车，接着出现的「Review your answers」由网关替你选「Submit answers」，手机上只点一次 |
- **认不出时有兜底。** 画面上找不到确认框时，手机显示画面最后几行和去终端的按钮。

## agent 升级后的核对流程

1. 遇到确认框时，在工作站运行：

   ```bash
   node dist/server/cli.js capture-dialog <窗格编号>
   ```

   画面原文和当前解析结果（`.expected.json`）存到 `private/dialog-captures/`，文件名带 agent 和版本，例如 `claude-2.1.337-20261207-093005.txt`。画面里有真实对话内容，所以只存在本机：目录 0700、文件 0600，`private/` 不进仓库。
2. 核对 `.expected.json`。解析不对就把它改成正确的结果。
3. 运行契约测试：

   ```bash
   npx vitest run test/server/dialog-captures.test.ts
   ```

   截图放在别处时，用 `HERDR_WEB_DIALOG_CAPTURES=<目录>` 指定。修改解析直到测试通过，再按新布局写一张合成画面放进 `test/fixtures/screens/`，让仓库里的测试也覆盖它。

## 评估：用 Claude Code 的 hook 拿结构化数据

Claude Code 2.1.337 有 `PreToolUse`、`PermissionRequest`、`Elicitation`、`Notification` 等 hook 事件（已在安装的版本里核对事件名；输入和输出的具体字段要按官方文档再核对）。

**好处**

- `PreToolUse` 在 AskUserQuestion 调用前就能拿到完整的题目和选项，包括是否多选、有没有预览，不必从画面猜。
- `PermissionRequest` 能拿到工具和参数，理论上还可以由 hook 直接返回允许或拒绝，不必模拟按键。

**代价和风险**

- 要往用户的 `~/.claude/settings.json` 加 hook，和 Herdr 自己的集成并存，安装和卸载都要可逆。
- hook 的数据要送到网关：需要本机 socket 或文件，网关多一个接收端。网关本身已常驻，内存和 CPU 开销很小。
- 由 `PermissionRequest` 直接返回决定，意味着 hook 要阻塞等手机回复：有超时，手机不在线时要回落到终端界面，失败情形比现在复杂。
- 只覆盖 Claude。Codex 和 Antigravity CLI 仍要解析画面。

**建议**

先只用 `PreToolUse` 记下 AskUserQuestion 的结构化题目，用来校验和补充画面解析（例如判断是否多选、取选项全文）；按键仍走现在的「发送后核对画面」。阻塞式的 `PermissionRequest` 决定，等确实需要时再做。
