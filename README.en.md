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

The steps below use a public VPS and nginx. For a provider-assigned hostname or a direct workstation tunnel, see [Deploy without your own HTTPS hostname](#deploy-without-your-own-https-hostname).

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

### Install the Codex session hook on your workstation

If you use Codex from your phone, install the official Herdr integration as the workstation user who runs Herdr and Codex. The workstation needs Herdr and Python 3.

```bash
herdr integration install codex
herdr integration status
```

Start a new Codex session inside a Herdr pane and send its first prompt. If Codex asks for hook review, open `/hooks`, inspect the Herdr `SessionStart` command, and trust it. After building the project and initializing the local configuration, run the following check in another workstation terminal.

```bash
node dist/server/cli.js codex-hook-status
```

The command reports how many Codex panes have a native session reference. For example, `2/2` means both have reported. For `0/2`, check hook trust and confirm that the sessions started inside Herdr. To verify session switches, start two distinct test sessions in the same working directory and run `node dist/server/cli.js codex-hook-status --verify-switch`. Follow the prompts to run `/new` in one pane and restore its original session with `/resume`. Start a turn in the new or resumed session before pressing Enter to sample it. The check reads state, compares it in memory, and omits IDs from its output.

The gateway prefers the native reference reported by Herdr. When it is missing, the gateway can match a full thread title and working directory, falling back to the terminal if the result is ambiguous. Returning to a thread Codex still has loaded can leave the previous reference in place. If the native reference and a unique title match point to different transcripts, the gateway shows the terminal and withholds write access until the mapping agrees. The hook sends the pane and session IDs to Herdr through a Unix socket on the workstation. The event may also contain the local transcript path, and the official script briefly stores its input in a temporary file. Keep real hook events and machine-specific configuration on the workstation.

Herdr maintains the hook. Use the Herdr command above to install and update the integration. [Official Linux hook source for Herdr v0.9.5](https://github.com/herdrdev/herdr/blob/v0.9.5/src/integration/assets/codex/herdr-agent-state.sh)

### View Antigravity CLI (AGY) chats on your phone

Run `herdr integration install antigravity-cli` as the workstation user who runs Herdr and AGY. Run `agy` in a Herdr pane and start a turn. Herdr reports the conversation ID before the model runs, and the gateway uses it to read the matching `transcript.jsonl`. After a conversation switch, the chat updates when Herdr reports the new ID. The terminal remains available while the report or transcript is pending. [Herdr AGY integration](https://herdr.dev/tui/docs/integrations/#antigravity-cli) · [Google hook documentation](https://antigravity.google/docs/hooks/)

If AGY stores its `brain` directory elsewhere, set `agy_brain` under `[paths]` in the workstation configuration. The workstation gateway reads the transcript on demand and uses the existing pagination and live updates.

### View images produced by agents

The chat view detects references to local images in Claude Code, Codex, and AGY replies and tool results. It also shows inline images from supported tool results and Codex images with a recorded save path. Images load on demand. Tap a preview to open the original.

The gateway accepts explicit image references within the project and within confirmed Codex and AGY session output directories. To allow a different screenshot directory, list it under `image_roots` in the workstation's `[paths]` configuration. PNG, JPEG, and WebP are supported. Local images are capped at 8 MiB and inline images at 1 MiB, subject to the existing transcript read limits.

### Create workspaces and agents from your phone

The ＋ at the top right of the home screen creates a Herdr workspace. Pick a directory (recently used, or browse), and the name defaults to the directory name. The ＋ next to each workspace title starts an agent in that workspace, with two tabs:

- **New task**: pick Claude, Codex, or Antigravity. The directory defaults to the one this workspace uses most, and you can include a first message.
- **Continue**: lists Claude and Codex sessions from the last 30 days, with this workspace's directories first. A session that is already running in a pane opens that pane instead of starting a second copy.

The new agent opens in a new tab of that workspace on your workstation without taking focus. The phone then opens its chat. If the start fails, the new tab is closed. Choosing your home directory, `/`, or a directory outside any git repository shows a warning but is allowed.

The gateway detects installed agents through the workstation user's login shell and caches the result for 10 minutes. If detection is unreliable, list them in `config.toml`:

```toml
[launch]
agents = ["claude", "codex"]
```

### Dedicated subdomain (recommended)

A dedicated subdomain, such as `herdr.example.com`, gives herdr-web its own browser origin and isolates it from other sites.

1. Point the subdomain's DNS A record at the public server. Point any AAAA record at the same server, and make sure nginx serves port 80 for certificate issuance.
2. In `config.toml`, set `public_origin` to `https://herdr.example.com` and set `site_mode = "dedicated"` under `[server]`. If the public endpoint uses a nonstandard port, include it in `public_origin`, for example `https://herdr.example.com:8443`. nginx listens on that port by default. If a separate proxy handles incoming traffic, use `tls_listen` for the address and port nginx should bind to.
3. Run `server-setup --apply`. This creates a dedicated nginx site, obtains a certificate using the server's acme.sh or certbot installation, and checks that certificate daily. nginx reloads after renewal. The setup supports both `/etc/cron.d` and daily `run-parts` cron layouts.
4. Restart the gateway and run `enroll` to pair your phone at the new address. Passkeys are bound to the hostname. Run `revoke` to remove the old device registration.

### Deploy without your own HTTPS hostname

Passkey registration and sign-in require a stable HTTPS hostname your phone can reach. A third-party service can supply it. Temporary tunnels that change URLs between runs can make existing passkeys unusable. [WebAuthn specification](https://www.w3.org/TR/webauthn-3/#relying-party-identifier)

#### With a public VPS: Duck DNS and Let’s Encrypt

1. Register a Duck DNS subdomain, such as `your-name.duckdns.org`, and point its A record at the VPS's public IPv4 address. Add an AAAA record only if the VPS serves the site over IPv6. [Duck DNS configuration](https://www.duckdns.org/spec.jsp)
2. On the workstation, follow the build and `init` steps above. Set `public_origin = "https://your-name.duckdns.org"` in your local `config.toml`. Under `[server]`, set `host`, `ssh_port`, and `admin_user` to the VPS's SSH connection details and set `site_mode = "dedicated"`.
3. Make sure the VPS's public port 80 is reachable for certificate validation and its HTTPS port is reachable from your phone. Follow the [dedicated subdomain](#dedicated-subdomain-recommended) steps to review and apply `server-setup`, then run `install-services` and `enroll`. Duck DNS handles name resolution. The setup script uses acme.sh or certbot to issue the certificate and schedule renewal. [Let’s Encrypt validation](https://letsencrypt.org/docs/challenge-types/#http-01-challenge)

#### Without a VPS: ngrok or Tailscale

Build the app and create the local configuration on the workstation running Herdr.

```bash
npm ci && npm run build
node dist/server/cli.js init
```

Choose one HTTPS endpoint and run it on the same workstation. The commands below use the default gateway port, `8080`.

- **ngrok for public access.** Install and sign in to ngrok, then run `ngrok http 8080`. Use the fixed `https://…ngrok-free.dev` address assigned to your account. If the free endpoint shows a first-visit warning, continue to the site before pairing. [ngrok quickstart](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart) · [Browser warning](https://ngrok.com/docs/faq/browser-warning)
- **Tailscale Serve for private access.** Join the same Tailnet on your phone and workstation. On the workstation, run `tailscale serve --bg 8080` and use the `https://…ts.net` address it prints. Follow the prompts to enable MagicDNS and HTTPS if needed. [Tailscale Serve documentation](https://tailscale.com/docs/reference/tailscale-cli/serve)
- **Tailscale Funnel for public access.** If a phone outside the Tailnet needs direct access, choose `tailscale funnel --bg 8080` and use the HTTPS address it prints. Funnel publishes the service to the internet. Use Serve for access within the Tailnet. [Tailscale Funnel documentation](https://tailscale.com/docs/reference/tailscale-cli/funnel)

Set `public_origin` in `~/.config/herdr-web/config.toml` to the endpoint's `https://hostname`. Include the port if it appears in the URL your phone opens. `/herdr/` is the application path, so leave it out of `public_origin`. Keep the sample `[server]` fields in place. This deployment runs the gateway with `serve` and skips `server-setup` and `install-services`.

Start the gateway on your workstation and keep it and the selected tunnel service running.

```bash
node dist/server/cli.js serve
```

On your phone, open `/herdr/readyz` at the HTTPS address and confirm it returns `{"ok":true}`. In another terminal on your workstation, generate a one-time pairing code.

```bash
node dist/server/cli.js enroll
```

Open the `/herdr/#/enroll` URL printed by `enroll` and use the pairing code to register a passkey.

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
