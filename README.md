# herdr-web

**简体中文** · [English](README.en.md)

[herdr](https://herdr.dev) 的**非官方**手机网页端：离开电脑时，用手机浏览器随时查看 herdr 里各个编程 agent（Claude Code、Codex 等）的进展，并和它们对话。

> 状态：**v1 开发完成，真机验收中**。设计文档见 [`docs/superpowers/specs/2026-12-05-herdr-web-design.md`](docs/superpowers/specs/2026-12-05-herdr-web-design.md)，实施计划见 [`docs/superpowers/plans/2026-12-05-herdr-web.md`](docs/superpowers/plans/2026-12-05-herdr-web.md)。

![手机端界面设计稿](docs/superpowers/specs/assets/2026-12-05-herdr-web-ui-mockup.png)

## 设计要点

- **聊天视图为主，终端视图兜底**：读取 agent 自己的对话记录渲染成聊天气泡；agent 弹出确认框时，变成手机上的大按钮。
- **安全优先**：
  - herdr 和网关都只在你自己的电脑上运行，只监听本机地址。
  - 通过 SSH 反向隧道连到你的公网服务器，隧道端口只绑在服务器的回环地址上。
  - 用 passkey（Face ID / 指纹）登录。
  - 网关只放行白名单操作：读状态、读对话、发消息、处理确认框、中断。
- **不给公网服务器加负担**：公网服务器复用 nginx 和 SSH。应用、对话记录和应用状态都留在工作站。
- **按需传输**：页面一进后台就断开，只传变化的部分。

```
手机浏览器 ─HTTPS─▶ 公网服务器 nginx /herdr/ ─▶ 127.0.0.1:<REMOTE_PORT>
                                                   ║ SSH 反向隧道（由电脑主动连出）
                                     你的电脑: herdr-web 网关 ─▶ herdr socket
```

## 安装与部署

下面是使用公网 VPS 和 nginx 的部署方式。如果没有自己的 HTTPS 域名，或希望直接在工作站接入隧道服务，请看[没有自己的 HTTPS 域名](#没有自己的-https-域名)。

前提条件

- 工作站上已在运行 herdr（协议 22），并安装了 Node ≥ 22、OpenSSH 客户端和 systemd 用户服务。
- 公网服务器已安装 Bash、nginx、OpenSSH 服务和 curl，你能以管理员身份 SSH 登录。独立站点还需要 acme.sh 或 certbot，以及正在运行的 cron。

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

`install-services` 会检查并启用当前工作站用户的 systemd linger，使网关和隧道在开机后、登录前运行。如果系统要求管理员授权，请由管理员执行 `loginctl enable-linger <工作站用户名>`，然后重试安装。

### 在工作站安装 Codex 会话钩子

如果用手机查看 Codex，请用运行 Herdr 和 Codex 的工作站账号安装 Herdr 官方集成。运行下列命令需要工作站上有 Herdr 和 Python 3。

```bash
herdr integration install codex
herdr integration status
```

在 Herdr 的窗格里新开一个 Codex 会话并开始第一轮对话。如果 Codex 提示审核钩子，打开 `/hooks`，核对 Herdr 的 `SessionStart` 命令并信任它。构建项目并生成本地配置后，在另一个工作站终端运行以下检查。

```bash
node dist/server/cli.js codex-hook-status
```

输出给出已收到原生会话上报的窗格数和 Codex 窗格总数。例如 `2/2` 表示两个窗格均已上报，`0/2` 表示应检查钩子信任状态和会话是否从 Herdr 中启动。要验证切换，在同一工作目录新开两个不同的测试会话，运行 `node dist/server/cli.js codex-hook-status --verify-switch`，按提示在其中一个窗格执行 `/new`，再用 `/resume` 恢复原会话。在新建或恢复的会话中开始一轮对话后，再按回车采样。该检查只读，比较在内存中完成，输出省略真实 ID。

网关优先使用 Herdr 报告的原生会话引用。缺少上报时，网关可按完整标题和工作目录自动匹配；切回 Codex 仍加载的会话时，上报可能保留旧值。当原生上报和唯一标题匹配明确指向不同记录时，网关会切到终端，等映射同步后再开放写操作。钩子在工作站执行，通过本机 Unix socket 将窗格 ID 和会话 ID 交给 Herdr。事件还可能包含本地对话文件路径，官方脚本会将输入短暂写入临时文件。请把真实钩子事件和本机配置留在工作站。

钩子由 Herdr 官方维护。可在上游核对脚本，使用上述 Herdr 命令安装和更新。 [Herdr v0.9.5 的 Linux 钩子源码](https://github.com/herdrdev/herdr/blob/v0.9.5/src/integration/assets/codex/herdr-agent-state.sh)

### 在手机查看 Antigravity CLI（AGY）对话

用运行 Herdr 和 AGY 的工作站账号执行 `herdr integration install antigravity-cli`。在 Herdr 窗格内运行 `agy` 并开始一轮对话。Herdr 在模型调用前上报会话 ID，网关根据该 ID 读取对应的 `transcript.jsonl`。切换会话后，对话页在收到新上报时更新。等待上报或日志写入期间可继续使用终端。 [Herdr AGY 集成](https://herdr.dev/tui/docs/integrations/#antigravity-cli) · [Google 钩子文档](https://antigravity.google/docs/hooks/)

如果 AGY 的 `brain` 目录在其他位置，在工作站配置的 `[paths]` 中设置 `agy_brain`。日志仅由工作站网关按需读取，沿用现有分页和增量推送。

### 查看 Agent 输出的图片

对话页会识别 Claude Code、Codex 和 AGY 回复及工具结果中的本地图片引用。有些工具会直接返回内联图片，Codex 的生成图也可以按记录中的保存路径显示。图片在手机上按需读取，点图可打开原图。

默认允许读取明确引用的项目内图片，以及可确认属于当前会话的 Codex 和 AGY 产物。截图工具把图存到其他位置时，可在工作站的 `[paths]` 中通过 `image_roots` 额外授权具体目录。支持 PNG、JPEG 和 WebP，本地图片上限为 8 MiB，内联图片上限为 1 MiB，同时受现有会话记录读取上限约束。

### 手机界面设置

首页右上角的齿轮打开设置，可选「简体中文」或「English」，并切换主题或退出登录。默认使用简体中文，语言和主题保存在当前浏览器。右上角的「＋」用于新建工作区。

### 在手机上新建工作区和 agent

首页右上角的「＋」新建 Herdr 工作区：选一个目录（最近用过的，或逐级浏览），名称默认是目录名。每个工作区标题旁的「＋」在这个工作区里新建 agent，分两栏：

- **新任务**：选 Claude、Codex 或 Antigravity，目录默认是这个工作区最常用的目录，可以顺带写第一条消息。
- **接着做**：列出最近 30 天的 Claude 和 Codex 会话，这个工作区用过的目录排在前面。正在某个窗格里运行的会话会直接打开，不会再开第二个。

新 agent 在电脑上对应的工作区里新开一个标签页，不会切走电脑当前的画面。启动后手机直接进入它的对话页；启动失败时，刚开的标签页会被关掉。选到家目录、`/` 或不在 git 仓库里的目录时只提醒，不拦。

网关通过工作站用户的登录 shell 检测装了哪些 agent（结果缓存 10 分钟）。如果检测不准，可以在 `config.toml` 里写死：

```toml
[launch]
agents = ["claude", "codex"]
```

### 独立子域名（推荐）

把 herdr-web 放在单独的子域名（例如 `herdr.example.com`）上，它就和同一域名下的其他网页不同源，那些网页出了问题也碰不到它。做法：

1. 让子域名的 DNS 指向服务器（A 记录；如果有 AAAA 记录也要指向这台服务器），并确保服务器的 80 端口由 nginx 提供（用于签发证书）。
2. 在 `config.toml` 里把 `public_origin` 设成 `https://herdr.example.com`，在 `[server]` 下设 `site_mode = "dedicated"`。公网使用非标准端口时，把端口写进 `public_origin`，例如 `https://herdr.example.com:8443`。nginx 默认监听该端口，前面有分流程序时用 `tls_listen` 指定 nginx 的实际监听地址和端口。
3. 运行 `server-setup --apply`。它会生成独立的 nginx 站点，用服务器上的 acme.sh 或 certbot 签发证书，每天检查这一张证书并在续期后重载 nginx。支持 `/etc/cron.d` 的系统写入 `/etc/cron.d/herdr-web-cert`，使用 daily run-parts 的系统写入 `/etc/periodic/daily/herdr-web-cert`。
4. 重启网关后，用 `enroll` 在新地址上重新绑定手机（passkey 绑定的是域名），再用 `revoke` 吊销旧设备。

### 没有自己的 HTTPS 域名

Passkey 绑定和登录需要手机浏览器能访问的稳定 HTTPS 域名。这个域名可以由第三方提供。每次启动都换地址的临时隧道会影响已绑定的 Passkey。 [WebAuthn 规范](https://www.w3.org/TR/webauthn-3/#relying-party-identifier)

#### 有公网 VPS：Duck DNS + Let’s Encrypt

1. 在 Duck DNS 注册一个子域名，例如 `your-name.duckdns.org`，把 A 记录指向 VPS 的公网 IPv4。只有 VPS 可以通过 IPv6 提供网站时，再配置指向它的 AAAA 记录。 [Duck DNS 配置说明](https://www.duckdns.org/spec.jsp)
2. 在工作站运行前面的构建和 `init` 命令。在本地 `config.toml` 中设 `public_origin = "https://your-name.duckdns.org"`。把 `[server]` 中的 `host`、`ssh_port` 和 `admin_user` 填成 VPS 的 SSH 连接信息，并设置 `site_mode = "dedicated"`。
3. 确认 VPS 的公网 80 端口可用于证书验证，HTTPS 端口可供手机访问。按[独立子域名](#独立子域名推荐)的流程检查并应用 `server-setup`，再运行 `install-services` 和 `enroll`。Duck DNS 提供域名解析，部署脚本通过 acme.sh 或 certbot 签发和安排证书续期。 [Let’s Encrypt 验证说明](https://letsencrypt.org/docs/challenge-types/#http-01-challenge)

#### 没有 VPS：ngrok 或 Tailscale

在运行 Herdr 的工作站构建应用并生成本地配置：

```bash
npm ci && npm run build
node dist/server/cli.js init
```

选择一个入口，在同一台工作站上运行对应服务。以下命令使用默认的网关端口 `8080`。

- **ngrok 公网入口**：安装并登录 ngrok 后运行 `ngrok http 8080`。使用账号分配的固定 `https://…ngrok-free.dev` 地址。免费入口首次访问可能显示提示页，进入站点后再绑定设备。 [ngrok 快速入门](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart) · [提示页说明](https://ngrok.com/docs/faq/browser-warning)
- **Tailscale Serve 私网入口**：让手机和工作站加入同一个 Tailnet，在工作站运行 `tailscale serve --bg 8080`，使用命令返回的 `https://…ts.net` 地址。首次启用时按提示配置 MagicDNS 和 HTTPS。 [Tailscale Serve 文档](https://tailscale.com/docs/reference/tailscale-cli/serve)
- **Tailscale Funnel 公网入口**：需要让 Tailnet 之外的手机直接访问时，选择 `tailscale funnel --bg 8080`，并使用返回的 HTTPS 地址。Funnel 会把这项服务开放到公网，Serve 适合仅在 Tailnet 内使用。 [Tailscale Funnel 文档](https://tailscale.com/docs/reference/tailscale-cli/funnel)

把实际入口的 `https://主机名` 填入 `~/.config/herdr-web/config.toml` 的 `public_origin`。端口若出现在手机访问地址中，也一并填写。`/herdr/` 是页面路径，`public_origin` 只填写源地址。保留 `[server]` 中的示例字段即可；这条部署路径用 `serve` 启动网关，跳过 `server-setup` 和 `install-services`。

在工作站启动网关，保持网关和所选的隧道服务运行：

```bash
node dist/server/cli.js serve
```

在手机打开 HTTPS 地址下的 `/herdr/readyz`，确认返回 `{"ok":true}`。再在工作站的另一个终端生成一次性绑定码：

```bash
node dist/server/cli.js enroll
```

打开 `enroll` 打印的 `/herdr/#/enroll` 入口，用一次性绑定码注册 Passkey。

### 设备管理

`devices` 列出已绑定设备，`revoke <名称>` 吊销设备并让它的会话立即失效。审计日志在 `~/.local/state/herdr-web/audit.log`，记录操作类型、目标和结果。日志按 1 MiB 轮换，保留当前文件和一份历史文件。

### 健康检查

`/herdr/healthz` 检查网关进程能否响应。`/herdr/readyz` 检查工作站的 Herdr 连接和协议兼容性，不可用时返回 HTTP 503。网关复用近期探测结果，缓存 10 秒。

## 开发

开发可运行 `npm test` 和 `npm run typecheck`。运行一次 `bash scripts/install-hooks.sh` 启用 Git 钩子。暂存内容和提交信息检查也使用 `private/leak-patterns.txt` 中的本地敏感词。推送前会用内置规则检查即将上传的 Git 对象。命中时只报告来源类型。

## 安全前提

- herdr-web 能让手机给 agent 发消息，等同于能在你的电脑上执行命令，请按 SSH 登录的级别对待它。
- 它和所在域名的其他页面**同源**：这个域名上不能有任何不可信内容（第三方脚本、用户上传、有 XSS 的应用）。做不到的话，给它单独一个子域名。
- 公网服务器会看到明文流量（TLS 在 nginx 终止），必须是你信任的机器。

## 配置原则

所有和部署有关的信息都只放在不进仓库的本地配置里，默认是 `~/.config/herdr-web/config.toml`。域名、服务器地址、端口和账号名可参考带占位符的 [config.example.toml](config.example.toml)。

## 许可证

[MIT](LICENSE)

herdr-web 与 herdr 官方项目无隶属关系，也未获得其认可。

## 商标

`src/web/assets/` 里的产品图标（Claude Code、Codex、Antigravity）及相关名称是各自所有者（Anthropic、OpenAI、Google）的商标，仅用于在列表中标明 agent 类型。这些图标**不在 MIT 许可范围内**，其使用受各所有者的商标和品牌规范约束。herdr-web 与这些公司没有任何关联，也未获得其认可。
