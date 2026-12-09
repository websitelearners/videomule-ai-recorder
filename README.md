# VideoMule Recorder

[![npm](https://img.shields.io/npm/v/@videomule/recorder?color=cb3837&logo=npm)](https://www.npmjs.com/package/@videomule/recorder)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-plugin-6b46c1)](#install)

**Ask your AI assistant to record a website — and get back an editable VideoMule video script.**

VideoMule Recorder is a local tool for your AI assistant (Claude Code, Claude Desktop,
ChatGPT Desktop, Codex…). You say *"record this flow and seed the script"*, and it drives a
real Chrome **on your computer**, captures the walkthrough, uploads it to VideoMule, and opens
a ready-to-edit **Script** page in your VideoMule project. You tidy up the script; VideoMule
adds the voiceover and renders the final video.

It records **locally** — nothing runs in the cloud. You sign into VideoMule once in the window
it opens; there are no API keys and no AWS credentials on your side.

---

## Install

### Claude Code — plugin (recommended)

```
/plugin marketplace add websitelearners/videomule-ai-recorder
/plugin install videomule-recorder@videomule
```

Restart Claude Code, then ask: *"Log me into VideoMule."*

> **Claude only.** The plugin-marketplace install is a Claude feature. In **Codex / ChatGPT
> Desktop**, adding this repo as a plugin loads only the narration *skill*, not the recorder
> tools — Codex plugins don't launch a bundled MCP server. For Codex, register the MCP server
> directly instead (next section).

### Codex / ChatGPT Desktop / any MCP agent — register the MCP server (via npm)

The recorder is published to npm as [`@videomule/recorder`](https://www.npmjs.com/package/@videomule/recorder).
**This is the correct path for Codex and ChatGPT Desktop** — it registers the recorder's tools,
which the marketplace plugin does not.

**Codex / Claude Code CLI:**

```bash
codex mcp add videomule -- npx -y @videomule/recorder@latest
# or
claude mcp add videomule -- npx -y @videomule/recorder@latest
```

**ChatGPT Desktop / Codex** — or add a STDIO server to `~/.codex/config.toml`:

```toml
[mcp_servers.videomule]
command = "npx"
args = ["-y", "@videomule/recorder@latest"]
startup_timeout_sec = 120
```

Restart the app, then ask your assistant to *"Log me into VideoMule."* If you also added this
repo as a Codex marketplace plugin, remove or disable that plugin so it doesn't shadow the MCP
server (the plugin only provides the skill).

> **Note:** VideoMule Recorder runs on your machine because it drives your real browser and
> records your screen. The *web* versions of Claude and ChatGPT run in the cloud and cannot
> drive a local browser, so use a **desktop app or CLI**, not the website.

---

## Prerequisites

The recorder runs locally, so your machine needs:

- **Node.js 20+**
- **Google Chrome**
- **ffmpeg** and **ffprobe** on your `PATH` (e.g. `brew install ffmpeg` on macOS)
- A **VideoMule account** (you sign in once, in the browser the tool opens).

> The browser-driving engine ([aidemo](https://github.com/tandryukha/aidemo)) is fetched
> automatically on first run — you don't need to install it. (Advanced: set `AIDEMO_DIR` to
> use your own checkout instead.)

---

## Quick start

1. **Install** (above) and restart your assistant.
2. **Sign in once:** *"Log me into VideoMule."* A browser opens; sign in. The session persists.
3. **Record + seed:** *"Record https://your-app.example/feature and seed the script."*
   The tool authors a storyboard, records the flow in Chrome, uploads it, and returns a
   link to your editable **Script** page.
4. Open the Script page, edit the lines, and hit **Generate** — VideoMule voices and renders it.

---

## How it works

You describe the flow; the tool records it on your machine and hands you back an editable
Script page:

```
describe the flow  →  record locally  →  editable Script page
```

The recording happens in a real browser on your computer, the Script page is a first draft you
refine, and then VideoMule adds the voiceover and renders the final video.

---

## Tools

| Tool | What it does |
|---|---|
| `login` | Open VideoMule so you sign in once; the session persists. **Call this first.** |
| `target_login` | Sign into a gated demo site **once**. Give your assistant the login and the recorder types it locally (used once, never stored) — or sign in yourself in the window it opens. The session persists and later probes/recordings reuse it automatically. |
| `author_storyboard` | Shape the demo before recording — the on-screen actions and the narration — so the recording actually demonstrates the product. |
| `probe_selectors` | Reveal the clickable/typeable elements that only appear after interacting with a gated, multi-step app (read-only). |
| `record_and_seed` | Record a web flow locally and seed an editable VideoMule Script page. Returns the Script page URL. |
| `seed_only` | Reuse an existing recording — upload and seed only (e.g. after hand-editing the narration). |

A bundled **`write-demo-narration`** skill guides the agent to write real, benefit-led
narration before recording, so the Script page reads like a genuine demo.

---

## Configuration

Set these as environment variables (the plugin install dialog can collect them too):

| Variable | Default | Purpose |
|---|---|---|
| `VIDEOMULE_DASHBOARD_URL` | `https://app.videomule.ai` | Your VideoMule dashboard. |
| `AIDEMO_DIR` | *(auto)* | Optional — path to your own aidemo checkout. Unset means the recorder auto-installs a pinned aidemo into `~/.videomule-recorder/aidemo` on first run. |
| `VIDEOMULE_ORG_SLUG` | *(auto)* | Optional — force a specific org if you belong to several. Normally detected from your login. |
| `VIDEOMULE_LOGIN_EMAIL` / `VIDEOMULE_LOGIN_PASSWORD` | *(unset)* | Optional — automate the one-time sign-in. Otherwise a browser opens for you to log in. |
| `TARGET_SITE_EMAIL` / `TARGET_SITE_PASSWORD` | *(unset)* | Optional — login for a **gated demo target site**. Set these once and the recorder signs in by itself; your assistant never needs to see or type the password. |

---

## Security & trust

- **Records locally.** Your browser and screen never leave your machine during recording.
- **No stored secrets.** Authentication is your VideoMule browser session; this tool holds no
  API tokens and no cloud credentials. The video upload uses VideoMule's own session-guarded
  presigned-upload route, so AWS credentials live only on VideoMule's server.
- **Demo-site sign-in stays local.** For a gated site, `target_login` signs in once — with a
  login you provide (typed locally by the recorder, used once, never stored) or by you in the
  window it opens. Either way only the browser session is kept; no password is ever written
  to disk.
- **Open source.** MIT-licensed — read exactly what it does.

---

## License

[MIT](LICENSE) © VideoMule
