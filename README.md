# herdr-web

**An unofficial mobile web client for [herdr](https://herdr.dev)** — check on your coding agents and talk to them from your phone's browser.

[herdr](https://herdr.dev) 的**非官方**手机网页端：离开电脑时，用手机浏览器随时查看 herdr 里各个编程 agent（Claude Code、Codex 等）的进展，并和它们对话。

> 状态：**v1 开发完成，真机验收中**。设计文档见 [`docs/superpowers/specs/2026-12-05-herdr-web-design.md`](docs/superpowers/specs/2026-12-05-herdr-web-design.md)，实施计划见 [`docs/superpowers/plans/2026-12-05-herdr-web.md`](docs/superpowers/plans/2026-12-05-herdr-web.md)。

![UI mockup](docs/superpowers/specs/assets/2026-12-05-herdr-web-ui-mockup.png)

## 设计要点

- **聊天视图为主，终端视图兜底**：读取 agent 自己的对话记录渲染成聊天气泡；agent 弹出确认框时，变成手机上的大按钮。
- **安全优先**：
  - herdr 和网关都只在你自己的电脑上运行，只监听本机地址。
  - 通过 SSH 反向隧道连到你的公网服务器，隧道端口只绑在服务器的回环地址上。
  - 用 passkey（Face ID / 指纹）登录。
  - 网关只放行白名单操作：读状态、读对话、发消息、处理确认框、中断。
- **不给公网服务器加负担**：服务器上只加一段 nginx 转发配置，不跑应用，也不存任何数据。
- **按需传输**：页面一进后台就断开，只传变化的部分。

```
手机浏览器 ─HTTPS─▶ 公网服务器 nginx /herdr/ ─▶ 127.0.0.1:<REMOTE_PORT>
                                                   ║ SSH 反向隧道（由电脑主动连出）
                                     你的电脑: herdr-web 网关 ─▶ herdr socket
```

## 安装与部署

前提：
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

### 独立子域名（推荐）

把 herdr-web 放在单独的子域名（例如 `herdr.example.com`）上，它就和同一域名下的其他网页不同源，那些网页出了问题也碰不到它。做法：

1. 让子域名的 DNS 指向服务器（A 记录；如果有 AAAA 记录也要指向这台服务器），并确保服务器的 80 端口由 nginx 提供（用于签发证书）。
2. 在 `config.toml` 里把 `public_origin` 设成 `https://herdr.example.com`，在 `[server]` 下设 `site_mode = "dedicated"`。公网使用非标准端口时，把端口写进 `public_origin`，例如 `https://herdr.example.com:8443`。nginx 默认监听该端口，前面有分流程序时用 `tls_listen` 指定 nginx 的实际监听地址和端口。
3. 运行 `server-setup --apply`。它会生成独立的 nginx 站点，用服务器上的 acme.sh 或 certbot 签发证书，每天检查这一张证书并在续期后重载 nginx。支持 `/etc/cron.d` 的系统写入 `/etc/cron.d/herdr-web-cert`，使用 daily run-parts 的系统写入 `/etc/periodic/daily/herdr-web-cert`。
4. 重启网关后，用 `enroll` 在新地址上重新绑定手机（passkey 绑定的是域名），再用 `revoke` 吊销旧设备。

设备管理：`devices` 列出已绑定设备，`revoke <名称>` 吊销设备并让它的会话立即失效。审计日志在 `~/.local/state/herdr-web/audit.log`。

开发可运行 `npm test` 和 `npm run typecheck`。运行一次 `bash scripts/install-hooks.sh` 启用 Git 钩子。暂存内容和提交信息检查也使用 `private/leak-patterns.txt` 中的本地敏感词。推送前会用内置规则检查即将上传的 Git 对象。命中时只报告来源类型。

## 安全前提

- herdr-web 能让手机给 agent 发消息，等同于能在你的电脑上执行命令，请按 SSH 登录的级别对待它。
- 它和所在域名的其他页面**同源**：这个域名上不能有任何不可信内容（第三方脚本、用户上传、有 XSS 的应用）。做不到的话，给它单独一个子域名。
- 公网服务器会看到明文流量（TLS 在 nginx 终止），必须是你信任的机器。

## 配置原则

所有和部署有关的信息都只放在不进仓库的本地配置里，默认是 `~/.config/herdr-web/config.toml`，仓库只提供带占位符的示例配置。这些信息包括域名、服务器地址、端口、账号名。

## License

[MIT](LICENSE)

herdr-web is not affiliated with or endorsed by the herdr project.

## 商标

`src/web/assets/` 里的产品图标（Claude Code、Codex、Antigravity）及相关名称是各自所有者（Anthropic、OpenAI、Google）的商标，仅用于在列表中标明 agent 类型。这些图标**不在 MIT 许可范围内**，其使用受各所有者的商标和品牌规范约束。herdr-web 与这些公司没有任何关联，也未获得其认可。

The product icons in `src/web/assets/` (Claude Code, Codex, Antigravity) and the related names are trademarks of their respective owners (Anthropic, OpenAI, Google) and are used only to identify agent types. They are **not covered by the MIT license**; their use is subject to each owner's trademark and brand guidelines. herdr-web is not affiliated with or endorsed by these companies.
