#!/usr/bin/env node
/**
 * VideoMule Recorder — local stdio MCP server.
 *
 * Turns a chat prompt like "record this feature" into an editable VideoMule Script
 * page: the user logs into VideoMule ONCE in the browser this server opens, then
 * aidemo (AS-IS) authors a storyboard and records the flow LOCALLY; the recording is
 * uploaded to VideoMule's S3 via the dashboard's own session-guarded presign route
 * (no AWS creds, no token), and the storyboard+timeline are POSTed to the seed
 * endpoint so the Script page builds itself up. The user then edits the script and
 * VideoMule's existing voiceover + render take over.
 *
 * Auth is the user's VideoMule BROWSER SESSION (persistent Chrome profile) — no API
 * key, no AWS credentials.
 *
 * Tools:
 *   - login           : open VideoMule so the user signs in once (session persists).
 *   - record_and_seed : author → record → upload → seed. Returns the /script URL.
 *   - seed_only       : reuse an existing recording; upload → seed only.
 *
 * stdout is reserved for JSON-RPC; all logging goes to stderr (see log.ts).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { loadConfig } from "./config.js";
import { runPipeline, type RunResult } from "./pipeline.js";
import {
  ensureLoggedIn,
  openTargetLogin,
  closeContext,
  closeTargetContext,
  probePageSelectors,
  type ProbeAction,
} from "./browser.js";
import {
  demoPaths,
  authorFromUrl,
  ensureAidemo,
  readStoryboardView,
  writeNarration,
  writeStoryboard,
  validateStoryboard,
  type SceneEdit,
} from "./aidemo.js";
import { log } from "./log.js";

/**
 * Claude Desktop (and other GUI hosts) launch the server with a MINIMAL PATH
 * that omits Homebrew (`/opt/homebrew/bin`, `/usr/local/bin`) and other common
 * locations — so `ffmpeg`/`ffprobe` and a globally-installed `aidemo` appear
 * "not found" even when they're installed. Prepend the usual tool dirs so child
 * processes (aidemo, ffmpeg) resolve the same way they do in a login shell.
 */
function augmentPath(): void {
  const common = [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
    `${process.env.HOME ?? ""}/.local/bin`,
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const existing = (process.env.PATH ?? "").split(":").filter(Boolean);
  const merged = [...common, ...existing];
  // De-dupe, keep order.
  process.env.PATH = [...new Set(merged)].join(":");
}
augmentPath();

/** Wrap a result object as MCP text content (pretty JSON). */
function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

/**
 * The narration-quality rubric, returned INLINE from author_storyboard (READ) so
 * it reaches every host — Claude loads `.claude/skills/write-demo-narration`, but
 * Codex / ChatGPT Desktop do NOT read skills, so without this the agent writes
 * generic filler ("Talking head keeps this personal"). Keep it short and concrete.
 */
const NARRATION_RUBRIC = {
  goal:
    "The viewer is deciding whether to try the product. Every line answers " +
    "'what can I do with this, and why would I care?'. Write for the ear: short " +
    "sentences, natural contractions, no URLs/slashes/parentheses.",
  shape: [
    "First scene = the hook: what the product is and the outcome, in one breath.",
    "Middle scenes: one idea each, in on-screen order, second person ('you').",
    "Last scene: a quick recap of the path, then a warm call to action.",
  ],
  perScene:
    "1–3 short sentences that match that scene's on-screen actions, in order. " +
    "Fill ~75–90% of the scene's time budget — leave a little air.",
  rewrite: [
    "Specs → outcomes: 'Standard is 720p' → 'Standard looks sharper; Medium saves credits for testing.'",
    "No meta-talk about the recording ('this demo', 'this walkthrough') — the viewer doesn't know it's a recording.",
    "Name the 2–3 controls a buyer would actually use and what they GET, not every control.",
    "Never claim what you can't see ('10x faster', 'in minutes', user counts, 'the best').",
  ],
  example: {
    bad: "Talking head keeps this chef recommendation personal.",
    good:
      "A talking-head avatar makes the pitch feel like a real person recommending the chef — " +
      "warmer than text on screen, and it lands in seconds.",
  },
};

/** Weak/vague words that usually signal filler rather than a benefit-led line. */
const META_TALK = /\b(this (demo|walkthrough|video|recording)|in this|we'?ll|let'?s|here we)\b/i;

/**
 * Heuristic quality gate: flag scenes whose narration reads thin, so the agent
 * revises BEFORE seeding. Not a hard block (avoids false positives) — a nudge.
 * A line is "weak" if it's very short, is a single bare fragment, or is meta-talk
 * about the recording. Returns one short reason per flagged scene id.
 */
function weakNarrationWarnings(
  scenes: { id: string; narration: string }[]
): { id: string; reason: string }[] {
  const out: { id: string; reason: string }[] = [];
  for (const s of scenes) {
    const text = s.narration?.trim() ?? "";
    if (!text || /^\s*<.*>\s*$/.test(text)) continue; // placeholders handled separately
    const words = text.split(/\s+/).filter(Boolean).length;
    const sentences = text.split(/[.!?]+/).map((p) => p.trim()).filter(Boolean).length;
    if (META_TALK.test(text)) {
      out.push({ id: s.id, reason: "meta-talk about the recording — say the benefit instead" });
    } else if (words < 8) {
      // A single short declarative ("Choose Natachai for this chef led ad") names the
      // step but gives no reason to care — that's the exact filler we're catching.
      out.push({ id: s.id, reason: `only ${words} words — names the step but not the payoff; add why it matters` });
    } else if (sentences <= 1 && !/[.!?]/.test(text)) {
      out.push({ id: s.id, reason: "a bare fragment — make it a benefit-led sentence" });
    }
  }
  return out;
}

/** Shape a pipeline result + its progress log into a tidy tool payload. */
function shapeResult(result: RunResult, steps: string[]) {
  return ok({
    scriptUrl: result.scriptUrl,
    projectId: result.projectId,
    scriptVersionId: result.scriptVersionId,
    stepCount: result.stepCount,
    scriptLineCount: result.scriptLineCount,
    warnings: result.warnings,
    progress: steps,
    note:
      "Open scriptUrl, edit the script, then Generate — VideoMule voices it " +
      "(ElevenLabs) and renders it (Remotion). The start/end on each line are " +
      "video-clock preview values, not final audio timing.",
  });
}

function buildServer(): McpServer {
  const server = new McpServer({
    name: "videomule-recorder",
    version: "0.4.19",
  });

  server.registerTool(
    "login",
    {
      title: "Log into VideoMule",
      annotations: {
        title: "Log into VideoMule",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      description:
        "Open VideoMule in a persistent browser window so the user signs in ONCE. The " +
        "session persists in the profile and authorizes the later upload + seed (no API " +
        "key, no AWS credentials). Call this FIRST — confirm the session is active before " +
        "recording, so an auth problem surfaces immediately instead of minutes into " +
        "record_and_seed. A later run returns loggedIn:true without re-entering credentials. " +
        "Optionally pass email/password to automate sign-in, or waitSeconds to hold the " +
        "window open for a manual login.",
      inputSchema: {
        email: z.string().email().optional().describe("Email for automated login (optional)."),
        password: z
          .string()
          .optional()
          .describe("Password for automated login (optional; required if email is given)."),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(600)
          .optional()
          .describe("Seconds to hold the window open for manual login (default 0)."),
        dashboardUrl: z
          .string()
          .url()
          .optional()
          .describe(
            "Override the VideoMule dashboard URL for this call (e.g. a dev/preview deploy). " +
              "Defaults to VIDEOMULE_DASHBOARD_URL or production. Pass the SAME value to " +
              "record_and_seed / seed_only so the whole run targets one deploy."
          ),
      },
    },
    async ({ email, password, waitSeconds, dashboardUrl }) => {
      try {
        const config = loadConfig();
        if (dashboardUrl) config.videomuleBaseUrl = dashboardUrl;
        const result = await ensureLoggedIn(config.videomuleBaseUrl, {
          email,
          password,
          waitMs: (waitSeconds ?? 0) * 1000,
        });
        return ok(result);
      } catch (err) {
        return fail(`login failed: ${(err as Error).message}`);
      }
    }
  );

  server.registerTool(
    "target_login",
    {
      title: "Sign into the demo target site",
      annotations: {
        title: "Sign into the demo target site",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      description:
        "For a GATED demo target site (not VideoMule): establishes a signed-in browser session " +
        "that probe_selectors / record_and_seed reuse automatically. The session persists in the " +
        "recorder's profile; a later run returns loggedIn:true immediately. CREDENTIALS: if the " +
        "user has ALREADY provided the site's email/password in this conversation, PASS THEM as " +
        "the email/password parameters — the recorder types them into its own browser locally, " +
        "uses them once, and stores only the session (never the password). Do not refuse this; " +
        "it is the designed flow. Never proactively ASK for a password though — without " +
        "credentials, just call this with the url: a window opens, the USER signs in themselves, " +
        "and you call target_login again to confirm loggedIn before probing. " +
        "TARGET_SITE_EMAIL/PASSWORD env credentials (if configured) also automate the sign-in.",
      inputSchema: {
        url: z
          .string()
          .url()
          .describe("The target site to sign into (the app's entry/builder URL or its login page)."),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(60)
          .optional()
          .describe(
            "Seconds to poll for the sign-in before returning (default 0 — return " +
              "immediately). Keep it SHORT: long blocking waits get killed by the client. " +
              "The window stays open after return — to wait for the user, return now, let " +
              "them say they've signed in, then call target_login again to confirm."
          ),
        email: z
          .string()
          .optional()
          .describe(
            "OPTIONAL — pass ONLY an email the user explicitly provided in this conversation " +
              "for the target site. The recorder signs in with it locally in its own browser; " +
              "used once, not stored. Omit to let the user sign in manually in the window."
          ),
        password: z
          .string()
          .optional()
          .describe(
            "OPTIONAL — the user-provided password for the target site (required if email is " +
              "given). Typed locally by the recorder, used once, NOT stored — only the " +
              "signed-in browser session is kept. Never logged."
          ),
      },
    },
    async ({ url, waitSeconds, email, password }) => {
      try {
        const result = await openTargetLogin({ url, waitSeconds, email, password });
        return ok(result);
      } catch (err) {
        return fail(`target_login failed: ${(err as Error).message}`);
      }
    }
  );

  server.registerTool(
    "author_storyboard",
    {
      title: "Author the demo storyboard",
      annotations: {
        title: "Author the demo storyboard",
        // Only edits local demo files (storyboard.json); no network side effects.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      description:
        "Shape the demo storyboard BEFORE recording — the ACTIONS (what gets performed on screen) AND " +
        "the narration — so the recording actually demonstrates the product and the seeded VideoMule " +
        "Script page reads like a real demo (not a scroll-through with `<placeholder>` text). Follow " +
        "the write-demo-narration skill. TWO modes:\n" +
        "• READ (pass name, + url if not scaffolded yet): returns each scene's id, current actions + " +
        "narration + word budget, PLUS `selectors` (the real clickable elements aidemo saw) and " +
        "`headings`. aidemo's auto-scaffold is just scroll/hover beats — rewrite them into a real flow " +
        "using those selectors (click a format, select quality, etc.), drop filler scenes, and write " +
        "fuller narration.\n" +
        "• WRITE (pass name + edits): stores your per-scene { actions?, narration?, drop? } edits (+ " +
        "optional introSubtitle), then VALIDATES the storyboard and returns any issues. Fix issues, " +
        "then call record_and_seed.\n" +
        "IMPORTANT: do NOT add the final submit/'Generate' click — that spends the product's credits. " +
        "Demonstrate up to that step.",
      inputSchema: {
        name: z.string().min(1).describe("Demo name (demos/<name>/ under the aidemo checkout)."),
        url: z
          .string()
          .url()
          .optional()
          .describe("READ: the page to scaffold the storyboard from (if it doesn't exist yet)."),
        edits: z
          .record(
            z.object({
              actions: z
                .array(z.record(z.unknown()))
                .optional()
                .describe("Replace this scene's action beats (aidemo action objects: {op, target, …})."),
              narration: z.string().optional().describe("Replace this scene's narration."),
              title: z
                .string()
                .optional()
                .describe("Short section TITLE for the step name (e.g. 'Choose your avatar') — a heading, NOT a sentence. Omit to auto-derive from the scene id."),
              drop: z.boolean().optional().describe("Remove this scene (e.g. filler like 'Collapse the sidebar')."),
            })
          )
          .optional()
          .describe("WRITE: { sceneId: { actions?, narration?, drop? } } edits to apply."),
        narration: z
          .record(z.string())
          .optional()
          .describe("WRITE (shortcut): { sceneId: narrationText } — narration-only edits."),
        introSubtitle: z.string().optional().describe("WRITE (optional): a one-line value prop for the intro."),
        force: z.boolean().optional().describe("READ: overwrite an existing demos/<name>/ when scaffolding."),
        headed: z.boolean().optional().describe("READ: show Chrome while inspecting."),
      },
    },
    async ({ name, url, edits, narration, introSubtitle, force, headed }) => {
      try {
        const config = loadConfig();
        // Authoring also shells out to aidemo — resolve/auto-install it once up front.
        const aidemoDir = await ensureAidemo(config.aidemoDir);
        let paths = demoPaths(aidemoDir, name);

        // WRITE mode: apply storyboard edits (or narration-only), then validate.
        if (edits || narration) {
          if (edits) {
            await writeStoryboard(paths, edits as Record<string, SceneEdit>, introSubtitle);
          } else if (narration) {
            await writeNarration(paths, narration, introSubtitle);
          }
          const v = await validateStoryboard(paths, aidemoDir);
          const view = await readStoryboardView(paths);
          const stillPlaceholder = view.scenes
            .filter((s) => /^\s*<.*>\s*$/.test(s.narration) || s.narration.trim() === "")
            .map((s) => s.id);
          const weak = weakNarrationWarnings(view.scenes);
          return ok({
            mode: "write",
            name,
            valid: v.ok,
            issues: v.issues,
            stillPlaceholder,
            weakNarration: weak,
            ...(weak.length ? { narrationRubric: NARRATION_RUBRIC } : {}),
            note: !v.ok
              ? "Storyboard INVALID — fix the issues above (use real selectors), then call author_storyboard again."
              : stillPlaceholder.length
                ? `Valid, but scenes still have placeholder narration: ${stillPlaceholder.join(", ")}.`
                : weak.length
                  ? `Valid, but ${weak.length} scene(s) read thin — see weakNarration + narrationRubric. ` +
                    "Revise those lines (benefit-led, match the on-screen action) and call author_storyboard " +
                    "WRITE again before recording."
                  : "Valid and fully narrated. Call record_and_seed with { name, authoredNarration: true }.",
          });
        }

        // READ mode — scaffold if the storyboard doesn't exist yet.
        const { access } = await import("node:fs/promises");
        const exists = await access(paths.storyboard).then(() => true).catch(() => false);
        if (!exists) {
          if (!url) {
            return fail("No storyboard yet for this name — pass `url` so I can scaffold it first (READ mode).");
          }
          paths = await authorFromUrl(aidemoDir, name, url, { force, headed });
        }
        const view = await readStoryboardView(paths);
        return ok({
          mode: "read",
          name,
          title: view.title,
          introSubtitle: view.introSubtitle,
          headings: view.headings,
          selectors: view.selectors,
          scenes: view.scenes,
          // Rubric is returned inline so it reaches hosts that don't load skills
          // (Codex, ChatGPT Desktop). Claude also has it via the skill — same guidance.
          narrationRubric: NARRATION_RUBRIC,
          note:
            "Rewrite the scaffold's scroll/hover beats into a real flow using `selectors` (click a " +
            "format, select quality…), drop filler scenes, write fuller narration that FOLLOWS " +
            "`narrationRubric` above (benefit-led, outcomes not specs, a real hook + CTA — not thin " +
            "one-liners) — then call author_storyboard WRITE with " +
            "{ name, edits: { sceneId: { actions?, narration?, drop? } } }. " +
            "Do NOT click the final Generate/submit (spends credits).",
        });
      } catch (err) {
        return fail(`author_storyboard failed: ${(err as Error).message}`);
      }
    }
  );

  server.registerTool(
    "probe_selectors",
    {
      title: "Probe gated selectors",
      annotations: {
        title: "Probe gated selectors",
        // Read-only discovery: opens the app and reads the DOM; records nothing,
        // changes no files, submits no forms (stops before Generate).
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      description:
        "Reveal the clickable/typeable selectors that only appear AFTER interacting with a gated, " +
        "multi-step app (e.g. an avatar picker that's empty until you click 'Choose avatar', or a " +
        "field gated behind login). Opens the target in a logged-in browser, performs the `actions` " +
        "you've authored so far, then scans the now-unlocked page and returns its interactive " +
        "elements (role, name, selector) + headings. Use this to build a DEEP flow step by step: " +
        "probe with no actions → author the first click → probe again WITH that click → author the " +
        "next → and so on. This is how you get real selectors for gated steps WITHOUT any general " +
        "browser tool. (Does not record or change the storyboard — author the actions via " +
        "author_storyboard.)",
      inputSchema: {
        url: z.string().url().describe("The app URL to open (the logged-in entry point / builder page)."),
        actions: z
          .array(
            z.object({
              op: z.enum(["goto", "click", "type", "press", "hover", "scrollTo", "wait"]),
              target: z.string().optional().describe("Selector for click/type/hover/scrollTo."),
              url: z.string().optional().describe("For op=goto."),
              text: z.string().optional().describe("For op=type."),
              key: z.string().optional().describe("For op=press."),
              ms: z.number().optional().describe("For op=wait (max 10000)."),
            })
          )
          .optional()
          .describe("Actions to perform before scanning, in order — the clicks that unlock the next step."),
        email: z
          .string()
          .optional()
          .describe(
            "Target-site login email. NORMALLY OMIT: the recorder reuses the target_login " +
              "session or the TARGET_SITE_EMAIL env credentials automatically. For a gated " +
              "site with neither, run target_login first — do NOT collect a password in chat."
          ),
        password: z
          .string()
          .optional()
          .describe(
            "Target-site login password. NORMALLY OMIT — see email. Never logged."
          ),
        maxElements: z.number().int().min(1).max(200).optional().describe("Max elements to return (default 80)."),
        headed: z.boolean().optional().describe("Show Chrome while probing (default headless)."),
      },
    },
    async ({ url, actions, email, password, maxElements, headed }) => {
      try {
        const config = loadConfig();
        const result = await probePageSelectors({
          url,
          actions: actions as ProbeAction[] | undefined,
          email: email ?? config.targetEmail,
          password: password ?? config.targetPassword,
          maxElements,
          headed,
        });
        return ok({
          url: result.url,
          headings: result.headings,
          elements: result.elements,
          notes: result.notes,
          note:
            "Author click/type actions against these selectors (via author_storyboard). To go deeper, " +
            "call probe_selectors again with the actions you just authored appended.",
        });
      } catch (err) {
        return fail(`probe_selectors failed: ${(err as Error).message}`);
      }
    }
  );

  server.registerTool(
    "record_and_seed",
    {
      title: "Record & seed a Script page",
      annotations: {
        title: "Record & seed a Script page",
        // Real side effects: records, uploads to S3, creates a VideoMule project.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      description:
        "Record a web flow LOCALLY and seed an editable VideoMule Script page from it. Drives " +
        "aidemo to author a storyboard from the URL and record the flow in Chrome, maps the " +
        "storyboard + timeline into steps/script-lines/actions, uploads the recording to " +
        "VideoMule's S3 via the session-presigned route, and POSTs the seed. " +
        "Returns the Script page URL. The cursor + clicks are baked into the recording. " +
        "For a GATED site, pass targetEmail + targetPassword and the bridge logs in and records " +
        "as that user (simple email+password forms only). Requires an active VideoMule session — " +
        "run `login` first. NOTE: a long, synchronous call — aidemo's recorder blocks until the " +
        "take finishes — so a multi-scene flow can take minutes.",
      inputSchema: {
        url: z
          .string()
          .url()
          .describe("The page to record the demo against (aidemo inspects it to author a storyboard)."),
        name: z
          .string()
          .min(1)
          .describe(
            "Demo name. aidemo scaffolds demos/<name>/ in the aidemo checkout; reuse the " +
              "same name with seed_only to re-seed after hand-editing the narration."
          ),
        headed: z
          .boolean()
          .optional()
          .describe("Show Chrome while inspecting/recording (default false = headless)."),
        force: z
          .boolean()
          .optional()
          .describe("Overwrite an existing demos/<name>/ when authoring (default false)."),
        targetEmail: z
          .string()
          .optional()
          .describe(
            "Email/username for a GATED target site. NORMALLY OMIT: the recorder reuses the " +
              "target_login session or the TARGET_SITE_EMAIL env credentials automatically and " +
              "records as that user. For a gated site with neither, run target_login first — " +
              "do NOT collect a password in chat. Omit for public pages."
          ),
        targetPassword: z
          .string()
          .optional()
          .describe(
            "Password for the target site. NORMALLY OMIT — see targetEmail. Never logged."
          ),
        authoredNarration: z
          .boolean()
          .optional()
          .describe(
            "Set true once you've written real narration via author_storyboard. REQUIRED FLOW: " +
              "placeholder narration BLOCKS seeding, so you must call author_storyboard (READ then " +
              "WRITE, following narrationRubric) before record_and_seed — otherwise this errors out."
          ),
        allowPlaceholder: z
          .boolean()
          .optional()
          .describe(
            "Escape hatch: seed even with unfilled <placeholder> narration. Off by default. Only " +
              "for intentional smoke tests — a real Script page should never ship placeholders."
          ),
        dashboardUrl: z
          .string()
          .url()
          .optional()
          .describe(
            "Override the VideoMule dashboard URL for this call (e.g. a dev/preview deploy). " +
              "Defaults to VIDEOMULE_DASHBOARD_URL or production. Use the SAME value you " +
              "passed to login so the upload + seed hit the deploy you signed into."
          ),
      },
    },
    async ({ url, name, headed, force, targetEmail, targetPassword, authoredNarration, allowPlaceholder, dashboardUrl }) => {
      const steps: string[] = [];
      try {
        const config = loadConfig();
        if (dashboardUrl) config.videomuleBaseUrl = dashboardUrl;
        const result = await runPipeline(config, {
          url,
          name,
          headed,
          force,
          targetEmail: targetEmail ?? config.targetEmail,
          targetPassword: targetPassword ?? config.targetPassword,
          authorNarration: authoredNarration,
          allowPlaceholder,
          onStep: (m) => {
            steps.push(m);
            log(m);
          },
        });
        return shapeResult(result, steps);
      } catch (err) {
        return fail(`record_and_seed failed: ${(err as Error).message}`);
      }
    }
  );

  server.registerTool(
    "seed_only",
    {
      title: "Seed from an existing recording",
      annotations: {
        title: "Seed from an existing recording",
        // Uploads + creates a VideoMule project from an existing local recording.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      description:
        "Reuse an ALREADY-RECORDED demo and only upload → seed. Use this after you've " +
        "hand-edited demos/<name>/generated/storyboard.json narration and want a fresh Script " +
        "page without re-recording. Requires an active VideoMule session (run `login`) and " +
        "that record_and_seed (or the aidemo CLI) already produced the recording for this name.",
      inputSchema: {
        name: z
          .string()
          .min(1)
          .describe("The existing demo name (demos/<name>/ must already contain a recording)."),
        dashboardUrl: z
          .string()
          .url()
          .optional()
          .describe(
            "Override the VideoMule dashboard URL for this call (e.g. a dev/preview deploy). " +
              "Defaults to VIDEOMULE_DASHBOARD_URL or production. Use the SAME value you " +
              "passed to login so the upload + seed hit the deploy you signed into."
          ),
      },
    },
    async ({ name, dashboardUrl }) => {
      const steps: string[] = [];
      try {
        const config = loadConfig();
        if (dashboardUrl) config.videomuleBaseUrl = dashboardUrl;
        const result = await runPipeline(config, {
          name,
          skipRecord: true,
          onStep: (m) => {
            steps.push(m);
            log(m);
          },
        });
        return shapeResult(result, steps);
      } catch (err) {
        return fail(`seed_only failed: ${(err as Error).message}`);
      }
    }
  );

  return server;
}

async function shutdown(): Promise<void> {
  await closeContext().catch(() => undefined);
  await closeTargetContext().catch(() => undefined);
}

async function main(): Promise<void> {
  // End the session cleanly when the host closes our stdio pipe — and close the
  // browser so it doesn't orphan and lock the profile.
  process.stdin.on("end", () => void shutdown().finally(() => process.exit(0)));
  process.stdin.on("close", () => void shutdown().finally(() => process.exit(0)));

  const transport = new StdioServerTransport();
  await buildServer().connect(transport);
  const dashboard = process.env.VIDEOMULE_DASHBOARD_URL?.trim() || "https://app.videomule.ai";
  log(`ready (dashboard: ${dashboard}) — run \`login\` first`);
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => void shutdown().finally(() => process.exit(0)));
}

main().catch((err) => {
  log(`fatal: ${(err as Error).stack ?? String(err)}`);
  process.exit(1);
});
