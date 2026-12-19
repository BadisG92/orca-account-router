// Le Hub HTTP server (node:http only). Every effect comes from `HubDeps`: hub-cli.ts passes the
// real ones (Orca, files, keychain), tests pass fakes. Contract: ~/Projects/le-hub/docs/api.md.
// Never logged: headers, the bearer token, request bodies.

import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import {
  type ActivityKind,
  type ActivityToken,
  AGENT_RE,
  API_VERSION,
  APPROVAL_RE,
  changeKey,
  checkChoice,
  type Device,
  HubError,
  type HubSnapshot,
  imageExtension,
  type JournalEntry,
  MAX_BODY,
  MAX_LOG,
  MAX_UPLOAD,
  missionWithImages,
  NAME_RE,
  type PairState,
  type Peer,
  pairingDecision,
  parseActivityBody,
  parseAnswerBody,
  parseChooseBody,
  parseDeviceBody,
  parseMissionBody,
  parseRange,
  tokenMatches,
  typedText,
  UUID_RE,
  urgentKey,
} from "./hub.ts";
import type { HudResult } from "./hud.ts";
import { disposition, type IndexedItem, MAX_FILE_BYTES, mediaPage, mediaProjects, parseMediaQuery, type ServedFile } from "./media.ts";
import type { Pending, TextMessage } from "./transcript.ts";
import type { Provider } from "./types.ts";
import { type VideoInfo, videoType } from "./video.ts";

export interface AgentDetail {
  id: string;
  title: string;
  project: string;
  account: string;
  model: string;
  provider?: Provider;
  state: string;
  messages: TextMessage[];
  pending: Pending | null;
}

export interface Journal {
  actions: HudResult[];
  entries: JournalEntry[];
  proposals: { date: string; markdown: string }[];
}

export interface HubDeps {
  token: string;
  selfUser: () => number | undefined; // Tailscale user id of the Mac
  whois: (ip: string) => Promise<Peer | undefined>;
  loadPairing: () => PairState;
  savePairing: (s: PairState) => void;
  snapshot: () => Promise<HubSnapshot>;
  agent: (id: string) => Promise<AgentDetail | undefined>;
  journal: () => Promise<Journal>;
  // Actions: return a French note, throw HubError (404, 409…) to refuse.
  answer: (approvalId: string, text: string) => string;
  markRead: (infoId: string) => string; // an information (acr tell) opened on the phone; 404/409 by checkReadable

  mission: (target: string, text: string) => string;
  choose: (id: string, pending: Pending, choice: number) => string; // press a key in a session's open dialog
  orchestrator: (name: string, action: "stop" | "restart") => string;
  addDevice: (d: Device) => void;
  // Live Activity: keep the newest push-to-start or update token; returns the French note.
  addActivityToken: (kind: ActivityKind, t: ActivityToken) => string;
  // Uploaded images: kept as files on the Mac, the agent gets their paths.
  saveUpload: (id: string, ext: "jpg" | "png", data: Buffer) => void;
  /** Store a log the app sends (JSON); returns where it is on the Mac. */
  saveLog: (id: string, data: Buffer) => string;
  uploadPath: (id: string) => string | undefined;
  /** Save a long text from Badis whole (0600); returns its path. */
  saveText: (text: string) => string;
  readFile: (path: string) => Buffer | undefined; // a picture an agent sent to Badis
  // A video joined to a question: its size (undefined when gone) and a stream of bytes start..end (inclusive).
  fileSize: (path: string) => number | undefined;
  fileStream: (path: string, start: number, end: number) => NodeJS.ReadableStream;
  /** The media index (media.ts): undefined while the first one is being built. */
  media: () => Promise<{ items: IndexedItem[]; files: Record<string, ServedFile> } | undefined>;
  hudLog: () => HudResult[];
  logHud: (r: HudResult) => void;
  log: (line: string) => void;
  now: () => number;
  pollMs?: number; // how often SSE checks for a new snapshot (default 5 s)
  calmMs?: number; // least time between two frames that only move activity lines (default 20 s)
  pingMs?: number; // SSE keep-alive comment (default 15 s)
}

const MAX_SSE_CLIENTS = 8;

function send(res: ServerResponse, status: number, body: unknown, etag?: boolean): void {
  const json = JSON.stringify(body);
  // A large answer that rarely changes (the journal, ~240 KB): the phone sends back the ETag it has and
  // gets 304 without a body while nothing changed.
  const tag = etag ? `"${createHash("sha256").update(json).digest("base64url").slice(0, 27)}"` : undefined;
  if (tag && ifNoneMatch(res.req?.headers["if-none-match"], tag)) {
    res.writeHead(304, { etag: tag, "cache-control": "no-cache" });
    res.end();
    return;
  }
  // A snapshot or a conversation is 15-45 KB of JSON: gzipped about a sixth, for the phone's battery and data.
  const gzip = json.length >= 1024 && /\bgzip\b/.test(String(res.req?.headers["accept-encoding"] ?? ""));
  const data = gzip ? gzipSync(json) : json;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "cache-control": tag ? "no-cache" : "no-store",
    ...(tag ? { etag: tag } : {}),
    ...(gzip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}),
  });
  res.end(data);
}

/** Does an If-None-Match header name this ETag (a list, `*`, or a weak W/ form all count)? */
export function ifNoneMatch(header: string | string[] | undefined, tag: string): boolean {
  if (!header) return false;
  const tags = String(header)
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""));
  return tags.includes("*") || tags.includes(tag);
}

/** Read a body of at most `max` bytes. */
function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > max) {
      req.resume();
      return reject(new HubError(413, "requête trop grande"));
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max && !failed) {
        failed = true;
        reject(new HubError(413, "requête trop grande"));
        req.resume();
        return;
      }
      if (!failed) chunks.push(c);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

/** Read a JSON body of at most MAX_BODY bytes. Empty body -> undefined. */
async function readBody(req: IncomingMessage): Promise<unknown> {
  const raw = (await readRaw(req, MAX_BODY)).toString("utf8");
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HubError(400, "JSON invalide");
  }
}

/**
 * Send a file's bytes, whole or one byte range (AVPlayer and the document viewer ask for ranges).
 * `size` is what the file must measure: when it changed or the file is gone, 404.
 */
function sendFile(
  deps: HubDeps,
  req: IncomingMessage,
  res: ServerResponse,
  file: { path: string; size?: number; mime: string; name?: string },
  missing: string,
): void {
  const size = deps.fileSize(file.path);
  if (size === undefined || (file.size !== undefined && size !== file.size) || size > MAX_FILE_BYTES) throw new HubError(404, missing);
  const range = parseRange(req.headers.range, size);
  const head = {
    "content-type": file.mime,
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=86400",
    ...(file.name ? { "content-disposition": disposition(file.name) } : {}),
  };
  if (range === "unsatisfiable") {
    res.writeHead(416, { ...head, "content-range": `bytes */${size}` });
    return void res.end();
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  res.writeHead(range ? 206 : 200, {
    ...head,
    "content-length": size ? end - start + 1 : 0,
    ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
  });
  if (req.method === "HEAD" || size === 0) return void res.end();
  const stream = deps.fileStream(file.path, start, end);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

export function createHubServer(deps: HubDeps): Server {
  const pollMs = deps.pollMs ?? 5000;
  const pingMs = deps.pingMs ?? 15_000;
  const calmMs = deps.calmMs ?? 20_000;
  const clients = new Set<ServerResponse>();
  const inFlight = new Set<string>(); // mission requestIds being applied
  const sentImages = new Map<string, string>(); // image id -> path, filled when a conversation is read

  /** An opaque id the app can fetch a picture by (GET /v1/images/{id}). */
  function imageRef(path: string): { id: string; name: string } {
    const id = createHash("sha256").update(path).digest("hex").slice(0, 32);
    sentImages.delete(id);
    sentImages.set(id, path);
    if (sentImages.size > 500) sentImages.delete(sentImages.keys().next().value as string);
    return { id, name: path.split("/").pop() ?? "image" };
  }

  const sentVideos = new Map<string, string>(); // video id -> path, filled when a snapshot is sent

  /** An opaque id the app can play a video by (GET /v1/videos/{id}), with what it shows before playing. */
  function videoRef(v: VideoInfo) {
    const id = createHash("sha256").update(`video:${v.path}`).digest("hex").slice(0, 32);
    sentVideos.delete(id);
    sentVideos.set(id, v.path);
    if (sentVideos.size > 200) sentVideos.delete(sentVideos.keys().next().value as string);
    return {
      id,
      name: v.path.split("/").pop() ?? "video",
      size: v.size,
      duration: v.duration,
      width: v.width,
      height: v.height,
      poster: v.poster ? imageRef(v.poster) : null,
    };
  }

  /** Replace the paths of the pictures an agent sent by opaque ids the app can fetch. */
  function withImageIds(a: AgentDetail) {
    return {
      ...a,
      messages: a.messages.map(({ images, ...m }) => (images?.length ? { ...m, images: images.map(imageRef) } : m)),
    };
  }

  /** The snapshot as the app gets it: the pictures of a question are ids, not paths on the Mac. */
  async function appSnapshot() {
    const s = await deps.snapshot();
    const snap = {
      ...s,
      approvals: s.approvals.map(({ images, videos, ...a }) => ({
        ...a,
        ...(images?.length ? { images: images.map(imageRef) } : {}),
        ...(videos?.length ? { videos: videos.map(videoRef) } : {}),
      })),
      infos: (s.infos ?? []).map(({ images, videos, ...a }) => ({
        ...a,
        ...(images?.length ? { images: images.map(imageRef) } : {}),
        ...(videos?.length ? { videos: videos.map(videoRef) } : {}),
      })),
    };
    return { key: changeKey(s), urgent: urgentKey(s), snap };
  }
  let lastKey = "";
  let lastUrgent = "";
  let lastSentAt = 0;
  let timers: NodeJS.Timeout[] = [];

  /** Where the uploaded images are on the Mac; 400 when one is gone (the app uploads it again). */
  function uploadPaths(ids: string[]): string[] {
    return ids.map((id) => {
      const p = deps.uploadPath(id);
      if (!p) throw new HubError(400, "image introuvable sur le Mac : renvoie-la");
      return p;
    });
  }

  const actionId = () => `hub-${randomBytes(4).toString("hex")}`;

  /** Run an action, log it in the HUD log (applied or refused), answer {ok, note}. */
  function action(res: ServerResponse, id: string, kind: string, target: string, fn: () => string): void {
    const at = deps.now();
    try {
      const note = fn();
      deps.logHud({ id, at, kind, target, ok: true, note });
      send(res, 200, { ok: true, note });
    } catch (e) {
      const err = e instanceof HubError ? e : new HubError(500, "erreur interne");
      if (!(e instanceof HubError)) deps.log(`action ${kind} failed: ${(e as Error).message}`);
      deps.logHud({ id, at, kind, target, ok: false, note: err.message });
      send(res, err.status, { error: err.message });
    }
  }

  // --- SSE ---
  async function broadcast(force = false): Promise<void> {
    if (!clients.size) return;
    const { key, urgent, snap } = await appSnapshot();
    if (!force && key === lastKey) return;
    // Only activity lines moved: at most one frame per calmMs. A decision, a state or an action goes at once.
    if (!force && urgent === lastUrgent && Date.now() - lastSentAt < calmMs) return;
    lastKey = key;
    lastUrgent = urgent;
    lastSentAt = Date.now();
    const frame = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
    for (const c of clients) c.write(frame);
  }

  function startTimers(): void {
    if (timers.length) return;
    timers = [
      setInterval(() => broadcast().catch((e) => deps.log(`sse: ${(e as Error).message}`)), pollMs),
      setInterval(() => {
        for (const c of clients) c.write(": ping\n\n");
      }, pingMs),
    ];
  }

  function stopTimers(): void {
    for (const t of timers) clearInterval(t);
    timers = [];
  }

  async function events(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (clients.size >= MAX_SSE_CLIENTS) throw new HubError(409, "trop de connexions ouvertes");
    const { key, urgent, snap } = await appSnapshot();
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
    res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
    lastKey = key;
    lastUrgent = urgent;
    lastSentAt = Date.now();
    clients.add(res);
    startTimers();
    req.on("close", () => {
      clients.delete(res);
      if (!clients.size) stopTimers();
    });
  }

  // --- routes ---
  async function route(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const method = req.method ?? "GET";

    if (method === "POST" && path === "/v1/pair") {
      const ip = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
      const peer = await deps.whois(ip);
      const state = deps.loadPairing();
      const d = pairingDecision(peer, state, deps.selfUser(), deps.now());
      if (!d.ok) {
        deps.log(`pair refused (${peer?.name ?? ip}): ${d.why}`);
        throw new HubError(403, d.why);
      }
      deps.savePairing({ ...state, claimed: true, openUntil: undefined });
      deps.log(`pair granted to ${peer?.name}`);
      return send(res, 200, { token: deps.token });
    }

    if (!tokenMatches(req.headers.authorization, deps.token)) throw new HubError(401, "non autorisé");

    // A media id (GET /v1/media) names a file as long as it exists with the same size, across restarts.
    const indexed = async (id: string, kinds: ServedFile["kind"][]) => {
      const f = (await deps.media())?.files[id];
      return f && kinds.includes(f.kind) ? f : undefined;
    };

    const vid = /^\/v1\/videos\/([0-9a-f]{32})$/.exec(path);
    if (vid && (method === "GET" || method === "HEAD")) {
      const known = sentVideos.get(vid[1]);
      const file = known ? { path: known, mime: videoType(known) } : await indexed(vid[1], ["video"]);
      if (!file) throw new HubError(404, "vidéo introuvable : rouvre la question");
      return sendFile(deps, req, res, file, "vidéo introuvable : rouvre la question");
    }

    const doc = /^\/v1\/files\/([0-9a-f]{32})$/.exec(path);
    if (doc && (method === "GET" || method === "HEAD")) {
      // Only ids of the index: never a path from the request.
      const file = await indexed(doc[1], ["file", "image", "video"]);
      if (!file) throw new HubError(404, "fichier introuvable sur le Mac");
      return sendFile(deps, req, res, { ...file, name: file.path.split("/").pop() }, "fichier introuvable sur le Mac");
    }

    if (method === "GET") {
      if (path === "/v1/health") return send(res, 200, { ok: true, version: API_VERSION });
      if (path === "/v1/snapshot") return send(res, 200, (await appSnapshot()).snap);
      if (path === "/v1/events") return events(req, res);
      if (path === "/v1/journal") return send(res, 200, await deps.journal(), true);
      if (path === "/v1/media/projects") return send(res, 200, { projects: mediaProjects((await deps.media())?.items ?? []) }, true);
      if (path === "/v1/media") {
        const q = parseMediaQuery(new URL(req.url ?? "/", "http://hub").searchParams);
        return send(res, 200, mediaPage((await deps.media())?.items ?? [], q), true);
      }
      const img = /^\/v1\/images\/([0-9a-f]{32})$/.exec(path);
      if (img && !sentImages.has(img[1])) {
        // A media picture or poster (PNG, JPEG, GIF, WebP, HEIC), by its stable id.
        const file = await indexed(img[1], ["image"]);
        if (file) return sendFile(deps, req, res, file, "image introuvable sur le Mac");
      }
      if (img) {
        const file = sentImages.get(img[1]);
        const data = file ? deps.readFile(file) : undefined;
        const ext = data ? imageExtension(data) : undefined;
        if (!data || !ext) throw new HubError(404, "image introuvable : rouvre la conversation");
        res.writeHead(200, {
          "content-type": ext === "png" ? "image/png" : "image/jpeg",
          "content-length": data.length,
          "cache-control": "private, max-age=86400",
        });
        return void res.end(data);
      }
      const m = /^\/v1\/agents\/([^/]+)$/.exec(path);
      if (m) {
        let id: string;
        try {
          id = decodeURIComponent(m[1]);
        } catch {
          throw new HubError(400, "identifiant invalide");
        }
        if (!AGENT_RE.test(id)) throw new HubError(400, "identifiant invalide");
        const a = await deps.agent(id);
        if (!a) throw new HubError(404, `agent ${id} inconnu`);
        return send(res, 200, withImageIds(a));
      }
      throw new HubError(404, "route inconnue");
    }

    if (method === "PUT") {
      const log = /^\/v1\/logs\/([^/]+)$/.exec(path);
      if (log) {
        if (!UUID_RE.test(log[1])) throw new HubError(400, "identifiant de journal invalide (UUID attendu)");
        const data = await readRaw(req, MAX_LOG);
        try {
          JSON.parse(data.toString("utf8"));
        } catch {
          throw new HubError(415, "journal JSON attendu");
        }
        const id = log[1].toLowerCase();
        return send(res, 200, { ok: true, id, path: deps.saveLog(id, data) });
      }
      const up = /^\/v1\/uploads\/([^/]+)$/.exec(path);
      if (!up) throw new HubError(404, "route inconnue");
      if (!UUID_RE.test(up[1])) throw new HubError(400, "identifiant d'image invalide (UUID attendu)");
      const id = up[1].toLowerCase();
      const data = await readRaw(req, MAX_UPLOAD);
      const ext = imageExtension(data);
      if (!ext) throw new HubError(415, "image JPEG ou PNG attendue");
      deps.saveUpload(id, ext, data);
      return send(res, 200, { ok: true, id });
    }

    if (method === "POST") {
      const ans = /^\/v1\/approvals\/([^/]+)\/answer$/.exec(path);
      if (ans) {
        const id = ans[1];
        if (!APPROVAL_RE.test(id)) throw new HubError(400, "identifiant de question invalide");
        const body = parseAnswerBody(await readBody(req));
        const answer = missionWithImages(typedText(body.answer, deps.saveText), uploadPaths(body.attachments));
        return action(res, actionId(), "answer", id, () => deps.answer(id, answer));
      }
      const read = /^\/v1\/approvals\/([^/]+)\/read$/.exec(path);
      if (read) {
        const id = read[1];
        if (!APPROVAL_RE.test(id)) throw new HubError(400, "identifiant de message invalide");
        const note = deps.markRead(id);
        return send(res, 200, { ok: true, note });
      }
      if (path === "/v1/missions") {
        const m = parseMissionBody(await readBody(req));
        const done = deps.hudLog().find((r) => r.id === m.requestId && r.ok);
        if (done) return send(res, 200, { ok: true, note: `déjà appliquée : ${done.note}` });
        if (inFlight.has(m.requestId)) throw new HubError(409, "mission déjà en cours d'envoi");
        const line = missionWithImages(typedText(m.text, deps.saveText), uploadPaths(m.attachments));
        inFlight.add(m.requestId);
        try {
          return action(res, m.requestId, "mission", m.target, () => deps.mission(m.target, line));
        } finally {
          inFlight.delete(m.requestId);
        }
      }
      const ch = /^\/v1\/agents\/([^/]+)\/choose$/.exec(path);
      if (ch) {
        const id = decodeURIComponent(ch[1]);
        const body = parseChooseBody(await readBody(req));
        const a = await deps.agent(id);
        if (!a) throw new HubError(404, "session inconnue");
        const p = a.pending;
        if (!p || p.id !== body.pending) throw new HubError(409, "cette demande n'attend plus : relis la conversation");
        checkChoice(p, body.choice);
        return action(res, actionId(), "choose", id, () => deps.choose(id, p, body.choice));
      }
      const orch = /^\/v1\/orchestrators\/([^/]+)\/(stop|restart)$/.exec(path);
      if (orch) {
        const name = orch[1];
        if (!NAME_RE.test(name)) throw new HubError(400, "nom d'orchestrateur invalide");
        const act = orch[2] as "stop" | "restart";
        return action(res, actionId(), act, name, () => deps.orchestrator(name, act));
      }
      if (path === "/v1/devices") {
        const d = parseDeviceBody(await readBody(req), deps.now());
        return action(res, actionId(), "device", d.environment, () => {
          deps.addDevice(d);
          return "appareil enregistré pour les notifications";
        });
      }
      if (path === "/v1/activities") {
        const { kind, ...t } = parseActivityBody(await readBody(req), deps.now());
        // Not in the HUD log: tokens change on their own, the journal is for what Badis did.
        return send(res, 200, { ok: true, note: deps.addActivityToken(kind, t) });
      }
    }
    throw new HubError(404, "route inconnue");
  }

  const server = createServer((req, res) => {
    const started = Date.now();
    const path = (req.url ?? "/").split("?")[0];
    res.on("finish", () => deps.log(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`));
    route(req, res, path).catch((e) => {
      if (res.headersSent) return void res.end();
      if (e instanceof HubError) return send(res, e.status, { error: e.message });
      deps.log(`error on ${path}: ${(e as Error).message}`);
      send(res, 500, { error: "erreur interne" });
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000; // time to receive a request (an image over a slow link); SSE responses are not cut by it
  server.maxHeadersCount = 50;
  server.on("close", stopTimers);
  return server;
}
