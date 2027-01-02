# herdr-web

[简体中文](README.md) · **English**

> **Stop babysitting your coding agents.**
>
> Manage your AI coding agents from your phone.

An **unofficial mobile web client** for [herdr](https://herdr.dev). Check on coding agents such as Claude Code, Codex, and Antigravity CLI and talk to them from your phone's browser while you're away from your workstation.

**Built strictly mobile-first**: Every part of this project—its layout, large-button confirmation sheets, touch interactions, home sorting, and battery- and bandwidth-saving background disconnect behavior—is designed around **phone browsers**. Desktop browsers are not a primary target, and this client is not meant to replace the native herdr TUI on your workstation.

> See the [design document](docs/superpowers/specs/2026-12-05-herdr-web-design.md) and [implementation plan](docs/superpowers/plans/2026-12-05-herdr-web.md), both in Chinese.

![The home screen, a chat, and an approval card, with sample data](docs/images/screens.en.webp)

## Contents

- [Features](#features)
- [How it works and security](#how-it-works-and-security)
- [Deployment](#deployment)
- [Set up agents on the workstation](#set-up-agents-on-the-workstation)
- [Agents on remote machines](#agents-on-remote-machines)
- [Use it on your phone](#use-it-on-your-phone)
- [Maintenance](#maintenance)
- [Configuration reference](#configuration-reference)
- [Development](#development)
- [License and trademarks](#license-and-trademarks)

## Features

- **Chat view with a terminal fallback.** Agent transcripts appear as chat bubbles. When a conversation can't be confirmed, the phone shows the terminal, where you can still type.
- **Chat actions.** Tap **···** at the top right of Chat or hold a blank area or tool call row for half a second to start a new chat, open a Codex or Claude side chat, switch the model and effort, or check remaining five-hour and weekly limits. Claude also lists models with their own limit, such as Fable. Hold message text to select it as usual.
- **Progress notes and command descriptions.** The short notes Claude Code writes while it works appear in small, muted text between tool rows. When it describes a command, the folded row shows the description. Open the row for the full command. Codex rows show the command. Antigravity CLI rows show the command's description, the file name or the search terms.
- **Tool details on demand.** Chat shows the tool summary, status, images and edit counts first. Expand a row to fetch longer inputs, outputs or patches. Each chat view caches up to 16 responses totaling at most 256 KiB. Reload the chat if the transcript was replaced.
- **Long messages on demand.** For a message over 4,000 characters, usually a pasted log, and for context summaries, the phone first gets only the beginning. Tap Show all to read the rest.
- **Confirmation prompts and questions.** Agent prompts and questions appear as large buttons you can tap. The phone tells you when a choice did not take. To answer a question in your own words, type in the box under the card. For a question with several choices, tap options to tick them, add your own answer in the box if you like, and tap Submit once. You don't need to confirm again.
- **Review changes.** The Changes page has two tabs. This turn lists the files the agent changed with its editing tools and the last test and build results. Uncommitted lists everything in the repository that isn't committed yet, including new files and files changed by commands. Both flag dependencies, secrets files, deployment settings and similar changes.
- **Progress of running agents.** The home card shows this turn's step count, latest action, and elapsed time.
- **When each turn ended.** Once the agent finishes, the end time appears under the last item of the turn. Antigravity CLI only records when the last step started, so its times read "around".
- **Messages and interrupts.** Continue a conversation or interrupt a running agent. Unsent text is saved on the phone for each agent, so it survives a confirmation prompt, switching pages or the browser unloading the page. Signing out clears it.
- **Suggested next message.** After a turn, Claude Code shows a grey suggestion in its terminal input box, and the phone shows it too. Tap the suggestion above the composer in the iOS skin or tap Send in other skins to insert it. Edit it if you like, then tap Send. The Codex and Antigravity command-line tools don't offer suggestions.
- **Phrases.** Hold the send button to pick a phrase you use often. It goes into the input box and is sent only when you tap Send. The same menu lets you add, edit, delete and reorder phrases, which are saved only in the current browser.
- **Queued input preview.** While Claude Code, Codex, or Antigravity CLI is running, pending follow-up or steering inputs (from either phone or workstation) appear in a compact bar above the composer and update automatically as they are absorbed or dequeued.
- **New workspaces and agents.** Start a new task, or continue a recent Claude or Codex session.
- **Remote machines.** Agents on other machines connected to herdr appear on the home screen. Read their chats, send messages, and answer their prompts like local ones.
- **Images.** View screenshots and generated images from agent replies and tool results.
- **Images and files from your phone.** Send a screenshot, photo, or log to an agent.
- **Chinese or English interface, six skins and independent light and dark modes.**

## How it works and security

```text
Phone browser ─HTTPS─▶ public server: nginx /herdr/ ─▶ 127.0.0.1:<REMOTE_PORT>
                                                     ║ reverse SSH tunnel (opened by the workstation)
                            Workstation: herdr-web gateway ─▶ herdr socket
```

- **Runs on your workstation.** herdr and the gateway listen locally. The workstation opens a reverse SSH tunnel to your public server, and the tunnel port binds to the server's loopback interface.
- **Passkey sign-in.** Sign in with Face ID or a fingerprint.
- **Limited actions.** The gateway allows reading agent status, conversations and uncommitted changes, sending messages, responding to confirmation prompts, and interrupting an agent.
- **Lightweight public server.** The server reuses nginx and SSH. The application, conversation history, and application state stay on the workstation.
- **Uncommitted changes are read only when opened.** The gateway runs fixed `git status` and `git diff` commands in the repository the agent works in. The folder comes from the pane, and the phone can't choose it. The gateway doesn't write to the repository or start external diff programs from its settings. Files whose names look like secrets are listed without their contents. Secrets inside other files are not masked.
- **No open ports on remote machines.** The gateway starts a helper process on each remote machine over ssh and talks to it through its standard input and output. Sign-in happens on the gateway only, transcripts stay on the machine they belong to, and the gateway connects only while a phone is in use.
- **Live updates on demand.** Each connection starts with a snapshot. A single card change sends just that card, with the new ordering when needed. The connection closes in the background. Connections and retries pause after 10 minutes of inactivity.
- **Approval cards.** Chat receives changed cards only. Opening the terminal loads its history. The gateway rechecks the current screen before acting on a selection.
- **Static assets.** The workstation precompresses assets with gzip during the build. The home page, chat and math renderer load separately. Browsers cache fingerprinted files for a year, revalidate the entry HTML and never cache API responses. Once the list is showing, the chat code downloads in the background. The workstation compresses larger JSON responses and live messages before sending them.

Before you deploy, check these security assumptions:

- Sending a message to an agent from your phone lets it run commands on your workstation. Treat access to herdr-web like SSH access. The same applies to every remote machine you configure.
- Keep untrusted pages, user uploads, and apps with XSS vulnerabilities off the same origin as herdr-web. Use a dedicated subdomain if you can't guarantee that separation.
- nginx terminates TLS on the public server, so that server can see traffic in plaintext. Use a server you trust.

## Deployment

### Prerequisites

- The workstation runs herdr (protocol 22) and has Node.js 22.13 or later (Codex lookups use its built-in SQLite), an OpenSSH client, and systemd user services.
- With a public server, the server has Bash, nginx, an OpenSSH server, and curl, and you need administrative SSH access. A dedicated site also requires acme.sh or certbot, plus a running cron service.

### Choose a deployment

Passkey registration and sign-in require a **stable HTTPS hostname** your phone can reach. A third-party service can supply it. Temporary tunnels that change URLs between runs can make existing passkeys unusable. [WebAuthn specification](https://www.w3.org/TR/webauthn-3/#relying-party-identifier)

| What you have | Deployment |
|---|---|
| A public VPS and your own domain | [Option 1](#option-1-with-a-public-vps), preferably with a [dedicated subdomain](#dedicated-subdomain-recommended) |
| A public VPS but no domain | [Option 1](#option-1-with-a-public-vps) with [Duck DNS](#no-domain-duck-dns-and-lets-encrypt) |
| No VPS | [Option 2: ngrok or Tailscale](#option-2-without-a-vps-ngrok-or-tailscale) |

### Deploy with AI help (optional)

Claude Code or Codex on your workstation can follow this document step by step and troubleshoot differences in your environment. The manual steps below remain the reference: if the AI's approach differs from this document, follow the document.

Start the agent in this repository and send it:

```text
Read README.en.md and config.example.toml and help me deploy herdr-web with Option 1 (or Option 2).
Before each step, tell me the command you will run and why, and wait for my confirmation.
Before running server-setup --apply, show me the output of server-setup --print.
After each step, verify it with status or /herdr/readyz.
```

Keep these rules:

- Run the agent on the workstation and confirm each step. Do not turn on automatic approval.
- Review the server script yourself before applying it. Do not give the AI the server's administrator password or private key; let it connect through your existing SSH configuration.
- AI conversations are sent to the model provider. Keep real domains, addresses, ports, and keys in your local configuration, and do not paste them into public issues or shared logs.

### Option 1: With a public VPS

Build and deploy from the workstation:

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

By default (`site_mode = "shared"`), setup adds `/herdr/` to the existing nginx site whose `server_name` is the `public_origin` hostname.

`install-services` checks and enables systemd linger for the current workstation user so the gateway and tunnel can run after boot, before you log in. If the system requires administrator authorization, have an administrator run `loginctl enable-linger <WORKSTATION_USER>` and retry the installation.

#### Dedicated subdomain (recommended)

A dedicated subdomain, such as `herdr.example.com`, gives herdr-web its own browser origin and isolates it from other sites.

1. Point the subdomain's DNS A record at the public server. Point any AAAA record at the same server, and make sure nginx serves port 80 for certificate issuance.
2. In `config.toml`, set `public_origin` to `https://herdr.example.com` and set `site_mode = "dedicated"` under `[server]`. If the public endpoint uses a nonstandard port, include it in `public_origin`, for example `https://herdr.example.com:8443`. nginx listens on that port by default. If a separate proxy handles incoming traffic, use `tls_listen` for the address and port nginx should bind to.
3. Run `server-setup --apply`. This creates a dedicated nginx site, obtains a certificate using the server's acme.sh or certbot installation, and checks that certificate daily. nginx reloads after renewal. The setup supports both `/etc/cron.d` and daily `run-parts` cron layouts.
4. If you already paired a phone at another address, restart the gateway and run `enroll` to pair at the new address. Passkeys are bound to the hostname. Run `revoke` to remove the old device registration.

#### No domain: Duck DNS and Let’s Encrypt

1. Register a Duck DNS subdomain, such as `your-name.duckdns.org`, and point its A record at the VPS's public IPv4 address. Add an AAAA record only if the VPS serves the site over IPv6. [Duck DNS configuration](https://www.duckdns.org/spec.jsp)
2. On the workstation, follow the build and `init` steps above. Set `public_origin = "https://your-name.duckdns.org"` in your local `config.toml`. Under `[server]`, set `host`, `ssh_port`, and `admin_user` to the VPS's SSH connection details and set `site_mode = "dedicated"`.
3. Make sure the VPS's public port 80 is reachable for certificate validation and its HTTPS port is reachable from your phone. Follow the [dedicated subdomain](#dedicated-subdomain-recommended) steps to review and apply `server-setup`, then run `install-services` and `enroll`. Duck DNS handles name resolution. The setup script uses acme.sh or certbot to issue the certificate and schedule renewal. [Let’s Encrypt validation](https://letsencrypt.org/docs/challenge-types/#http-01-challenge)

### Option 2: Without a VPS (ngrok or Tailscale)

This option runs the gateway directly on the workstation and skips `server-setup` and `install-services`.

1. Build the app and create the local configuration on the workstation running Herdr:

   ```bash
   npm ci && npm run build
   node dist/server/cli.js init
   ```

2. Choose one HTTPS endpoint and run it on the same workstation. The commands below use the default gateway port, `8080`.

   - **ngrok for public access.** Install and sign in to ngrok, then run `ngrok http 8080`. Use the fixed `https://…ngrok-free.dev` address assigned to your account. If the free endpoint shows a first-visit warning, continue to the site before pairing. [ngrok quickstart](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart) · [Browser warning](https://ngrok.com/docs/faq/browser-warning)
   - **Tailscale Serve for private access.** Join the same Tailnet on your phone and workstation. On the workstation, run `tailscale serve --bg 8080` and use the `https://…ts.net` address it prints. Follow the prompts to enable MagicDNS and HTTPS if needed. [Tailscale Serve documentation](https://tailscale.com/docs/reference/tailscale-cli/serve)
   - **Tailscale Funnel for public access.** If a phone outside the Tailnet needs direct access, choose `tailscale funnel --bg 8080` and use the HTTPS address it prints. Funnel publishes the service to the internet. Use Serve for access within the Tailnet. [Tailscale Funnel documentation](https://tailscale.com/docs/reference/tailscale-cli/funnel)

3. Set `public_origin` in `~/.config/herdr-web/config.toml` to the endpoint's `https://hostname`. Include the port if it appears in the URL your phone opens. `/herdr/` is the application path, so leave it out of `public_origin`. Keep the sample `[server]` fields in place.

4. Start the gateway and keep it and the selected tunnel service running:

   ```bash
   node dist/server/cli.js serve
   ```

5. On your phone, open `/herdr/readyz` at the HTTPS address and confirm it returns `{"ok":true}`. In another terminal on your workstation, generate a one-time pairing code, then open the `/herdr/#/enroll` URL it prints to register a passkey:

   ```bash
   node dist/server/cli.js enroll
   ```

## Set up agents on the workstation

The gateway reads each agent's own transcript to show the chat. Run these steps as the workstation user who runs Herdr and the agents. When a conversation can't be confirmed, the phone shows the terminal, where you can still type and approve.

### Claude Code

Run `herdr integration install claude`. Herdr reports Claude Code sessions, and the gateway reads the matching transcript under `~/.claude/projects`. A new Claude Code session writes its transcript only after the first message. Until then, the chat view shows "No conversation yet. It appears after the first message.", and you can send the first message from there.

Claude limits need no setup. When you open the usage panel, the gateway has Claude Code look up the current account. This sends no message and uses none of your limit.

The `statusLine` below is optional. With it, the limits panel opens with the numbers your sessions just saved instead of waiting a few seconds for the lookup. It is also the fallback: if Claude Code is too old to answer, or a pane is signed in to a different account from the login shell's default, the gateway uses the five-hour and weekly limits saved by that session's status line, without per-model limits. Merge it into `~/.claude/settings.json` on the workstation. Replace the example path with the path to the built script. To keep an existing status line, prefix its command with `node /path/to/herdr-web/dist/server/usage/statusline.js --pipe | ` to forward its original input.

```json
{
  "statusLine": {
    "type": "command",
    "command": "node /path/to/herdr-web/dist/server/usage/statusline.js"
  }
}
```

The [Claude Code status line](https://code.claude.com/docs/en/statusline) normally reports limits after the first model response for supported subscriptions. The helper keeps only a session digest and numeric limits in the workstation user's runtime directory, up to 256 files of at most 1 KiB each. The gateway uses snapshots for up to 24 hours and discards expired windows. It uses another session's snapshot only if the weekly reset time matches, which means the same account. If neither source has limits, open `/usage` from the panel when idle.

### Codex

The gateway identifies the conversation in each Codex pane from the thread ID in the Codex terminal title. Several Codex agents in one directory, `/new`, `/resume`, and renames do not affect it. This needs Codex 0.174 or later. Earlier versions show one configuration warning and start normally; their panes rely on screen matching.

1. Add the following to `~/.codex/config.toml`:

   ```toml
   [tui]
   terminal_title = ["thread-name", "project-name", "thread-id"]
   ```

   Codex sessions started afterwards show titles such as `Fix login | my-project | 0190aaaa-bbbb-7ccc-8ddd-0001e...`. The gateway adds this setting to every Codex it starts from the phone, including Continue.

2. A Codex session that is already running does not need a restart: run `/title` once in its pane and add thread-id to the title items.

3. Check which panes already show a thread ID. The output contains only counts and the IDs of panes without a thread ID, such as `w1:p2`, never thread IDs:

   ```bash
   node dist/server/cli.js codex-title-status
   ```

The gateway shows the terminal rather than risk showing another conversation:

- A thread ID in the title must match exactly one thread of that pane's directory in the Codex state database, and the transcript header must agree. Until a new Codex writes its transcript, the chat view shows "No conversation yet. It appears after the first message.", and you can send the first message from there.
- After `/side` or `/btw`, the phone follows the verified side chat. The gateway verifies the parent in the same directory and both transcript headers. Drafts stay separate. Automatic reviews show only their status unless a decision needs your input in Chat.
- For older panes without an ID in the title, the gateway compares the latest sent messages on screen and shows the chat only when exactly one thread contains them.
- Otherwise the phone shows the terminal.

Thread IDs stay on the workstation; titles sent to the phone omit them. You can keep the Herdr Codex integration (`herdr integration install codex`), but the gateway does not rely on its session reports: when Codex runs hooks in its shared background service, a report can reach the wrong pane.

### Antigravity CLI (AGY)

Run `herdr integration install antigravity-cli`, then run `agy` in a Herdr pane and start a turn. Herdr reports the conversation ID before the model runs, and the gateway uses it to read the matching `transcript.jsonl`. After a conversation switch, the chat updates when Herdr reports the new ID; the terminal remains available while the report or transcript is pending. If AGY stores its `brain` directory elsewhere, set `agy_brain` under `[paths]`. [Herdr AGY integration](https://herdr.dev/tui/docs/integrations/#antigravity-cli) · [Google hook documentation](https://antigravity.google/docs/hooks/)

### Images produced by agents

The chat view detects references to local images in Claude Code, Codex, and AGY replies and tool results. It also shows inline images from supported tool results and Codex images with a recorded save path. Images load on demand. Tap a preview to open the original.

The gateway accepts explicit image references within the project and within confirmed Codex and AGY session output directories. To allow a different screenshot directory, list it under `image_roots` in `[paths]`. PNG, JPEG, and WebP are supported. Local images are capped at 8 MiB and inline images at 1 MiB, subject to the existing transcript read limits. An image path that only appears in command output is shown as an image if the gateway can read the file. Previews larger than 256 KiB are resized on the workstation (or remote helper) into WebP thumbnails (at most 960 px on the long edge, cached up to 64 images / 16 MiB), and tapping opens the original; multiple images on screen queue cleanly under bounded concurrency.

## Agents on remote machines

herdr can connect to other machines with `herdr machine add`. Each of them runs its own herdr, so the gateway doesn't see their agents by default. List a machine in the configuration and its agents appear on the phone with the same features as local ones.

Prerequisites:

- herdr is running on the remote machine.
- The workstation can `ssh` to the remote machine without a password, and already trusts its host key (sign in once by hand). When the gateway runs as a systemd user service, it can't use a key that asks for a passphrase.
- You don't install anything on the remote machine by hand. It needs no domain, tunnel, separate phone pairing, open port, or ssh forwarding.

1. Add the machine to `~/.config/herdr-web/config.toml`. `ssh` defaults to `name`. Set the port, user, and key in `~/.ssh/config`:

   ```toml
   [[machines]]
   name = "build-box"
   ssh = "build-box"
   ```

2. Install the helper on the remote machine, then check it:

   ```bash
   node dist/server/cli.js machine-setup
   node dist/server/cli.js machines
   ```

   `machine-setup` copies the version the gateway is running, with its dependencies, to `~/.local/share/herdr-web-satellite` on the machine (about 45 MB) and starts it once to confirm it works. If the machine has Node 22.13 or later, the helper uses it. If not, the workstation downloads an official Node build and sends it along (about 120 MB, kept in the same directory; the system is left alone and the remote machine needs no internet access). The first run downloads Node and takes about a minute. Later runs send only what changed.

3. Restart the gateway (`systemctl --user restart herdr-web`) and refresh the phone page.

The home screen lists local workspaces first, then those of each remote machine, with the machine name next to the workspace title. When a machine has no agents to show, the home screen says why: still connecting, out of reach, helper out of date, or herdr not running there. You can choose the machine when creating a workspace. Attachments sent to a remote agent are stored on its machine.

About Node:

- The Node that `machine-setup` provides supports Linux and macOS on x64 and arm64. On other platforms, including musl-based systems such as Alpine, install Node on the machine yourself and set `node = "/path/to/node"` in the configuration.
- To make the helper always use the Node it was given and leave the machine's own Node alone, set `node = "bundled"`.
- If the workstation can't reach nodejs.org, set the `HERDR_WEB_NODE_MIRROR` environment variable to a mirror laid out like `https://nodejs.org/dist`. A download is used only if it matches the SHA-256 pinned in the repository.
- Claude's limits for that machine are looked up the same way, with no setup. To add the status line snapshot as a fallback, set the `statusLine` command in its `~/.claude/settings.json` to `~/.local/share/herdr-web-satellite/run --statusline`. If you already have a status line, put `~/.local/share/herdr-web-satellite/run --statusline --pipe | ` in front of your command and it looks the same as before. You don't need to change it when the helper is updated.
- If the files on the remote machine are damaged, or you want to send them again, run `machine-setup --force`.
- To stop using a machine, delete `~/.local/share/herdr-web-satellite`, `~/.config/herdr-web-satellite`, and `~/.local/state/herdr-web-satellite` on it.

Agents on a remote machine need the same [transcript setup](#set-up-agents-on-the-workstation), done under the account on that machine. If transcripts aren't in the default locations, create `~/.config/herdr-web-satellite/config.toml` on that machine with `[herdr]` and `[paths]` sections, written like the gateway's.

The gateway connects to a remote machine only while a phone is in use. After 3 minutes without use it disconnects, and the helper process exits. From then on, every `npm run deploy` updates the machines after the new version goes live. If one can't be updated, the command says so and the home screen shows that machine as needing an update. Run `machine-setup` again. See the [design notes](docs/superpowers/specs/2026-12-28-herdr-web-remote-machines-design.md) (in Chinese).

## Use it on your phone

### Settings

Tap the gear at the top right of the home screen to change the language, skin or color mode, or to sign out. The defaults are Simplified Chinese, the Classic skin and the system color mode. Preferences stay in the current browser.

Tap a thumbnail under **Skin** to switch instantly. **Classic** keeps the original look. **Linear** uses compact lists and a timeline of tool calls. **Gruvbox** highlights commands with warm colors and monospace type. **Kindle** uses a paper background and the device’s serif fonts for reading. **iOS** highlights pending requests and shows tool calls on a timeline. **Notion** uses a document layout with status labels. Each skin supports System, Light and Dark. Switching skins preserves workspace order, machine labels and approval options.

Browsers that used the GitHub skin switch to **iOS** automatically and keep their color mode.

With **iOS** selected, All shows the oldest pending request with its machine and workspace. Tap the summary to open the chat, or tap “N more” to list pending requests. The summary waits until you stop touching the screen and return to the top before replacing a request. Returning home restores the filter and scroll position for this sign-in. In Chat, tap any tool row for details or use the down arrow to jump back to the newest message. Where supported, the skin honors system preferences for reduced motion and transparency.

### Chat actions

Tap **···** at the top right of Chat or hold a blank area or tool call row for about 500 ms to open the same menu. Scrolling cancels the gesture. Tap outside to dismiss the menu. In the main chat, tap the agent name with a down arrow beneath the title to open **Model and effort** directly. Opening the panel only reads model information. You can switch models once the task finishes.

New chat sends `/new` to Codex or `/clear` to Claude Code and AGY in the current pane and directory. Your draft stays in the composer. This action is disabled during a task or approval. AGY may report the new conversation only after the first message.

After your first Codex message, hold a blank area and choose **Side chat**. Hold again and choose **Back to main chat**. You can switch in either direction while replies continue in the background. Each chat keeps its own text draft. Send or remove attachments and handle pending approvals before switching.

The gateway uses `/side` to open a side chat and prefers `Ctrl+/` to switch focus between existing chats. It never sends `Ctrl+C` for this action. If several side chats are open, the gateway remembers the last one you left in memory and verifies the parent thread after each step. Switching stops if the prompt, shortcut or destination cannot be verified.

For Claude Code, **Side chat** is its own `/btw`, shown on a separate page on the phone. Claude can see the main chat, but these questions and answers stay out of it, and you can ask while the main chat is running. Ask a follow-up or tap **New** to start over. Sending `/btw <question>` from Chat does the same. Nothing is sent if the prompt on the computer holds unsent text.

After sending, the gateway returns the keyboard focus to the main chat. With several side chats open, the focus stays in the one that is answering. Before it sends a message or stops a task from Chat, the gateway always switches back to the main chat, so messages don't end up in a side chat. Answers appear in full once they are in the transcript. While the main chat is running, they are written only when that turn ends. Until then the phone shows what it can read from the terminal, which may be only part of a long answer. In a very narrow pane Claude covers the prompt with an overlay, which closes when you close the page on the phone.

Model and effort shows what the last reply used. You can switch while the agent is idle or done, and the change applies from the next message. The gateway types the agent's own commands into the pane and confirms the result on screen. Codex gets `/model <model> --reasoning=<level>`, which affects only the current session. Claude Code gets `/model` and `/effort` and AGY gets `/model`; both also save the choice as the default for new sessions. Claude sometimes asks again because a new model must re-read the whole conversation. Answer on the approval card as usual. The model list comes from the local Codex cache and `agy models`. Claude uses its official aliases, which follow the latest version of each family.

Usage limits loads on open or refresh. A lookup takes a few seconds, so the panel first shows the newest numbers already on the machine: the last lookup, Claude's status line and Codex's session logs. Numbers older than five minutes are grey and marked as last time until the new ones arrive. Codex uses the [App Server](https://developers.openai.com/codex/app-server/). AGY uses [`agy usage --json`](https://antigravity.google/docs/cli/commands/usage/) and shows limits by model group. Claude uses Claude Code's own `get_usage` request and adds a row for each model with a separate weekly limit, such as Fable. [Pro plans don't include Fable](https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan), and its row says so. All three use the default account in the workstation login shell, which can differ from an account configured for an individual pane. If Claude's weekly reset time doesn't match that session's status line snapshot, the snapshot is shown instead.

A lookup takes a few seconds, so the panel first shows the last numbers with the time they were updated, then swaps in the new ones. The gateway doesn't look up again within 30 seconds and allows manual refresh every five seconds. If a lookup fails, the last numbers stay with a notice, and windows past their reset time are hidden. The last result for each tool is kept in a small file in the user's runtime directory with only percentages, reset times, and model names. Missing windows appear as unavailable.

The gateway runs the CLI directly by default. If a proxy launcher needs to switch user groups and limits load only in a terminal, add the following to the workstation configuration and restart the gateway.

```toml
[usage]
runner = "systemd-user"
```

This option requires `/usr/bin/systemd-run` and the workstation's systemd user manager. The gateway keeps `NoNewPrivileges=yes`. On demand, the user manager runs a separate task as the workstation user with the login shell's proxy launcher. The task only queries Codex, AGY, or Claude limits, accepts no phone-supplied commands, and runs for at most 16 seconds. It returns the result through a pipe and keeps no process running.

If the account returns no limits, open `/status` (Codex) or `/usage` (AGY and Claude) when idle. Opening the usage panel alone sends no input to the pane.

### Sending messages and confirming actions

Codex can ask questions while it keeps working. When the CLI shows `Shift + ←`, Chat displays a question count above the composer. Tap **View and answer**, then choose an option or write a reply. **Next** and **Previous** move between questions. **Back to chat** on the first question restores the normal composer. **Skip** dismisses the current question.

The gateway checks the current conversation and question before acting. A changed prompt invalidates the previous selection. Recorded questions and replies stay in the transcript after the task ends, with controls only for live questions.

You can edit your next message while waiting for a reply from the gateway. The previous acknowledgement preserves your edits. Leaving the chat or closing the input cancels uploads and prevents pending image conversions from starting new uploads.

When you send follow-up prompts while an agent is running (or queue inputs on the workstation), a compact pending bar appears above the composer—distinguishing steering vs. queued follow-ups, collapsing long queues, and stepping aside whenever a confirmation card opens—then updates automatically as items enter the conversation.

For broader permissions such as allowing all actions of a kind for the session or skipping future prompts, all skins display the original terminal option for review. Check the machine, directory and permission scope before tapping **Confirm permission**. **Back** sends nothing.

When you tap an approval card, the gateway checks the question, details, option order, selection mode and checked answers. If these changed on the workstation, review the updated card. Refresh older pages after upgrading the gateway. It rejects older cards that lack the new confirmation identifier.

When a question has no standard options, use the controls at the bottom of Chat. Move with the arrows and tap Confirm. To enter text, tap Insert and check the result before confirming. Cancel sends Esc once. The gateway checks the visible prompt before each action. If the prompt changed, review the new one.

Custom answers may wrap across lines. If only part of an answer is visible, the gateway stops before submitting so you can check the text in Chat. The gateway rechecks the agent and the question on the review screen before confirming multiple selections.

If a chat fails to load, tap Retry or reopen it from the list. After another failure you can reload the page to pick up a new release. Formulas stay readable as source text while offline. The viewer retries when the connection returns or after 30 seconds, waiting until the page is visible.

### Progress of running agents

For a running agent, the card's top-right corner shows how long this turn has run, and the second line shows the step count and the latest action, for example "Running · Step 23 · Bash · npm test". The latest action is whichever is newer: the last tool call or the last reply.

- A step is one tool call by the agent; parallel calls count separately. A turn starts at your most recent message.
- For normal updates, the gateway reads newly completed records once for both the step count and the latest action. Interrupt markers and replies to mid-task questions stay in the same turn. If a turn is so long that its start is not within the last 2 MiB (for example, the gateway restarted mid-turn), only the latest action shows, and step counts return with the next turn.
- This needs a readable transcript; agents shown as a terminal are unchanged.

### Home screen order

For chats, idle and completed cards use the timestamp of the latest user message or agent reply. Only a reply can date a completion. Renaming a chat, updating its queue or writing background events does not change the message time. A blocked card uses the time the gateway saw it start waiting, falling back to the latest message if it was already waiting at startup. The time stays blank when unknown.

Workspaces follow their Herdr numbers, with the gateway's own machine first and remote machines after it in config file order. To change this, open Settings → Arrange on the home screen and drag the handles. A workspace can only move within its machine. The new order is written to Herdr on that machine, so the computer and your other devices change too, and a main repository takes its worktrees along. Machine order is saved only in the current browser.

Within each workspace, agents are grouped in 5 tiers: needs your input, just done (finished a task within the last 10 minutes without starting a new turn or switching sessions), running, done/idle, and unknown. Within each tier, the newest come first: blocked agents by when they entered waiting, just-done agents by completion time, running agents by when the current turn started, and the rest by last activity time; ties and unknown times fall back to pane creation order. "Just done" is independent of whether you already viewed the pane on desktop or another device.

### Create workspaces and agents

The ＋ at the top right of the home screen creates a Herdr workspace. Pick a directory (recently used, or browse), and the name defaults to the directory name. The ＋ next to each workspace title starts an agent in that workspace, with two tabs:

- **New task**: pick Claude, Codex, or Antigravity. The directory defaults to the one this workspace uses most, and you can include a first message.
- **Continue**: lists Claude and Codex sessions from the last 30 days, with this workspace's directories first. A session that is already running in a pane opens that pane instead of starting a second copy.

The new agent opens in a new tab of that workspace on your workstation without taking focus. The phone then opens its chat. If the start fails, the new tab is closed. Choosing your home directory, `/`, or a directory outside any git repository shows a warning but is allowed.

The gateway detects installed agents through the workstation user's login shell and caches the result for 10 minutes. If detection is unreliable, list them in `config.toml`; see the [configuration reference](#configuration-reference).

The folder picker checks up to 4,096 entries per level and shows up to 200 folders. The session catalog is cached for 30 seconds. Claude scans cover up to 1,024 project entries and 8,192 entries across projects, with up to 2,048 per project. The catalog keeps up to 500 candidates each for Claude and Codex and shows up to 50 results per group. Larger collections may yield partial results.

### Send images and files

The ＋ at the far left of the chat input opens your phone's picker (photo library, camera, or files), and you can pick several at once. Pasting an image into the input also attaches it. While the agent is running, that spot shows Stop instead, and ＋ returns when the agent finishes. Uploads start right away, with progress on each thumbnail; tap Retry if one fails or × to remove it. You can send once every upload finishes, with or without text.

- Images are resized on the phone to at most 2048 pixels on the long edge and converted to JPEG, including iPhone HEIC photos, so they're usually a few hundred KB. Images the phone can't decode are sent as files.
- Each image can be up to 8 MiB and each file up to 20 MiB, with at most 9 attachments per message. Commands that start with `/` can't include attachments.
- Files are stored in a temporary directory on the workstation. The message ends with one `Attachment: <path>` line per file (`附件：<路径>` in the Chinese interface), and the agent reads the file from that path. In the chat, these lines appear as thumbnails or file names.
- The gateway stops serving attachments after 3 days and cleans up expired files at startup and before uploads. Its 500 MiB budget includes space reserved for active uploads. The oldest files go first. The gateway retains at most 4,096 upload folders. Extra files count toward the quota. A folder with ambiguous contents cannot be sent. Each cleanup checks up to 8,192 top-level entries and 16,384 children. It removes expired uploads it encounters and pauses new uploads if it cannot verify available space. The operating system may clear temporary files sooner.
- Previews over 256 KiB are served as WebP thumbnails; pictures over 2 MiB that cannot be thumbnailed fall back to “Open full image”. Failed previews retry when connectivity returns or the page becomes visible, and the phone only marks an attachment expired when the gateway confirms expiry.
- Claude Code asks for permission the first time it reads a file outside the project. The request appears on your phone as a confirmation card.

If you upgrade an existing VPS deployment, run `server-setup --print` on the workstation to review the script, then `--apply`, to add the upload path to the server's nginx configuration. Only that path accepts request bodies up to 21 MiB, and nginx forwards them as they arrive without writing them to the server's disk. Deployments without a VPS don't need this step.

On a dedicated site, nginx keeps a few idle connections to the gateway and reuses them, which saves each request one round trip through the tunnel. To enable this on an existing deployment, update the gateway first, then run `server-setup` again in the same way. A shared site still opens a new connection for every request.

## Maintenance

To update, run `npm run deploy` in the source checkout on the workstation and refresh the phone page. It builds the committed code into a new version directory under `~/.local/share/herdr-web/releases`, switches to it, restarts the gateway and checks that it answers. If it does not, the earlier version is restored automatically. Up to three versions are kept, and `node dist/server/cli.js deploy --rollback` returns to the previous one. After the first run the service starts from the version directory, so building or editing in the checkout no longer affects the running gateway.

The new nginx template disables access logging and discards error logs for the herdr-web proxy and offline locations to keep directory paths and search terms off the public disk. Use the workstation gateway logs for diagnostics. Existing VPS installations can review the changes with `node dist/server/cli.js server-setup --print` and apply them following the deployment steps. Check the logs of any additional upstream proxies separately.

- **Devices.** `devices` lists paired devices. `revoke <NAME>` removes a device and immediately invalidates its sessions.
- **Audit log.** `~/.local/state/herdr-web/audit.log` records the action, target, and outcome. It rotates at 1 MiB and retains one previous file. For an action on a remote machine, the gateway records the device, machine, and action, and that machine keeps its own entry in `~/.local/state/herdr-web-satellite/audit.log`.
- **Remote machines.** `machines` checks whether each machine can be reached, has the helper installed, and has herdr running.
- **Health checks.** `/herdr/healthz` checks gateway liveness. `/herdr/readyz` checks whether the workstation can reach a compatible Herdr instance and returns HTTP 503 when unavailable. The gateway caches recent checks for 10 seconds.
- **Error log.** For unexpected failures, the gateway writes one line to `journalctl --user -u herdr-web`. The line names the place, error type, and error code, never the message. The gateway writes each kind of failure at most once a minute.

### Diagnose the public proxy

Run `node dist/server/cli.js status --proxy` on the workstation. In addition to the four standard checks it makes one read-only SSH connection using the configured administrator account, existing host key trust and non-interactive authentication. It does not reload services or create diagnostic files. Use plain `status` without a VPS.

| Result | Check first |
|---|---|
| `gateway` works, `forward` fails | Reverse SSH tunnel and remote loopback port |
| `forward` works, `nginx_config` fails | Run `nginx -t` on the server and check permissions on the configuration and certificates |
| Both work, `nginx_tls` fails | Listener, certificate and proxy settings. Set `tls_listen` to the actual listener even on a shared site |
| `nginx_tls` works, `public` fails | DNS, external connectivity or another proxy |
| `ssh-failed` | Administrator SSH failed and remote checks could not run |

The updated offline response includes `X-Herdr-Upstream-Status`. A 502 usually indicates a connection or response problem and 504 indicates a timeout. If nginx rejects an oversized body it returns 413 with `X-Herdr-Proxy-Error: body-too-large`. Record only these values, keeping URLs and credentials private.

For a temporary raw nginx error trace, pause real traffic and use synthetic requests in isolation. Only use a private, size-limited stderr destination. Temporarily replace `error_log /dev/null crit;` in the affected location with `error_log stderr error;`, run `nginx -t` and reload gracefully. Immediately restore the original configuration after the test, validate and reload again. Keep raw logs private because they may include request paths.

## Configuration reference

Keep deployment details in a local, untracked configuration file. The default path is `~/.config/herdr-web/config.toml`. See [config.example.toml](config.example.toml) for a complete example with placeholders. Frequently changed settings:

| Section | Setting | Purpose |
|---|---|---|
| top level | `public_origin` | The origin your phone opens, without `/herdr/`. Passkeys are bound to its hostname. |
| `[server]` | `site_mode` | `"shared"` adds to an existing site (default); `"dedicated"` creates a separate site with automatic certificates. |
| `[server]` | `tls_listen` | The address and port nginx binds to for a dedicated site. |
| `[paths]` | `claude_projects`, `codex_sessions`, `agy_brain` | Where each agent stores its transcripts. |
| `[paths]` | `image_roots` | Extra image directories the phone may read. |
| `[paths]` | `upload_dir` | Where attachments from the phone are stored. Defaults to the system temporary directory. If the service manager gives the gateway a private `/tmp`, choose a directory the agents can also read. |
| `[launch]` | `agents` | A fixed list of agents the phone can start, such as `["claude", "codex"]`. Setting it turns off detection. |
| `[[machines]]` | `name`, `ssh`, `node` | One remote machine: the name shown on the phone, the ssh target (defaults to the name), and which Node to use. When omitted, the helper uses the machine's own Node, or one that `machine-setup` provides if there is none. `"bundled"` always uses the provided one. A path selects a specific Node. Up to 8 machines. |

## Development

Run `npm test` and `npm run typecheck`. Run `bash scripts/install-hooks.sh` once to enable the Git hooks. The staged-content and commit-message checks also read the local patterns in `private/leak-patterns.txt`. Before a push, the hooks check outgoing Git objects against built-in rules. A match reports only the source type.

The Node version that `machine-setup` provides to remote machines is pinned in `src/server/machines/node-runtime.ts`. To upgrade it, run `node scripts/update-node-runtime.mjs <VERSION> --keyring <pubring.kbx>`. The script fetches the official checksum list, verifies the releaser's signature against the keyring from [nodejs/release-keys](https://github.com/nodejs/release-keys), and rewrites the file. Review the change before you commit it.

The approval cards come from parsing the terminal screen. After Claude Code or Codex updates, run `node dist/server/cli.js capture-dialog <PANE>` while a prompt is open. The command saves the screen and its parse to `private/dialog-captures/`. Those files contain real conversation text and stay out of the repository. Then run `npx vitest run test/server/dialog-captures.test.ts` to check them. See `docs/superpowers/specs/2026-12-07-herdr-web-dialog-contract.md` for the workflow and design.

## License and trademarks

[MIT](LICENSE). herdr-web is not affiliated with or endorsed by the herdr project.

The product icons in `src/web/assets/` and the related names identify agent types. Claude Code, Codex, and Antigravity are trademarks of their respective owners, Anthropic, OpenAI, and Google. The icons are outside the scope of the MIT license and are subject to their owners' trademark and brand guidelines. herdr-web is not affiliated with or endorsed by these companies.
