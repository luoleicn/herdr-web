# herdr-web 设计文档

日期：2026-12-05
状态：已实现 v1（2026-12-05）

标注约定：**[需求方定]**：需求方在讨论中明确决定；**[设计决定]**：设计时替需求方做的决定，可推翻；**[交给实现者]**：实现时自行决定，不影响用户可见行为。

文中 `<DOMAIN>`、`<SERVER>`、`<LOCAL_PORT>`、`<REMOTE_PORT>` 等为占位符，真实值只存在于各自部署的本地配置中（见第 7 节）。

---

## 1. 目的

[herdr](https://herdr.dev) 是一个终端工作区管理器，用来同时运行和管理多个编程 agent（Claude Code、Codex 等）。herdr-web 是它的**非官方手机网页端**：离开电脑时，用手机浏览器随时查看各 agent 的进展，并和 agent 对话。显示和输入都要对手机友好。[需求方定]

- 访问地址形如 `https://<DOMAIN>/herdr/`，挂在一台已有网站的公网服务器上。[需求方定]
- herdr 和所有逻辑都跑在**运行 herdr 的那台电脑**（下称"工作站"）上；公网服务器只负责转发。[需求方定]
- 首要约束：**保证工作站的安全**。其次：公网服务器可能是性能和存储都很弱的低配 VPS，不能给它加负担。[需求方定]

## 2. 目标 / 非目标 / 反目标

### 目标
1. 手机上一眼看清所有 agent 的状态（等你确认 / 进行中 / 完成 / 空闲）和最新一句话。
2. 点进某个 agent，以聊天形式阅读进展；能发消息、处理 agent 的确认对话框、中断 agent。
3. 遇到聊天视图处理不了的情况，有终端原样视图兜底。
4. 登录用手机 Face ID / 指纹，安全且顺手。

### 非目标（本版不做）
- 主动通知、弹窗、推送；不做"添加到主屏幕"的 PWA 安装形态。[需求方定：自己主动查看就行]
- 在手机上新建 / 关闭 agent、pane、tab、workspace；开普通 shell；直接跑命令。[设计决定，需求方确认]
- 多用户。
- 隧道的收紧机制（跟随 herdr 启停、手机端"关闭远程访问"开关、按时间段开放）。[需求方定：不需要]
- 当前 herdr 会话以外的会话（`herdr --session` 其他命名会话、`--machine` 远程机器）。[设计决定]

### 反目标（即使技术上能跑，出现也算失败）
- 工作站上的任何端口（包括网关）在公网上不经登录就能直接访问，或以明文 HTTP 暴露在公网上。
- 公网服务器上保存任何账号、会话、agent 内容，或持有能登录工作站的凭据。
- 公网服务器负载明显上升，比如新增常驻应用进程、数据库、Node 应用等。
- 手机端只是把 200 多列的桌面终端硬塞进小屏。
- 网页拥有超出白名单的能力，比如能在普通 shell pane 里敲命令。
- **仓库里出现任何具体部署信息**，如主机名、IP、端口、域名、用户名、内网拓扑。[需求方定：项目开源]

## 3. 约束与前提

### 工作站
- 通常在内网或 NAT 后面，公网服务器无法主动连进来。
- herdr 0.9.5（协议版本 22）。本地 socket 为 `~/.config/herdr/herdr.sock`，协议是**换行分隔的 JSON 请求/响应**（`{"id":..,"method":"workspace.list","params":{}}\n`）。完整 schema 可以用 `herdr api schema --json` 导出。可用方法包括 `workspace.list`、`agent.list`、`agent.get`、`agent.read`、`agent.prompt`、`agent.send_keys`、`pane.read`、`pane.send_text`、`pane.send_keys`、`pane.process_info`、`events.subscribe` 等。
- agent 状态由 herdr 给出：`idle` / `working` / `blocked`（识别到确认或提问界面）/ `done` / `unknown`。
- **Claude agent**：`agent.list` 会返回 `agent_session.value`（会话 UUID），对应对话记录文件 `~/.claude/projects/*/<UUID>.jsonl`。单个文件可达数 MB、上千行。记录类型很多，有用的只有 `type=user` 和 `type=assistant`；它们的 `message.content` 里有 `text`、`thinking`、`tool_use`、`tool_result` 几种块。需要跳过 `isMeta`、`isSidechain` 的记录。
- **Codex agent**：`agent.list` **不返回**会话 ID，进程也不会一直打开对话文件。对话记录在 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`：首行是 `session_meta`，含 `cwd`、`timestamp`、`id`；内容行是 `response_item`，包括 `message`、`agent_message`、`function_call`、`custom_tool_call` 及其输出，以及 `reasoning`。`pane.process_info` 能给出 codex 的进程 PID。
- 运行时：Node 24+。
- 典型的 pane 宽 200 多列。

### 公网服务器
- 可能是低配 VPS（单核、几百 MB 内存）、系统较旧。旧版 OpenSSH（< 7.8）不支持 `PermitListen`，所以无法把隧道账号限制到单一端口。设计必须在这种条件下依然安全。
- 已有 nginx 托管该域名，并持有有效的 HTTPS 证书（passkey 的硬性要求）。
- 443 端口前面可能还有别的服务，以 TCP 方式把流量回落给 nginx。这不影响本设计：只要 TLS 在 nginx 处终止，WebSocket 就由 nginx 处理。
- nginx 的站点 server 块可能同时监听明文 80 和 HTTPS，必须防止 `/herdr/` 走明文（见 6.2）。

## 4. 方案比较

所有方案的共同核心：工作站上跑一个"网关"服务，负责提供页面、校验登录，并且只放行白名单操作。各方案的区别在于公网服务器如何把手机的请求送到工作站。

| 方案 | 做法 | 取舍 |
|---|---|---|
| **一：SSH 反向隧道（选中）** | 工作站用 SSH 主动连到服务器，用 `-R` 在服务器的回环地址上开一个端口；nginx 把 `/herdr/` 转发过去。服务器上建一个专用账号，不能登录 shell。 | 在 `GatewayPorts no` 下，这个端口本身就对公网不可见，安全不依赖防火墙配置是否一直正确；服务器不用装任何新软件。代价是工作站上多一个常驻的隧道进程。 |
| 二：frp 等内网穿透 | 新增一条 tcp 代理。 | 如果已经在用，就不用新建隧道。但 frps 开出的端口默认绑在 0.0.0.0 上，要靠防火墙规则挡住；规则一丢，网关就会以明文 HTTP 暴露在公网上。 |
| 排除：应用跑在服务器上，再 SSH 连回工作站 | — | 服务器得持有登录工作站的钥匙，服务器一旦失守，工作站也跟着失守；而且弱服务器跑不动。 |
| 排除：手机先连 VPN 再访问 | — | 最安全，但每次都要先连 VPN，不符合"随时打开网址就能用"。 |

**选定方案一。** [需求方定] 理由：安全不依赖某条配置一直正确。

## 5. 总体架构

```
手机浏览器
   │ HTTPS  https://<DOMAIN>/herdr/
   ▼
公网服务器: nginx（TLS 终止）
                │ location /herdr/  （WebSocket 透传）
                ▼
         127.0.0.1:<REMOTE_PORT>   ← 只有服务器本机能访问
                ║ SSH 反向隧道（由工作站主动连出，常驻，自动重连）
                ▼
工作站: herdr-web 网关  127.0.0.1:<LOCAL_PORT>
        ├─ 静态前端（打包产物）
        ├─ 登录（passkey）、会话、白名单 API、审计日志
        ├─ herdr socket  ~/.config/herdr/herdr.sock
        └─ 对话记录文件（只读）  ~/.claude/projects/…  ~/.codex/sessions/…
```

## 6. 已决定的设计

### 6.1 隧道（工作站 ↔ 公网服务器）
- 常驻，断线自动重连，**不随 herdr 启停**。[需求方定]
- 由 systemd **用户服务**管理；工作站需要开启 linger（`loginctl enable-linger <user>`），这样不登录桌面也能运行。[设计决定]
- 隧道使用专用的 ed25519 密钥，不设口令（无人值守运行需要），文件权限 600，存放在 `~/.config/herdr-web/`。[设计决定]
- 服务器端建一个专用账号（如 `tunnel-user`），登录 shell 设为 `/usr/sbin/nologin`。`authorized_keys` 里给该公钥加上 `restrict,port-forwarding`；`sshd_config` 里用 `Match User tunnel-user` 设置 `AllowTcpForwarding remote`、`PermitTTY no`、`X11Forwarding no`、`AllowAgentForwarding no`。如果 OpenSSH ≥ 7.8，再加 `permitlisten`，把账号限制到单一端口。[设计决定]
  - 旧版 OpenSSH 的限制：无法限制可监听的端口号，但 `GatewayPorts no` 能保证只能绑定在服务器的回环地址上。隧道密钥泄露时，最坏的影响是攻击者在服务器回环地址上抢先占用这个端口，冒充网关骗取手机输入。所以密钥必须严格保管。公网服务器整体可信是本设计的前提（见 6.7）。
- ssh 参数要点：`-N -T`、`ExitOnForwardFailure=yes`、`ServerAliveInterval=30`、`ServerAliveCountMax=3`、`StrictHostKeyChecking=yes`（固定服务器的主机密钥）、`-R 127.0.0.1:<REMOTE_PORT>:127.0.0.1:<LOCAL_PORT>`。
- 断线后，服务器端的端口必须能及时释放，否则重连会因为端口被占而失败。为此要在服务器上对这个账号的连接启用 `ClientAliveInterval`；如果所用 OpenSSH 版本的 `Match` 块不支持这个关键字，就全局设一个温和的值，比如 60 秒。[交给实现者，需验证]
- 隧道只是一条 TCP 管道。平时只有心跳（约每 30 秒一个），不会主动传任何 herdr 数据。

### 6.2 公网服务器上的改动
1. nginx：在站点的 HTTPS server 块里加一段 `location /herdr/`，内容是 `proxy_pass http://127.0.0.1:<REMOTE_PORT>;`（保留 `/herdr` 前缀，交给网关处理）。要支持 WebSocket（`Upgrade` / `Connection` 头、较长的 `proxy_read_timeout`），并关闭代理缓冲，免得实时推送被攒成一批才发。
2. **明文 HTTP 上的 `/herdr/` 不得转发**：明文 HTTP 上的 `/herdr` 请求一律 301 跳转到 `https://<DOMAIN>/herdr/`，或者直接拒绝。如果 80 和 HTTPS 共用同一个 server 块，可以用 `$server_port` / `$scheme` 判断，也可以把 80 拆成独立的 server 块。[设计决定，必须做]
3. 离线页：`/herdr/` 的上游不可达（502/504）时，返回一个很小的"电脑离线"静态页。
4. 新建隧道专用账号，并加上 sshd 的 `Match` 配置（见 6.1）。

修改 nginx 和 sshd 配置前先备份；`nginx -t` / `sshd -t` 通过后再 reload，并且保持当前的管理会话不断开，以防把自己锁在外面。服务器上不装任何新软件，也不存任何数据。

### 6.3 工作站网关（herdr-web）
- 只监听 `127.0.0.1`，并校验 `Host` 头。
- 直接通过 herdr socket 通信（换行分隔的 JSON），不调用 `herdr` 命令行。启动时检查协议版本，不兼容时在前端显示"herdr 版本不兼容"。
- 只有**至少一台已登录的手机连着**时，才订阅 herdr 事件、读取对话记录。没有手机连接时不读 herdr。
- **白名单操作**：网关对外只提供下表这些能力。任何对 pane 的写操作，执行前都要确认这个 pane 当前**确实被一个已识别的 agent 占用**，否则拒绝。

  | 能力 | herdr 方法 |
  |---|---|
  | 列出 workspace / agent 及状态 | `workspace.list`、`agent.list`、`events.subscribe` |
  | 读聊天记录 | 读对话记录文件（只读） |
  | 读终端画面 | `pane.read` / `agent.read`（ansi 格式） |
  | 发消息 | `agent.prompt` |
  | 处理确认框、中断、终端按键 | `agent.send_keys`，只允许这些键：Esc、Enter、↑↓←→、Tab、Shift+Tab、数字 1–9、y、n、Backspace、Ctrl+C |
  | 在终端视图里输入文字 | `pane.send_text`（只限 agent pane） |

  其他所有方法一律不开放，包括 `pane.run`、`pane.split`、`*.create`、`*.close`、`agent.start`、`plugin.*`、`server.*`、`layout.*` 等。
- 首页**只列出有 agent 的 pane**，普通 shell pane 不显示。[设计决定]
- **网关不得调用任何 focus 类方法**（`agent.focus`、`pane.focus`、`tab.focus`、`workspace.focus`）。这些方法会切换电脑上 TUI 的焦点，而手机上的操作不应该打扰电脑那边。手机端的"已读"由网关自己记录（比如按 `completion_seq`），和 herdr 自己的已读状态无关。[设计决定]
- agent 正在干活时也允许发消息，由 agent 自己排队处理，和在电脑上直接输入一样。[设计决定]

### 6.4 界面与交互
视觉稿见 `docs/superpowers/specs/assets/2026-12-05-herdr-web-ui-mockup.png`，可编辑源文件是同目录下的 `.html`。**外观已定稿。** [需求方定]

- **主题**：浅色、深色两套，**跟随手机系统自动切换**。[设计决定，需求方认可]
- **首页（Agents）**
  - 顶部：标题，以及工作站的连接状态（"<工作站名> · 已连接"或"电脑离线"）。
  - 筛选标签：全部 / 等你 / 进行中 / 已完成，都带数量。
  - agent 卡片按 workspace 分组。每张卡片有：
    - agent 类型图标：Claude 是 `✳`，Codex 是 `›_`，图标右下角的小圆点用颜色表示状态
    - 标题：herdr 提供的 `terminal_title_stripped`
    - 相对时间
    - 第二行："状态 · 最新一句话"
  - **等你确认（`blocked`）的 agent 排在最前面，并加橙色描边。** [设计决定]
  - "已完成但你还没看过"的 agent 带一个未读标记；在手机上打开过一次就算已读。这个标记只影响网页自己。[设计决定]
- **对话页（方案 C：平时是聊天视图，终端视图兜底）** [需求方定]
  - 顶部：返回按钮、标题、"Claude · 工作目录名"、状态标签；下方是"对话 | 终端"切换。
  - **对话视图**：
    - 你发的消息显示为右侧气泡。
    - agent 的文字按 Markdown 渲染，渲染前必须做 HTML 消毒。
    - 每次工具调用折叠成一行，比如"▸ Bash · npm test ✓ 2m"、"▸ 读取了 3 个文件"，点开能看到输入和截断后的输出。
    - Claude 的 thinking 带文字时显示为浅色的进度小结，没有文字的跳过。[2026-12-28 需求方定；最初的设计是一律不显示。Claude Code 把干活途中给用户看的小结记成 thinking，跳过就看不到进展]
    - 命令带说明时，折叠行显示说明，命令点开后看。[2026-12-28 需求方定]
  - 打开时先显示最近一段，往上滑再分页加载更早的内容，因为一个会话的记录可能有好几 MB。[设计决定]
  - agent 正在干活时，发送按钮旁边多一个"■ 中断"按钮，点了相当于按 Esc。[设计决定]
  - **确认卡片**：agent 状态变成 `blocked` 时，从终端当前画面里解析出问题和编号选项，在底部弹出卡片：
    - 标题是"需要你确认"，下面是命令或内容的原文。
    - 每个选项一个大按钮，点击就发送对应的数字键。
    - 对已知的 Claude 权限对话框，按钮显示成中文"允许 / 本会话都允许 / 拒绝"。
    - 认不出的格式，按钮显示选项原文。
    - 完全解析不出来时，显示画面片段，并提示"去终端视图处理"。
  - 确认卡片下面保留输入框，提示文字是"或者告诉 Claude 换个做法…"。在这里输入的效果是"拒绝这次操作，并附上这段话"：先选拒绝（或按 Esc），等 agent 回到可以输入的状态，再把这段文字发过去。
  - **终端视图**：
    - 显示 pane 的当前画面（保留 ANSI 颜色），用等宽字体，宽度自动适配屏幕。
    - 可以双指缩放，也可以往上滑查看最近滚动出去的内容。
    - 底部有一排常用键（Esc、↑、↓、回车、1、2、3、Ctrl-C）和一个文字输入框。[设计决定]
- **数据来源与适配**
  - Claude：用 `agent_session.value` 找到对话记录文件，完整支持对话视图。
  - Codex：没有会话 ID，只能用 codex 进程的启动时间加 `cwd`，去和 `rollout-*.jsonl` 里的 `session_meta` 对比。能唯一对上时显示对话视图；**对不上或者对上多个时，默认打开终端视图，并说明原因**。
  - 其他类型的 agent：只有终端视图。
- **离线**：网关连不上时，页面只显示"电脑离线"，不弹一堆报错；网关恢复后自动重连。[设计决定]

### 6.5 实时更新与流量 [设计决定，需求方确认]
- 页面在前台、你正在用时，通过一条 WebSocket 接收**增量**：agent 的状态变化，以及当前打开的 agent 的新消息。终端视图只在画面有变化时才推新画面。
- 页面一进后台（切到别的 App、锁屏、切换标签页，以 Page Visibility API 为准）就**立即断开**实时连接，停止所有刷新。回到前台后约 1 秒内重新连接，并拉取一次最新状态，补上离开期间的变化。
- 页面在前台但 10 分钟没有操作时，暂停实时更新，显示"已暂停，点一下继续"。
- 没有任何手机连着时，网关不订阅事件、也不读文件。

### 6.6 登录与会话 [设计决定，需求方确认]
- **登录用 Passkey（WebAuthn）**：RP ID 是 `<DOMAIN>`，origin 是 `https://<DOMAIN>`，要求用户验证（Face ID / 指纹）。
- **绑定新手机**：
  - 在工作站上运行 `herdr-web enroll`，打印一个一次性绑定码，10 分钟内有效，只能用一次。
  - 手机打开 `/herdr/` 进入绑定页，输入绑定码，创建 passkey 并给这台设备命名。
  - 绑定码连续输错 5 次就作废。
- **吊销**：`herdr-web devices` 列出所有设备；`herdr-web revoke <设备>` 删除该设备的凭据，并让它的所有会话失效。
- **会话**：
  - 登录成功后发一个随机的 256 位会话令牌，放在 Cookie 里。
  - Cookie 设置为 `HttpOnly; Secure; SameSite=Strict; Path=/herdr`。
  - 有效期 **30 天**，从登录时开始算，固定不续期。
  - 会话保存在工作站上。
- 登录相关的接口要限速。
- 支持的浏览器：iOS Safari、安卓 Chrome，两者都原生支持 passkey。微信等 App 内置的浏览器不保证能用，也不另做替代的登录方式。[设计决定]

### 6.7 安全模型
- **信任边界**：手机和工作站是可信的。公网服务器**也必须当作可信的**，因为 TLS 在服务器上的 nginx 终止，服务器能看到明文流量。只要用"同一个域名下的一个路径"来部署，这一点就绕不开。
- **能力等级**：能给 agent 发消息，就等于能间接在工作站上执行命令（agent 会去跑 shell）。所以整个网页要按"等同 SSH 登录"的级别来保护。
- **同源前提**：herdr-web 挂在 `<DOMAIN>/herdr/` 下，和这个域名上的其他页面同源。同源页面里的脚本带着合法的 `Origin` 和 `/herdr` 的 Cookie，可以直接调用 herdr-web 的接口。所以**这个域名上不能有任何不可信内容**（第三方脚本、用户上传的内容、存在 XSS 的应用）。做不到这一点时，应该给 herdr-web 单独用一个子域名（把 `public_origin` 设成该子域名即可，代码不用改）。
- 防护措施汇总：
  - 网关只监听回环地址；从公网进来的唯一入口是 HTTPS 加 passkey 登录。
  - 白名单操作，外加"目标 pane 必须被 agent 占用"的检查（见 6.3）。
  - 所有会改变状态的请求，以及 WebSocket 握手，都要校验 `Origin` 必须是 `https://<DOMAIN>`，并校验会话 Cookie。
  - 严格的 CSP：只允许同源资源，不允许内联脚本，不使用第三方 CDN；前端依赖全部打包进产物。
  - Markdown 和终端内容在渲染前都要消毒，防止 agent 输出里的内容注入页面。
  - 审计日志：写在工作站的 `~/.local/state/herdr-web/audit.log`（JSONL 格式），记录时间、设备、操作、目标 agent、发送的文字或按键，以及登录和绑定事件。
  - 工作站上的数据目录是 `~/.config/herdr-web/`，存放 passkey 凭据、会话、隧道密钥和部署配置，目录权限 700，文件权限 600。
  - 公网服务器上不存任何数据；nginx 访问日志里的 URL 不能带令牌。

### 6.8 技术选型 [设计决定]
- 网关和前端都用 **TypeScript**，运行在 Node 24+ 上。作者自己用独立的 conda 环境 `herdr-web` 来放 Node，这不是必需的。
- 前端打包成静态文件，由网关以同源方式提供，不依赖任何外部 CDN。
- 网关作为 systemd 用户服务运行，并提供 `herdr-web` 命令行：`enroll`、`devices`、`revoke`、`status`。
- 公网服务器上的配置由一个部署脚本完成，脚本可以重复运行、改动前会备份（对应 6.2 的各项）。

## 7. 配置与开源约束 [需求方定]
本项目公开托管在 GitHub 上。**仓库中不得出现任何具体的部署信息**。

- 所有和部署有关的值都只来自**不进仓库**的本地配置文件，默认是 `~/.config/herdr-web/config.toml`。这些值包括：
  - 域名
  - 公网服务器的主机名或 IP、SSH 端口、隧道账号名
  - `<LOCAL_PORT>`、`<REMOTE_PORT>`
  - 工作站的显示名
- 仓库里只放 `config.example.toml`，里面的值都是占位符（比如 `example.com`、`203.0.113.10`，后者是 RFC 5737 保留的文档专用 IP）。
- 代码、测试夹具、文档、截图、提交信息里都不能出现真实的主机名、IP、端口、域名、用户名、内网地址、真实的 agent 对话内容。测试夹具要用合成或脱敏的数据。
- 部署脚本从本地配置读取参数，脚本本身不写死任何值。
- `.gitignore` 默认忽略 `private/`、`.env*`、`*.local.*`、密钥文件等。提交前应扫描一遍是否泄露（可以作为 pre-commit 钩子或 CI 检查）。[交给实现者：具体工具]
- 前端页面上显示的工作站名称来自配置，默认用通用名称。

## 8. 留给实现者
- 具体选用哪些库：Web 框架、前端框架（倾向轻量的，比如 Preact / Svelte）、WebAuthn 库、ANSI 转 HTML 的渲染库、Markdown 渲染和消毒库。
- 代码目录结构、配置文件的具体字段、默认端口。
- 怎么使用 herdr 的事件订阅，以及订阅不可用时退回轮询的间隔；对话记录文件怎么增量读取（从文件末尾分页读、监听文件追加）。
- 工具调用折叠行的文案，以及每种工具的摘要规则；Claude 权限对话框的选项怎么对应到中文按钮。
- 6.1 中服务器端 `ClientAliveInterval` 的具体做法。
- 测试：
  - 以下部分要有自动化测试：
    - 对话记录解析器（Claude 和 Codex 分别测，夹具用合成数据）
    - 确认框解析器
    - 白名单和"agent 占用"检查
    - Origin 和会话校验
  - 手机端要在真机上实际走一遍。

## 9. 已知风险
- **herdr 升级**：协议或对话记录格式一变，解析就可能失效。应对：启动时检查协议版本；解析失败时退回终端视图。
- **Claude / Codex 的对话记录格式没有公开的稳定性承诺**：应对方式同上，退回终端视图。
- **Codex 会话匹配**：同一个目录里同时开了多个 codex 时，可能无法唯一对上，这时只有终端视图。
- **确认框解析**：解析靠的是终端画面上的文字。新版 agent 改了界面后，按钮可能识别不出来，这时要退回终端视图。
- **WebSocket 与 HTTP/2**：如果 nginx 开了 http2 而版本较老（不支持在 HTTP/2 上跑 WebSocket），浏览器会另开一条 HTTP/1.1 连接来走 WebSocket，主流浏览器都会自动这样做。实现的第一步，先用一个最小页面在手机上实测一次；万一不通，实时通道改用 SSE（服务器推送）加普通 POST。
