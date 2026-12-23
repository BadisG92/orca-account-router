// The media index behind Le Hub « Media »: ~/.acr/media.json, rebuilt by `acr refresh-media`
// (detached by the hub when the index is older than a minute, and by every `acr tick`). The rules
// are in media.ts; this file does the reading.
//
// Transcripts (~/.claude/projects, ~15 GB) are never all read: the index remembers, per transcript,
// how far it was read. A transcript seen for the first time is read only when ripgrep finds a media
// call in it (else it is marked read up to its current size); a known one that grew is read from
// where the last refresh stopped. Publish calls whose result was not written yet are remembered
// until it is. Facts (picture size, video duration and poster, PDF first page) are computed once
// per id and kept. Files that no longer exist drop out of the items (not of what was seen: a file
// that comes back reappears).

import { execFile, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { projectsDir } from "./agent-state.ts";
import { loadApprovals } from "./approvals.ts";
import {
  hitsOfLine,
  type IndexedItem,
  isSecretPath,
  kindOf,
  lineMeta,
  linkId,
  MAX_FILE_BYTES,
  type MediaSource,
  mayHoldMedia,
  mediaId,
  mergeItems,
  mimeOf,
  type RawHit,
  type ServedFile,
  shortTitle,
  transcriptOwner,
  workspaceRepo,
} from "./media.ts";
import { loadOrchestrators } from "./orchestrator.ts";
import { openPath } from "./question-media.ts";
import { DATA, HOME, readSessions, writeAtomic } from "./store.ts";
import { firstUserText } from "./transcript.ts";
import { probeVideo, type VideoInfo } from "./video.ts";

export const MEDIA_FILE = join(DATA, "media.json");
const LOCK = join(DATA, "media.refreshing"); // pid of the running refresh
const POSTERS = join(DATA, "posters");
const CLI = join(import.meta.dirname, "cli.ts");
const run = promisify(execFile);

/** How far a transcript was read, the publish calls waiting for their result, what it showed. */
interface TranscriptState {
  offset: number;
  pending: Record<string, number>;
  hits: RawHit[];
  owner?: { project: string; sourceId: string };
}

interface Facts {
  width: number | null;
  height: number | null;
  duration: number | null;
  poster: string | null; // path of a JPEG
}

export interface MediaIndex {
  version: 1;
  at: number; // epoch ms of the refresh
  items: IndexedItem[];
  files: Record<string, ServedFile>; // id → what GET /v1/images|videos|files serves
  transcripts: Record<string, TranscriptState>;
  facts: Record<string, Facts>; // by media id
}

const RG_PATTERN = '"type":"tool_use","id":"[^"]+","name":"(SendUserFile|mcp__claude-artifacts__publish_(version|files))"';
const CHUNK = 16 << 20;

function loadIndex(): MediaIndex | undefined {
  try {
    const i = JSON.parse(readFileSync(MEDIA_FILE, "utf8")) as MediaIndex;
    return i.version === 1 ? i : undefined;
  } catch {
    return undefined;
  }
}

/** Every transcript (subagents' included) with its size. */
function listTranscripts(root: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const rel of readdirSync(root, { recursive: true }) as string[]) {
    if (!rel.endsWith(".jsonl")) continue;
    try {
      const st = statSync(join(root, rel));
      if (st.isFile()) out.set(join(root, rel), st.size);
    } catch {
      // removed meanwhile
    }
  }
  return out;
}

function rgBin(): string | undefined {
  return ["/opt/homebrew/bin/rg", "/usr/local/bin/rg"].find(existsSync);
}

/** Which of these transcripts hold a media call (ripgrep; all of them when it is missing). */
async function candidates(root: string, files: string[]): Promise<Set<string>> {
  const rg = rgBin();
  if (!rg || !files.length) return new Set(files);
  // Many new files (the first build): search the whole folder once rather than a huge argv.
  const args = files.length > 200 ? [root] : files;
  try {
    const { stdout } = await run(rg, ["-l", "--no-messages", "-g", "*.jsonl", "-e", RG_PATTERN, ...args], { maxBuffer: 64 << 20 });
    return new Set(stdout.split("\n").filter(Boolean));
  } catch (e) {
    // exit 1: no match
    if ((e as { code?: number }).code === 1) return new Set();
    return new Set(files);
  }
}

/** Read a transcript from its offset up to its last full line, chunk by chunk, keeping its media. */
function scan(file: string, st: TranscriptState, size: number, onFirstHit: (line: string) => void): void {
  const fd = openSync(file, "r");
  try {
    let pos = st.offset;
    let carry = "";
    const buf = Buffer.alloc(CHUNK);
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const text = carry + buf.toString("utf8", 0, n);
      const lines = text.split("\n");
      carry = lines.pop() ?? ""; // an unfinished line: read again next time
      for (const line of lines) {
        if (!mayHoldMedia(line, Object.keys(st.pending).length > 0)) continue;
        const hits = hitsOfLine(line, st.pending);
        if (hits.length && !st.owner) onFirstHit(line);
        st.hits.push(...hits);
      }
    }
    st.offset = pos - Buffer.byteLength(carry);
    // A publish call whose result never came (session killed) is forgotten a day later.
    const cutoff = Date.now() / 1000 - 86400;
    for (const [id, at] of Object.entries(st.pending)) if (at < cutoff) delete st.pending[id];
  } finally {
    closeSync(fd);
  }
}

/** The main repository of a folder (a worktree belongs to its repository), when git can still tell. */
async function repoOf(cwd: string, cache: Map<string, string | undefined>): Promise<string | undefined> {
  if (cache.has(cwd)) return cache.get(cwd);
  let repo: string | undefined;
  try {
    const { stdout } = await run("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 5000 });
    const common = stdout.trim();
    repo = common.endsWith("/.git") ? dirname(common) : undefined;
  } catch {
    // gone or not a repository
  }
  if (!repo) {
    const w = workspaceRepo(cwd, HOME);
    if (w && existsSync(w)) repo = w;
  }
  cache.set(cwd, repo);
  return repo;
}

/** The acr agent a transcript belongs to: launched within 10 min before it was created, first message = its prompt. */
function agentOf(file: string): { id: string; project: string } | undefined {
  let born: number;
  try {
    born = statSync(file).birthtimeMs / 1000;
  } catch {
    return undefined;
  }
  const sessions = readSessions();
  const moved = sessions.find((s) => s.claudeSession === basename(file, ".jsonl"));
  if (moved) return { id: moved.id, project: moved.project };
  const near = sessions.filter((s) => born >= s.ts - 10 && born <= s.ts + 600);
  if (!near.length) return undefined;
  const first = firstUserText(file);
  if (!first) return undefined;
  for (const s of near) {
    const p = join(DATA, "prompts", `${s.id}.md`);
    if (existsSync(p) && readFileSync(p, "utf8").trim() === first) return { id: s.id, project: s.project };
  }
  return undefined;
}

/** The first line of a transcript that names its folder (for one whose media were read by an older refresh). */
function headLine(file: string): string {
  try {
    const fd = openSync(file, "r");
    const buf = Buffer.alloc(256 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    return (
      buf
        .toString("utf8", 0, n)
        .split("\n")
        .find((l) => l.includes('"cwd":"')) ?? ""
    );
  } catch {
    return "";
  }
}

/** A subagent's transcript (<session>/subagents/x.jsonl) belongs to its parent session's. */
function parentTranscript(file: string): string {
  const d = dirname(file);
  return basename(d) === "subagents" ? `${dirname(d)}.jsonl` : file;
}

async function imageFacts(path: string): Promise<Facts> {
  try {
    const { stdout } = await run("sips", ["-g", "pixelWidth", "-g", "pixelHeight", path], { timeout: 15_000 });
    const w = /pixelWidth: (\d+)/.exec(stdout)?.[1];
    const h = /pixelHeight: (\d+)/.exec(stdout)?.[1];
    return { width: w ? Number(w) : null, height: h ? Number(h) : null, duration: null, poster: null };
  } catch {
    return { width: null, height: null, duration: null, poster: null };
  }
}

/** A JPEG of a PDF's first page (Quick Look, then sips), kept under ~/.acr/posters/. */
async function pdfPoster(path: string, id: string): Promise<string | null> {
  const out = join(POSTERS, `pdf-${id.slice(0, 16)}.jpg`);
  if (existsSync(out)) return out;
  const tmp = join(POSTERS, `ql-${process.pid}`);
  try {
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    await run("qlmanage", ["-t", "-s", "800", "-o", tmp, path], { timeout: 30_000 });
    const png = readdirSync(tmp).find((f) => f.endsWith(".png"));
    if (!png) return null;
    await run("sips", ["-s", "format", "jpeg", join(tmp, png), "--out", out], { timeout: 15_000 });
    return existsSync(out) ? out : null;
  } catch {
    return null;
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // our own temporary folder of Quick Look thumbnails
  }
}

async function factsOf(path: string, id: string, kind: "image" | "video" | "file", known?: VideoInfo): Promise<Facts> {
  if (kind === "image") return imageFacts(path);
  if (kind === "video") {
    try {
      const v = known?.poster && existsSync(known.poster) ? known : probeVideo(path, MAX_FILE_BYTES);
      return { width: v.width, height: v.height, duration: v.duration, poster: v.poster };
    } catch {
      return { width: null, height: null, duration: null, poster: null };
    }
  }
  const poster = mimeOf(path) === "application/pdf" ? await pdfPoster(path, id) : null;
  return { width: null, height: null, duration: null, poster };
}

/** One medium seen somewhere, before its file is looked at. */
interface Seen {
  path: string; // as sent: names the item
  file?: string; // where its bytes are when not at `path` (a question's frozen copy)
  at: number;
  project: string;
  source: MediaSource;
  video?: VideoInfo; // facts already read by `acr ask --video`
}

/** Refresh the index (runs as `acr refresh-media`). Returns what was done, for the log. */
export async function refreshMedia(): Promise<{ ms: number; read: number; items: number }> {
  const started = Date.now();
  const prev = loadIndex();
  const index: MediaIndex = prev ?? { version: 1, at: 0, items: [], files: {}, transcripts: {}, facts: {} };
  const root = projectsDir();
  const orchs = loadOrchestrators();
  const repos = new Map<string, string | undefined>();

  // 1. Transcripts: what grew since the last refresh, and new ones that hold a media call.
  const sizes = existsSync(root) ? listTranscripts(root) : new Map<string, number>();
  const fresh = [...sizes.keys()].filter((f) => !index.transcripts[f]);
  const hold = await candidates(root, fresh);
  let read = 0;
  const firstLines = new Map<string, string>();
  for (const [file, size] of sizes) {
    let st = index.transcripts[file];
    if (!st) {
      st = { offset: hold.has(file) ? 0 : size, pending: {}, hits: [] };
      index.transcripts[file] = st;
    }
    if (size < st.offset) Object.assign(st, { offset: 0, pending: {}, hits: [], owner: undefined }); // rewritten
    if (size === st.offset) continue;
    read += size - st.offset;
    try {
      scan(file, st, size, (line) => firstLines.set(file, line));
    } catch {
      // unreadable now: next refresh
    }
  }
  // Forget transcripts that are gone and showed nothing; keep what the others showed.
  for (const f of Object.keys(index.transcripts)) if (!sizes.has(f) && !index.transcripts[f].hits.length) delete index.transcripts[f];

  // 2. Whose each transcript with media is (once).
  for (const [file, st] of Object.entries(index.transcripts)) {
    if (st.owner || !st.hits.length) continue;
    const meta = lineMeta(firstLines.get(file) ?? headLine(file));
    const sessionId = meta.sessionId ?? basename(file, ".jsonl");
    const cwd = meta.cwd ?? HOME;
    const agent = agentOf(parentTranscript(file));
    st.owner = transcriptOwner({ sessionId, cwd, agent, repo: agent ? undefined : await repoOf(cwd, repos) }, orchs, HOME);
  }

  // 3. Everything seen: questions' pictures and videos, files and links from transcripts.
  const seen: Seen[] = [];
  const links: IndexedItem[] = [];
  for (const a of loadApprovals()) {
    const source: MediaSource = { type: "question", id: a.id, title: shortTitle(a.question) };
    for (const p of a.images ?? []) seen.push({ path: p, file: openPath(a, p), at: a.at, project: a.project, source });
    for (const v of a.videos ?? []) seen.push({ path: v.path, file: openPath(a, v.path), at: a.at, project: a.project, source, video: v });
  }
  for (const st of Object.values(index.transcripts)) {
    if (!st.owner) continue;
    for (const h of st.hits) {
      if (h.type === "file") {
        const source: MediaSource = { type: "message", id: st.owner.sourceId, title: shortTitle(h.caption) };
        seen.push({ path: h.path, at: h.at, project: st.owner.project, source });
      } else {
        const title = shortTitle(h.title);
        links.push({
          id: linkId(h.url),
          kind: "link",
          name: title || h.url,
          at: h.at,
          project: st.owner.project,
          source: { type: "message", id: st.owner.sourceId, title },
          width: null,
          height: null,
          size: null,
          duration: null,
          poster: null,
          mime: null,
          url: h.url,
        });
      }
    }
  }

  // 4. Files that exist now (never a secret, at most 100 MB), with their facts.
  const files: Record<string, ServedFile> = {};
  const items: IndexedItem[] = [...links];
  for (const s of seen) {
    let real: string;
    let size: number;
    try {
      real = realpathSync(s.file ?? s.path);
      const st = statSync(real);
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue; // gone
    }
    if (isSecretPath(s.path, HOME) || isSecretPath(real, HOME) || size > MAX_FILE_BYTES) continue;
    const kind = kindOf(s.path);
    const id = mediaId(s.path, size);
    index.facts[id] ??= await factsOf(real, id, kind, s.video);
    const f = index.facts[id];
    let poster: { id: string } | null = null;
    if (f.poster && existsSync(f.poster)) {
      const pid = mediaId(f.poster, statSync(f.poster).size);
      files[pid] = { path: f.poster, size: statSync(f.poster).size, mime: "image/jpeg", kind: "image" };
      poster = { id: pid };
    }
    files[id] = { path: real, size, mime: mimeOf(s.path), kind };
    items.push({
      id,
      kind,
      name: basename(s.path),
      at: s.at,
      project: s.project,
      source: s.source,
      width: f.width,
      height: f.height,
      size,
      duration: f.duration,
      poster,
      mime: kind === "file" || kind === "image" || kind === "video" ? mimeOf(s.path) : null,
      url: null,
    });
  }
  // Facts of ids no longer in use go (a file replaced by another of a different size has a new id).
  for (const id of Object.keys(index.facts)) if (!files[id]) delete index.facts[id];

  index.items = mergeItems(items);
  index.files = files;
  index.at = Date.now();
  writeAtomic(MEDIA_FILE, JSON.stringify(index));
  return { ms: Date.now() - started, read, items: index.items.length };
}

/** `acr refresh-media`: one refresh at a time (a pid in ~/.acr/media.refreshing). */
export async function refreshMediaOnce(): Promise<void> {
  if (refreshRunning()) return;
  writeFileSync(LOCK, String(process.pid), { mode: 0o600 });
  try {
    const r = await refreshMedia();
    console.log(`media: ${r.items} items, ${Math.round(r.read / 1048576)} MB of transcripts read, ${r.ms} ms`);
  } finally {
    try {
      if (readFileSync(LOCK, "utf8") === String(process.pid)) rmSync(LOCK);
    } catch {
      // already gone
    }
  }
}

/** Is a refresh running (its pid alive)? */
function refreshRunning(): boolean {
  try {
    const pid = Number(readFileSync(LOCK, "utf8"));
    if (!pid || pid === process.pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let spawnedAt = 0;

/** Start a detached `acr refresh-media` unless one is running (or was just started by this process). */
export function refreshMediaBehind(): void {
  if (Date.now() - spawnedAt < 15_000 || refreshRunning()) return;
  spawnedAt = Date.now();
  spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "refresh-media"], { detached: true, stdio: "ignore" }).unref();
}

// --- the hub's side: read the index without blocking -------------------------------------------

let cached: { mtimeMs: number; index: MediaIndex } | undefined;
const STALE_MS = 60_000;

/** The index as the hub reads it (async, parsed once per change); a refresh starts behind when it is old. */
export async function mediaIndex(): Promise<MediaIndex | undefined> {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(MEDIA_FILE)).mtimeMs;
  } catch {
    refreshMediaBehind();
    return undefined;
  }
  if (!cached || cached.mtimeMs !== mtimeMs) {
    try {
      cached = { mtimeMs, index: JSON.parse(await readFile(MEDIA_FILE, "utf8")) as MediaIndex };
    } catch {
      return cached?.index;
    }
  }
  if (Date.now() - cached.index.at > STALE_MS) refreshMediaBehind();
  return cached.index;
}
