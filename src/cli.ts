/**
 * VideoMule Recorder CLI — "record this feature" → editable VideoMule
 * Script page. A thin wrapper over runPipeline (src/pipeline.ts); the MCP
 * server (src/mcp-server.ts) calls the same function so the two never drift.
 *
 * Usage:
 *   vm-bridge --url <site> --name <demo> [--headed] [--skip-record] [--force]
 *
 * `--skip-record` reuses an already-recorded demo (steps 3–5 only), handy when
 * you've tweaked the storyboard narration by hand between runs.
 */

import { loadConfig } from "./config.js";
import { runPipeline } from "./pipeline.js";
import { ensureLoggedIn, closeContext, closeTargetContext } from "./browser.js";

interface Args {
  url?: string;
  name: string;
  headed: boolean;
  skipRecord: boolean;
  force: boolean;
  targetEmail?: string;
  targetPassword?: string;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { name: "", headed: false, skipRecord: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url") out.url = argv[++i];
    else if (a === "--name") out.name = argv[++i] ?? "";
    else if (a === "--headed") out.headed = true;
    else if (a === "--skip-record") out.skipRecord = true;
    else if (a === "--force") out.force = true;
    else if (a === "--target-email") out.targetEmail = argv[++i];
    else if (a === "--target-password") out.targetPassword = argv[++i];
    else if (a === "-h" || a === "--help") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!out.name) throw new Error("--name <demo> is required");
  if (!out.skipRecord && !out.url)
    throw new Error("--url <site> is required (or pass --skip-record to reuse a recording)");
  return out;
}

function printHelp(): void {
  console.log(
    [
      "VideoMule Recorder",
      "",
      "  vm-bridge --url <site> --name <demo> [--headed] [--skip-record] [--force]",
      "",
      "  --url <site>     page to record the demo against",
      "  --name <demo>    demo name (aidemo scaffolds demos/<name>/ in the aidemo repo)",
      "  --headed         show Chrome while inspecting/recording (default headless)",
      "  --skip-record    reuse an existing recording; only map → upload → seed",
      "  --force          overwrite an existing demos/<name>/ on author",
      "  --target-email   email/username to log into a GATED target site (optional)",
      "  --target-password  password for the target site (with --target-email)",
      "",
      "Env: VIDEOMULE_DASHBOARD_URL, VIDEOMULE_ORG_SLUG (optional), AIDEMO_DIR,",
      "     VIDEOMULE_LOGIN_EMAIL / VIDEOMULE_LOGIN_PASSWORD (optional, automate sign-in)",
      "",
      "Auth is your VideoMule browser session — a Chrome window opens for you to log in once.",
    ].join("\n")
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();

  // Auth is the VideoMule browser session. Ensure it up front (opens a window for a
  // one-time login) so the upload + seed are authorized — and so an auth problem
  // surfaces before a multi-minute recording, not after.
  console.error("\nEnsuring VideoMule session (a browser window opens for login if needed)");
  const session = await ensureLoggedIn(config.videomuleBaseUrl, {
    waitMs: 180_000, // give a human up to 3 min to sign in manually
  });
  if (!session.loggedIn) {
    throw new Error(session.message);
  }
  console.error(`  session active (${session.currentUrl})`);

  const result = await runPipeline(config, {
    name: args.name,
    url: args.url,
    headed: args.headed,
    skipRecord: args.skipRecord,
    force: args.force,
    targetEmail: args.targetEmail,
    targetPassword: args.targetPassword,
    // Progress + warnings go to stderr; stdout stays clean for the URL.
    onStep: (msg) => console.error(`\n${msg}`),
  });

  for (const w of result.warnings) console.error(`  ! ${w}`);

  console.error("\n✓ Done.");
  console.log(result.scriptUrl);
  console.error(
    `\nOpen the Script page above, edit the script, then Generate — VideoMule\n` +
      `voices it (ElevenLabs) and renders it (Remotion). project=${result.projectId}`
  );
}

main()
  .catch((err: unknown) => {
    console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  })
  .finally(() => closeContext().then(() => closeTargetContext()));
