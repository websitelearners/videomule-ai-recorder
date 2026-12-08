#!/usr/bin/env node
// Launcher for the MCP server. Prefers the compiled build (dist/mcp-server.js,
// what ships to users); falls back to running the TypeScript source via tsx for
// local development. stdout is the JSON-RPC stream, so we inherit stdio and write
// nothing to stdout here.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const root = join(__dirname, "..");

const compiled = join(root, "dist", "mcp-server.js");
if (existsSync(compiled)) {
  const res = spawnSync(process.execPath, [compiled, ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
}

// Dev fallback: no build present, run the source through tsx.
function resolveTsx() {
  try {
    const pkg = require.resolve("tsx/package.json");
    return join(dirname(pkg), "dist", "cli.mjs");
  } catch {
    return null;
  }
}
const tsx = resolveTsx();
if (!tsx) {
  process.stderr.write(
    "No compiled build (dist/) and tsx is unavailable. Run `npm run build` first.\n"
  );
  process.exit(1);
}
const res = spawnSync(
  process.execPath,
  [tsx, join(root, "src", "mcp-server.ts"), ...process.argv.slice(2)],
  { stdio: "inherit" }
);
process.exit(res.status ?? 1);
