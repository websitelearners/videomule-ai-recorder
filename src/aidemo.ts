/**
 * Orchestrates aidemo AS-IS via its CLI. We never import or modify aidemo code;
 * we shell out to `node bin/aidemo.mjs <cmd>` in the aidemo checkout and read
 * the files it writes. We only use aidemo up to the RECORDING — never its
 * voice/captions/compose/render stages (VideoMule owns those).
 *
 * Output files aidemo writes (stable, documented paths), all under
 * `<aidemoDir>/demos/<name>/`:
 *   generated/storyboard.json   — scene narration + actions
 *   generated/timeline.json     — scene windows + per-action timing
 *   recordings/raw.webm         — the recording
 */

import { spawn } from "node:child_process";
import { join } from "node:path";
import { access, readFile, writeFile, mkdir } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { deriveStepTitle } from "./mapper.js";
import { AIDEMO_PACKAGE } from "./config.js";

export interface DemoPaths {
  demoDir: string;
  storyboard: string;
  timeline: string;
  rawVideo: string;
  /** input/brief.md — holds the inspect selector catalog + headings. */
  brief: string;
}

export function demoPaths(aidemoDir: string, name: string): DemoPaths {
  const demoDir = join(aidemoDir, "demos", name);
  return {
    demoDir,
    storyboard: join(demoDir, "generated", "storyboard.json"),
    timeline: join(demoDir, "generated", "timeline.json"),
    rawVideo: join(demoDir, "recordings", "raw.webm"),
    brief: join(demoDir, "input", "brief.md"),
  };
}

/** Run the aidemo CLI with cwd=aidemoDir, streaming logs to our stderr. */
function runAidemo(aidemoDir: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [join(aidemoDir, "bin", "aidemo.mjs"), ...args], {
      cwd: aidemoDir,
      stdio: ["ignore", "inherit", "inherit"],
      env: process.env,
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`aidemo ${args[0]} exited with code ${code}`))
    );
  });
}

/**
 * Run the aidemo CLI and CAPTURE stdout/stderr + exit code (for commands whose
 * output we parse, like `validate --json`). Never rejects on a non-zero exit —
 * the caller inspects `code`.
 */
function runAidemoCapture(
  aidemoDir: string,
  args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [join(aidemoDir, "bin", "aidemo.mjs"), ...args], {
      cwd: aidemoDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p, FS.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** True if `bin` resolves on PATH (exit 0 from `<bin> -version`). */
function onPath(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, ["-version"], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

/**
 * Install the pinned aidemo into a cache dir with a local package.json, so we get a
 * stable `<dir>/node_modules/@tandryukha/aidemo/bin/aidemo.mjs`. Idempotent-ish:
 * callers check fileExists first.
 */
async function installAidemo(cacheDir: string, onStep?: (m: string) => void): Promise<void> {
  onStep?.(`Installing aidemo (${AIDEMO_PACKAGE}) — first run only, ~1 min`);
  await mkdir(cacheDir, { recursive: true });
  // minimal package.json so `npm i` lands under cacheDir/node_modules
  const pkgPath = join(cacheDir, "package.json");
  if (!(await fileExists(pkgPath))) {
    await writeFile(
      pkgPath,
      JSON.stringify({ name: "videomule-aidemo-cache", private: true }) + "\n"
    );
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "npm",
      ["install", AIDEMO_PACKAGE, "--no-audit", "--no-fund", "--loglevel=error"],
      { cwd: cacheDir, stdio: ["ignore", "inherit", "inherit"], env: process.env }
    );
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`aidemo install failed (npm exit ${code})`))
    );
  });
}

/**
 * Resolve a usable aidemo checkout, auto-installing the pinned version into the
 * managed cache when needed. Returns the directory that contains bin/aidemo.mjs
 * (which is what the rest of aidemo.ts shells out to).
 *
 * - If `preferredDir/bin/aidemo.mjs` exists → use it as-is (honors an explicit AIDEMO_DIR).
 * - Else, install into the cache and return the installed package's dir.
 */
export async function ensureAidemo(
  preferredDir: string,
  onStep?: (m: string) => void
): Promise<string> {
  // 1. A ready checkout at the preferred dir (explicit AIDEMO_DIR or a prior cache).
  if (await fileExists(join(preferredDir, "bin", "aidemo.mjs"))) return preferredDir;

  // 2. The npm layout inside the cache: cache/node_modules/@tandryukha/aidemo/bin/aidemo.mjs
  const installedDir = join(preferredDir, "node_modules", "@tandryukha", "aidemo");
  if (await fileExists(join(installedDir, "bin", "aidemo.mjs"))) return installedDir;

  // 3. Install, then resolve.
  await installAidemo(preferredDir, onStep);
  if (await fileExists(join(installedDir, "bin", "aidemo.mjs"))) return installedDir;

  throw new Error(
    `aidemo install completed but ${join(installedDir, "bin", "aidemo.mjs")} is missing. ` +
      `Set AIDEMO_DIR to a manual aidemo checkout as a fallback.`
  );
}

/**
 * Ensure the local prerequisites a recording needs, auto-installing aidemo when
 * missing. Throws ONE clear message for the things we CAN'T auto-install
 * (ffmpeg/ffprobe). Returns the RESOLVED aidemo dir (bin/aidemo.mjs lives there) —
 * callers must use the returned dir for the rest of the run.
 */
export async function preflight(
  aidemoDir: string,
  onStep?: (m: string) => void
): Promise<string> {
  // ffmpeg/ffprobe are system tools we cannot install for the user — check first.
  const [ff, fp] = await Promise.all([onPath("ffmpeg"), onPath("ffprobe")]);
  if (!ff || !fp) {
    throw new Error(
      "Can't record — ffmpeg/ffprobe not on PATH (install ffmpeg, e.g. `brew install ffmpeg` on macOS)."
    );
  }
  // aidemo: resolve or auto-install into the managed cache.
  try {
    return await ensureAidemo(aidemoDir, onStep);
  } catch (err) {
    throw new Error(`Can't record — aidemo unavailable: ${(err as Error).message}`);
  }
}

/**
 * Scaffold a demo from a live URL: `aidemo init <name> --from-url <url>`.
 * aidemo inspects the page (no LLM) → a starter storyboard the caller can
 * refine. Returns the demo's file paths.
 */
export async function authorFromUrl(
  aidemoDir: string,
  name: string,
  url: string,
  opts: { force?: boolean; headed?: boolean } = {}
): Promise<DemoPaths> {
  const args = ["init", name, "--from-url", url];
  if (opts.force) args.push("--force");
  if (opts.headed) args.push("--headed");
  await runAidemo(aidemoDir, args);
  const paths = demoPaths(aidemoDir, name);
  if (!(await fileExists(paths.storyboard))) {
    throw new Error(
      `aidemo init did not produce ${paths.storyboard}. Check the init output above.`
    );
  }
  return paths;
}

/**
 * Guarantee the cursor is BAKED into the recording (an arrow that glides to each
 * target + a ripple on every click). aidemo bakes the cursor by default, BUT a storyboard
 * with a `cursor` block switches it to a clean, cursor-free take whose pointer
 * is drawn only at aidemo's compose stage — which the bridge never runs
 * (VideoMule renders). That would silently ship a cursor-less video with no
 * clicks visible. So strip any `cursor` block before recording and warn.
 *
 * Returns true if it had to strip one.
 */
export async function ensureBakedCursor(storyboardPath: string): Promise<boolean> {
  const raw = await readFile(storyboardPath, "utf8");
  const sb = JSON.parse(raw) as Record<string, unknown>;
  if (!("cursor" in sb)) return false;
  delete sb.cursor;
  await writeFile(storyboardPath, JSON.stringify(sb, null, 2) + "\n", "utf8");
  return true;
}

/* -------------------------------------------------------------------------
 * Narration authoring — fill aidemo's `<placeholder>` narration with real,
 * customer-focused script BEFORE recording (see the write-demo-narration
 * skill). The agent reads the scenes + on-screen actions + time budgets,
 * writes narration, and we store it back into storyboard.json.
 * ---------------------------------------------------------------------- */

/** One scene exposed to the authoring agent: what to narrate and how much room. */
export interface StoryboardScene {
  id: string;
  /** Step-name title: agent-authored if set, else derived from the id. */
  title: string;
  /** Current narration (likely a `<placeholder>` before authoring). */
  narration: string;
  /** On-screen actions in order — what the viewer sees. */
  actions: { op: string; target?: string }[];
  /** Scene length in ms if known (timeline.json exists post-record), else null. */
  budgetMs: number | null;
  /** Word budget derived from budgetMs (~2.5 words/sec), or an estimate. */
  wordBudget: number | null;
}

/** A clickable/typeable element aidemo's `inspect` found, from input/brief.md. */
export interface InspectElement {
  role: string;
  name: string;
  selector: string;
}

export interface StoryboardView {
  title: string;
  /** The intro subtitle / one-line value prop (may be a placeholder). */
  introSubtitle: string | null;
  scenes: StoryboardScene[];
  /**
   * Real selectors aidemo saw on the page (parsed from input/brief.md). Author
   * `click`/`type`/`select` actions against THESE — not guessed selectors.
   */
  selectors: InspectElement[];
  /** Page headings inspect found (section structure hints). */
  headings: string[];
}

/** True when a narration string is still an unfilled `<...>` placeholder. */
export function isPlaceholderNarration(text: string): boolean {
  const t = text.trim();
  return t.length === 0 || /^<.*>$/.test(t);
}

/**
 * Parse the "What inspect saw" section of input/brief.md into the real selector
 * catalog + headings. The brief writes a markdown table
 * `| role | name | \`selector\` | |` and a bulleted headings list. Best-effort:
 * a missing/odd brief just yields empty lists.
 */
export function parseBrief(md: string): { selectors: InspectElement[]; headings: string[] } {
  const selectors: InspectElement[] = [];
  const headings: string[] = [];
  const lines = md.split("\n");
  let inHeadings = false;
  for (const line of lines) {
    const t = line.trim();
    if (/^Headings:/i.test(t)) { inHeadings = true; continue; }
    if (inHeadings) {
      const h = t.match(/^-\s+(?:h[1-6]\s+)?(.+)$/i);
      if (h) { headings.push(h[1]!.trim()); continue; }
      if (t && !t.startsWith("-")) inHeadings = false;
    }
    // Table row: | role | name | `selector` |  |
    const cells = line.includes("|") ? line.split("|").map((c) => c.trim()) : [];
    // cells: ["", role, name, "`selector`", "", ""]  (leading/trailing empties)
    if (cells.length >= 4) {
      const role = cells[1] ?? "";
      const name = cells[2] ?? "";
      const selMatch = (cells[3] ?? "").match(/^`(.+)`$/);
      if (selMatch && role && role !== "role" && !/^-+$/.test(role)) {
        selectors.push({ role, name, selector: selMatch[1]! });
      }
    }
  }
  return { selectors, headings };
}

/** ~2.5 spoken words/sec; fill ~85% of the room. */
function wordBudgetFromMs(ms: number): number {
  return Math.max(4, Math.round((ms / 1000) * 2.5 * 0.85));
}

/**
 * Read the storyboard (+ timeline budgets if present) into a compact view for
 * the authoring agent: each scene's id, current narration, on-screen actions,
 * and its word budget.
 */
export async function readStoryboardView(paths: DemoPaths): Promise<StoryboardView> {
  const sb = JSON.parse(await readFile(paths.storyboard, "utf8")) as Record<string, unknown>;

  // Per-scene budgets come from timeline.json (only after a recording exists).
  const budgetById = new Map<string, number>();
  if (await fileExists(paths.timeline)) {
    try {
      const tl = JSON.parse(await readFile(paths.timeline, "utf8")) as {
        scenes?: { id: string; startMs: number; endMs: number }[];
      };
      for (const s of tl.scenes ?? []) budgetById.set(s.id, Math.max(0, s.endMs - s.startMs));
    } catch {
      /* ignore a malformed timeline — fall back to estimates */
    }
  }

  const rawScenes = Array.isArray(sb.scenes) ? (sb.scenes as Record<string, unknown>[]) : [];
  const scenes: StoryboardScene[] = rawScenes.map((s) => {
    const id = String(s.id ?? "");
    const actions = Array.isArray(s.actions)
      ? (s.actions as Record<string, unknown>[]).map((a) => ({
          op: String(a.op ?? ""),
          target: a.target != null ? String(a.target) : undefined,
        }))
      : [];
    // Budget: real ms if recorded, else estimate ~1.8s per action.
    const budgetMs = budgetById.get(id) ?? (actions.length ? actions.length * 1800 : null);
    return {
      id,
      title: typeof s.title === "string" && s.title.trim() ? s.title.trim() : deriveStepTitle(id),
      narration: typeof s.narration === "string" ? s.narration : "",
      actions,
      budgetMs,
      wordBudget: budgetMs != null ? wordBudgetFromMs(budgetMs) : null,
    };
  });

  // Real selectors + headings aidemo saw, from input/brief.md (best-effort).
  let selectors: InspectElement[] = [];
  let headings: string[] = [];
  if (await fileExists(paths.brief)) {
    try {
      ({ selectors, headings } = parseBrief(await readFile(paths.brief, "utf8")));
    } catch {
      /* a missing/odd brief just yields no catalog */
    }
  }

  const intro = (sb.intro ?? {}) as Record<string, unknown>;
  return {
    title: typeof sb.title === "string" ? sb.title : "",
    introSubtitle: typeof intro.subtitle === "string" ? intro.subtitle : null,
    scenes,
    selectors,
    headings,
  };
}

/** Scene ids whose narration is still an unfilled `<placeholder>`. */
export async function placeholderScenes(paths: DemoPaths): Promise<string[]> {
  const view = await readStoryboardView(paths);
  return view.scenes.filter((s) => isPlaceholderNarration(s.narration)).map((s) => s.id);
}

/**
 * Write agent-authored narration back into storyboard.json. `narration` maps
 * sceneId → text; unknown ids are ignored, missing scenes are left as-is.
 * Optionally set the intro subtitle (the one-line value prop). Returns the ids
 * that still hold a `<placeholder>` afterward (so the caller can warn).
 */
export async function writeNarration(
  paths: DemoPaths,
  narration: Record<string, string>,
  introSubtitle?: string
): Promise<string[]> {
  const sb = JSON.parse(await readFile(paths.storyboard, "utf8")) as Record<string, unknown>;
  const scenes = Array.isArray(sb.scenes) ? (sb.scenes as Record<string, unknown>[]) : [];
  for (const scene of scenes) {
    const id = String(scene.id ?? "");
    if (id in narration && typeof narration[id] === "string") {
      scene.narration = narration[id];
    }
  }
  if (introSubtitle != null) {
    const intro = (sb.intro && typeof sb.intro === "object" ? sb.intro : {}) as Record<string, unknown>;
    intro.subtitle = introSubtitle;
    sb.intro = intro;
  }
  await writeFile(paths.storyboard, JSON.stringify(sb, null, 2) + "\n", "utf8");
  return scenes
    .filter((s) => isPlaceholderNarration(typeof s.narration === "string" ? s.narration : ""))
    .map((s) => String(s.id ?? ""));
}

/**
 * Normalize an authored action so a bare-string `target` becomes aidemo's
 * `{ selector }` object (its TargetSchema requires an object). Lets the agent
 * write the simpler `"target": "button:has-text(...)"` and keeps it valid.
 */
function normalizeAction(a: Record<string, unknown>): Record<string, unknown> {
  if (typeof a.target === "string") {
    return { ...a, target: { selector: a.target } };
  }
  return a;
}

/** One scene edit: new actions, narration, title, or `drop: true` to remove. */
export interface SceneEdit {
  /** Replace the scene's action beats (aidemo action objects). Omit to keep. */
  actions?: Record<string, unknown>[];
  /** Replace the scene's narration. Omit to keep. */
  narration?: string;
  /**
   * Short section TITLE for the Script-page step name (e.g. "Choose your
   * avatar") — a heading, NOT a sentence. Omit and the bridge derives one from
   * the scene id.
   */
  title?: string;
  /** Remove this scene entirely (e.g. a filler "Collapse the sidebar" beat). */
  drop?: boolean;
}

/**
 * Write agent-authored STORYBOARD edits (actions + narration) back into
 * storyboard.json — the richer counterpart of writeNarration. `edits` maps
 * sceneId → { actions?, narration?, drop? }. Unknown ids are ignored; scenes
 * not mentioned are untouched; dropped scenes are removed. Only mutates the
 * fields given, so the rest of the storyboard (voice, zoom, intro) is preserved.
 * The result is NOT validated here — call validateStoryboard() next.
 */
export async function writeStoryboard(
  paths: DemoPaths,
  edits: Record<string, SceneEdit>,
  introSubtitle?: string
): Promise<void> {
  const sb = JSON.parse(await readFile(paths.storyboard, "utf8")) as Record<string, unknown>;
  const scenes = Array.isArray(sb.scenes) ? (sb.scenes as Record<string, unknown>[]) : [];

  const kept: Record<string, unknown>[] = [];
  for (const scene of scenes) {
    const id = String(scene.id ?? "");
    const edit = edits[id];
    if (edit?.drop) continue; // remove this scene
    if (edit) {
      if (Array.isArray(edit.actions)) scene.actions = edit.actions.map(normalizeAction);
      if (typeof edit.narration === "string") scene.narration = edit.narration;
      if (typeof edit.title === "string") scene.title = edit.title;
    }
    kept.push(scene);
  }
  sb.scenes = kept;

  if (introSubtitle != null) {
    const intro = (sb.intro && typeof sb.intro === "object" ? sb.intro : {}) as Record<string, unknown>;
    intro.subtitle = introSubtitle;
    sb.intro = intro;
  }
  await writeFile(paths.storyboard, JSON.stringify(sb, null, 2) + "\n", "utf8");
}

export interface ValidateResult {
  ok: boolean;
  /** Human-readable issues from aidemo (empty when ok). */
  issues: string[];
}

/**
 * Validate the storyboard against aidemo's engine schema WITHOUT running a
 * browser: `aidemo validate <demoDir> --relaxed --json`. This is the cheap gate
 * to run after authoring actions — it catches malformed actions / missing
 * fields before a multi-minute record. `--relaxed` makes narration optional (we
 * author it separately). Returns ok + any issues.
 */
export async function validateStoryboard(
  paths: DemoPaths,
  aidemoDir: string
): Promise<ValidateResult> {
  const out = await runAidemoCapture(aidemoDir, [
    "validate",
    paths.demoDir,
    "--relaxed",
    "--json",
  ]);
  // aidemo validate --json prints { valid, issues:[{path,message,code}], ... } and
  // exits 0 EVEN WHEN INVALID — so key off `valid`, not the exit code.
  try {
    const parsed = JSON.parse(out.stdout) as {
      valid?: boolean;
      issues?: { path?: string; message?: string }[];
    };
    const issues = Array.isArray(parsed.issues)
      ? parsed.issues.map((i) =>
          i?.path ? `${i.path}: ${i.message ?? "invalid"}` : i?.message ?? JSON.stringify(i)
        )
      : [];
    return { ok: parsed.valid === true, issues };
  } catch {
    // Output wasn't JSON (e.g. aidemo crashed) — fall back to exit code + stderr.
    return {
      ok: out.code === 0,
      issues: out.code === 0 ? [] : [out.stderr.trim() || out.stdout.trim() || "validation failed"],
    };
  }
}

/**
 * Record the demo: `aidemo record <demoDir> [--headless]`. Writes raw.webm +
 * timeline.json. (The aidemo CLI blocks until the take finishes, so there's no
 * jobId to poll — that polling model is only the MCP surface.)
 *
 * Before recording it enforces the baked cursor so the final video shows the
 * pointer + clicks (see ensureBakedCursor). Returns true when it had to strip a
 * `cursor` block, so the caller can surface that as a warning (we don't log it
 * here — stdout is reserved for the MCP server's JSON-RPC).
 */
export async function record(
  paths: DemoPaths,
  aidemoDir: string,
  opts: { headless?: boolean; storageState?: string } = {}
): Promise<boolean> {
  const stripped = await ensureBakedCursor(paths.storyboard);
  // --fresh records in a throwaway per-demo profile (<demo>/.chrome-profile-fresh)
  // instead of aidemo's SHARED chrome-profile. That shared profile is a lock
  // singleton: a Chrome left alive by login/target_login (or a prior take) holds
  // it, so `aidemo record` can't take the lock and exits code 1. A per-demo fresh
  // profile can't collide. The logged-in session still records because
  // --storage-state seeds the auth cookies/localStorage into whatever profile the
  // take uses — independent of the profile's own contents.
  const args = ["record", paths.demoDir, "--fresh"];
  if (opts.headless) args.push("--headless");
  // Seed a logged-in target-site session so the take records as that user.
  // aidemo adds the storageState's cookies + localStorage before the first action;
  // --profile-seeded silences its carried-over-state warning.
  if (opts.storageState) {
    args.push("--storage-state", opts.storageState, "--profile-seeded");
  }
  await runAidemo(aidemoDir, args);
  for (const f of [paths.timeline, paths.rawVideo]) {
    if (!(await fileExists(f))) {
      throw new Error(`aidemo record finished but ${f} is missing.`);
    }
  }
  return stripped;
}
