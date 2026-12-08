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

### Any MCP agent — Claude Code, ChatGPT Desktop, or Codex (via npm)

The recorder is published to npm as [`@videomule/recorder`](https://www.npmjs.com/package/@videomule/recorder).

**Claude Code / Codex CLI:**

```bash
claude mcp add videomule -- npx -y @videomule/recorder
# or
codex mcp add videomule -- npx -y @videomule/recorder
```

**ChatGPT Desktop / Codex** — add a STDIO server to `~/.codex/config.toml`:

```toml
[mcp_servers.videomule]
command = "npx"
args = ["-y", "@videomule/recorder"]
startup_timeout_sec = 120
```

Restart the app, then ask your assistant to *"Log me into VideoMule."*

> **Note:** VideoMule Recorder runs on your machine because it drives your real browser and
> records your screen. The *web* versions of Claude and ChatGPT run in the cloud and cannot
> drive a local browser, so use a **desktop app or CLI**, not the website.

---

## Prerequisites

The recorder runs locally, so your machine needs:

- **Node.js 20+**
- **Google Chrome**
- **ffmpeg** and **ffprobe** on your `PATH` (e.g. `brew install ffmpeg` on macOS)
- An **[aidemo](https://github.com/tandryukha/aidemo) checkout** — set `AIDEMO_DIR` to its
  path (defaults to `~/aidemo`). aidemo does the browser driving + recording; this tool wraps
  it and adds the VideoMule upload + seed.
- A **VideoMule account** (you sign in once, in the browser the tool opens).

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

```
author storyboard  →  record locally  →  upload  →  seed Script page
   (your agent          (real Chrome +      (to your      (part → steps →
    writes the           ffmpeg, on          VideoMule      script lines, ready
    narration)           your machine)       project)       to edit)
```

- **Local only.** The browser, the recording, and ffmpeg all run on your computer. Nothing is
  recorded in the cloud.
- **Session auth.** The upload and the seed ride your logged-in VideoMule browser session —
  no API token, no AWS credentials. The tool stores no secrets.
- **You own the edit.** The seeded Script page is a first draft; you refine it, then VideoMule's
  voiceover + render take over.

---

## Tools

| Tool | What it does |
|---|---|
| `login` | Open VideoMule so you sign in once; the session persists. **Call this first.** |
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
| `AIDEMO_DIR` | `~/aidemo` | Path to your aidemo checkout. |
| `VIDEOMULE_ORG_SLUG` | *(auto)* | Optional — force a specific org if you belong to several. Normally detected from your login. |
| `VIDEOMULE_LOGIN_EMAIL` / `VIDEOMULE_LOGIN_PASSWORD` | *(unset)* | Optional — automate the one-time sign-in. Otherwise a browser opens for you to log in. |

---

## Security & trust

- **Records locally.** Your browser and screen never leave your machine during recording.
- **No stored secrets.** Authentication is your VideoMule browser session; this tool holds no
  API tokens and no cloud credentials. The video upload uses VideoMule's own session-guarded
  presigned-upload route, so AWS credentials live only on VideoMule's server.
- **Open source.** MIT-licensed — read exactly what it does.

---

## License

[MIT](LICENSE) © VideoMule
