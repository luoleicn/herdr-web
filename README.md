# herdr-web

**An unofficial mobile web client for [herdr](https://herdr.dev)** — check on your coding agents and talk to them from your phone's browser.

[herdr](https://herdr.dev) 的**非官方**手机网页端：离开电脑时，用手机浏览器随时查看 herdr 里各个编程 agent（Claude Code、Codex 等）的进展，并和它们对话。

> 状态：**设计阶段**，尚无可运行代码。设计文档见 [`docs/superpowers/specs/2026-12-05-herdr-web-design.md`](docs/superpowers/specs/2026-12-05-herdr-web-design.md)。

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

## 配置原则

所有和部署有关的信息都只放在不进仓库的本地配置里，默认是 `~/.config/herdr-web/config.toml`，仓库只提供带占位符的示例配置。这些信息包括域名、服务器地址、端口、账号名。

## License

[MIT](LICENSE)

herdr-web is not affiliated with or endorsed by the herdr project.
