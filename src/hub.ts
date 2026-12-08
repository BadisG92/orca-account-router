// Le Hub (Badis's iPhone app) server: the pure rules, tested in test/hub*.test.ts.
// The HTTP layer is hub-server.ts, the real effects (Orca, keychain, files, APNs) hub-cli.ts.
// API contract: ~/Projects/le-hub/docs/api.md.

import { createHash, timingSafeEqual } from "node:crypto";
import type { Approval } from "./approvals.ts";
import type { Snapshot } from "./snapshot.ts";

export const HUB_PORT = 8787;
export const API_VERSION = 1;
export const MAX_BODY = 16 * 1024; // bytes; the largest legitimate body is a 4000-char mission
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
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const APNS_TOKEN_RE = /^[0-9a-fA-F]{64,200}$/;

function obj(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HubError(400, "corps JSON attendu");
  return body as Record<string, unknown>;
}

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== "string" || !v.trim()) throw new HubError(400, `${field} manquant`);
  if (v.length > max) throw new HubError(400, `${field} trop long (${max} caractères max)`);
  return v;
}

export function parseAnswerBody(body: unknown): { answer: string } {
  return { answer: text(obj(body).answer, "answer", 2000) };
}

export function parseMissionBody(body: unknown): { requestId: string; target: string; text: string } {
  const b = obj(body);
  const requestId = text(b.requestId, "requestId", 64);
  if (!UUID_RE.test(requestId)) throw new HubError(400, "requestId invalide (UUID attendu)");
  const target = text(b.target, "target", 64);
  if (!NAME_RE.test(target)) throw new HubError(400, "target invalide");
  return { requestId: requestId.toLowerCase(), target, text: text(b.text, "text", 4000) };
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

/** 404 for an unknown approval, 409 for one already answered. */
export function checkAnswerable(list: Approval[], id: string): Approval {
  const a = list.find((x) => x.id === id);
  if (!a) throw new HubError(404, `question ${id} inconnue`);
  if (a.status === "answered") throw new HubError(409, `${id} a déjà reçu une réponse (${a.answer})`);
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

export function pushPayload(a: Pick<Approval, "id" | "project" | "question" | "options">): Record<string, unknown> {
  const body = a.question.length > 180 ? `${a.question.slice(0, 179)}…` : a.question;
  const yn = yesNo(a.options);
  const payload: Record<string, unknown> = {
    aps: {
      alert: { title: `Décision · ${a.project}`, body },
      sound: "default",
      "interruption-level": "time-sensitive",
      category: yn ? "APPROVAL" : "QUESTION",
    },
    approvalId: a.id,
  };
  if (yn) Object.assign(payload, yn);
  return payload;
}

/** Pending critical approvals not pushed yet. */
export function toPush(pending: Approval[], pushed: string[]): Approval[] {
  return pending.filter((a) => a.status === "pending" && a.critical && !pushed.includes(a.id));
}

/** What to do with a device after APNs answered: keep it, or drop a token APNs no longer knows. */
export function apnsDisposition(status: number, reason: string | undefined): "ok" | "drop" | "error" {
  if (status === 200) return "ok";
  if (status === 410 || reason === "Unregistered" || reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") return "drop";
  return "error";
}

// --- snapshot and journal --------------------------------------------------------------------

export type HubSnapshot = Omit<Snapshot, "orchestrators" | "agents"> & {
  orchestrators: (Snapshot["orchestrators"][number] & { id: string; activity: string | null })[];
  agents: (Snapshot["agents"][number] & { activity: string | null })[];
};

/** What decides an SSE push: everything but the timestamp and the Mac's ever-moving numbers. */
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
