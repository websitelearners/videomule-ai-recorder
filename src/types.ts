import { z } from "zod";

/**
 * Minimal views of aidemo's output files. We only read the fields the bridge
 * needs — aidemo's real schema (src/types.ts) is a superset. We parse
 * leniently (passthrough) so an aidemo version bump that adds fields doesn't
 * break the bridge.
 */

/** A subset of aidemo's storyboard — scene id + optional title + narration. */
export const AidemoStoryboardSchema = z
  .object({
    title: z.string().optional(),
    scenes: z
      .array(
        z
          .object({
            id: z.string(),
            /** Optional short section title (agent-authored); else derived from id. */
            title: z.string().optional(),
            narration: z.string().default(""),
          })
          .passthrough()
      )
      .default([]),
  })
  .passthrough();
export type AidemoStoryboard = z.infer<typeof AidemoStoryboardSchema>;

/** A subset of aidemo's timeline — scene windows + the per-action log. */
export const AidemoTimelineActionSchema = z
  .object({
    index: z.number(),
    op: z.string(),
    target: z.string().optional(),
    startMs: z.number(),
    endMs: z.number(),
    ok: z.boolean().optional(),
    skipped: z.boolean().optional(),
  })
  .passthrough();

export const AidemoTimelineSceneSchema = z
  .object({
    id: z.string(),
    startMs: z.number(),
    endMs: z.number(),
    actions: z.array(AidemoTimelineActionSchema).default([]),
  })
  .passthrough();

export const AidemoTimelineSchema = z
  .object({
    totalMs: z.number(),
    leadInMs: z.number().default(0),
    scenes: z.array(AidemoTimelineSceneSchema).default([]),
  })
  .passthrough();
export type AidemoTimeline = z.infer<typeof AidemoTimelineSchema>;

/* ---------------------------------------------------------------------------
 * The SEED-ENDPOINT CONTRACT.
 *
 * This is the payload the bridge POSTs to the VideoMule dashboard seed endpoint.
 * It carries everything needed to create a project and seed its Script page.
 * Text-first: no audio/word-timing is sent — the script page shows these lines,
 * the user edits, then VideoMule voices + times + renders.
 * ------------------------------------------------------------------------- */

/** One script line under a step — maps to a VideoMule `scripts` row. */
export const SeedScriptLineSchema = z.object({
  /** The narration sentence shown and edited on the Script page. */
  text: z.string(),
  /** Provisional source-video timecodes in `m:ss.s` format (e.g. "0:05.2"),
   *  matching the dashboard's `scripts.videoStartTime`/`videoEndTime` text
   *  columns — inserted verbatim. These are VIDEO-clock preview values (scrub
   *  the recording to the line being edited), NOT final audio timing;
   *  authoritative word-level timing is recomputed by VideoMule from the
   *  ElevenLabs voiceover after the user edits. */
  start: z.string(),
  end: z.string(),
});
export type SeedScriptLine = z.infer<typeof SeedScriptLineSchema>;

/** One beat — maps to a VideoMule `steps` row (+ its script lines + actions). */
export const SeedStepSchema = z.object({
  /** Stable id from aidemo (the scene id) — for traceability/logging. */
  sourceSceneId: z.string(),
  /** Step description shown in the outline sidebar. */
  description: z.string(),
  /** 0-based index range into the recording (seconds) for this step. */
  startIndex: z.number(),
  endIndex: z.number(),
  /** The narration split into one or more editable lines. */
  scriptLines: z.array(SeedScriptLineSchema).min(1),
  /** UI actions observed during this step (from aidemo's timeline). */
  actions: z
    .array(
      z.object({
        description: z.string(),
        /** Timecode string, e.g. "0:05.2". */
        timestamp: z.string(),
      })
    )
    .default([]),
});
export type SeedStep = z.infer<typeof SeedStepSchema>;

/** Video metadata the dashboard needs for the project + asset rows. */
export const SeedVideoMetaSchema = z.object({
  durationSeconds: z.number(),
  width: z.number(),
  height: z.number(),
  fps: z.number().optional(),
  fileSizeBytes: z.number(),
  mimeType: z.string().default("video/webm"),
  hasVideo: z.boolean().default(true),
  hasAudio: z.boolean().default(false),
});
export type SeedVideoMeta = z.infer<typeof SeedVideoMetaSchema>;

export const SeedRequestSchema = z.object({
  /** Org to create the project under. */
  orgSlug: z.string(),
  /** Project title (from the storyboard). */
  title: z.string(),
  /** S3 location of the uploaded recording. */
  video: z.object({
    s3Key: z.string(),
    s3Url: z.string(),
    meta: SeedVideoMetaSchema,
  }),
  /** The outline: one part wrapping the ordered steps (scenes). */
  steps: z.array(SeedStepSchema).min(1),
  /** Optional cursor metadata (aidemo cursorData) for click-callouts/auto-zoom. */
  cursorData: z.unknown().optional(),
});
export type SeedRequest = z.infer<typeof SeedRequestSchema>;

/** What the seed endpoint returns. */
export const SeedResponseSchema = z.object({
  projectId: z.string(),
  scriptVersionId: z.string(),
  /** Full URL to the editable Script page. */
  scriptUrl: z.string(),
});
export type SeedResponse = z.infer<typeof SeedResponseSchema>;
