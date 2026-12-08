#!/usr/bin/env node
// Launcher for the CLI. Prefers the compiled build (dist/cli.js); falls back to
// running the TypeScript source via tsx for local development.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const root = join(__dirname, "..");

const compiled = join(root, "dist", "cli.js");
if (existsSync(compiled)) {
  const res = spawnSync(process.execPath, [compiled, ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  process.exit(res.status ?? 1);
}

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
  console.error("No compiled build (dist/) and tsx is unavailable. Run `npm run build` first.");
  process.exit(1);
}
const res = spawnSync(
  process.execPath,
  [tsx, join(root, "src", "cli.ts"), ...process.argv.slice(2)],
  { stdio: "inherit" }
);
process.exit(res.status ?? 1);
