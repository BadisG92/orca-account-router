// Anthropic's public status page (status.claude.com, a Statuspage): when a headless run fails or an
// orchestrator stalls, is it us or them? Owner's decision 2026-12-12 (q-70d171). A plain public GET,
// no token, no identifier; read only after a failure, and at most once every 2 minutes (cached in
// ~/.acr/claude-status.json, a failed read included). While Claude Code or the API is not
// operational, acr waits instead of moving work to another account, writes it on the failure's line
// of ~/.acr/DASHBOARD.md, and tells Friday (who tells Badis) once it has lasted 30 minutes.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA, ensureData, writeAtomic } from "./store.ts";

export const STATUS_URL = "https://status.claude.com/api/v2/components.json";
export const STATUS_TTL = 120; // seconds a reading is reused, whatever it said
export const FRIDAY_AFTER = 30 * 60; // an incident is told to Friday once it lasted this long
export const FAILURE_KEEP = 48 * 3600;

const STATUS_FILE = join(DATA, "claude-status.json");
const FAILURES_FILE = join(DATA, "failures.json");

/** The components acr depends on: Claude Code, and the API behind it. */
const WATCHED = (name: string) => name === "Claude Code" || name.startsWith("Claude API");

export interface Component {
  name: string;
  status: string;
}

export interface ClaudeStatus {
  at: number; // when status.claude.com was read (epoch s)
  ok: boolean | null; // null: the page could not be read
  degraded: Component[]; // watched components not operational
  since?: number; // first reading of the current incident
  told?: number; // `since` of the incident already told to Friday
}

/** Watched components that are not operational; null when the answer is not the page we know. */
export function parseComponents(json: unknown): Component[] | null {
  const list = (json as { components?: unknown })?.components;
  if (!Array.isArray(list)) return null;
  const watched = list.filter((c): c is Component => typeof c?.name === "string" && typeof c?.status === "string" && WATCHED(c.name));
  if (!watched.length) return null;
  return watched.filter((c) => c.status !== "operational").map((c) => ({ name: c.name, status: c.status }));
}

/** The new reading, keeping when the incident started and whether Friday was told. */
export function nextStatus(prev: ClaudeStatus | undefined, degraded: Component[] | null, now: number): ClaudeStatus {
  if (degraded === null) return { at: now, ok: null, degraded: prev?.degraded ?? [], since: prev?.since, told: prev?.told };
  if (!degraded.length) return { at: now, ok: true, degraded: [] };
  const since = prev?.since && prev.ok !== true ? prev.since : now; // same incident until a reading says operational
  return { at: now, ok: false, degraded, since, told: prev?.told };
}

const STATUS_FR: Record<string, string> = {
  degraded_performance: "ralenti",
  partial_outage: "panne partielle",
  major_outage: "panne",
  under_maintenance: "maintenance",
};

const hhmm = (t: number) => new Date(t * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });

/** « Claude Code : panne partielle (status.claude.com, depuis 10:12) ». */
export function statusNote(s: ClaudeStatus): string {
  const parts = s.degraded.map((c) => `${c.name.replace(/ \(api\.anthropic\.com\)/, "")} : ${STATUS_FR[c.status] ?? c.status}`);
  return `${parts.join(", ")} (status.claude.com${s.since ? `, depuis ${hhmm(s.since)}` : ""})`;
}

/** Is it time to tell Friday? Once per incident, after 30 minutes, and only if work failed during it. */
export function fridayDue(s: ClaudeStatus | undefined, failures: Failures, now: number): boolean {
  const since = s?.ok === false ? s.since : undefined;
  if (!since || s?.told === since || now - since < FRIDAY_AFTER) return false;
  return Object.values(failures).some((f) => f.at >= since - STATUS_TTL);
}

/** What Friday gets (she tells Badis). */
export function fridayText(s: ClaudeStatus, failures: Failures, now: number): string {
  const what = Object.values(failures)
    .filter((f) => f.at >= (s.since ?? 0) - STATUS_TTL)
    .map((f) => f.what);
  return (
    `[acr] Incident Claude depuis ${Math.round((now - (s.since ?? now)) / 60)} min : ${statusNote(s)}. ` +
    `Touchés : ${[...new Set(what)].join(", ")}. Ce n'est pas un bug de notre côté : acr attend la fin de l'incident au lieu de changer de compte. Préviens Badis.`
  );
}

// --- effects ---------------------------------------------------------------------------------

export function readStatus(): ClaudeStatus | undefined {
  try {
    return existsSync(STATUS_FILE) ? JSON.parse(readFileSync(STATUS_FILE, "utf8")) : undefined;
  } catch {
    return undefined;
  }
}

export function saveStatus(s: ClaudeStatus): void {
  ensureData();
  writeAtomic(STATUS_FILE, `${JSON.stringify(s)}\n`);
}

/** The public page, read with curl (5 s at most); null when it cannot be read. */
function fetchComponents(): Component[] | null {
  const r = spawnSync("curl", ["-fsS", "--max-time", "5", "-A", "acr", STATUS_URL], { encoding: "utf8" });
  if (r.status !== 0) return null;
  try {
    return parseComponents(JSON.parse(r.stdout));
  } catch {
    return null;
  }
}

/** Claude's status, read again only when the cached reading is older than 2 minutes. */
export function claudeStatus(now = Math.floor(Date.now() / 1000), fetch = fetchComponents): ClaudeStatus {
  const prev = readStatus();
  if (prev && now - prev.at < STATUS_TTL) return prev;
  const next = nextStatus(prev, fetch(), now);
  saveStatus(next);
  return next;
}

/** Is Claude known to be degraded right now? Cached reading only: never reads the page. */
export function knownDegraded(now = Math.floor(Date.now() / 1000)): ClaudeStatus | undefined {
  const s = readStatus();
  return s?.ok === false && now - s.at < 30 * 60 ? s : undefined;
}

/** Failures shown on the dashboard: session id (or orch:<name>) → when, what, why. */
export type Failures = Record<string, { at: number; what: string; note: string }>;

export function readFailures(now = Math.floor(Date.now() / 1000)): Failures {
  try {
    const all: Failures = existsSync(FAILURES_FILE) ? JSON.parse(readFileSync(FAILURES_FILE, "utf8")) : {};
    return Object.fromEntries(Object.entries(all).filter(([, f]) => f.at > now - FAILURE_KEEP));
  } catch {
    return {};
  }
}

export function recordFailure(id: string, what: string, note: string, now = Math.floor(Date.now() / 1000)): void {
  ensureData();
  writeAtomic(FAILURES_FILE, `${JSON.stringify({ ...readFailures(now), [id]: { at: now, what, note } })}\n`);
}
