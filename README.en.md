# herdr-web

[简体中文](README.md) · **English**

An **unofficial mobile web client** for [herdr](https://herdr.dev). Check on coding agents such as Claude Code and Codex and talk to them from your phone's browser while you're away from your workstation.

> **Status** — v1 development is complete and testing on physical devices is in progress. See the [design document](docs/superpowers/specs/2026-12-05-herdr-web-design.md) and [implementation plan](docs/superpowers/plans/2026-12-05-herdr-web.md), both in Chinese.

![Mobile UI mockup](docs/superpowers/specs/assets/2026-12-05-herdr-web-ui-mockup.png)

## How it works

- **Chat view with a terminal fallback.** Agent transcripts appear as chat bubbles. Agent confirmation prompts appear as large buttons you can tap on your phone.
- **Local gateway and passkey sign-in.**
  - herdr and the gateway run on your workstation and listen locally.
  - The workstation opens a reverse SSH tunnel to your public server. The tunnel port binds to the server's loopback interface.
  - Sign in with a passkey, such as Face ID or a fingerprint.
  - The gateway allows a limited set of actions. You can read agent status and conversations, send messages, respond to confirmation prompts, and interrupt an agent.
- **Lightweight public server.** The public server reuses nginx and SSH. The application, conversation history, and application state stay on the workstation.
- **Live updates on demand.** The connection closes when the page goes into the background. Live updates transmit changes while the page is active.

```text
Phone browser ─HTTPS─▶ public server: nginx /herdr/ ─▶ 127.0.0.1:<REMOTE_PORT>
                                                     ║ reverse SSH tunnel (opened by the workstation)
                            Workstation: herdr-web gateway ─▶ herdr socket
```

## Installation and deployment

Prerequisites

- The workstation runs herdr (protocol 22) and has Node.js 22 or later, an OpenSSH client, and systemd user services.
- The public server has Bash, nginx, an OpenSSH server, and curl. You need administrative SSH access. A dedicated site also requires acme.sh or certbot, plus a running cron service.

```bash
npm ci && npm run build

# 1. Generate the local config (~/.config/herdr-web/config.toml) and tunnel key.
node dist/server/cli.js init
#    Edit public_origin, server.host, server.ssh_port, and the relevant ports.

# 2. Set up the tunnel account, sshd Match block, and nginx /herdr/ proxy.
#    Review the generated script before applying it.
node dist/server/cli.js server-setup --print
node dist/server/cli.js server-setup --apply

# 3. Install and start the gateway and tunnel as systemd user services.
node dist/server/cli.js install-services
node dist/server/cli.js status

# 4. Pair your phone. Use the one-time code at https://<DOMAIN>/herdr/#/enroll.
node dist/server/cli.js enroll
```

`install-services` checks and enables systemd linger for the current workstation user so the gateway and tunnel can run after boot, before you log in. If the system requires administrator authorization, have an administrator run `loginctl enable-linger <WORKSTATION_USER>` and retry the installation.

### Dedicated subdomain (recommended)

A dedicated subdomain, such as `herdr.example.com`, gives herdr-web its own browser origin and isolates it from other sites.

1. Point the subdomain's DNS A record at the public server. Point any AAAA record at the same server, and make sure nginx serves port 80 for certificate issuance.
2. In `config.toml`, set `public_origin` to `https://herdr.example.com` and set `site_mode = "dedicated"` under `[server]`. If the public endpoint uses a nonstandard port, include it in `public_origin`, for example `https://herdr.example.com:8443`. nginx listens on that port by default. If a separate proxy handles incoming traffic, use `tls_listen` for the address and port nginx should bind to.
3. Run `server-setup --apply`. This creates a dedicated nginx site, obtains a certificate using the server's acme.sh or certbot installation, and checks that certificate daily. nginx reloads after renewal. The setup supports both `/etc/cron.d` and daily `run-parts` cron layouts.
4. Restart the gateway and run `enroll` to pair your phone at the new address. Passkeys are bound to the hostname. Run `revoke` to remove the old device registration.

### Device management

Use `devices` to list paired devices. `revoke <NAME>` removes a device and immediately invalidates its sessions. The audit log at `~/.local/state/herdr-web/audit.log` records the action, target, and outcome. It rotates at 1 MiB and retains one previous file.

### Health checks

`/herdr/healthz` checks gateway liveness. `/herdr/readyz` checks whether the workstation can reach a compatible Herdr instance and returns HTTP 503 when unavailable. The gateway caches recent checks for 10 seconds.

## Development

Run `npm test` and `npm run typecheck`. Run `bash scripts/install-hooks.sh` once to enable the Git hooks. The staged-content and commit-message checks also read the local patterns in `private/leak-patterns.txt`. Before a push, the hooks check outgoing Git objects against built-in rules. A match reports only the source type.

## Security assumptions

- Sending a message to an agent from your phone lets it run commands on your workstation. Treat access to herdr-web like SSH access.
- Keep untrusted pages, user uploads, and apps with XSS vulnerabilities off the same origin as herdr-web. Use a dedicated subdomain if you can't guarantee that separation.
- nginx terminates TLS on the public server, so that server can see traffic in plaintext. Use a server you trust.

## Configuration

Keep deployment details in a local, untracked configuration file. The default path is `~/.config/herdr-web/config.toml`. See [config.example.toml](config.example.toml) for placeholder domains, server addresses, ports, and account names.

## License

[MIT](LICENSE)

herdr-web is not affiliated with or endorsed by the herdr project.

## Trademarks

The product icons in `src/web/assets/` and the related names identify agent types. Claude Code, Codex, and Antigravity are trademarks of their respective owners, Anthropic, OpenAI, and Google. The icons are outside the scope of the MIT license and are subject to their owners' trademark and brand guidelines. herdr-web is not affiliated with or endorsed by these companies.
