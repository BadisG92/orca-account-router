// Short videos joined to a question (`acr ask --video`): what the phone needs to show them before
// playing (duration, size, dimensions, a poster frame), read once on the Mac with ffprobe/ffmpeg.
// Nothing leaves the Mac except through Le Hub (GET /v1/videos/{id}, byte ranges for AVPlayer).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { DATA } from "./store.ts";

export const MAX_VIDEOS = 2;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const VIDEO_RE = /^\/.+\.(mp4|m4v|mov)$/i;
const POSTERS = join(DATA, "posters");

export interface VideoInfo {
  path: string; // absolute, on the Mac
  size: number; // bytes
  duration: number | null; // seconds
  width: number | null;
  height: number | null;
  poster: string | null; // a JPEG frame of the video (absolute path), when ffmpeg could make one
}

/** MIME type the phone gets for a video path. */
export function videoType(path: string): string {
  return extname(path).toLowerCase() === ".mov" ? "video/quicktime" : "video/mp4";
}

/** Duration and dimensions from `ffprobe -show_streams -show_format -of json` (rotation applied). */
export function parseProbe(json: string): Pick<VideoInfo, "duration" | "width" | "height"> {
  const p = JSON.parse(json) as {
    streams?: {
      codec_type?: string;
      width?: number;
      height?: number;
      duration?: string;
      side_data_list?: { rotation?: number }[];
      tags?: { rotate?: string };
    }[];
    format?: { duration?: string };
  };
  const v = p.streams?.find((s) => s.codec_type === "video");
  const num = (x: unknown) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : null);
  const rotation = Math.abs(Number(v?.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? v?.tags?.rotate ?? 0)) % 180;
  const [w, h] = [num(v?.width), num(v?.height)];
  const duration = num(p.format?.duration) ?? num(v?.duration);
  return {
    duration: duration === null ? null : Math.round(duration * 10) / 10,
    width: rotation === 90 ? h : w,
    height: rotation === 90 ? w : h,
  };
}

/** Size of a video that may be joined to a question. Throws when it is missing, too big or not a video. */
export function checkVideo(path: string, maxBytes = MAX_VIDEO_BYTES): number {
  if (!VIDEO_RE.test(path)) throw new Error(`not an absolute MP4/MOV path: ${path}`);
  if (!existsSync(path)) throw new Error(`no such video: ${path}`);
  const size = statSync(path).size;
  if (size > maxBytes) throw new Error(`${path} is ${Math.round(size / 1048576)} MB: at most ${maxBytes / 1048576} MB per video`);
  return size;
}

/** Read a video's facts and make its poster (~0.3 s). Throws when the file is missing or too big. */
export function probeVideo(path: string, maxBytes = MAX_VIDEO_BYTES): VideoInfo {
  const size = checkVideo(path, maxBytes);
  let facts: Pick<VideoInfo, "duration" | "width" | "height"> = { duration: null, width: null, height: null };
  try {
    facts = parseProbe(
      execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", path], { encoding: "utf8", timeout: 20_000 }),
    );
  } catch {
    // no ffprobe or an odd file: shown without them
  }
  let poster: string | null = null;
  try {
    mkdirSync(POSTERS, { recursive: true, mode: 0o700 });
    const out = join(POSTERS, `${createHash("sha256").update(`${path}:${size}`).digest("hex").slice(0, 16)}.jpg`);
    const at = facts.duration ? Math.min(1, facts.duration / 2) : 0;
    execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(at), "-i", path, "-frames:v", "1", "-vf", "scale='min(640,iw)':-2", out], {
      stdio: "ignore",
      timeout: 20_000,
    });
    if (existsSync(out)) poster = out;
  } catch {
    // no ffmpeg: no poster
  }
  return { path, size, ...facts, poster };
}
