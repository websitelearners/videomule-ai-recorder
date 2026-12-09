# Dev testing & change notes — VideoMule Recorder

How to test the recorder against a **dev / non-production** VideoMule dashboard, and a
record of what changed in the move to the public repo. For normal (production) usage, see
[README.md](README.md).

---

## Key idea: no code change needed to point at a dev URL

The recorder reads the dashboard URL from the **`VIDEOMULE_DASHBOARD_URL`** environment
variable, and that value **always wins** over the built-in default (`https://app.videomule.ai`).
So you test against dev by **setting that env var at install time** — never by editing the
source. This keeps the public repo + npm package free of any internal/dev URL.

> Replace `<DEV_URL>` below with your dev dashboard, e.g. a Vercel preview deploy that has the
> `/api/bridge/seed-project` route.

---

## Test against a dev URL

### Option A — Claude Code, manual MCP (simplest for dev)

```bash
# remove any earlier copy first
claude mcp remove videomule 2>/dev/null

claude mcp add videomule \
  --env VIDEOMULE_DASHBOARD_URL=<DEV_URL> \
  -- npx -y @videomule/recorder
```

Restart Claude Code, then `/mcp` should show **videomule** with 5 tools.

### Option B — Claude Code plugin + dev env override

The plugin itself defaults to production. To make the **plugin** talk to dev, register the
server with the dev env var (the manual entry overrides the plugin's default):

```bash
/plugin marketplace add websitelearners/videomule-ai-recorder
/plugin install videomule-recorder@videomule
# then override the dashboard URL for dev:
claude mcp add videomule --env VIDEOMULE_DASHBOARD_URL=<DEV_URL> -- npx -y @videomule/recorder
```

### Option C — Codex / ChatGPT Desktop (`~/.codex/config.toml`)

```toml
[mcp_servers.videomule]
command = "npx"
args = ["-y", "@videomule/recorder"]
env = { VIDEOMULE_DASHBOARD_URL = "<DEV_URL>" }
startup_timeout_sec = 120
```

### Option D — plain CLI (no agent)

```bash
VIDEOMULE_DASHBOARD_URL=<DEV_URL> npx -y @videomule/recorder   # starts the MCP server
# or run the bundled CLI (aidemo auto-installs on first run):
VIDEOMULE_DASHBOARD_URL=<DEV_URL> \
  npx -y -p @videomule/recorder vm-bridge --url https://example.com --name smoke
```

---

## End-to-end smoke test

Prereqs: **Node 20+, Google Chrome, ffmpeg + ffprobe on PATH**, and a VideoMule account on the
dev deploy. aidemo is **not** a prerequisite — it's fetched automatically on first run (pinned,
~1 min, into `~/.videomule-recorder/aidemo`). Set `AIDEMO_DIR` only to force your own checkout.

1. **Login:** ask the agent *"Log me into VideoMule."* → sign in once in the browser it opens.
2. **Gated demo site?** ask *"Open the target site so I can sign in"* (the `target_login` tool)
   → sign in once in the window it opens → the session persists in
   `~/.videomule-recorder/target-profile` and probes/recordings reuse it with no credentials.
3. **Record:** *"Record https://<public-url> and seed the script."* On a clean machine the first
   record shows a one-time *"Installing aidemo…"* step, then records → seeds normally. Later runs
   skip it (cache hit).
4. Expect a **Script page URL** back; open it and confirm the outline (part → steps → lines).

**If record works but seed fails with HTTP 404:** the dev deploy is missing the
`/api/bridge/seed-project` route — deploy it there (dashboard side), not a recorder problem.

---

## Verifying the published package

```bash
# version live on npm
npm view @videomule/recorder version

# boot it exactly as the plugin does, list tools
printf '%s\n' \
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' \
'{"jsonrpc":"2.0","method":"notifications/initialized"}' \
'{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
| npx -y @videomule/recorder 2>/dev/null
```

---

## Releasing a new version (keep 3 version spots in sync)

The version appears in **three** files — bump all three together:

1. `package.json` → `version`
2. `plugins/videomule-recorder/.claude-plugin/plugin.json` → `version`
3. `src/mcp-server.ts` → the `version` in `buildServer()`

Then:

```bash
npm run build          # typecheck + compile
git add -A && git commit -m "Release vX.Y.Z"
npm publish            # prepublishOnly runs the build again
git push && git push --tags
```

---

## What changed moving to the public repo (done)

- **Dropped the `.mcpb` Claude Desktop bundle** — removed `manifest.json`, `.mcpbignore`,
  `scripts/publish-mcpb.sh`, and all `.mcpb` references. Install is now **plugin + npm** only.
- **Sanitized defaults** — dashboard default is `https://app.videomule.ai` (internal Vercel
  preview URL removed); aidemo path defaults to `~/aidemo` (no hardcoded user path).
- **Removed internal docs** — `docs/SEED_ENDPOINT.md`, `docs/INTEGRATE_PAGE.md` are **not** in
  the public repo (kept in the private repo).
- **Plugin restructure** — plugin dir is `plugins/videomule-recorder/`; the
  `write-demo-narration` skill now lives **inside** the plugin; server identity is
  `videomule-recorder`.
- **Added** `LICENSE` (MIT) and a user-facing `README.md`.

## Dashboard-side changes (in the videomule dashboard repo, not here)

- Integrate page (`connect-ai-agent-card.tsx`) now shows the **Claude Code plugin** install as
  the recommended path; the `.mcpb` "Add to Claude Desktop" one-click is removed.
- `NEXT_PUBLIC_MCPB_DOWNLOAD_URL` removed from `.env.example`.
- Seed endpoint contract is **unchanged** — but it still needs to be **deployed to production**
  (`app.videomule.ai`) / the dev deploy you test against.
