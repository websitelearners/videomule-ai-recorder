/**
 * Probe the recorded video for the metadata VideoMule needs on the project +
 * asset rows. Uses ffprobe (aidemo already requires ffmpeg/ffprobe on PATH, so
 * the bridge inherits that prerequisite).
 */

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import type { SeedVideoMeta } from "./types.js";

interface FfprobeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
}
interface FfprobeOut {
  streams?: FfprobeStream[];
  format?: { duration?: string };
}

function ffprobe(file: string): Promise<FfprobeOut> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ffprobe",
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        file,
      ],
      { stdio: ["ignore", "pipe", "inherit"] }
    );
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code !== 0) return reject(new Error(`ffprobe exited ${code}`));
      try {
        resolve(JSON.parse(out) as FfprobeOut);
      } catch (e) {
        reject(e as Error);
      }
    });
  });
}

function parseFps(avg?: string): number | undefined {
  if (!avg) return undefined;
  const [n, d] = avg.split("/").map(Number);
  if (!n || !d) return undefined;
  return Math.round((n / d) * 1000) / 1000;
}

export async function probeVideo(file: string): Promise<SeedVideoMeta> {
  const [info, st] = await Promise.all([ffprobe(file), stat(file)]);
  const v = info.streams?.find((s) => s.codec_type === "video");
  const hasAudio = !!info.streams?.some((s) => s.codec_type === "audio");
  const duration = Number(info.format?.duration ?? 0);
  return {
    durationSeconds: Math.round(duration * 1000) / 1000,
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    fps: parseFps(v?.avg_frame_rate),
    fileSizeBytes: st.size,
    mimeType: "video/webm",
    hasVideo: !!v,
    hasAudio,
  };
}
