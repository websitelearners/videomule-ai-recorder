/**
 * The bridge pipeline, factored out of the CLI so BOTH the CLI (src/cli.ts) and
 * the MCP server (src/mcp-server.ts) run the exact same steps with no logic
 * drift. "record this feature" → editable VideoMule Script page.
 *
 * aidemo is used AS-IS, only up to the recording; VideoMule owns voiceover +
 * render:
 *
 *   1. author   — aidemo `init --from-url` → starter storyboard
 *   2. record   — aidemo `record` → raw.webm + timeline.json
 *   3. map       — storyboard + timeline → seed payload
 *   4. upload    — raw.webm → S3
 *   5. seed      — POST to VideoMule's seed endpoint → /script URL
 *
 * Progress is reported through an injected `onStep` callback so the CLI can log
 * to stderr and the MCP server can collect the messages into its result —
 * neither path writes to stdout from in here.
 */

import type { BridgeConfig } from "./config.js";
import {
  authorFromUrl,
  record,
  demoPaths,
  preflight,
  ensureAidemo,
  placeholderScenes,
  validateStoryboard,
  type DemoPaths,
} from "./aidemo.js";
import { readAidemoOutputs, buildSeedRequest } from "./mapper.js";
import { probeVideo } from "./video.js";
import { uploadVideo } from "./s3.js";
import { seedProject } from "./seed-client.js";
import { authedRequest, discoverOrgSlug, targetLogin, exportTargetState } from "./browser.js";
import { join } from "node:path";
import type { SeedResponse } from "./types.js";

export interface RunOptions {
  /** aidemo demo name (scaffolds demos/<name>/ in the aidemo repo). */
  name: string;
  /** Page to record against. Required unless skipRecord is set. */
  url?: string;
  /** Show Chrome while inspecting/recording (default headless). */
  headed?: boolean;
  /** Reuse an existing recording; run map → upload → seed only. */
  skipRecord?: boolean;
  /** Overwrite an existing demos/<name>/ on author. */
  force?: boolean;
  /**
   * Credentials for a GATED target site. When given, the bridge logs into
   * `url` with these before recording and seeds the captured session so the
   * take records as the logged-in user. Never logged.
   */
  targetEmail?: string;
  targetPassword?: string;
  /**
   * Set when the agent has already authored real narration (via author_narration)
   * — suppresses the "placeholder narration" warning for this run.
   */
  authorNarration?: boolean;
  /**
   * Escape hatch: seed even if narration is still `<placeholder>`. Off by default —
   * placeholder narration BLOCKS seeding so a Script page never lands full of
   * `<hook: ...>` text. Only an explicit opt-in (e.g. a scripted smoke test) sets this.
   */
  allowPlaceholder?: boolean;
  /** Progress callback — one line per meaningful event. */
  onStep?: (message: string) => void;
}

export interface RunResult extends SeedResponse {
  stepCount: number;
  scriptLineCount: number;
  /** Non-fatal notes the caller should surface (short video, cursor stripped, …). */
  warnings: string[];
}

/** Run the full bridge pipeline and return a structured result. Throws on any fatal error. */
export async function runPipeline(
  config: BridgeConfig,
  opts: RunOptions
): Promise<RunResult> {
  const log = opts.onStep ?? (() => {});
  const warnings: string[] = [];

  if (!opts.name) throw new Error("name is required");
  if (!opts.skipRecord && !opts.url) {
    throw new Error("url is required (or set skipRecord to reuse a recording)");
  }

  let paths: DemoPaths;
  if (opts.skipRecord) {
    // Resolve the existing aidemo cache so demo paths match where it was recorded.
    const aidemoDir = await ensureAidemo(config.aidemoDir, opts.onStep);
    paths = demoPaths(aidemoDir, opts.name);
    log(`reusing existing recording at ${paths.demoDir}`);
  } else {
    // Fail fast with a friendly message if ffmpeg isn't set up, and auto-install
    // aidemo into the managed cache if missing — then use the RESOLVED dir below.
    const aidemoDir = await preflight(config.aidemoDir, opts.onStep);

    log(`[1/5] Authoring storyboard from ${opts.url}`);
    paths = await authorFromUrl(aidemoDir, opts.name, opts.url!, {
      force: opts.force,
      headed: opts.headed,
    });
    log(`  → ${paths.storyboard}`);

    // Validate the storyboard (schema, no browser — cheap) before the long
    // record, so authored actions with a bad selector/shape fail fast here
    // instead of mid-take. Fatal: a broken storyboard can't be recorded.
    const validation = await validateStoryboard(paths, aidemoDir);
    if (!validation.ok) {
      throw new Error(
        "Storyboard is invalid — fix it before recording:\n  - " +
          validation.issues.join("\n  - ") +
          "\n(Author actions against real selectors; re-run author_storyboard, then validate.)"
      );
    }

    // The storyboard still has aidemo's `<placeholder>` narration unless the
    // agent authored it first (author_storyboard / the write-demo-narration
    // skill). Recording+seeding placeholders yields a Script page full of
    // `<hook: ...>` text — never what anyone wants. BLOCK before recording (so we
    // don't burn a multi-minute take on a run we'd refuse to seed) unless the
    // caller explicitly opts in via allowPlaceholder.
    if (!opts.allowPlaceholder) {
      const unfilled = await placeholderScenes(paths);
      if (unfilled.length) {
        throw new Error(
          `${unfilled.length} scene(s) still have aidemo's <placeholder> narration ` +
            `(${unfilled.join(", ")}). Seeding now would fill the Script page with literal ` +
            `"<hook: ...>" text. Author real narration FIRST: call author_storyboard (READ) to get ` +
            `the scenes + selectors + narrationRubric, write benefit-led narration via ` +
            `author_storyboard (WRITE), then re-run record_and_seed. (To bypass intentionally, ` +
            `e.g. a smoke test, pass allowPlaceholder.)`
        );
      }
    }

    // Gated target site: log in and capture a storageState for aidemo to seed.
    let storageState: string | undefined;
    if (opts.targetEmail && opts.targetPassword) {
      log("[2/5] Logging into the target site to capture a session");
      storageState = join(paths.demoDir, "target-storage-state.json");
      const tl = await targetLogin({
        url: opts.url!,
        email: opts.targetEmail,
        password: opts.targetPassword,
        storageStatePath: storageState,
        headed: opts.headed,
      });
      if (!tl.loggedIn) {
        throw new Error(
          `Target-site login failed: ${tl.message} ` +
            "Record a public URL, or log in manually and re-run with --skip-record."
        );
      }
      log("  → captured target session");
    } else {
      // No creds — reuse the session the user established via target_login
      // (one-time manual sign-in persisted in the recorder's target profile).
      const saved = join(paths.demoDir, "target-storage-state.json");
      try {
        if (await exportTargetState(saved, opts.url)) {
          storageState = saved;
          log("  → seeding saved target-site session (from target_login)");
        }
      } catch (err) {
        log(`  (saved target session unavailable: ${(err as Error).message})`);
      }
    }

    log("[2/5] Recording the flow in Chrome");
    // record() enforces the baked cursor (strips any storyboard `cursor` block)
    // so the webm shows the pointer + clicks; it returns true when it stripped.
    const stripped = await record(paths, aidemoDir, {
      headless: !opts.headed,
      storageState,
    });
    if (stripped) {
      warnings.push(
        "Removed a `cursor` block from the storyboard so the cursor + clicks bake " +
          "into the recording (the bridge does not run aidemo's compose-time overlay)."
      );
    }
    log(`  → ${paths.rawVideo}`);
  }

  log("[3/5] Mapping aidemo outputs → VideoMule seed payload");
  const { storyboardJson, timelineJson } = await readAidemoOutputs(
    paths.storyboard,
    paths.timeline
  );
  const meta = await probeVideo(paths.rawVideo);
  if (meta.durationSeconds < 15) {
    warnings.push(
      `Recording is ${meta.durationSeconds.toFixed(1)}s — VideoMule rejects videos ` +
        `under 15s. Add more scenes/pauses and re-record before this ships.`
    );
  }

  // Both the upload and the seed ride the user's VideoMule session (no AWS creds,
  // no token). Resolve the org from the session (config.orgSlug is just an optional
  // override), then open its page to prime the organizationSlug cookie the seed route
  // reads. Throws clearly if not logged in.
  const orgSlug = await discoverOrgSlug(config.videomuleBaseUrl, config.orgSlug);
  log(`  org: ${orgSlug}`);
  const request = await authedRequest(config.videomuleBaseUrl, orgSlug);

  log("[4/5] Uploading recording to VideoMule's S3 (session-presigned)");
  const video = await uploadVideo(request, config.videomuleBaseUrl, paths.rawVideo);
  log(`  → ${video.s3Url}`);

  const payload = buildSeedRequest({
    storyboardJson,
    timelineJson,
    // Hint only — the seed endpoint derives the authoritative org from the session.
    orgSlug,
    video: { s3Key: video.s3Key, s3Url: video.s3Url, meta },
  });
  const scriptLineCount = payload.steps.reduce(
    (n, s) => n + s.scriptLines.length,
    0
  );
  log(`  mapped ${payload.steps.length} step(s), ${scriptLineCount} script line(s)`);

  log("[5/5] Seeding the VideoMule project + Script page");
  const result = await seedProject(request, config.videomuleBaseUrl, payload);

  return {
    ...result,
    stepCount: payload.steps.length,
    scriptLineCount,
    warnings,
  };
}
