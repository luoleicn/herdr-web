# herdr-web

**简体中文** · [English](README.en.md)

> **Stop babysitting your coding agents.**
>
> Manage your AI coding agents from your phone.

[herdr](https://herdr.dev) 的**非官方**手机网页端：离开电脑时，用手机浏览器随时查看 herdr 里各个编程 agent（Claude Code、Codex、Antigravity CLI）的进展，并和它们对话。

**本项目完全为手机优先（Mobile-First）开发**：界面布局、大按钮确认卡片、触控交互、首页优先级排序以及省电省流的后台断连策略全部围绕**手机浏览器**场景设计；桌面浏览器不是主要适配目标，也不替代工作站上的原生 herdr TUI。

> 设计文档见 [`docs/superpowers/specs/2026-12-05-herdr-web-design.md`](docs/superpowers/specs/2026-12-05-herdr-web-design.md)，实施计划见 [`docs/superpowers/plans/2026-12-05-herdr-web.md`](docs/superpowers/plans/2026-12-05-herdr-web.md)。

![手机界面：首页、对话页和确认卡片（示例数据）](docs/images/screens.zh.webp)

## 目录

- [功能](#功能)
- [工作原理与安全](#工作原理与安全)
- [部署](#部署)
- [在工作站配置 agent](#在工作站配置-agent)
- [远程机器上的 agent](#远程机器上的-agent)
- [在手机上使用](#在手机上使用)
- [日常维护](#日常维护)
- [配置参考](#配置参考)
- [开发](#开发)
- [许可证与商标](#许可证与商标)

## 功能

- **聊天视图为主，终端视图兜底**：读取 agent 自己的对话记录渲染成聊天气泡；确认不了对话时显示终端，仍可输入。
- **对话快捷操作**。点对话页右上角的「···」，或长按消息之间的空白处或工具调用行半秒，可以在当前窗格新建对话、打开 Codex 或 Claude 的侧边对话、切换模型和 effort、查看 5 小时和每周剩余额度，Claude 还会列出 Fable 这类单独计算的模型额度。长按文字仍可复制。
- **进度小结和命令说明**。Claude Code 干活途中写的一两句小结以浅色小字显示在工具行之间。它给命令附了说明时，折叠行显示说明，点开能看到完整命令。Codex 的折叠行显示命令，Antigravity CLI 的显示命令说明、文件名或搜索词。
- **工具详情按需加载**。对话先显示工具名称、状态、摘要、图片和增删行数。点开工具行再获取较长的输入、输出或补丁。当前对话视图最多缓存 16 份详情，合计不超过 256 KiB。记录被替换后，请重新加载对话。
- **长消息按需加载**。超过 4000 字的提问（多半是贴的日志）和上下文压缩的摘要先只传开头，点「展开全文」再读其余部分。
- **处理确认框和选择题**：agent 弹出确认或提问时，变成手机上的大按钮。点了没选上会提示。选择题可以在卡片下方直接写自己的回答；多选题点选项勾选，卡片下方还可以写补充的答案，点一次「提交」就一起交给 agent，不用再确认。
- **查看改动**。对话页的「改动」分两栏。「本轮」列出 agent 这一轮用编辑工具改的文件，以及最后一次测试和构建的结果。「未提交」是仓库里还没提交的全部改动，包括用命令改的文件和新文件。两栏都会标出依赖、密钥、部署配置这类值得留意的地方。
- **运行进度**：运行中的 agent 在首页卡片上显示这一轮第几步、最新动作和已用时间。
- **每轮的结束时间**：agent 答完后，在这一轮最后一条内容下面显示几点结束。Antigravity CLI 只记录最后一步开始的时间，所以写成「约」。
- **发消息和中断**：直接在手机上继续对话，或中断正在运行的 agent。没发出去的文字按 agent 保存在手机上，弹出确认卡片、换页或浏览器回收页面后都还在，退出登录时清除。
- **下一句建议**：Claude Code 答完后会在终端输入框里给出一句灰色建议，手机也会显示。在 iOS 皮肤里点输入框上方的建议条填入，其他皮肤点发送键填入。可以先改，再点发送。Codex 和 Antigravity 的命令行版没有这个功能。
- **常用语**：长按发送键弹出常用的几句，点一句填进输入框，再点发送才发出。在弹出的菜单里可以增删、修改和排序，只保存在当前浏览器。
- **排队输入预览**：Claude Code、Codex 和 Antigravity CLI 运行中，在输入框上方实时显示待处理的排队/补充消息（同步电脑端与手机端排队内容），被吸收或开始执行后自动同步到对话流。
- **新建工作区和 agent**：开新任务，或「接着做」电脑上最近的 Claude、Codex 会话。
- **远程机器**：herdr 接入的其他机器上的 agent 也显示在首页，和本机的一样看对话、发消息、处理确认。
- **查看图片**：显示 agent 回复和工具结果里的截图、生成图。
- **发送图片和文件**：把手机上的截图、照片或日志交给 agent。
- **中英文界面、六款皮肤和独立的明暗模式**。

## 工作原理与安全

```
手机浏览器 ─HTTPS─▶ 公网服务器 nginx /herdr/ ─▶ 127.0.0.1:<REMOTE_PORT>
                                                   ║ SSH 反向隧道（由电脑主动连出）
                                     你的电脑: herdr-web 网关 ─▶ herdr socket
```

- **只在自己的电脑上运行**：herdr 和网关都只监听本机地址，通过 SSH 反向隧道连到公网服务器，隧道端口只绑在服务器的回环地址上。
- **Passkey 登录**：用 Face ID 或指纹登录。
- **白名单操作**：网关只放行读状态、读对话、看未提交的改动、发消息、处理确认框和中断。
- **不给公网服务器加负担**：服务器只复用 nginx 和 SSH，应用、对话记录和应用状态都留在工作站。
- **「未提交」只在点开时读取**。网关在 agent 所在的 git 仓库里运行固定的 `git status` 和 `git diff`，目录取自窗格，手机不能指定。它不写入仓库，也不启动仓库配置的外部 diff 程序。名字像密钥的文件只列出来，不传内容；文件内容里的密钥不会遮住。
- **远程机器不开端口**：网关通过 ssh 在远程机器上启动一个助手进程，经它的标准输入输出通信。登录只在网关上做，远程机器上的对话记录留在那台机器上，有手机在用时才连接。
- **按需传输**。连接和重连时获取完整列表，之后单张卡片变化时只传该卡片，排序或分组有变化时附带新顺序。页面进后台立即断开，连续 10 分钟没有操作会暂停连接和重试。
- **确认卡片**。聊天视图只传变化的卡片，切到终端时才读取终端历史。提交选项前，网关仍会核对当前画面。
- **静态资源**。工作站构建时生成 gzip 文件。首页、对话页和公式渲染器分别加载。带内容哈希的资源在浏览器缓存一年，入口 HTML 每次验证，API 响应禁止缓存。列表显示后在后台预先下载对话页代码。较大的 JSON 响应和实时消息由工作站压缩后再传输。

使用前请确认以下安全前提：

- herdr-web 能让手机给 agent 发消息，等同于能在你的电脑上执行命令，请按 SSH 登录的级别对待它。配置了远程机器后，对那些机器也是一样。
- 它和所在域名的其他页面**同源**：这个域名上不能有任何不可信内容（第三方脚本、用户上传、有 XSS 的应用）。做不到的话，给它单独一个子域名。
- 公网服务器会看到明文流量（TLS 在 nginx 终止），必须是你信任的机器。

## 部署

### 前提条件

- 工作站上已在运行 herdr（协议 22），并安装了 Node ≥ 22.13（读取 Codex 状态要用内置的 SQLite）、OpenSSH 客户端和 systemd 用户服务。
- 使用公网服务器时，服务器已安装 Bash、nginx、OpenSSH 服务和 curl，你能以管理员身份 SSH 登录。独立站点还需要 acme.sh 或 certbot，以及正在运行的 cron。

### 选择部署方式

Passkey 绑定和登录需要手机能访问的**稳定 HTTPS 域名**，这个域名可以由第三方提供。每次启动都换地址的临时隧道会让已绑定的 Passkey 失效。 [WebAuthn 规范](https://www.w3.org/TR/webauthn-3/#relying-party-identifier)

| 你的条件 | 部署方式 |
|---|---|
| 有公网 VPS 和自己的域名 | [方式一](#方式一有公网-vps)，推荐用[独立子域名](#独立子域名推荐) |
| 有公网 VPS，没有域名 | [方式一](#方式一有公网-vps) + [Duck DNS](#没有域名duck-dns--lets-encrypt) |
| 没有 VPS | [方式二：ngrok 或 Tailscale](#方式二没有-vpsngrok-或-tailscale) |

### 用 AI 协助部署（可选）

工作站上的 Claude Code 或 Codex 可以按本文档一步步帮你部署，并在环境不同时排查错误。下面的手动步骤仍是准绳：AI 的做法和本文档不一致时，以本文档为准。

在本仓库目录里启动 agent，发给它：

```text
阅读 README.md 和 config.example.toml，按「方式一」（或「方式二」）帮我部署 herdr-web。
每一步先告诉我要执行的命令和原因，等我确认后再执行。
运行 server-setup --apply 之前，先给我看 server-setup --print 的输出。
每一步完成后，用 status 或 /herdr/readyz 验证。
```

请注意：

- 让 agent 在工作站上运行，逐步确认，不要开启自动批准。
- 自己检查服务器脚本后再应用。不要把服务器的管理员密码或私钥交给 AI，让它通过你现有的 SSH 配置连接。
- AI 对话会发送给模型服务商。真实的域名、地址、端口和密钥只留在本地配置里，不要贴到公开的 issue 或共享的日志中。

### 方式一：有公网 VPS

在工作站上构建并部署：

```bash
npm ci && npm run build

# 1. 生成本地配置（~/.config/herdr-web/config.toml）和隧道专用密钥
node dist/server/cli.js init
#    编辑 config.toml：public_origin、server.host、server.ssh_port、端口等

# 2. 在服务器上建隧道账号、加 sshd Match 块和 nginx /herdr/ 转发（先 --print 检查）
node dist/server/cli.js server-setup --print
node dist/server/cli.js server-setup --apply

# 3. 安装并启动 systemd 用户服务（网关 + SSH 反向隧道）
node dist/server/cli.js install-services
node dist/server/cli.js status

# 4. 绑定手机：打印一次性绑定码，在手机上打开 https://<DOMAIN>/herdr/#/enroll
node dist/server/cli.js enroll
```

默认（`site_mode = "shared"`）会把 `/herdr/` 加进 nginx 里已有的、`server_name` 为 `public_origin` 主机名的站点。

`install-services` 会检查并启用当前工作站用户的 systemd linger，使网关和隧道在开机后、登录前运行。如果系统要求管理员授权，请由管理员执行 `loginctl enable-linger <工作站用户名>`，然后重试安装。

#### 独立子域名（推荐）

把 herdr-web 放在单独的子域名（例如 `herdr.example.com`）上，它就和同一域名下的其他网页不同源，那些网页出了问题也碰不到它。

1. 让子域名的 DNS 指向服务器（A 记录；如果有 AAAA 记录也要指向这台服务器），并确保服务器的 80 端口由 nginx 提供（用于签发证书）。
2. 在 `config.toml` 里把 `public_origin` 设成 `https://herdr.example.com`，在 `[server]` 下设 `site_mode = "dedicated"`。公网使用非标准端口时，把端口写进 `public_origin`，例如 `https://herdr.example.com:8443`。nginx 默认监听该端口，前面有分流程序时用 `tls_listen` 指定 nginx 的实际监听地址和端口。
3. 运行 `server-setup --apply`。它会生成独立的 nginx 站点，用服务器上的 acme.sh 或 certbot 签发证书，每天检查这一张证书并在续期后重载 nginx。支持 `/etc/cron.d` 的系统写入 `/etc/cron.d/herdr-web-cert`，使用 daily run-parts 的系统写入 `/etc/periodic/daily/herdr-web-cert`。
4. 已经在别的地址绑定过手机时：重启网关后，用 `enroll` 在新地址上重新绑定（Passkey 绑定的是域名），再用 `revoke` 吊销旧设备。

#### 没有域名：Duck DNS + Let’s Encrypt

1. 在 Duck DNS 注册一个子域名，例如 `your-name.duckdns.org`，把 A 记录指向 VPS 的公网 IPv4。只有 VPS 可以通过 IPv6 提供网站时，再配置指向它的 AAAA 记录。 [Duck DNS 配置说明](https://www.duckdns.org/spec.jsp)
2. 在工作站运行上面的构建和 `init` 命令。在本地 `config.toml` 中设 `public_origin = "https://your-name.duckdns.org"`。把 `[server]` 中的 `host`、`ssh_port` 和 `admin_user` 填成 VPS 的 SSH 连接信息，并设置 `site_mode = "dedicated"`。
3. 确认 VPS 的公网 80 端口可用于证书验证，HTTPS 端口可供手机访问。按[独立子域名](#独立子域名推荐)的流程检查并应用 `server-setup`，再运行 `install-services` 和 `enroll`。Duck DNS 提供域名解析，部署脚本通过 acme.sh 或 certbot 签发和安排证书续期。 [Let’s Encrypt 验证说明](https://letsencrypt.org/docs/challenge-types/#http-01-challenge)

### 方式二：没有 VPS（ngrok 或 Tailscale）

这种方式在工作站上直接运行网关，跳过 `server-setup` 和 `install-services`。

1. 在运行 Herdr 的工作站构建应用并生成本地配置：

   ```bash
   npm ci && npm run build
   node dist/server/cli.js init
   ```

2. 选择一个入口，在同一台工作站上运行对应服务。以下命令使用默认的网关端口 `8080`。

   - **ngrok 公网入口**：安装并登录 ngrok 后运行 `ngrok http 8080`。使用账号分配的固定 `https://…ngrok-free.dev` 地址。免费入口首次访问可能显示提示页，进入站点后再绑定设备。 [ngrok 快速入门](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart) · [提示页说明](https://ngrok.com/docs/faq/browser-warning)
   - **Tailscale Serve 私网入口**：让手机和工作站加入同一个 Tailnet，在工作站运行 `tailscale serve --bg 8080`，使用命令返回的 `https://…ts.net` 地址。首次启用时按提示配置 MagicDNS 和 HTTPS。 [Tailscale Serve 文档](https://tailscale.com/docs/reference/tailscale-cli/serve)
   - **Tailscale Funnel 公网入口**：需要让 Tailnet 之外的手机直接访问时，选择 `tailscale funnel --bg 8080`，并使用返回的 HTTPS 地址。Funnel 会把这项服务开放到公网，Serve 适合仅在 Tailnet 内使用。 [Tailscale Funnel 文档](https://tailscale.com/docs/reference/tailscale-cli/funnel)

3. 把实际入口的 `https://主机名` 填入 `~/.config/herdr-web/config.toml` 的 `public_origin`。端口若出现在手机访问地址中，也一并填写。`/herdr/` 是页面路径，`public_origin` 只填写源地址。保留 `[server]` 中的示例字段即可。

4. 启动网关，保持网关和所选的隧道服务运行：

   ```bash
   node dist/server/cli.js serve
   ```

5. 在手机打开 HTTPS 地址下的 `/herdr/readyz`，确认返回 `{"ok":true}`。再在工作站的另一个终端生成一次性绑定码，打开它打印的 `/herdr/#/enroll` 入口注册 Passkey：

   ```bash
   node dist/server/cli.js enroll
   ```

## 在工作站配置 agent

网关读取 agent 自己的对话记录来显示聊天。以下设置都在运行 Herdr 和 agent 的工作站账号下完成；确认不了对话时，手机显示终端，仍可输入和审批。

### Claude Code

执行 `herdr integration install claude`。Herdr 会上报 Claude Code 的会话，网关据此读取 `~/.claude/projects` 下对应的对话记录。新开的 Claude Code 要等第一条消息发出后才写对话记录，在那之前对话页显示「还没有对话，发出第一条消息后显示」，可以直接在对话页发第一条消息。

Claude 额度不用配置：打开额度面板时，网关让 Claude Code 自己查一次当前账号，不发消息，也不消耗额度。

下面的 `statusLine` 是可选的。设了之后，打开额度面板就能先看到各个会话刚存下的数，不用等几秒的查询；Claude Code 版本较旧查不到，或某个窗格登录的账号和登录 shell 的默认账号不同时，网关改用该会话状态栏存下的 5 小时和每周额度（没有分模型的额度）。把它合并到工作站的 `~/.claude/settings.json`，并将示例路径换成构建后的实际路径。已有状态栏的用户可以在原命令前加上 `node /path/to/herdr-web/dist/server/usage/statusline.js --pipe | `，把输入继续交给原命令。

```json
{
  "statusLine": {
    "type": "command",
    "command": "node /path/to/herdr-web/dist/server/usage/statusline.js"
  }
}
```

[Claude Code 状态栏](https://code.claude.com/docs/en/statusline)在支持的订阅上通常从首次模型回复开始提供额度。辅助脚本只把会话摘要标识和额度数值写到工作站用户的临时运行目录，最多 256 个小文件，每个不超过 1 KiB。网关只用最近 24 小时内的快照；其他会话的快照，每周重置时间一致（同一个账号）才用。已到重置时间的数不显示。都没有时，仍可在空闲时从额度面板打开 `/usage`。

### Codex

网关按 Codex 终端标题里的线程 ID 确认每个窗格正在进行的对话。同一目录开多个 Codex、`/new`、`/resume` 或改名都不影响判断。需要 Codex 0.174 或更新版本；更早的版本会提示一条配置警告并照常启动，此时只能按屏幕比对识别。

1. 在 `~/.codex/config.toml` 里加入：

   ```toml
   [tui]
   terminal_title = ["thread-name", "project-name", "thread-id"]
   ```

   之后启动的 Codex 标题形如 `修复登录 | my-project | 0190aaaa-bbbb-7ccc-8ddd-0001e...`。从手机新建或「接着做」的 Codex 由网关自动带上这个设置。

2. 已经在运行的 Codex 不必重启：在它的窗格里运行一次 `/title`，把 thread-id 加进标题项。

3. 检查哪些窗格已经带上线程 ID（输出只有计数和缺少 ID 的窗格编号，如 `w1:p2`，不含线程 ID）：

   ```bash
   node dist/server/cli.js codex-title-status
   ```

识别规则如下，宁可显示终端也不显示别的对话：

- 标题里的 ID 必须在 Codex 状态库里只对应一个属于该窗格目录的线程，且记录文件头一致，才显示对话。新 Codex 还没写出记录时，对话页显示「还没有对话，发出第一条消息后显示」，可以直接在对话页发第一条消息。
- 使用 `/side` 或 `/btw` 后，手机跟随窗格显示已确认的侧边对话。网关会校验同一目录下的主对话及两份记录的文件头，草稿分别保存在手机上。自动审批只显示状态，需要人操作时在对话页显示确认卡。
- 标题里没有 ID 的旧窗格：比对屏幕上最近几条已发出的消息，恰好一个线程包含它们时才显示对话。
- 其余情况显示终端。

线程 ID 只留在工作站，发到手机的标题会去掉它。Herdr 的 Codex 集成（`herdr integration install codex`）可以照常安装，但网关不依赖它的会话上报：Codex 在共享后台里运行钩子时，上报可能落到别的窗格。

### Antigravity CLI（AGY）

执行 `herdr integration install antigravity-cli`，在 Herdr 窗格内运行 `agy` 并开始一轮对话。Herdr 在模型调用前上报会话 ID，网关根据该 ID 读取对应的 `transcript.jsonl`。切换会话后，对话页在收到新上报时更新；等待上报或日志写入期间可继续使用终端。如果 AGY 的 `brain` 目录在其他位置，在 `[paths]` 中设置 `agy_brain`。 [Herdr AGY 集成](https://herdr.dev/tui/docs/integrations/#antigravity-cli) · [Google 钩子文档](https://antigravity.google/docs/hooks/)

### Agent 输出的图片

对话页会识别 Claude Code、Codex 和 AGY 回复及工具结果中的本地图片引用。有些工具会直接返回内联图片，Codex 的生成图也可以按记录中的保存路径显示。图片在手机上按需读取，点图可打开原图。

默认允许读取明确引用的项目内图片，以及可确认属于当前会话的 Codex 和 AGY 产物。截图工具把图存到其他位置时，在 `[paths]` 中通过 `image_roots` 额外授权具体目录。支持 PNG、JPEG 和 WebP，本地图片上限为 8 MiB，内联图片上限为 1 MiB，同时受现有会话记录读取上限约束。命令输出里提到的图片路径，只有网关能读到时才显示成图片。超过 256 KiB 的预览图会在工作站（或远程助手）侧缩成 WebP 缩略图（长边不超过 960 像素，最多缓存 64 张 / 16 MiB），点图可打开原图；同一页面加载多张图片时会按上限并发排队返回。

## 远程机器上的 agent

herdr 可以用 `herdr machine add` 接入别的机器。那些机器各自运行自己的 herdr，网关默认看不到它们的 agent。把机器写进配置后，它们的 agent 也显示在手机上，功能和本机的一样。

前提：

- 远程机器上的 herdr 正在运行。
- 工作站能免密码 `ssh` 到远程机器，主机密钥已经信任（先手动登录一次）。网关以 systemd 用户服务运行时用不了需要输口令的密钥。
- 远程机器上不用手动装任何东西，也不需要域名、隧道、单独绑定手机、开端口或允许 ssh 转发。

1. 在 `~/.config/herdr-web/config.toml` 里加上机器。`ssh` 省略时和 `name` 相同，端口、用户和密钥写在 `~/.ssh/config` 里：

   ```toml
   [[machines]]
   name = "build-box"
   ssh = "build-box"
   ```

2. 把助手程序装到远程机器上，再检查一遍：

   ```bash
   node dist/server/cli.js machine-setup
   node dist/server/cli.js machines
   ```

   `machine-setup` 把网关正在用的这一版程序和依赖传到那台机器的 `~/.local/share/herdr-web-satellite`（约 45 MB），并启动一次确认能用。那台机器上有 Node 22.13 或更新的版本就直接用；没有的话，工作站下载一份官方的 Node 一起传过去（约 120 MB，放在同一个目录里，不改系统环境，远程机器不用联网）。第一次要下载，大约一分钟；之后只传有变化的部分。

3. 重启网关（`systemctl --user restart herdr-web`），刷新手机页面。

首页先列本机的工作区，再列各台远程机器的，远程工作区的标题旁标着机器名。机器没有 agent 可显示时，首页写明原因：正在连接、连不上、助手程序需要更新，或那台机器上的 herdr 没有运行。新建工作区时可以选机器；发给远程 agent 的附件存在那台机器上。

关于 Node：

- 自动配的 Node 支持 Linux 和 macOS 的 x64、arm64。其他平台（包括 Alpine 这类用 musl 的系统）先在那台机器上装好 Node，再在配置里写 `node = "/路径/node"`。
- 想让助手程序总是用配过去的那份、不碰那台机器上原有的 Node，写 `node = "bundled"`。
- 工作站连不上 nodejs.org 时，把环境变量 `HERDR_WEB_NODE_MIRROR` 设成镜像地址（目录结构同 `https://nodejs.org/dist`）。下载到的文件要和仓库里固定的 SHA-256 一致才会使用。
- 那台机器上 Claude 的额度同样当场查询，不用配置。想加上状态栏快照作后备，在它的 `~/.claude/settings.json` 里把 `statusLine` 的命令设成 `~/.local/share/herdr-web-satellite/run --statusline`。已有自己的状态栏时，在原命令前加上 `~/.local/share/herdr-web-satellite/run --statusline --pipe | `，显示不变。更新助手程序后不用改。
- 远程机器上的那份文件坏了，或者想重传一遍时，运行 `machine-setup --force`。
- 不再使用某台机器时，在那台机器上删掉 `~/.local/share/herdr-web-satellite`、`~/.config/herdr-web-satellite` 和 `~/.local/state/herdr-web-satellite`。

远程机器上的 agent 同样需要[配置好对话记录](#在工作站配置-agent)，在那台机器的账号下做。对话记录不在默认位置时，在那台机器上建 `~/.config/herdr-web-satellite/config.toml`，写上 `[herdr]` 和 `[paths]` 两节，写法和网关的配置相同。

网关有手机在用时才连接远程机器，连续 3 分钟没人用就断开，助手进程随之退出。之后每次 `npm run deploy` 上线新版本都会自动更新各台机器；更新不了时会提示，首页上那台机器显示「需要更新」，这时重新运行 `machine-setup`。设计见 [`docs/superpowers/specs/2026-12-28-herdr-web-remote-machines-design.md`](docs/superpowers/specs/2026-12-28-herdr-web-remote-machines-design.md)。

## 在手机上使用

### 界面设置

点首页右上角的齿轮打开设置，可以切换语言、皮肤和明暗模式，也可以退出登录。默认使用简体中文、经典皮肤，明暗跟随系统。偏好只保存在当前浏览器。

在「界面皮肤」中点选缩略图即可切换。**经典**保留原有外观，**Linear** 使用紧凑列表和工具时间线，**Gruvbox** 用暖色和等宽字体突出命令，**Kindle** 用纸色背景和设备自带的衬线字体显示正文，**iOS** 提供待确认摘要、执行时间线和独立建议条，**Notion** 使用文档式排版和状态标签。每款都支持跟随系统、浅色和深色。切换皮肤会保留工作区顺序、机器标识和审批选项。

原来选用 GitHub 皮肤的浏览器会自动切换到 **iOS**，明暗偏好保持不变。

选用 **iOS** 后，在「全部」顶部可查看等待最久的一项及其所在机器和工作区。点摘要只进入会话，点「另有 N 项」筛选全部待办。滚动和触摸时暂缓替换摘要，回到顶部后更新。返回首页会恢复本次登录期间的筛选和滚动位置。对话中点工具行展开详情，上翻历史时点向下箭头回到最新。支持降低透明度和减少动态效果的浏览器会响应相应的系统偏好。

### 对话快捷操作

在「对话」页点右上角的「···」打开快捷菜单。长按空白处或工具调用行约 500 毫秒也能打开同一菜单，滑动会取消，点菜单外可关闭。主对话中，点标题下方带下箭头的 agent 名称可直接打开「模型与 effort」。打开面板只读取模型信息，任务结束后才可点「切换」。

新建对话沿用当前窗格和目录，Codex 发送 `/new`，Claude Code 和 AGY 发送 `/clear`。手机草稿不会随指令发出。运行中或等待审批时无法新建。AGY 可能要等你发送下一条消息后才会上报新会话。

Codex 主对话发过首条消息后，长按空白处选「侧边对话」，再长按选「返回主对话」。两边都可以在任务运行时切换，回复会继续生成。两边的文字草稿分开保存，有附件时请先发送或移除。等待审批时先处理当前问题。

首次打开用 `/side`，已有侧边对话时优先用 Codex 的 `Ctrl+/` 切换焦点。切换不会发送 `Ctrl+C`。有多条侧边对话时，网关在内存里记住最近返回的那一条，并在每次轮换后核对所属主线程。无法确认输入框、快捷键或目标对话时会停止切换。

Claude Code 的「侧边对话」就是它的 `/btw`，在手机上单独打开一页。Claude 看得到主对话，但这里的问答不进入主对话，主对话运行时也能问。可以接着问，也可以点「新开」。在对话页直接发 `/btw 问题` 效果一样。电脑的输入框里有没发出的文字时不会发送。

发送后，网关把键盘焦点还给主对话。同时开着几个侧边对话时，焦点先留在正在回答的那个。从对话页发消息或点「中断」前，网关都会先切回主对话，所以消息不会误入侧边对话。回答写进记录后显示全文。主对话运行时，要等这一轮结束才会写入，这期间显示从终端画面读到的内容，太长时只有一部分。窗格很窄时，Claude 会用浮层盖住输入框，手机关闭这一页时也会关掉它。

「模型与 effort」显示最近一次回复用的模型，空闲或已完成时可以切换，下一条消息生效。网关向窗格发送 agent 自己的指令，并从画面确认结果：Codex 发送 `/model <模型> --reasoning=<级别>`，只影响当前会话；Claude Code 发送 `/model` 和 `/effort`，AGY 发送 `/model`，两者都会同时存为新会话的默认。Claude 有时会再确认一次，因为换模型要重新读取整个对话，这时照常在确认卡片上选择。模型列表来自 Codex 的本机缓存和 `agy models`，Claude 用官方别名，指向各系列的最新版本。

「使用额度」只在打开或刷新时读取。查一次要几秒，所以先显示电脑上现成的数：上次查到的、Claude 状态栏存下的、Codex 对话记录里的，取最新的；超过 5 分钟的显示成灰色并标明「上次」，查到后自动换掉。Codex 通过 [App Server](https://developers.openai.com/codex/app-server/) 查询，AGY 通过 [`agy usage --json`](https://antigravity.google/docs/cli/commands/usage/) 按模型组展示。Claude 由 Claude Code 自己的 `get_usage` 查询，账号有单独计算每周额度的模型（如 Fable）时各列一行；Pro 套餐[不含 Fable](https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan)，这一行会标明「套餐不含」。三者使用工作站登录 shell 的默认账号，可能与单个窗格单独配置的账号不同；Claude 的每周重置时间和该会话的状态栏快照对不上时，改用快照。

查一次要几秒，所以面板先显示上次的数和更新时间，查到新的自动换上。30 秒内不重复查询，手动刷新最短间隔 5 秒。没查到时保留上次的数并提示，已到重置时间的不显示。上次的结果在用户的运行目录里各存一个小文件，只含百分比、重置时间和模型名称。缺少某个周期时显示「暂不可用」。

默认由网关直接调用 CLI。如果工作站的代理启动器需要切换用户组，终端能查询但网关无法查询，可在工作站配置文件里加入以下设置并重启网关。

```toml
[usage]
runner = "systemd-user"
```

该选项需要工作站的 `/usr/bin/systemd-run` 和 systemd 用户服务。网关保留 `NoNewPrivileges=yes`，由用户服务管理器按需启动独立的普通用户任务，使用登录环境里的代理启动器。该任务只执行固定的 Codex、AGY 或 Claude 额度查询，不接受手机传入的命令，最长运行 16 秒。结果通过管道返回，不增加常驻进程。

如果账号没有返回额度，可以在任务空闲时打开原生 `/status`（Codex）或 `/usage`（AGY、Claude）。打开额度面板本身不会向窗格发送按键。

### 发送和确认

Codex 运行中也能追问。电脑端出现 `Shift + ←` 提示时，手机对话页会在输入框上方显示追问数量。对话记录里已有的最新追问会固定在这里，方便你在 Codex 继续输出时查看题目和选项。点「查看并回答」打开题目，直接点选答案，或在下方输入自己的回答。「下一题」和「上一题」对应 Codex 的 Shift 加方向键。在第一题点「回到对话」可以先继续发普通消息。「跳过」会移除当前题目。

如果 Codex 提示需要操作，画面重绘时只读到了空输入框，手机会用本轮记录显示「最近的追问」。点「查看并回答」只会尝试打开题目。等当前题面核对成功后，才能点选或提交答案。

切换或提交前，网关核对当前会话和题面。题目变化时不会把旧回答发给新问题。任务结束后，已写入记录的追问和回复仍能在对话中查看，历史题目不会再次弹出。

发送期间可以继续编辑下一条消息。上一条的回执不会清掉新输入的文字。切走对话或关闭输入框时，正在上传的附件会取消，仍在处理的图片也不会继续上传。

agent 运行中继续发消息（或在电脑端排队）时，输入框上方会显示紧凑的待处理消息条（区分本轮补充与后续排队，支持多条展开/收起，弹出确认卡片时自动让位），被吸收或开始下一轮后自动更新到对话流。

遇到「本会话都允许」「允许，以后不再问」等扩大范围的授权，各款皮肤都会先显示终端选项原文。核对机器、目录和适用范围，点「确认授权」才会提交。点「返回」不发送任何内容。

确认卡片会核对题目、说明、选项顺序、选择模式和勾选状态。电脑上的选项变了，请在新卡片上重新确认。升级网关后请刷新旧页面，旧版卡片缺少确认标识，网关会拒绝执行。

如果问题没有标准选项，对话页底部会显示当前问题。用方向键选择，按「回车确认」提交。需要文字时先点「填入」，核对内容后再确认。「取消」只发送一次 Esc。每次操作前网关都会核对当前画面，内容有变时请重新选择。

自定义回答支持终端折行。若只显示了部分回答，网关会停止自动提交，手机在当前对话页显示已填入的内容供你核对。多选题自动确认前会再次核对 agent 和复核页上的原问题。

如果网络中断导致对话页加载失败，可以点「重试」或返回列表重新打开。再次失败时可以刷新页面获取最新版本。公式加载失败时先显示原文，网络恢复或 30 秒后会重试，页面隐藏时推迟到前台。

### 运行进度

运行中的 agent，卡片右上角显示这一轮已经跑了多久，第二行显示第几步和最新动作，例如「进行中 · 第 23 步 · Bash · npm test」。最新动作是最近一次工具调用和最近一句回复里较新的那个。

- 一步是 agent 的一次工具调用，并行调用各算一步；这一轮从你最近发的一条消息算起。
- 常规更新时，网关只解析新追加的完整记录，计步和最新动作共用同一次读取。中断标记和回答 agent 的中途提问都沿用原来的一轮。这一轮太长、开头不在最近 2 MiB 里时（例如网关重启时正在跑），只显示最新动作，从下一轮起恢复步数。
- 只对能读到对话记录的 agent 显示；显示终端的 agent 不变。

### 首页的顺序

有对话记录时，已完成和空闲卡片使用最近一条用户消息或 agent 回复的时间。只有实际回复能作为「刚完成」的时间依据。改标题、更新队列或写入后台状态不会刷新消息时间。等待确认时优先显示进入等待的时间，网关启动时已经在等待的窗格则使用最近消息的时间。找不到可靠时间时留空。

工作区按 Herdr 里的编号排列，本机在前，远程机器按配置文件里的先后接在后面。在首页的「设置 → 调整顺序」里按住手柄可以拖动。工作区只能在同一台机器内移动，新顺序会写进那台机器的 Herdr，电脑和其他设备都会跟着变，移动主仓库时会带上它的 worktree。机器的顺序只保存在当前浏览器。

每个工作区里，agent 按 5 级优先顺序分组：等你确认、刚完成（最近 10 分钟内完成过任务且未开始新一轮或切走会话）、运行中、已完成/空闲、状态未知。组内新的在前：等你确认按进入等待时间，刚完成按完成时间，运行中按这一轮开始的时间，其余按最后活动时间；时间相同或未知时，按窗格创建顺序。刚完成状态不区分是否在其他端侧看过，超过 10 分钟或进入新一轮后自动退回普通状态。

### 新建工作区和 agent

首页右上角的「＋」新建 Herdr 工作区：选一个目录（最近用过的，或逐级浏览），名称默认是目录名。每个工作区标题旁的「＋」在这个工作区里新建 agent，分两栏：

- **新任务**：选 Claude、Codex 或 Antigravity，目录默认是这个工作区最常用的目录，可以顺带写第一条消息。
- **接着做**：列出最近 30 天的 Claude 和 Codex 会话，这个工作区用过的目录排在前面。正在某个窗格里运行的会话会直接打开，不会再开第二个。

新 agent 在电脑上对应的工作区里新开一个标签页，不会切走电脑当前的画面。启动后手机直接进入它的对话页；启动失败时，刚开的标签页会被关掉。选到家目录、`/` 或不在 git 仓库里的目录时只提醒，不拦。

网关通过工作站用户的登录 shell 检测装了哪些 agent（结果缓存 10 分钟）。检测不准时，可以在 `config.toml` 里写死，见[配置参考](#配置参考)。

浏览目录时每层最多检查 4096 个条目，显示最多 200 个目录。历史会话列表缓存 30 秒。Claude 目录扫描最多检查 1024 个项目条目和 8192 个项目内条目，单个项目上限 2048 个。Claude 和 Codex 各保留最多 500 个候选会话，每组显示最多 50 个。达到上限时，列表可能缺少部分结果。

### 发送图片和文件

对话页输入框最左边的「＋」打开手机自带的选择（照片图库、拍照、选择文件），可以多选；在输入框里粘贴图片也会加进来。agent 运行时这个位置显示「中断」，停下后「＋」才出现。选好后立即上传，缩略图上显示进度，失败可以重试，× 移除。全部传完才能发送，可以只发附件不写文字。

- 图片在手机上先缩到长边 2048 像素并转成 JPEG（iPhone 的 HEIC 一并转换），通常只有几百 KB。手机解不开的图片按普通文件发送。
- 单张图片最大 8 MiB，单个文件最大 20 MiB，一条消息最多 9 个附件。以 `/` 开头的指令不能带附件。
- 文件存在工作站的临时目录里，消息末尾每个附件追加一行 `附件：<路径>`（英文界面为 `Attachment: <路径>`），agent 按路径读取。对话里这些行显示为缩略图或文件名。
- 附件在 3 天后停止提供，启动网关和上传时清理过期文件。总量上限为 500 MiB，包含并发上传的预留空间，空间不足时先删除最旧的附件。最多保留 4096 个上传目录。工具在目录里生成的其他普通文件也计入容量，多文件目录不再用于发送附件。单次清理最多检查 8192 个顶层条目和 16384 个子条目，超出扫描预算时仍清理已发现的过期附件，空间无法核实时暂停新上传。系统也可能提前清空临时目录。
- 超过 256 KiB 的预览图会在工作站侧压缩为 WebP 缩略图；无法缩略且超过 2 MiB 的图片可点「打开原图」。预览失败时，弱网恢复或回到前台会自动重试，只有网关确认附件已过期才显示过期提示。
- Claude Code 第一次读项目外的文件时会请求确认，手机上显示为确认卡片。

从旧版本升级的 VPS 部署需要在工作站重新运行一次 `server-setup --print` 检查、再 `--apply`，给服务器的 nginx 加上上传路径：只有这一条路径放宽请求体到 21 MiB，并且边收边转发，不写服务器磁盘。不使用 VPS 的部署不需要这一步。

独立站点的 nginx 会留几条到网关的空闲连接重复使用，每个请求少等一个隧道来回。旧部署先更新网关，再同样重新运行一次 `server-setup` 就会启用。共享站点仍然每个请求新建连接。

## 日常维护

更新时在工作站的源码仓库里执行 `npm run deploy`，随后刷新手机页面。它把已提交的代码构建到 `~/.local/share/herdr-web/releases` 下的新版本目录，切换后重启网关并检查能否响应；没有响应就自动恢复原来的版本。最多保留三个版本，`node dist/server/cli.js deploy --rollback` 换回上一版。第一次执行后，服务改为从版本目录启动，之后在仓库里构建或改代码不影响正在运行的网关。

新版 nginx 模板在 herdr-web 的转发和离线页面位置关闭访问日志，并丢弃这些位置的错误日志，避免把目录、搜索词等请求信息写入公网磁盘。排查时使用工作站的网关日志。已有 VPS 要启用这项变更，请先用 `node dist/server/cli.js server-setup --print` 检查脚本，再按部署流程应用。若另有前置代理，也需单独检查其日志设置。

- **设备管理**：`devices` 列出已绑定设备，`revoke <名称>` 吊销设备并让它的会话立即失效。
- **审计日志**：`~/.local/state/herdr-web/audit.log` 记录操作类型、目标和结果，按 1 MiB 轮换，保留当前文件和一份历史文件。对远程机器的操作在网关上记设备、机器和动作，那台机器的 `~/.local/state/herdr-web-satellite/audit.log` 里另记一条。
- **远程机器**：`machines` 检查每台机器能否连上、助手程序是否装好、那边的 herdr 是否在运行。
- **健康检查**：`/herdr/healthz` 检查网关进程能否响应。`/herdr/readyz` 检查工作站的 Herdr 连接和协议兼容性，不可用时返回 HTTP 503。网关复用近期探测结果，缓存 10 秒。
- **服务状态**：`node dist/server/cli.js status`。
- **错误日志**：意外出错时网关在 `journalctl --user -u herdr-web` 里留一行，只有出错的位置、错误类型和错误码，不含消息内容；同一种错误一分钟只记一行。

### 排查公网代理

工作站执行 `node dist/server/cli.js status --proxy`。除普通 `status` 的四项检查外，这个命令使用配置中的管理员 SSH 连接做一次只读检查。它使用已有的主机密钥信任和非交互认证，不重载服务，不写诊断文件。没有 VPS 时用普通 `status`。

| 检查结果 | 优先排查 |
|---|---|
| `gateway` 正常，`forward` 失败 | SSH 反向隧道及服务器回环端口 |
| `forward` 正常，`nginx_config` 失败 | 服务器上执行 `nginx -t`，检查配置和证书权限 |
| `forward` 和 `nginx_config` 正常，`nginx_tls` 失败 | 实际 TLS 监听地址、证书和站点转发。共享站点也需要让 `tls_listen` 与实际监听一致 |
| `nginx_tls` 正常，`public` 失败 | 域名解析、外部网络和前置代理 |
| `ssh-failed` | 管理员 SSH 连接失败，远端检查未完成 |

新模板在离线响应里用 `X-Herdr-Upstream-Status` 保留上游状态码，502 通常表示连接或响应异常，504 表示超时。nginx 直接拒收超大请求时返回 413 和 `X-Herdr-Proxy-Error: body-too-large`。排查时只需记录这些值，无需复制请求网址或凭证。

需要临时查看 nginx 原始错误时，先暂停真实访问，在隔离的合成请求测试期间把目标 location 的 `error_log /dev/null crit;` 临时换成 `error_log stderr error;`，用 `nginx -t` 确认后平滑重载。仅在已确认标准错误流是私有且有容量上限的环境使用。复测后立即恢复原配置、再次检查并重载。原始日志可能带有请求路径，请勿分享。

## 配置参考

所有和部署有关的信息都只放在不进仓库的本地配置里，默认是 `~/.config/herdr-web/config.toml`。带占位符的完整示例见 [config.example.toml](config.example.toml)。常改的项：

| 位置 | 项 | 作用 |
|---|---|---|
| 顶层 | `public_origin` | 手机访问的源地址（不含 `/herdr/`），Passkey 绑定它的主机名 |
| `[server]` | `site_mode` | `"shared"` 加进已有站点（默认），`"dedicated"` 生成独立站点并自动签发证书 |
| `[server]` | `tls_listen` | 独立站点时 nginx 实际监听的地址和端口 |
| `[paths]` | `claude_projects`、`codex_sessions`、`agy_brain` | 各 agent 对话记录的位置 |
| `[paths]` | `image_roots` | 额外允许手机读取的图片目录 |
| `[paths]` | `upload_dir` | 手机发来的附件目录，默认在系统临时目录下。服务管理器给网关单独的 `/tmp` 时改到 agent 也能访问的目录 |
| `[launch]` | `agents` | 写死手机上可新建的 agent，例如 `["claude", "codex"]`；写了就不再检测 |
| `[[machines]]` | `name`、`ssh`、`node` | 一台远程机器：手机上显示的名称、ssh 目标（省略时同名称）、用哪个 Node（省略时先用那台机器上的，没有就自动配；`"bundled"` 总是用配过去的；也可以写路径）。最多 8 台 |

## 开发

开发可运行 `npm test` 和 `npm run typecheck`。运行一次 `bash scripts/install-hooks.sh` 启用 Git 钩子。暂存内容和提交信息检查也使用 `private/leak-patterns.txt` 中的本地敏感词。推送前会用内置规则检查即将上传的 Git 对象。命中时只报告来源类型。

给远程机器自动配的 Node 版本固定在 `src/server/machines/node-runtime.ts`。升级时运行 `node scripts/update-node-runtime.mjs <版本> --keyring <pubring.kbx>`：它取官方的摘要表，用 [nodejs/release-keys](https://github.com/nodejs/release-keys) 里的公钥环校验发布者的签名，再重写这个文件。改动看过再提交。

确认卡片靠解析终端画面。Claude Code 或 Codex 升级后，遇到确认框时运行 `node dist/server/cli.js capture-dialog <窗格编号>`，把画面和解析结果存到 `private/dialog-captures/`（含真实对话，不进仓库），再运行 `npx vitest run test/server/dialog-captures.test.ts` 核对。流程和设计见 `docs/superpowers/specs/2026-12-07-herdr-web-dialog-contract.md`。

## 许可证与商标

[MIT](LICENSE)。herdr-web 与 herdr 官方项目无隶属关系，也未获得其认可。

`src/web/assets/` 里的产品图标（Claude Code、Codex、Antigravity）及相关名称是各自所有者（Anthropic、OpenAI、Google）的商标，仅用于在列表中标明 agent 类型。这些图标**不在 MIT 许可范围内**，其使用受各所有者的商标和品牌规范约束。herdr-web 与这些公司没有任何关联，也未获得其认可。
