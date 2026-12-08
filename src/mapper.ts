/**
 * Maps aidemo's recording outputs onto the VideoMule seed payload.
 *
 *   aidemo scene        → one VideoMule step
 *   scene.narration     → one or more editable script lines (sentence split)
 *   timeline actions    → the step's observed UI actions (with timecodes)
 *   scene time window    → the step's start/end index (seconds into the video)
 *
 * Timing on the script lines drives the Script-page PREVIEW (scrub the recording
 * to the line you're editing) — it is keyed to the VIDEO's clock, which we have
 * exactly from timeline.json, so no audio is needed. Multi-line scenes snap each
 * line boundary to a real on-screen beat (a click/type timestamp) when available.
 * The FINAL video sync (word-level, audio-keyed) is recomputed by VideoMule from
 * the ElevenLabs voiceover after the user edits — not our concern here.
 */

import { readFile } from "node:fs/promises";
import {
  AidemoStoryboardSchema,
  AidemoTimelineSchema,
  type AidemoTimeline,
  type SeedRequest,
  type SeedStep,
  type SeedScriptLine,
  type SeedVideoMeta,
} from "./types.js";

/** "0:05.2" style timecode from milliseconds. */
export function msToTimecode(ms: number): string {
  const totalSec = Math.max(0, ms) / 1000;
  const m = Math.floor(totalSec / 60);
  const s = totalSec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

/**
 * Turn an aidemo scene id into a short, readable section TITLE for the Script
 * page step name. aidemo kebab-cases ids from the section heading, so
 * "s3-what-kind-of-ad" → "What kind of ad", "s2-who-s-in-it" → "Who's in it".
 * Strips a leading `s<N>-` / `scene<N>-` index, un-kebabs, repairs split
 * contractions (`who s` → `who's`), and sentence-cases. Returns "" when the id
 * has no usable slug (e.g. "s1-open" → "Open", or a bare "s1" → "").
 */
export function deriveStepTitle(sceneId: string): string {
  let slug = sceneId.trim().replace(/^s(cene)?\d+-/i, "");
  if (!slug || slug === sceneId) {
    // No `s<N>-` prefix matched, or nothing after it.
    slug = sceneId.replace(/^s(cene)?\d+$/i, "");
    if (!slug) return "";
  }
  let words = slug.split(/[-_]+/).filter(Boolean);
  if (!words.length) return "";
  // Rejoin split contractions: "who","s" → "who's"; "don","t" → "don't".
  const merged: string[] = [];
  for (const w of words) {
    if (/^(s|t|re|ve|ll|d|m)$/i.test(w) && merged.length) {
      merged[merged.length - 1] += "'" + w;
    } else {
      merged.push(w);
    }
  }
  words = merged;
  const title = words.join(" ");
  return title.charAt(0).toUpperCase() + title.slice(1);
}


/**
 * Split a scene's narration into editable lines. Sentence-ish: split on
 * sentence-ending punctuation while keeping it, drop empties. A one-sentence
 * narration yields a single line. Never returns an empty array — a blank
 * narration becomes one empty-ish line so the step still has an editable row.
 */
export function splitNarration(narration: string): string[] {
  const trimmed = narration.trim();
  if (!trimmed) return [""];
  const parts = trimmed
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts : [trimmed];
}

/** Distribute a scene's [start,end] window across its N lines, proportional to length. */
/** Length-weighted boundaries across [start,end] — the fallback when there
 *  aren't enough on-screen beats to anchor each line to a real moment. */
function lengthWeightedBoundaries(
  lines: string[],
  sceneStartMs: number,
  sceneEndMs: number
): number[] {
  const span = Math.max(0, sceneEndMs - sceneStartMs);
  const weights = lines.map((l) => Math.max(1, l.length));
  const totalW = weights.reduce((a, b) => a + b, 0);
  const bounds: number[] = [sceneStartMs];
  let cursor = sceneStartMs;
  for (let i = 0; i < lines.length - 1; i++) {
    cursor += (weights[i]! / totalW) * span;
    bounds.push(cursor);
  }
  bounds.push(sceneEndMs);
  return bounds;
}

/**
 * Time each narration line to a span of the recording for the Script-page
 * preview. One line → the whole scene span (exact). Multiple lines → snap the
 * interior boundaries to the scene's real on-screen **beats** (click/type
 * timestamps from timeline.json) so the preview scrubs to the actual action,
 * falling back to length-weighting when there aren't enough beats.
 *
 * `beatMs` are action start-times inside the scene, ascending. We need N-1
 * interior boundaries for N lines; if we have at least that many interior
 * beats, pick the ones that best match the length-weighted positions (so
 * boundaries stay monotonic and roughly proportional to text). Otherwise use
 * the length-weighted split outright.
 */
function lineTimings(
  lines: string[],
  sceneStartMs: number,
  sceneEndMs: number,
  beatMs: number[]
): SeedScriptLine[] {
  if (lines.length <= 1) {
    return lines.map((text) => ({
      text,
      start: msToTimecode(sceneStartMs),
      end: msToTimecode(sceneEndMs),
    }));
  }

  const weighted = lengthWeightedBoundaries(lines, sceneStartMs, sceneEndMs);
  // Interior beats strictly inside the scene (exclude ones at the very edges).
  const interior = beatMs
    .filter((t) => t > sceneStartMs + 1 && t < sceneEndMs - 1)
    .sort((a, b) => a - b);

  const needed = lines.length - 1;
  let bounds: number[];
  if (interior.length >= needed) {
    // For each length-weighted interior target, take the nearest UNUSED beat,
    // keeping the result strictly ascending.
    const chosen: number[] = [];
    const used = new Set<number>();
    let floor = sceneStartMs;
    for (let i = 1; i <= needed; i++) {
      const target = weighted[i]!;
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let j = 0; j < interior.length; j++) {
        if (used.has(j)) continue;
        if (interior[j]! <= floor) continue; // keep ascending
        const d = Math.abs(interior[j]! - target);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = j;
        }
      }
      if (bestIdx === -1) {
        // No ascending beat left — fall back to the weighted target.
        chosen.push(Math.max(floor + 1, target));
      } else {
        used.add(bestIdx);
        chosen.push(interior[bestIdx]!);
        floor = interior[bestIdx]!;
      }
    }
    bounds = [sceneStartMs, ...chosen, sceneEndMs];
  } else {
    bounds = weighted;
  }

  return lines.map((text, i) => ({
    text,
    start: msToTimecode(bounds[i]!),
    end: msToTimecode(bounds[i + 1]!),
  }));
}

/**
 * Ops that are real on-screen UI interactions worth listing as a step action.
 * Non-interactive ops (pause, still, focus, the waitFor* family) are internal
 * pacing/markers, not things the viewer "does" — we drop them from the actions
 * list so the Script page's action column reads cleanly.
 */
const UI_OPS: Record<string, string> = {
  goto: "Navigate",
  click: "Click",
  type: "Type into",
  press: "Press",
  scrollTo: "Scroll to",
  scrollBy: "Scroll",
  hover: "Hover",
  select: "Select",
  drag: "Drag",
  upload: "Upload to",
  back: "Go back",
};

/** Human-readable action label, or null for non-interactive ops to skip. */
function describeAction(op: string, target?: string): string | null {
  const verb = UI_OPS[op];
  if (!verb) return null;
  return target ? `${verb} ${target}` : verb;
}

export interface MapInputs {
  storyboardJson: unknown;
  timelineJson: unknown;
  orgSlug: string;
  video: { s3Key: string; s3Url: string; meta: SeedVideoMeta };
  cursorData?: unknown;
}

/** Build the SeedRequest from parsed aidemo outputs. */
export function buildSeedRequest(inputs: MapInputs): SeedRequest {
  const storyboard = AidemoStoryboardSchema.parse(inputs.storyboardJson);
  const timeline: AidemoTimeline = AidemoTimelineSchema.parse(inputs.timelineJson);

  const tlById = new Map(timeline.scenes.map((s) => [s.id, s]));

  const steps: SeedStep[] = storyboard.scenes.map((scene) => {
    const tl = tlById.get(scene.id);
    const startMs = tl?.startMs ?? 0;
    const endMs = tl?.endMs ?? startMs;
    const lines = splitNarration(scene.narration);
    const liveActions = (tl?.actions ?? []).filter(
      (a) => !a.skipped && a.op in UI_OPS
    );
    // On-screen beats (click/type/etc. start times) used to snap line
    // boundaries to the moment the action happens, for the preview.
    const beatMs = liveActions.map((a) => a.startMs);
    const actions = liveActions.map((a) => ({
      description: describeAction(a.op, a.target)!,
      timestamp: msToTimecode(a.startMs),
    }));
    return {
      sourceSceneId: scene.id,
      // The step name is a SHORT SECTION TITLE, not a spoken sentence. Prefer an
      // agent-authored `title`; else derive one from the scene id (which aidemo
      // kebab-cases from the section heading, e.g. "s3-what-kind-of-ad"); only
      // fall back to the first narration line if the id has no slug.
      description: scene.title?.trim() || deriveStepTitle(scene.id) || lines[0] || scene.id,
      startIndex: Math.round(startMs / 1000),
      endIndex: Math.round(endMs / 1000),
      scriptLines: lineTimings(lines, startMs, endMs, beatMs),
      actions,
    };
  });

  if (!steps.length) {
    throw new Error("Storyboard produced no scenes — nothing to seed.");
  }

  return {
    orgSlug: inputs.orgSlug,
    title: storyboard.title?.trim() || "Recorded demo",
    video: inputs.video,
    steps,
    ...(inputs.cursorData !== undefined ? { cursorData: inputs.cursorData } : {}),
  };
}

/** Read + parse the two aidemo JSON files from disk. */
export async function readAidemoOutputs(
  storyboardPath: string,
  timelinePath: string
): Promise<{ storyboardJson: unknown; timelineJson: unknown }> {
  const [sb, tl] = await Promise.all([
    readFile(storyboardPath, "utf8"),
    readFile(timelinePath, "utf8"),
  ]);
  return { storyboardJson: JSON.parse(sb), timelineJson: JSON.parse(tl) };
}
