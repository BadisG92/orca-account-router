// What each project has shown Badis (Le Hub « Media », contract ~/Projects/le-hub/docs/api.md):
// the pictures and videos of `acr ask` questions, the files agents sent with SendUserFile and the
// artifacts they published. Pure rules only (tested in test/media.test.ts): reading transcript
// lines, building and merging items, the secret filter, paging and the project list. The effects
// (scanning ~/.claude/projects, stat, sips/ffmpeg/qlmanage) are in media-refresh.ts; the routes in
// hub-server.ts. Nothing here touches the disk.

import { createHash } from "node:crypto";
import { basename, extname, join } from "node:path";
import { projectOf } from "./approvals.ts";
import { HubError } from "./hub.ts";

export type MediaKind = "image" | "video" | "file" | "link";
export const KINDS: MediaKind[] = ["image", "video", "file", "link"];

export interface MediaSource {
  type: "question" | "message";
  id: string; // q-…, an acr agent id, orch:<name>, or a Claude session id
  title: string; // the question, the SendUserFile caption or the artifact title (≤ 200 chars)
}

/** An item as the phone gets it (no path on the Mac). */
export interface MediaItem {
  id: string;
  kind: MediaKind;
  name: string;
  at: number; // epoch seconds
  source: MediaSource;
  width: number | null;
  height: number | null;
  size: number | null;
  duration: number | null;
  poster: { id: string } | null;
  mime: string | null;
  url: string | null;
}

/** An item as the index keeps it: the phone's item plus its project. */
export interface IndexedItem extends MediaItem {
  project: string;
}

/** A file the hub may serve by id (media, and the posters of videos and PDFs). */
export interface ServedFile {
  path: string;
  size: number; // when the file's size changed, its id no longer names it: 404
  mime: string;
  kind: "image" | "video" | "file";
}

/** What one transcript line showed Badis, before the file is looked at. */
export type RawHit = { type: "file"; path: string; at: number; caption: string } | { type: "link"; url: string; title: string; at: number };

/** Biggest file served (and indexed): the contract's limit for GET /v1/files. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_TITLE = 200;
export const DEFAULT_LIMIT = 60;
export const MAX_LIMIT = 200;

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "heic"]);
const VIDEO_EXT = new Set(["mp4", "mov", "m4v"]);
const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  pdf: "application/pdf",
  html: "text/html",
  htm: "text/html",
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  json: "application/json",
  csv: "text/csv",
  svg: "image/svg+xml", // shown as a document: the phone's image view does not draw SVG
  xml: "application/xml",
  zip: "application/zip",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
};

const ext = (path: string) => extname(path).slice(1).toLowerCase();

/** image, video or file, from the extension (an SVG is a file). */
export function kindOf(path: string): "image" | "video" | "file" {
  const e = ext(path);
  if (IMAGE_EXT.has(e)) return "image";
  if (VIDEO_EXT.has(e)) return "video";
  return "file";
}

/** The content-type a file is served with. */
export function mimeOf(path: string): string {
  return MIME[ext(path)] ?? "application/octet-stream";
}

const hash32 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);

/** A file's id: stable across restarts, changes when the file is replaced by one of another size. */
export function mediaId(path: string, size: number): string {
  return hash32(`media:${path}:${size}`);
}

/** An artifact's id: one item per url, however many times it was published. */
export function linkId(url: string): string {
  return hash32(`link:${url}`);
}

/**
 * Files never indexed, even when an agent sent them: environment files, private keys and
 * certificates, SSH keys and anything under ~/.ssh, keychains. Checked on the path as sent and on
 * the real path behind it (a link into ~/.ssh counts).
 */
export function isSecretPath(path: string, home: string): boolean {
  const name = basename(path).toLowerCase();
  if (name.startsWith(".env")) return true;
  if (/\.(pem|key|p8|p12|pfx)$/.test(name)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(name)) return true;
  if (path.startsWith(join(home, ".ssh") + "/") || path.includes("/.ssh/")) return true;
  if (path.includes("/Library/Keychains/") || name.endsWith(".keychain") || name.endsWith(".keychain-db")) return true;
  return false;
}

/** One line, at most MAX_TITLE characters (cut with « … »). */
export function shortTitle(s: string | undefined): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length <= MAX_TITLE ? t : `${t.slice(0, MAX_TITLE - 1).trimEnd()}…`;
}

/**
 * The repository an Orca worktree belongs to, from its folder alone (used when git can no longer
 * tell, the worktree being gone): ~/orca/workspaces/<repo>/<name>/… → ~/Projects/<repo>. Whether
 * that folder exists is for the caller to check.
 */
export function workspaceRepo(cwd: string, home: string): string | undefined {
  const root = join(home, "orca", "workspaces");
  if (!cwd.startsWith(`${root}/`)) return undefined;
  const repo = cwd.slice(root.length + 1).split("/")[0];
  return repo ? join(home, "Projects", repo) : undefined;
}

/** The session id and working folder a transcript line names. */
export function lineMeta(line: string): { sessionId?: string; cwd?: string } {
  try {
    const e = JSON.parse(line) as { sessionId?: unknown; cwd?: unknown };
    return {
      sessionId: typeof e.sessionId === "string" ? e.sessionId : undefined,
      cwd: typeof e.cwd === "string" ? e.cwd : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Whose a transcript is, as the phone names it: an orchestrator's session (its fixed session id)
 * is « orch:<name> » in that orchestrator's project; an acr agent's is its id in the project it was
 * launched for; any other session keeps its id, filed like a question asked from its folder (the
 * main repository of a worktree, Jarvis's home folder → « jarvis »).
 */
export function transcriptOwner(
  k: { sessionId: string; cwd: string; agent?: { id: string; project: string }; repo?: string },
  orchestrators: { name: string; project: string; sessionId?: string }[],
  home: string,
): { project: string; sourceId: string } {
  const o = orchestrators.find((x) => x.sessionId && x.sessionId === k.sessionId);
  if (o) return { project: o.name, sourceId: `orch:${o.name}` };
  if (k.agent) return { project: projectOf(k.agent.project, orchestrators, home), sourceId: k.agent.id };
  return { project: projectOf(k.repo ?? k.cwd, orchestrators, home), sourceId: k.sessionId };
}

// Tool names whose calls put something in front of Badis.
const SEND = "SendUserFile";
const PUBLISH = new Set(["mcp__claude-artifacts__publish_version", "mcp__claude-artifacts__publish_files"]);

/** Cheap test before parsing a line: could it hold a media call or the result of a pending publish? */
export function mayHoldMedia(line: string, publishPending: boolean): boolean {
  return (
    line.includes('"name":"SendUserFile"') ||
    line.includes('"name":"mcp__claude-artifacts__publish_') ||
    (publishPending && line.includes('"tool_use_id"'))
  );
}

interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: { files?: unknown; caption?: unknown };
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

/**
 * The media a transcript line shows. `pending` holds the publish calls whose result has not been
 * read yet (tool_use id → epoch seconds of the call); it is updated in place, because the result
 * comes in a later line, sometimes read by a later refresh. Only "assistant" lines carry calls
 * (tool definitions in system lines also name SendUserFile) and only "user" lines carry results.
 */
export function hitsOfLine(line: string, pending: Record<string, number>): RawHit[] {
  let e: { type?: string; timestamp?: string; message?: { content?: unknown } };
  try {
    e = JSON.parse(line);
  } catch {
    return [];
  }
  const blocks = Array.isArray(e.message?.content) ? (e.message.content as Block[]) : [];
  const at = Math.floor(Date.parse(e.timestamp ?? "") / 1000);
  if (!Number.isFinite(at)) return [];
  const hits: RawHit[] = [];
  for (const b of blocks) {
    if (e.type === "assistant" && b.type === "tool_use" && b.name === SEND) {
      const files = Array.isArray(b.input?.files) ? b.input.files : [];
      const caption = typeof b.input?.caption === "string" ? b.input.caption : "";
      for (const f of files) if (typeof f === "string" && f.startsWith("/")) hits.push({ type: "file", path: f, at, caption });
    }
    if (e.type === "assistant" && b.type === "tool_use" && b.name && PUBLISH.has(b.name) && b.id) pending[b.id] = at;
    if (e.type === "user" && b.type === "tool_result" && b.tool_use_id && b.tool_use_id in pending) {
      delete pending[b.tool_use_id];
      const link = publishedLink(b.content);
      if (link && !b.is_error) hits.push({ type: "link", ...link, at });
    }
  }
  return hits;
}

/** The url and title in a publish tool's result ([{type:"text", text:"<json>"}] or the JSON text). */
export function publishedLink(content: unknown): { url: string; title: string } | undefined {
  const texts =
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text as string)
        : [];
  for (const t of texts) {
    try {
      const j = JSON.parse(t) as { url?: unknown; title?: unknown };
      if (typeof j.url === "string" && /^https:\/\/claude\.ai\//.test(j.url))
        return { url: j.url, title: typeof j.title === "string" ? j.title : "" };
    } catch {
      // not JSON: an error message
    }
  }
  return undefined;
}

/**
 * One item per id: the newest `at` wins, with its source (and for an artifact its title); facts
 * missing from the newest are taken from the others. Sorted newest first (then by id, so pages
 * are stable).
 */
export function mergeItems(items: IndexedItem[]): IndexedItem[] {
  const byId = new Map<string, IndexedItem>();
  for (const it of items) {
    const prev = byId.get(it.id);
    if (!prev) {
      byId.set(it.id, it);
      continue;
    }
    const [newer, older] = it.at > prev.at ? [it, prev] : [prev, it];
    // An artifact republished without a title keeps the last one it had.
    const titled = newer.kind === "link" && !newer.source.title && older.source.title ? older : newer;
    byId.set(it.id, {
      ...newer,
      name: titled.name,
      source: { ...newer.source, title: titled.source.title },
      width: newer.width ?? older.width,
      height: newer.height ?? older.height,
      size: newer.size ?? older.size,
      duration: newer.duration ?? older.duration,
      poster: newer.poster ?? older.poster,
    });
  }
  return [...byId.values()].sort(byNewest);
}

export function byNewest(a: { at: number; id: string }, b: { at: number; id: string }): number {
  return b.at - a.at || a.id.localeCompare(b.id);
}

export interface MediaQuery {
  project: string;
  kind?: MediaKind;
  before?: number;
  limit: number;
}

/** GET /v1/media's query string, checked (400 when wrong). */
export function parseMediaQuery(params: URLSearchParams): MediaQuery {
  const project = params.get("project") ?? "";
  if (!project || project.length > 200) throw new HubError(400, "projet manquant");
  const kind = params.get("kind") || undefined;
  if (kind && !KINDS.includes(kind as MediaKind)) throw new HubError(400, "type de média inconnu (image, video, file, link)");
  const b = params.get("before");
  const before = b ? Number(b) : undefined;
  if (before !== undefined && !Number.isFinite(before)) throw new HubError(400, "before invalide");
  const l = params.get("limit");
  const limit = l ? Number(l) : DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new HubError(400, `limit entre 1 et ${MAX_LIMIT}`);
  return { project, kind: kind as MediaKind | undefined, before, limit };
}

/**
 * A page of a project's items, newest first, older than `before`. `next` is the `before` of the
 * next page. Items sharing one `at` are never split across two pages (the next page asks for
 * strictly older ones): the page stops before such a group, or, when the whole page is one group,
 * takes all of it.
 */
export function mediaPage(items: IndexedItem[], q: MediaQuery): { items: MediaItem[]; next: number | null } {
  const all = items
    .filter((i) => i.project === q.project && (!q.kind || i.kind === q.kind) && (q.before === undefined || i.at < q.before))
    .sort(byNewest);
  let page = all.slice(0, q.limit);
  if (all.length > q.limit) {
    const cut = all[q.limit].at;
    const kept = page.filter((i) => i.at !== cut);
    page = kept.length ? kept : all.filter((i) => i.at === cut);
  }
  const next = page.length < all.length ? page[page.length - 1].at : null;
  return { items: page.map(({ project: _, ...i }) => i), next };
}

export interface ProjectSummary {
  project: string;
  images: number;
  videos: number;
  files: number;
  links: number;
  latestAt: number;
  cover: { id: string } | null;
}

/** GET /v1/media/projects: projects with at least one medium, newest first; cover = newest picture or video poster. */
export function mediaProjects(items: IndexedItem[]): ProjectSummary[] {
  const by = new Map<string, ProjectSummary>();
  for (const it of [...items].sort(byNewest)) {
    const p = by.get(it.project) ?? { project: it.project, images: 0, videos: 0, files: 0, links: 0, latestAt: it.at, cover: null };
    if (it.kind === "image") p.images++;
    else if (it.kind === "video") p.videos++;
    else if (it.kind === "file") p.files++;
    else p.links++;
    p.latestAt = Math.max(p.latestAt, it.at);
    if (!p.cover && it.kind === "image") p.cover = { id: it.id };
    if (!p.cover && it.kind === "video" && it.poster) p.cover = { id: it.poster.id };
    by.set(it.project, p);
  }
  return [...by.values()].sort((a, b) => b.latestAt - a.latestAt || a.project.localeCompare(b.project));
}

/** content-disposition for a served file: the name in ASCII, and in full (RFC 5987) when it is not. */
export function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return ascii === name ? `inline; filename="${ascii}"` : `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
