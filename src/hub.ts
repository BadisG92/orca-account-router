// Le Hub (Badis's iPhone app) server: the pure rules, tested in test/hub*.test.ts.
// The HTTP layer is hub-server.ts, the real effects (Orca, keychain, files, APNs) hub-cli.ts.
// API contract: ~/Projects/le-hub/docs/api.md.

import { createHash, timingSafeEqual } from "node:crypto";
import type { Approval } from "./approvals.ts";
import type { Snapshot } from "./snapshot.ts";
import type { Pending } from "./transcript.ts";

export const HUB_PORT = 8787;
export const API_VERSION = 1;
// What Badis says (missions, answers) has no practical limit: he dictates (owner's request 2026-12-12).
export const MAX_SPOKEN = 50_000; // characters
export const MAX_BODY = 256 * 1024; // bytes; the largest legitimate body is a 50 000-character mission
// Longer than this, the text is not typed into a terminal: it is saved whole in a file
// (~/.acr/hub-uploads/<uuid>.md) and the terminal gets its beginning and the file's path.
export const TYPED_MAX = 3000;
const TYPED_HEAD = 300;
export const MAX_UPLOAD = 10 * 1024 * 1024; // bytes; one image (the app sends JPEG, longest side 2048 px)
/** A log the app sends: its last few thousand lines, JSON. */
export const MAX_LOG = 4 * 1024 * 1024;
export const MAX_ATTACHMENTS = 4;
export const UPLOAD_KEEP = 30 * 24 * 3600; // seconds an uploaded image stays on the Mac
export const DEFAULT_ALLOWED = ["iphone-13-pro"];
export const PAIR_WINDOW = 15 * 60; // `acr hub pair` reopens pairing for 15 min
export const APNS_TOPIC = "com.BadisG.LeHub";

/** An error with the HTTP status and the French message the app shows. */
export class HubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// --- binding ---------------------------------------------------------------------------------

/** Tailscale's address range (CGNAT 100.64.0.0/10). */
export function isTailscaleIPv4(ip: string): boolean {
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [b, c, d] = m.slice(1).map(Number);
  return b >= 64 && b <= 127 && c <= 255 && d <= 255;
}

/**
 * Which address to listen on. Only the Mac's Tailscale IPv4, or 127.0.0.1 when asked for
 * (tests, local checks). Never 0.0.0.0 nor a LAN address: anything else is refused.
 */
export function resolveBind(opts: { override?: string; tailscaleIp?: string }): { host: string } | { error: string } {
  if (opts.override !== undefined) {
    return opts.override === "127.0.0.1" ? { host: "127.0.0.1" } : { error: `refused host ${opts.override}: only 127.0.0.1 may override` };
  }
  const ip = opts.tailscaleIp?.trim().split("\n")[0] ?? "";
  if (!ip) return { error: "Tailscale is not up (no IPv4)" };
  if (!isTailscaleIPv4(ip)) return { error: `refused ${ip}: not a Tailscale address` };
  return { host: ip };
}

// --- auth ------------------------------------------------------------------------------------

/** Constant-time check of an `Authorization: Bearer <token>` header. */
export function tokenMatches(header: string | undefined, token: string): boolean {
  if (!token || !header?.startsWith("Bearer ")) return false;
  const a = createHash("sha256").update(header.slice(7)).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

// --- pairing ---------------------------------------------------------------------------------

export interface PairState {
  claimed: boolean; // a phone already received the token
  openUntil?: number; // epoch s: pairing reopened by `acr hub pair`
  allowed: string[]; // Tailscale node names allowed to pair
}

export interface Peer {
  name: string; // Tailscale machine name (ComputedName)
  user?: number;
  tagged: boolean;
  shared: boolean; // shared into this tailnet by someone else
}

/** Read `tailscale whois --json <ip>`. Undefined when it is not a Tailscale node. */
export function parseWhois(json: string): Peer | undefined {
  try {
    const w = JSON.parse(json) as {
      Node?: { ComputedName?: string; Name?: string; Tags?: string[] | null; Sharer?: unknown; User?: number };
      UserProfile?: { ID?: number };
    };
    if (!w.Node) return undefined;
    const name = (w.Node.ComputedName || w.Node.Name?.split(".")[0] || "").toLowerCase();
    if (!name) return undefined;
    return {
      name,
      user: w.Node.User ?? w.UserProfile?.ID,
      tagged: !!w.Node.Tags?.length,
      shared: !!w.Node.Sharer,
    };
  } catch {
    return undefined;
  }
}

/** May this peer receive the token now? The node must be an allowed device of the Mac's owner. */
export function pairingDecision(
  peer: Peer | undefined,
  state: PairState,
  selfUser: number | undefined,
  now: number,
): { ok: true } | { ok: false; why: string } {
  if (!peer) return { ok: false, why: "appareil inconnu de Tailscale" };
  if (peer.tagged || peer.shared) return { ok: false, why: "appareil non personnel" };
  if (selfUser === undefined || peer.user !== selfUser) return { ok: false, why: "appareil d'un autre utilisateur" };
  if (!state.allowed.map((n) => n.toLowerCase()).includes(peer.name)) return { ok: false, why: `appareil ${peer.name} non autorisé` };
  const open = !state.claimed || (state.openUntil !== undefined && now < state.openUntil);
  if (!open) return { ok: false, why: "appairage fermé : lance acr hub pair sur le Mac" };
  return { ok: true };
}

// --- input validation ------------------------------------------------------------------------

export const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const APPROVAL_RE = /^q-[0-9a-f]{6}$/;
export const AGENT_RE = /^(orch:[A-Za-z0-9._-]{1,64}|\d{8}-[0-9a-f]{6})$/;
export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// Device tokens are 32 bytes; Live Activity tokens are longer (128 bytes seen on the simulator).
const APNS_TOKEN_RE = /^[0-9a-fA-F]{64,512}$/;

function obj(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HubError(400, "corps JSON attendu");
  return body as Record<string, unknown>;
}

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== "string" || !v.trim()) throw new HubError(400, `${field} manquant`);
  if (v.length > max) throw new HubError(400, `${field} trop long (${max} caractères max)`);
  return v;
}

/** An answer: its text, and the photos Badis joined to it (uploaded first, like a mission's). */
export function parseAnswerBody(body: unknown): { answer: string; attachments: string[] } {
  const b = obj(body);
  const attachments = parseAttachments(b.attachments);
  const answer = attachments.length && (b.answer === undefined || b.answer === "") ? "" : text(b.answer, "answer", MAX_SPOKEN);
  return { answer, attachments };
}

export function parseChooseBody(body: unknown): { pending: string; choice: number } {
  const b = obj(body);
  const pending = text(b.pending, "pending", 128);
  const choice = b.choice;
  if (typeof choice !== "number" || !Number.isInteger(choice) || choice < 0 || choice > 9)
    throw new HubError(400, "choice invalide (0 à 9)");
  return { pending, choice };
}

/** Is `choice` a valid answer to this dialog? A refusal (0) always is. */
export function checkChoice(p: Pending, choice: number): void {
  if (p.kind === "permission" && choice > 1) throw new HubError(400, "autorisation : 1 pour oui, 0 pour non");
  if (p.kind === "question") {
    if (!p.answerable) throw new HubError(400, "question à plusieurs choix : réponds dans le terminal");
    if (choice > p.options.length) throw new HubError(400, "cette option n'existe pas");
  }
}

/** The dialog is on the terminal's screen: Claude Code's permission prompt, or the question with its first option. */
export function dialogOnScreen(p: Pending, screen: string[]): boolean {
  return dialogKeys(p, screen, 0) !== null;
}

/**
 * The keys that pick `choice` in the dialog on screen (one terminal send each), or null when that
 * dialog is not displayed. 0 is always Esc. A permission is answered with its « Yes » line: by its
 * number when the lines are numbered (Bash, Edit…), else with the arrows from the cursor and Enter
 * (MCP tools show « ❯ No / Yes », No first).
 */
export function dialogKeys(p: Pending, screen: string[], choice: number): string[] | null {
  const lines = screen.slice(-40);
  if (p.kind === "question") {
    const squash = (t: string) => t.replace(/\s+/g, "");
    const all = squash(lines.join(""));
    // Claude Code marks the cursor with `❯`, Antigravity CLI (`agy`) with `>`.
    const first = lines.some((l) => /^\s*([❯>]\s*)?1\.\s/.test(l));
    const shown = first && all.includes(squash(p.question).slice(0, 40)) && all.includes(squash(p.options[0]?.label ?? "").slice(0, 30));
    return shown ? [choice === 0 ? "\x1b" : String(choice)] : null;
  }
  let ask = -1;
  lines.forEach((l, i) => {
    if (/Do you want to |Requesting permission for:|Run this command\?|Allow (?:this |once)?.*\?/i.test(l)) ask = i;
  });
  if (ask < 0) return null;
  const opts: { cursor: boolean; n?: string; label: string }[] = [];
  for (const l of lines.slice(ask + 1)) {
    if (/Esc to cancel|Tab to amend|↑\/↓ Navigate|ctrl\+/i.test(l)) break;
    const m = /^\s*([❯>])?\s*(?:(\d+)\.\s+)?(\S.*?)\s*$/.exec(l);
    if (m) opts.push({ cursor: !!m[1], n: m[2], label: m[3] });
  }
  const yes = opts.findIndex((o) => /^Yes\b/i.test(o.label));
  if (yes < 0) return null;
  if (choice === 0) return ["\x1b"];
  const o = opts[yes];
  if (o.n) return [o.n];
  const diff =
    yes -
    Math.max(
      0,
      opts.findIndex((x) => x.cursor),
    );
  return [...Array<string>(Math.abs(diff)).fill(diff > 0 ? "\x1b[B" : "\x1b[A"), "\r"];
}

export function parseMissionBody(body: unknown): { requestId: string; target: string; text: string; attachments: string[] } {
  const b = obj(body);
  const requestId = text(b.requestId, "requestId", 64);
  if (!UUID_RE.test(requestId)) throw new HubError(400, "requestId invalide (UUID attendu)");
  const target = text(b.target, "target", 64);
  if (!NAME_RE.test(target)) throw new HubError(400, "target invalide");
  const attachments = parseAttachments(b.attachments);
  const t = attachments.length && (b.text === undefined || b.text === "") ? "" : text(b.text, "text", MAX_SPOKEN);
  return { requestId: requestId.toLowerCase(), target, text: t, attachments };
}

function parseAttachments(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new HubError(400, "attachments : liste attendue");
  if (v.length > MAX_ATTACHMENTS) throw new HubError(400, `${MAX_ATTACHMENTS} images au plus`);
  const ids = v.map((id) => {
    if (typeof id !== "string" || !UUID_RE.test(id)) throw new HubError(400, "image invalide (UUID attendu)");
    return id.toLowerCase();
  });
  return [...new Set(ids)];
}

/** The file extension of a JPEG or PNG, read from its first bytes; undefined for anything else. */
export function imageExtension(b: Buffer): "jpg" | "png" | undefined {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  return undefined;
}

/** The mission line typed into the agent's terminal: the text, then where the images are on the Mac. */
/**
 * What is typed for a mission or an answer: the text itself, or past TYPED_MAX characters its
 * beginning (about 300 characters, cut between words) and the file `save` wrote it to, untouched.
 */
export function typedText(text: string, save: (text: string) => string): string {
  if (text.length <= TYPED_MAX) return text;
  const flat = text.replace(/\s+/g, " ").trim();
  const cut = flat.lastIndexOf(" ", TYPED_HEAD);
  const head = flat.slice(0, cut > TYPED_HEAD / 2 ? cut : TYPED_HEAD);
  return `${head}… [Message complet de Badis : ${save(text)}]`;
}

export function missionWithImages(text: string, paths: string[]): string {
  if (!paths.length) return text;
  const list = `[Images jointes : ${paths.join(", ")}]`;
  return text.trim() ? `${text} ${list}` : list;
}

export interface Device {
  token: string;
  environment: "sandbox" | "production";
  at: number;
}

export function parseDeviceBody(body: unknown, now: number): Device {
  const b = obj(body);
  const token = text(b.token, "token", 200);
  if (!APNS_TOKEN_RE.test(token)) throw new HubError(400, "token APNs invalide");
  if (b.environment !== "sandbox" && b.environment !== "production") throw new HubError(400, "environment : sandbox ou production");
  return { token: token.toLowerCase(), environment: b.environment, at: now };
}

/** Add or refresh a device (same token replaces), newest last, at most 10. */
export function upsertDevice(list: Device[], d: Device): Device[] {
  return [...list.filter((x) => x.token !== d.token), d].slice(-10);
}

// --- actions ---------------------------------------------------------------------------------

/** 404 for an unknown approval, 409 for one already answered or for an information. */
export function checkAnswerable(list: Approval[], id: string): Approval {
  const a = list.find((x) => x.id === id);
  if (!a) throw new HubError(404, `question ${id} inconnue`);
  if (a.kind === "info") throw new HubError(409, `${id} est une information : rien à répondre`);
  if (a.status === "answered") throw new HubError(409, `${id} a déjà reçu une réponse (${a.answer})`);
  if (a.status === "withdrawn") throw new HubError(409, `${id} n’attend plus de réponse : ${a.project} l’a retirée`);
  return a;
}

/** POST /v1/approvals/{id}/read: 404 for an unknown id, 409 for a question (only informations are read). */
export function checkReadable(list: Approval[], id: string): Approval {
  const a = list.find((x) => x.id === id);
  if (!a) throw new HubError(404, `message ${id} inconnu`);
  if (a.kind !== "info") throw new HubError(409, `${id} est une question : elle attend une réponse, pas une lecture`);
  return a;
}

/**
 * Stop / restart guard: never interrupt a running turn. Stop needs a running idle session;
 * restart needs an idle one, or a stopped orchestrator.
 */
export function orchestratorGuard(action: "stop" | "restart", s: { running: boolean; idle: boolean }): HubError | undefined {
  if (!s.running) return action === "restart" ? undefined : new HubError(409, "orchestrateur déjà arrêté");
  if (!s.idle) return new HubError(409, "orchestrateur occupé : réessaie quand il a fini son tour");
  return undefined;
}

// --- push ------------------------------------------------------------------------------------

const YES = ["oui", "yes", "approve", "approuver", "approuve", "valider", "valide", "ok", "go", "accepter"];
const NO = ["non", "no", "refuse", "refuser", "rejeter", "reject", "annuler", "stop"];

/** The options' clear yes and no, if any: they become the notification's Approve / Refuse. */
export function yesNo(options: string[]): { approve: string; refuse: string } | undefined {
  const norm = (o: string) => o.trim().toLowerCase();
  const approve = options.find((o) => YES.includes(norm(o)));
  const refuse = options.find((o) => NO.includes(norm(o)));
  return approve && refuse ? { approve, refuse } : undefined;
}

/** Said instead of the question of a private project: a locked phone shows its title, nothing of its content. */
export const PRIVATE_BODY = "Une question t’attend dans Le Hub.";

export function pushPayload(
  a: Pick<Approval, "id" | "project" | "question" | "options"> & { critical?: boolean },
  opts: { private?: boolean } = {},
): Record<string, unknown> {
  const body = opts.private ? PRIVATE_BODY : a.question.length > 180 ? `${a.question.slice(0, 179)}…` : a.question;
  // No Approve / Refuse from the lock screen on a question it does not show.
  const yn = opts.private ? undefined : yesNo(a.options);
  const payload: Record<string, unknown> = {
    aps: {
      alert: { title: `Décision · ${a.project}`, body },
      sound: "default",
      "interruption-level": "time-sensitive",
      category: yn ? "APPROVAL" : "QUESTION",
      // The app's notification extension puts the asker's figurine and readable name on it.
      "mutable-content": 1,
    },
    approvalId: a.id,
    project: a.project,
    ...(a.critical ? { critical: true } : {}),
  };
  if (yn) Object.assign(payload, yn);
  return payload;
}

/** Pending approvals for Badis (critical ones, questions asked to him) not pushed yet; informations to him still unread too. */
export function toPush(list: Approval[], pushed: string[]): Approval[] {
  return list.filter((a) => duePush(a) && !pushed.includes(a.id));
}

function duePush(a: Approval): boolean {
  return a.kind === "info" ? a.status === "unread" && !!a.forBadis : a.status === "pending" && !!(a.critical || a.forBadis);
}

/**
 * The ids already pushed, `id` added. An id still due is never forgotten, however many there are: with a plain
 * cap, 200+ unread informations were pushed again in a loop (2026-12-23). Only closed ones are cut to the last 200.
 */
export function rememberPushed(list: Approval[], pushed: string[], id: string): string[] {
  const due = new Set(list.filter(duePush).map((a) => a.id));
  const all = [...pushed.filter((x) => x !== id), id];
  const closed = new Set(all.filter((x) => !due.has(x)).slice(-200));
  return all.filter((x) => due.has(x) || closed.has(x));
}

/** Said instead of an information of a private project. */
export const PRIVATE_INFO_BODY = "Une information t’attend dans Le Hub.";

/** Notification for an information (acr tell): no actions, not time-sensitive, `infoId` instead of `approvalId`. */
export function infoPushPayload(
  a: Pick<Approval, "id" | "project" | "question">,
  opts: { private?: boolean } = {},
): Record<string, unknown> {
  const body = opts.private ? PRIVATE_INFO_BODY : a.question.length > 180 ? `${a.question.slice(0, 179)}…` : a.question;
  return {
    aps: { alert: { title: `Info · ${a.project}`, body }, sound: "default", category: "INFO", "mutable-content": 1 },
    infoId: a.id,
    project: a.project,
  };
}

/** What to do with a device after APNs answered: keep it, or drop a token APNs no longer knows. */
export function apnsDisposition(status: number, reason: string | undefined): "ok" | "drop" | "error" {
  if (status === 200) return "ok";
  if (status === 410 || reason === "Unregistered" || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") return "drop";
  return "error";
}

// --- snapshot and journal --------------------------------------------------------------------

export type HubSnapshot = Omit<Snapshot, "orchestrators" | "agents"> & {
  orchestrators: (Snapshot["orchestrators"][number] & { id: string; activity: string | null; pending: Pending | null })[];
  agents: (Snapshot["agents"][number] & { activity: string | null; pending: Pending | null })[];
};

/** What decides an SSE push: everything but the timestamp and the Mac's ever-moving numbers. */
/**
 * What the phone must hear at once: decisions, dialogs, who now needs Badis, the result of his actions. Activity
 * lines, a session going from working to done, usage: those wait for the next calm frame (hub-server.ts).
 */
export function urgentKey(s: HubSnapshot): string {
  const needs = (x: object) => {
    const { id, state, pending } = x as { id?: string; state?: string; pending?: unknown };
    return { id, pending: pending ?? null, needs: state === "waiting" || state === "blocked" };
  };
  const urgent = { approvals: s.approvals, orchestrators: s.orchestrators.map(needs), agents: s.agents.map(needs), hud: s.hud };
  return createHash("sha256").update(JSON.stringify(urgent)).digest("hex");
}

export function changeKey(s: HubSnapshot): string {
  const { ts: _ts, system, history: _h, ...rest } = s;
  const sys = system ? [Math.round((system.mem.used / system.mem.total) * 20), system.mem.pressure, Math.round(system.cpu.pct / 10)] : null;
  return createHash("sha256").update(JSON.stringify({ rest, sys })).digest("hex");
}

export interface JournalEntry {
  project: string;
  date: string; // "AAAA-MM-JJ HH:MM" as written in the heading
  markdown: string;
}

/** Entries of a Journal.md ("## AAAA-MM-JJ HH:MM — titre" sections) dated on or after `since` (AAAA-MM-JJ). */
export function parseJournal(project: string, md: string, since: string): JournalEntry[] {
  const out: JournalEntry[] = [];
  const parts = md.split(/^(?=## )/m);
  for (const p of parts) {
    const m = /^## (\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?)/.exec(p);
    if (!m || m[1].slice(0, 10) < since) continue;
    out.push({ project, date: m[1], markdown: p.trim().slice(0, 8000) });
  }
  return out;
}

/**
 * Does the last line typed into a Claude Code screen ("❯ text", not the empty input box) start with
 * `typed`, followed later by a line holding `reply` when one is asked for?
 */
/** Is Claude Code running a turn on this screen? Its footer offers « esc to interrupt » only then. */
export function turnRunningOnScreen(tail: string[]): boolean {
  return tail.some((l) => l.includes("esc to interrupt"));
}

/**
 * Claude Code's footer while a turn closed but background work goes on: « done 12:40 AM · 1 shell
 * still running », « 2 shells, 1 monitor still running », « 2 background tasks ». Not done yet.
 */
export function backgroundOnScreen(tail: string[]): boolean {
  return tail.some((l) => /still running in background|\d+ shells?.*still running|monitors? still running|\d+ background tasks?\b/.test(l));
}

export function lastTypedShows(tail: string[], typed: string, reply?: string): boolean {
  let at = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (/^\s*❯\s+\S/.test(tail[i])) {
      at = i;
      break;
    }
  }
  if (at < 0 || !tail[at].replace(/^\s*❯\s+/, "").startsWith(typed)) return false;
  return !reply || tail.slice(at + 1).some((l) => l.includes(reply));
}

// --- Live Activity ---------------------------------------------------------------------------
// The « agents au travail » activity on the phone's Lock Screen, kept live by ActivityKit pushes.
// Contract: ~/Projects/le-hub/docs/live-activity-push.md. iOS drops a content-state that does not
// decode, so the shape below must match the app's `AgentsActivityAttributes.ContentState` exactly.

export const LIVE_ACTIVITY_TOPIC = `${APNS_TOPIC}.push-type.liveactivity`;
export const LIVE_ATTRIBUTES_TYPE = "AgentsActivityAttributes";
export const LIVE_STALE_AFTER = 300; // s: stale-date and dismissal-date are now + 5 min
export const LIVE_UPDATE_EVERY = 30; // s: least time between two priority-5 updates
export const LIVE_REFRESH_EVERY = 240; // s: an unchanged activity is still refreshed before it goes stale
export const LIVE_MAX_AGE = 8 * 3600 - 15 * 60; // s: iOS ends an activity at 8 h; restart it a bit before
export const LIVE_RETRY_AFTER = 60; // s: wait after a failed send before trying again
export const LIVE_TEXT_MAX = 80; // characters of a title, activity or ask
/** What a private project shows in place of its question (same words as the app, `HubSummary.withheld`). */
export const WITHHELD = "Privé : ouvre l’app pour lire la question.";

export type ActivityKind = "start" | "update";

export interface ActivityToken {
  token: string;
  environment: "sandbox" | "production";
  at: number;
}

/** `POST /v1/activities` body: which token (push-to-start or update), the token, the APNs environment. */
export function parseActivityBody(body: unknown, now: number): { kind: ActivityKind } & ActivityToken {
  const b = obj(body);
  if (b.kind !== "start" && b.kind !== "update") throw new HubError(400, "kind : start ou update");
  const token = text(b.token, "token", 200);
  if (!APNS_TOKEN_RE.test(token)) throw new HubError(400, "token APNs invalide");
  if (b.environment !== "sandbox" && b.environment !== "production") throw new HubError(400, "environment : sandbox ou production");
  return { kind: b.kind, token: token.toLowerCase(), environment: b.environment, at: now };
}

export interface LiveLine {
  id: string;
  title: string;
  project?: string;
  activity: string | null;
}

export interface LiveWaiting {
  project: string;
  ask: string | null;
  critical: boolean;
}

/** `content-state`: every key required except `project` (in a line), `waitingCount` and `waiting`. */
export interface ContentState {
  workingCount: number;
  pendingDecisions: number;
  criticalDecisions: number;
  updatedAt: number;
  lines: LiveLine[];
  waitingCount?: number;
  waiting?: LiveWaiting;
}

/** Trimmed text, or null when empty. */
function nonEmpty(s: string | null | undefined): string | null {
  const t = s?.trim();
  return t ? t : null;
}

/** At most `max` characters (code points, so an emoji is never cut in half), « … » marking a cut. */
export function cut(s: string, max = LIVE_TEXT_MAX): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join("")}…`;
}

/** Why a session waits, in one line, as the app's `Pending.summary` / `why` say it. */
function why(pending: Pending | null, activity: string | null): string | null {
  if (pending?.kind === "permission")
    return ["Demande d’autorisation", nonEmpty(pending.what) ?? nonEmpty(pending.detail)].filter(Boolean).join(" · ");
  if (pending?.kind === "question") return nonEmpty(pending.question) ?? nonEmpty(pending.header) ?? "Une question dans le terminal";
  return nonEmpty(activity);
}

/** Stopped for Badis (the app's `WaitingRule`): waiting or blocked, but not on the account's usage limit. */
function needsAnswer(state: string, activity: string | null): boolean {
  if (state !== "waiting" && state !== "blocked") return false;
  const plain = (nonEmpty(activity) ?? "").toLowerCase().replaceAll("'", "’");
  return !(state === "blocked" && plain.startsWith("you’ve hit your") && plain.includes("limit"));
}

/**
 * The activity's content-state from a hub snapshot, with the app's rules (`HubSummary`). Agents queued for
 * room on the Mac are not working. A private project's text (`privateProjects`) never reaches the Lock Screen.
 */
export function contentState(s: HubSnapshot, now: number, privateProjects: string[] = []): ContentState {
  const hidden = (project: string) => privateProjects.includes(project);
  const shown = (t: string | null, project: string) => (hidden(project) ? null : nonEmpty(t));
  const asked = (t: string | null, project: string) => (hidden(project) ? WITHHELD : t);

  const working: LiveLine[] = [
    ...s.orchestrators
      .filter((o) => o.state === "working" || o.state === "background")
      .map((o) => ({ id: o.id, title: o.project, project: o.project, activity: shown(o.activity, o.project) })),
    ...s.agents
      .filter((a) => a.state === "working" || a.state === "background")
      .sort((a, b) => b.last - a.last)
      .map((a) => ({ id: a.id, title: shown(a.task, a.project) ?? a.project, project: a.project, activity: shown(a.activity, a.project) })),
  ];

  // Decisions: critical first, then the oldest.
  const decisions = [...s.approvals].sort((a, b) => Number(b.critical) - Number(a.critical) || a.at - b.at);
  // Questions without a decision: an orchestrator with a pending decision is counted once, as that decision.
  const asking = new Set(s.approvals.map((a) => a.project));
  const questions = [
    ...s.orchestrators
      .filter((o) => o.running && needsAnswer(o.state, o.activity) && !asking.has(o.project))
      .map((o) => ({ id: o.id, project: o.project, ask: why(o.pending, o.activity), since: o.since ?? 0 })),
    ...s.agents
      .filter((a) => needsAnswer(a.state, a.activity))
      .map((a) => ({ id: a.id, project: a.project, ask: why(a.pending, a.activity), since: a.last })),
  ].sort((a, b) => b.since - a.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const first = decisions[0];
  const q = questions[0];
  const waiting: LiveWaiting | undefined = first
    ? { project: first.project, ask: asked(first.question, first.project), critical: first.critical }
    : q
      ? { project: q.project, ask: asked(q.ask, q.project), critical: false }
      : undefined;

  const state: ContentState = {
    workingCount: working.length,
    pendingDecisions: decisions.length,
    criticalDecisions: decisions.filter((a) => a.critical).length,
    updatedAt: now,
    lines: working.slice(0, 3).map((l) => ({ ...l, title: cut(l.title), activity: l.activity === null ? null : cut(l.activity) })),
    waitingCount: decisions.length + questions.length,
  };
  if (waiting) state.waiting = { ...waiting, ask: waiting.ask === null ? null : cut(waiting.ask) };
  return state;
}

/** The start's quiet alert: the first working line, else who waits. */
export function liveAlert(c: ContentState): { title: string; body: string } {
  const l = c.lines[0];
  const body = l ? (l.activity ? `${l.title} : ${l.activity}` : l.title) : c.waiting ? `${c.waiting.project} t’attend` : "";
  return { title: "Agents au travail", body };
}

/** What the server remembers between two rounds (`~/.acr/hub-activities.json`, with the tokens). */
export interface LiveState {
  active: boolean; // last round saw someone working or waiting
  startedAt?: number; // when the running activity started (its 8 h count)
  startSentAt?: number; // a push-to-start went out, its update token not received yet
  lastSentAt?: number; // last update or start sent to the running activity
  lastCounts?: string; // workingCount/pendingDecisions/criticalDecisions of that send
  lastContent?: string; // its content-state without updatedAt
  timestamp: number; // last `timestamp` sent: iOS ignores an older one
  retryAt?: number; // a send failed: nothing before this time
}

export interface LiveTokens {
  start?: ActivityToken;
  update?: ActivityToken;
}

export interface LiveSend {
  event: "start" | "update" | "end";
  to: ActivityKind; // which token it goes to
  priority: 5 | 10;
  payload: { aps: Record<string, unknown> };
}

const countsKey = (c: ContentState) => `${c.workingCount}/${c.pendingDecisions}/${c.criticalDecisions}`;
const contentKey = (c: ContentState) => JSON.stringify({ ...c, updatedAt: 0 });

/**
 * What to send now, from what was sent before, the new content-state and the tokens known. Pure: the
 * caller sends the pushes in order, then records the result with `liveAfter`.
 *  - nobody working nor waiting: end the running activity (shown 5 more minutes);
 *  - an activity close to iOS's 8 h limit: end it and start a new one;
 *  - none running and work or a wait begins (0 → more): start one through the push-to-start token;
 *  - running: update at once (priority 10) when the counts change, else at most every 30 s (priority 5)
 *    when the content changed, and every 4 min anyway so it does not go stale while the Mac is up.
 */
export function liveDecision(prev: LiveState, c: ContentState, tokens: LiveTokens, now: number): LiveSend[] {
  if (prev.retryAt !== undefined && now < prev.retryAt) return [];
  const active = c.workingCount > 0 || (c.waitingCount ?? c.pendingDecisions) > 0;
  let ts = Math.max(now, prev.timestamp + 1);
  const next = () => ts++;
  const end = (): LiveSend => ({
    event: "end",
    to: "update",
    priority: 10,
    payload: { aps: { timestamp: next(), event: "end", "content-state": c, "dismissal-date": now + LIVE_STALE_AFTER } },
  });
  const start = (): LiveSend => ({
    event: "start",
    to: "start",
    priority: 10,
    payload: {
      aps: {
        timestamp: next(),
        event: "start",
        "attributes-type": LIVE_ATTRIBUTES_TYPE,
        attributes: { startedAt: now },
        "content-state": c,
        "stale-date": now + LIVE_STALE_AFTER,
        "input-push-token": 1,
        alert: liveAlert(c),
      },
    },
  });

  if (tokens.update) {
    if (!active) return [end()];
    if (prev.startedAt !== undefined && now - prev.startedAt >= LIVE_MAX_AGE) return tokens.start ? [end(), start()] : [end()];
    const countsChanged = prev.lastCounts !== countsKey(c);
    const since = now - (prev.lastSentAt ?? 0);
    const due = countsChanged || (since >= LIVE_UPDATE_EVERY && prev.lastContent !== contentKey(c)) || since >= LIVE_REFRESH_EVERY;
    if (!due) return [];
    return [
      {
        event: "update",
        to: "update",
        priority: countsChanged ? 10 : 5,
        payload: { aps: { timestamp: next(), event: "update", "content-state": c, "stale-date": now + LIVE_STALE_AFTER } },
      },
    ];
  }
  // No activity known to be running: start one only when something begins, and once.
  if (active && !prev.active && tokens.start && prev.startSentAt === undefined) return [start()];
  return [];
}

/**
 * The state after a round: `sent` are the sends that APNs accepted, in order, `failed` whether one failed
 * (then nothing more is tried for a minute). An end forgets the activity; the caller drops its update token.
 */
export function liveAfter(prev: LiveState, c: ContentState, sent: LiveSend[], failed: boolean, now: number): LiveState {
  const active = c.workingCount > 0 || (c.waitingCount ?? c.pendingDecisions) > 0;
  const s: LiveState = { ...prev, retryAt: failed ? now + LIVE_RETRY_AFTER : undefined };
  // A failed start is tried again next time something begins (or after the retry delay while it lasts).
  if (!failed || prev.active) s.active = active;
  for (const x of sent) {
    s.timestamp = Math.max(s.timestamp, Number(x.payload.aps.timestamp));
    if (x.event === "end") {
      s.startedAt = undefined;
      s.lastSentAt = undefined;
      s.lastCounts = undefined;
      s.lastContent = undefined;
    } else {
      s.lastSentAt = now;
      s.lastCounts = countsKey(c);
      s.lastContent = contentKey(c);
      if (x.event === "start") s.startSentAt = now;
    }
  }
  if (!active) s.startSentAt = undefined; // the next 0 → more may start again
  return s;
}

/**
 * The state once the app posts a token. A new update token means an activity runs: counted from the start
 * that created it, or from now when the app started it itself.
 */
export function liveOnToken(prev: LiveState, kind: ActivityKind, hadUpdate: boolean, now: number): LiveState {
  if (kind !== "update" || hadUpdate) return prev;
  return { ...prev, startedAt: prev.startSentAt ?? now, startSentAt: undefined };
}

/**
 * The byte range a GET asks for (AVPlayer plays a video by ranges): null for the whole file,
 * "unsatisfiable" for a range outside it (416). Only one range; "bytes=a-b", "bytes=a-", "bytes=-n".
 */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | "unsatisfiable" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null; // several ranges or odd syntax: the whole file (allowed by RFC 9110)
  if (!m[1]) {
    const n = Number(m[2]);
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || end < start) return "unsatisfiable";
  return { start, end };
}
