// Gemini (Antigravity CLI, `agy`) as a second worker provider alongside Claude Code.
//
// Accounts come from Orca (`orca account list --json`), never by reading credentials or vault files.
// Quota is NOT read over the network: no `agy usage` call is made here (owner's local-only rule,
// and Google Teams trial accounts expose no live remaining quota anyway).
// Instead, acr tracks local daily token consumption per Antigravity account from each worker's own
// local `agy` transcripts (or JSON output), and marks an account full for 1 hour (GEMINI_FULL_HOLD_SEC)
// whenever a quota / rate-limit error appears in a worker's terminal or logs.
// Allowed models: `gemini-4-neon-high` (default), `gemini-4-neon-xhigh`, `gemini-4-carbon-high`.
// Never lower (no medium/low, no helium), and acr never switches the active Antigravity account
// while another Gemini session is running.
// Own homes (Badis, 2026-12-20): an account signed in its own agy home (~/.acr/agy/<id>/home, token in
// agy's private file there) runs beside any other session, like Claude's per-account config dirs.

import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { pidAlive } from "./admission.ts";
import { withLock } from "./approvals.ts";
import { unwrapUserRequest } from "./gemini-transcript.ts";
import { CHILD_LANGUAGE, isTrusted, orca, savePrompt, shq } from "./launch.ts";
import { COST_5H, matchesProject } from "./pick.ts";
import { DATA, HOME, writeAtomic } from "./store.ts";
import type { GeminiAccount, GeminiConfig, Provider, Session, Size } from "./types.ts";

const runAsync = promisify(execFile);

// Badis's rule (2026-12-19): Gemini workers may run only these three models, never lower.
export const GEMINI_MODEL = "gemini-4-neon-high";
export const GEMINI_MODELS = ["gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-carbon-high"] as const;
export type GeminiModel = (typeof GEMINI_MODELS)[number];
export const PROVIDERS: readonly Provider[] = ["claude", "gemini"];
// Measured 2026-12-20: Gemini Teams Premium quota refreshes within ~1 hour, not at local midnight.
export const GEMINI_FULL_HOLD_SEC = 3600;

const AGY_DIR = join(HOME, ".gemini", "antigravity-cli");
const AGY_SETTINGS_PATH = join(AGY_DIR, "settings.json");
const AGY_BRAIN_DIR = join(AGY_DIR, "brain");
const RUNNING_FILE = join(DATA, "gemini-running.json");
const LAUNCH_LOCK = join(DATA, "gemini-launch");
const USAGE_FILE = join(DATA, "gemini-usage.json");
const LIMITS_FILE = join(DATA, "gemini-limits.json");
const CHILD_ENV = "JARVIS_CHILD=1 ACR_ROLE=worker ACR_PROVIDER=gemini";
const USAGE_RETENTION_DAYS = 30;

export interface RunningGemini {
  id: string;
  account: string;
  pid: number;
  ts: number;
  profile?: boolean; // runs in its account's own agy folder, not on the shared login
}

export interface GeminiTokenCounts {
  tokens: number; // total tokens consumed (input + cacheRead + output)
  input: number;
  cacheRead: number;
  output: number;
}

export interface GeminiUsageSource {
  account: string;
  byDay: Record<string, GeminiTokenCounts>; // local YYYY-MM-DD -> counts
  convId?: string;
  mtimeMs?: number;
  size?: number;
}

export interface GeminiUsageStore {
  version: 1;
  sources: Record<string, GeminiUsageSource>; // keyed by "session:<id>" so syncing is idempotent
  daily: Record<string, Record<string, GeminiTokenCounts>>; // accountId -> local YYYY-MM-DD -> counts
  /** Non-acr conversations already inspected so unchanged files are skipped on O(1) stat (Finding 7). */
  ignored?: Record<string, { mtimeMs: number; size: number }>;
}

export interface GeminiFullMark {
  until: number; // epoch seconds when the full hold expires (markedAt + GEMINI_FULL_HOLD_SEC)
  markedAt: number; // epoch seconds when detected
  reason: string; // short matched error snippet
  sessionId?: string;
}

export type GeminiFullMap = Record<string, GeminiFullMark>;

export interface GeminiPickRequest {
  project: string;
  size: Size;
  account?: string;
  pins?: Record<string, string>;
  fullAccounts?: GeminiFullMap;
}

export type GeminiPickResult = { ok: true; account: GeminiAccount; switchAccount: boolean; reason: string } | { ok: false; reason: string };

/** Validate `--provider`; defaults to "claude" when omitted. */
export function parseProvider(value: string | undefined): Provider {
  if (value === undefined) return "claude";
  if (value === "claude" || value === "gemini") return value;
  throw new Error(`--provider must be one of ${PROVIDERS.join(", ")} (got "${value}")`);
}

/**
 * Resolve the model for a provider.
 * Claude defaults to "opus" and accepts any alias; Gemini accepts only the three allowed high/xhigh models.
 */
export function resolveModel(provider: Provider, rawModel: string | undefined): string {
  if (provider === "claude") return rawModel ?? "opus";
  if (rawModel === undefined) return GEMINI_MODEL;
  if ((GEMINI_MODELS as readonly string[]).includes(rawModel)) return rawModel;
  throw new Error(`Gemini provider only allows models ${GEMINI_MODELS.join(", ")} (got "${rawModel}")`);
}

/** Each allowed Gemini model encodes its fixed effort (`high` or `xhigh`); reject conflicting `--effort`. */
export function validateGeminiEffort(rawEffort: string | undefined, model: string = GEMINI_MODEL): void {
  if (rawEffort === undefined) return;
  const expected = model.endsWith("-xhigh") ? "xhigh" : "high";
  if (rawEffort !== expected) {
    throw new Error(`Gemini model "${model}" has fixed ${expected} effort; omit --effort (got "${rawEffort}")`);
  }
}

interface OrcaAntigravityAccount {
  id?: string;
  email?: string;
}

interface OrcaAccountListResult {
  antigravity?: {
    accounts?: OrcaAntigravityAccount[];
    activeAccountId?: string | null;
    chatAgySignedOut?: boolean;
  };
}

/**
 * Parse Orca's `account list --json` result into GeminiAccount records.
 * Uses a `gemini-` prefix on short ids so they never collide with Claude account ids.
 */
export function parseGeminiAccounts(orcaResult: unknown, cfg?: GeminiConfig): GeminiAccount[] {
  const ag = (orcaResult as OrcaAccountListResult | undefined)?.antigravity;
  const list = ag?.accounts ?? [];
  const activeId = ag?.activeAccountId ?? null;
  const signedOut = !!ag?.chatAgySignedOut;
  const seen = new Set<string>();
  const out: GeminiAccount[] = [];
  for (const raw of list) {
    if (!raw.id) continue;
    const local = String(raw.email ?? raw.id)
      .split("@")[0]
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20);
    const base = `gemini-${local || "acct"}`;
    let id = base;
    for (let n = 2; seen.has(id); n++) id = `${base.slice(0, 28)}-${n}`;
    seen.add(id);
    const active = raw.id === activeId;
    out.push({
      id,
      orcaId: raw.id,
      label: raw.email ?? id,
      email: raw.email,
      active,
      loggedIn: active ? !signedOut : true,
      projects: cfg?.projects?.[id] ?? ["*"],
    });
  }
  return out;
}

/** Why Gemini agents may not run (`gemini.off` in accounts.json), or undefined when they may. */
export function geminiOff(cfg?: GeminiConfig): string | undefined {
  return cfg?.off ? `Gemini agents were dropped by Badis (${cfg.off}); use a Claude account (no --provider)` : undefined;
}

/** Read Orca-managed Antigravity accounts synchronously (CLI commands). Returns [] if Orca is unavailable or Gemini is off. */
export function readGeminiAccounts(cfg?: GeminiConfig): GeminiAccount[] {
  if (cfg?.off) return [];
  try {
    return withGeminiProfiles(parseGeminiAccounts(orca(["account", "list"], 8000), cfg));
  } catch {
    return [];
  }
}

/** Read Orca-managed Antigravity accounts without blocking the event loop (for `facts.ts` / hub). */
export async function readGeminiAccountsAsync(cfg?: GeminiConfig): Promise<GeminiAccount[] | undefined> {
  if (cfg?.off) return [];
  try {
    const { stdout } = await runAsync("orca", ["account", "list", "--json"], { timeout: 8000, maxBuffer: 4 << 20 });
    const parsed = JSON.parse(stdout) as { ok?: boolean; result?: unknown };
    if (parsed.ok === false) return undefined;
    return withGeminiProfiles(parseGeminiAccounts(parsed.result, cfg));
  } catch {
    return undefined;
  }
}

function pinForGemini(pins: Record<string, string> | undefined, project: string, home: string): string | undefined {
  if (!pins) return undefined;
  let best: { len: number; id: string } | undefined;
  for (const [prefix, id] of Object.entries(pins)) {
    const p = prefix.startsWith("~/") ? home + prefix.slice(1) : prefix;
    if ((project === p || project.startsWith(p.endsWith("/") ? p : `${p}/`)) && (!best || p.length > best.len)) {
      best = { len: p.length, id };
    }
  }
  return best?.id;
}

/** Active Gemini sessions right now (open Orca terminals + live headless runs). */
export function runningGeminiSessions(
  sessions: Session[],
  liveTerminals: Set<string>,
  liveHeadless: RunningGemini[] = [],
): { id: string; account: string }[] {
  const active: { id: string; account: string }[] = [];
  for (const s of sessions) {
    if (s.provider !== "gemini" || s.geminiProfile) continue;
    if (s.mode === "terminal" && s.terminal && liveTerminals.has(s.terminal)) {
      active.push({ id: s.id, account: s.account });
    }
  }
  for (const h of liveHeadless) if (!h.profile) active.push({ id: h.id, account: h.account });
  return active;
}

/**
 * Choose which Antigravity account to run a Gemini worker on (pure function, tested in test/gemini.test.ts).
 *
 * Rules:
 * 1. Never switch the active Antigravity account while another Gemini session is running: `agy` shares
 *    one active login on the host, so switching would pull the account out from under a live session.
 *    While one runs, we keep using the active account (when eligible and not marked full) or refuse.
 * 2. Accounts marked full on a quota / rate-limit error stay skipped until their 1-hour hold expires.
 * 3. When no Gemini session is running: honor `--account` or a project pin; otherwise spread the load
 *    across eligible logged-in accounts by lowest 5 h weighted load, fewest 24 h launches, least recently
 *    used, and finally the currently active account (avoids unnecessary switches when tied).
 */
export function pickGemini(
  accounts: GeminiAccount[],
  sessions: Session[],
  liveTerminals: Set<string> | undefined,
  req: GeminiPickRequest,
  now: number,
  home: string,
  liveHeadless: RunningGemini[] = [],
): GeminiPickResult {
  if (!accounts.length) return { ok: false, reason: "no managed Antigravity accounts found in Orca" };

  const matchAccount = (selector: string): GeminiAccount | undefined =>
    accounts.find((a) => a.id === selector || a.orcaId === selector || (a.email && a.email === selector));
  const allowsProject = (a: GeminiAccount) => a.projects.some((g) => matchesProject(g, req.project, home));
  const fullMark = (a: GeminiAccount): GeminiFullMark | undefined => {
    const m = req.fullAccounts?.[a.id];
    return m && m.until > now ? m : undefined;
  };

  const running = runningGeminiSessions(sessions, liveTerminals ?? new Set(), liveHeadless);
  const pinned = pinForGemini(req.pins, req.project, home);
  const pinnedAccount = pinned ? matchAccount(pinned) : undefined;

  /** Rule 3 over `pool` (no shared-login session in the way). */
  const freePick = (pool: GeminiAccount[]): GeminiPickResult => {
    if (req.account) {
      const a = matchAccount(req.account);
      if (!a) return { ok: false, reason: `unknown Gemini account "${req.account}"` };
      if (!a.loggedIn) return { ok: false, reason: `Gemini account "${a.id}" is not logged in` };
      if (!allowsProject(a)) return { ok: false, reason: `Gemini account "${a.id}" may not serve ${req.project}` };
      const full = fullMark(a);
      if (full) return { ok: false, reason: `Gemini account "${a.id}" is marked full until ${hhmm(full.until)} (${full.reason})` };
      return { ok: true, account: a, switchAccount: !a.active, reason: "forced by caller" };
    }

    if (pinned) {
      const a = pinnedAccount;
      if (!a) return { ok: false, reason: `project is pinned to unknown Gemini account "${pinned}"` };
      if (!a.loggedIn) return { ok: false, reason: `pinned Gemini account "${a.id}" is not logged in` };
      if (!allowsProject(a)) return { ok: false, reason: `pinned Gemini account "${a.id}" may not serve ${req.project}` };
      const full = fullMark(a);
      if (full) return { ok: false, reason: `pinned Gemini account "${a.id}" is marked full until ${hhmm(full.until)} (${full.reason})` };
      return { ok: true, account: a, switchAccount: !a.active, reason: "pinned to this project" };
    }

    const allowed = pool.filter((a) => a.loggedIn && allowsProject(a));
    if (!allowed.length) return { ok: false, reason: `no logged-in Gemini account may serve ${req.project}` };
    const skippedFull: { a: GeminiAccount; full: GeminiFullMark }[] = [];
    const eligible: GeminiAccount[] = [];
    for (const a of allowed) {
      const full = fullMark(a);
      if (full) skippedFull.push({ a, full });
      else eligible.push(a);
    }
    if (!eligible.length) {
      const soonest = Math.min(...skippedFull.map((x) => x.full.until));
      return {
        ok: false,
        reason: `every eligible Gemini account is full until ${hhmm(soonest)} (${skippedFull.map((x) => `${x.a.id} until ${hhmm(x.full.until)}`).join(", ")})`,
      };
    }

    const geminiSessions = sessions.filter((s) => s.provider === "gemini");
    const stats = eligible.map((a) => {
      const mine = geminiSessions.filter((s) => s.account === a.id);
      const recent5h = mine.filter((s) => s.ts > now - 5 * 3600);
      const recent24h = mine.filter((s) => s.ts > now - 24 * 3600);
      const load5h = recent5h.reduce((sum, s) => sum + (COST_5H[s.size] ?? COST_5H.m), 0);
      const lastUsed = mine.reduce((max, s) => Math.max(max, s.ts), 0);
      return { a, load5h, count5h: recent5h.length, count24h: recent24h.length, lastUsed };
    });

    stats.sort(
      (x, y) =>
        x.load5h - y.load5h ||
        x.count24h - y.count24h ||
        x.lastUsed - y.lastUsed ||
        Number(y.a.active) - Number(x.a.active) ||
        x.a.id.localeCompare(y.a.id),
    );

    const best = stats[0];
    const baseWhy =
      best.count24h === 0
        ? "least recent Gemini load (0 launches in 24h)"
        : `least recent Gemini load (${best.count5h} in 5h, ${best.count24h} in 24h)`;
    const why = skippedFull.length
      ? `${baseWhy}; skipped: ${skippedFull.map((x) => `${x.a.id} full until ${hhmm(x.full.until)}`).join(", ")}`
      : baseWhy;
    return { ok: true, account: best.a, switchAccount: !best.a.active, reason: why };
  };

  // Accounts signed in their own agy folder never share a login: pick among them freely, whatever runs.
  const own = accounts.filter((a) => a.profile);
  const shared = accounts.filter((a) => !a.profile);
  const target = req.account ? matchAccount(req.account) : pinnedAccount;
  if (own.length && (!target || target.profile)) {
    const r = freePick(own);
    if (r.ok) return { ...r, switchAccount: false };
    if (target || !shared.length) return r;
  }
  if (!shared.length) return { ok: false, reason: "no Gemini account available" };
  const liveUnknown = liveTerminals === undefined;

  if (running.length || liveUnknown) {
    const whyLocked = liveUnknown ? "cannot verify live Orca terminals; refusing to switch Antigravity account" : undefined;
    const locked = shared.find((a) => a.active) ?? (running.length ? shared.find((a) => a.id === running[0].account) : undefined);
    if (!locked) {
      return {
        ok: false,
        reason: whyLocked ?? "a Gemini session is running on an unknown account; wait for it to finish",
      };
    }
    if (req.account) {
      const wanted = matchAccount(req.account);
      if (!wanted) return { ok: false, reason: `unknown Gemini account "${req.account}"` };
      if (wanted.id !== locked.id) {
        return {
          ok: false,
          reason: whyLocked ?? `cannot switch Antigravity account to "${wanted.id}" while a Gemini session is running on "${locked.id}"`,
        };
      }
    }
    if (pinned) {
      if (!pinnedAccount) return { ok: false, reason: `project is pinned to unknown Gemini account "${pinned}"` };
      if (pinnedAccount.id !== locked.id) {
        return {
          ok: false,
          reason:
            whyLocked ??
            `project is pinned to "${pinnedAccount.id}", but a Gemini session is running on "${locked.id}"; wait for it to finish`,
        };
      }
    }
    if (!locked.loggedIn) return { ok: false, reason: `active Gemini account "${locked.id}" is signed out` };
    const lockedFull = fullMark(locked);
    if (lockedFull) {
      return {
        ok: false,
        reason:
          whyLocked ??
          `active Gemini account "${locked.id}" is marked full until ${hhmm(lockedFull.until)} (${lockedFull.reason}); wait for running session to finish`,
      };
    }
    if (!allowsProject(locked)) {
      return {
        ok: false,
        reason: whyLocked ?? `a Gemini session is running on "${locked.id}" (not allowed on ${req.project}); wait for it to finish`,
      };
    }
    return {
      ok: true,
      account: locked,
      switchAccount: false,
      reason: liveUnknown
        ? "keeping active account while Orca live terminals could not be verified"
        : "keeping active account while another Gemini session runs",
    };
  }

  return freePick(shared);
}

/** Switch Orca's active Antigravity account before launching a Gemini worker. */
export function selectGeminiAccount(account: GeminiAccount): void {
  orca(["account", "select", "--agent", "antigravity", "--account", account.orcaId], 8000);
}

// --- local daily token usage & rate-limit tracking -------------------------------------------

const hhmm = (epochSec: number) => new Date(epochSec * 1000).toTimeString().slice(0, 5);

/** Local calendar day key ("YYYY-MM-DD") for an epoch timestamp in seconds. */
export function localDateKey(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Epoch seconds of the next local midnight (00:00:00 of the following local calendar day). */
export function nextLocalMidnight(nowSec: number): number {
  const d = new Date(nowSec * 1000);
  d.setHours(24, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

/** Honest French display string for local daily Gemini consumption (no fake remaining quota). */
export function geminiUsageLabel(tokensToday: number): string {
  return `utilisé aujourd'hui : ${Math.max(0, Math.round(tokensToday))} tokens`;
}

// Patterns for genuine Gemini / Antigravity quota or rate-limit errors.
// Kept specific so ordinary docs, commit messages ("mark rate-limited accounts"), diffs or code never false-trigger.
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`, "g");
const GEMINI_QUOTA_PATTERNS: readonly RegExp[] = [
  /\bRESOURCE_EXHAUSTED\b/,
  /\b(?:http|status|code|error)\s*[:(]?\s*429\b/i,
  /\b429\s+too\s+many\s+requests\b/i,
  /\bquota\s+(?:exceeded|exhausted|depleted|limit\s+(?:reached|exceeded))\b/i,
  /\bexceeded\s+(?:your|the)\s+(?:current\s+|daily\s+)?quota\b/i,
  /\brate[\s-]limit(?:ing)?\s+(?:exceeded|reached|hit)\b/i,
  /\b(?:hit|reached)\s+(?:your|the)\s+(?:daily\s+)?(?:rate|usage|quota)\s+limit\b/i,
  /\b(?:daily|account)\s+(?:quota|usage)\s+limit\s+(?:reached|exceeded)\b/i,
];
// On a TUI screen, briefs, diffs, git logs, tables and code snippets appear verbatim: skip those lines
// and require an error/status-shaped line so prose or code mentioning quota strings never trips the block.
const SCREEN_SKIP_LINE =
  /^\s*(?:[>❯│|+\-#•●○]|\/\/|\/\*|\*|[0-9a-f]{7,40}\s|(?:const|let|var|function|return|import|export|assert\.|test\())/;
const SCREEN_ERROR_LEAD =
  /^(?:error|err|fatal|failed|api error|rpc error|status|http|⚠|✗|✖|×|you(?:'ve| have)\s+(?:exceeded|hit|reached)|rate[\s-]limit\s+(?:exceeded|reached|hit)|quota\s+(?:exceeded|exhausted|depleted)|daily\s+(?:quota|usage)\s+limit)\b/i;

/**
 * Detect a quota / rate-limit error in a Gemini worker's terminal output, headless stderr/stdout,
 * or log text. When `opts.screen` is true (scanning a live TUI screen), skips prompt/diff/code/git
 * lines and requires an error-shaped line to avoid false positives (Finding 2).
 */
export function detectGeminiQuotaError(text: string, opts: { screen?: boolean } = {}): string | undefined {
  const clean = text.replace(ANSI_RE, "");
  for (const rawLine of clean.split(/\r?\n/)) {
    if (opts.screen && SCREEN_SKIP_LINE.test(rawLine)) continue;
    const line = rawLine.trim().replace(/\s+/g, " ");
    if (!line) continue;
    if (opts.screen && !SCREEN_ERROR_LEAD.test(line)) continue;
    for (const re of GEMINI_QUOTA_PATTERNS) {
      if (re.test(line)) return line.slice(0, 120);
    }
  }
  return undefined;
}

const emptyCounts = (): GeminiTokenCounts => ({ tokens: 0, input: 0, cacheRead: 0, output: 0 });
const addCounts = (a: GeminiTokenCounts, b: GeminiTokenCounts): GeminiTokenCounts => ({
  tokens: a.tokens + b.tokens,
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  output: a.output + b.output,
});

function nonNegInt(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function countsFromObject(obj: Record<string, unknown>, allowGeneric: boolean): GeminiTokenCounts | null {
  const input = nonNegInt(
    obj.input_tokens ??
      obj.inputTokens ??
      obj.prompt_tokens ??
      obj.promptTokenCount ??
      (allowGeneric ? (obj.input ?? obj.prompt) : undefined),
  );
  const cacheRead = nonNegInt(
    obj.cache_read_tokens ??
      obj.cacheReadTokens ??
      obj.cached_content_token_count ??
      obj.cachedContentTokenCount ??
      (allowGeneric ? (obj.cached ?? obj.cacheRead) : undefined),
  );
  const output = nonNegInt(
    obj.output_tokens ??
      obj.outputTokens ??
      obj.completion_tokens ??
      obj.candidatesTokenCount ??
      (allowGeneric ? (obj.output ?? obj.candidates) : undefined),
  );
  const total = nonNegInt(obj.total_tokens ?? obj.totalTokens ?? obj.totalTokenCount ?? (allowGeneric ? obj.total : undefined));
  const sum = input + cacheRead + output;
  if (sum > 0) return { tokens: sum, input, cacheRead, output };
  if (total > 0) return { tokens: total, input: 0, cacheRead: 0, output: 0 };
  return null;
}

/**
 * Extract token usage from `agy`'s JSON or NDJSON output (`--output-format json` / `stream-json`).
 * Returns null if the string is not JSON or carries no explicit token usage fields (ordinary
 * business JSON with generic keys like `total`/`input`/`output` is ignored).
 */
export function parseGeminiJsonUsage(raw: string): GeminiTokenCounts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const extractFromEntry = (entry: unknown): GeminiTokenCounts | null => {
    if (!entry || typeof entry !== "object") return null;
    const o = entry as Record<string, unknown>;
    for (const key of ["usage", "tokenUsage", "token_usage", "usageMetadata", "metrics"]) {
      const sub = o[key];
      if (sub && typeof sub === "object") {
        const c = countsFromObject(sub as Record<string, unknown>, true);
        if (c) return c;
      }
    }
    const stats = o.stats as { models?: Record<string, { tokens?: Record<string, unknown> }> } | undefined;
    if (stats?.models && typeof stats.models === "object") {
      let acc = emptyCounts();
      for (const m of Object.values(stats.models)) {
        const c = m?.tokens && typeof m.tokens === "object" ? countsFromObject(m.tokens, true) : null;
        if (c) acc = addCounts(acc, c);
      }
      if (acc.tokens > 0) return acc;
    }
    return countsFromObject(o, false);
  };

  // Single JSON document first.
  try {
    return extractFromEntry(JSON.parse(trimmed));
  } catch {
    // Fall through to NDJSON (`stream-json`).
  }

  let acc = emptyCounts();
  let resultUsage: GeminiTokenCounts | null = null;
  for (const line of trimmed.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("{")) continue;
    try {
      const obj = JSON.parse(l) as Record<string, unknown>;
      const c = extractFromEntry(obj);
      if (!c) continue;
      if (obj.type === "result" || obj.type === "summary") resultUsage = c;
      else acc = addCounts(acc, c);
    } catch {
      // ignore non-JSON lines
    }
  }
  if (resultUsage && resultUsage.tokens > 0) return resultUsage;
  return acc.tokens > 0 ? acc : null;
}

export interface ParsedGeminiTranscript {
  agentId?: string;
  firstUserPrompt?: string;
  firstUserAt?: number;
  byDay: Record<string, GeminiTokenCounts>;
  quotaError?: { at: number; reason: string };
}

function stripUserRequestWrapper(content: string): string {
  return unwrapUserRequest(content);
}

function parseIsoEpoch(ts: unknown): number | undefined {
  if (typeof ts !== "string") return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

/**
 * Parse an Antigravity CLI `transcript.jsonl` file (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`).
 * Sums `PLANNER_RESPONSE` token counts per local day (deduplicated by `step_index`) and inspects error entries
 * for quota / rate-limit errors (ignoring normal prompt and tool output text to avoid false positives).
 */
export function parseGeminiTranscript(jsonlText: string, fallbackTs = Math.floor(Date.now() / 1000)): ParsedGeminiTranscript {
  let agentId: string | undefined;
  let firstUserPrompt: string | undefined;
  let firstUserAt: number | undefined;
  const plannerSteps = new Map<string, { day: string; counts: GeminiTokenCounts }>();
  let quotaError: { at: number; reason: string } | undefined;

  const lines = jsonlText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // partial line while agy writes
    }
    const type = typeof e.type === "string" ? e.type : "";
    const status = typeof e.status === "string" ? e.status : "";
    const at = parseIsoEpoch(e.created_at) ?? fallbackTs;

    if (type === "USER_INPUT" && firstUserPrompt === undefined && typeof e.content === "string") {
      firstUserPrompt = stripUserRequestWrapper(e.content);
      firstUserAt = at;
      const m = /^Agent ID:\s*([a-zA-Z0-9_-]+)\s*$/m.exec(firstUserPrompt);
      if (m) agentId = m[1];
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      const c = countsFromObject(e, false);
      if (c) {
        const key = typeof e.step_index === "number" ? `step:${e.step_index}` : `line:${i}`;
        plannerSteps.set(key, { day: localDateKey(at), counts: c });
      }
    }

    // Only inspect genuine model/API error entries for quota errors, never USER_INPUT, SYSTEM_MESSAGE, or tool outputs (GENERIC).
    const isModelOrErrorType = type === "PLANNER_RESPONSE" || type.includes("ERROR") || type === "";
    const hasErrorField = e.error !== undefined && e.error !== null && e.error !== "";
    const isErrorEntry = isModelOrErrorType && (status === "ERROR" || type.includes("ERROR") || hasErrorField);
    if (isErrorEntry) {
      const parts: string[] = [];
      if (typeof e.error === "string") parts.push(e.error);
      else if (e.error && typeof e.error === "object") {
        const errObj = e.error as Record<string, unknown>;
        if (typeof errObj.message === "string") parts.push(errObj.message);
        if (typeof errObj.status === "string") parts.push(errObj.status);
        if (typeof errObj.code === "number" || typeof errObj.code === "string") parts.push(`code ${errObj.code}`);
        parts.push(JSON.stringify(e.error));
      }
      if (typeof e.message === "string") parts.push(e.message);
      if (typeof e.content === "string") parts.push(e.content);
      const found = detectGeminiQuotaError(parts.join("\n"));
      if (found && (!quotaError || at >= quotaError.at)) quotaError = { at, reason: found };
    }
  }

  const byDay: Record<string, GeminiTokenCounts> = {};
  for (const { day, counts } of plannerSteps.values()) {
    byDay[day] = byDay[day] ? addCounts(byDay[day], counts) : counts;
  }
  return { agentId, firstUserPrompt, firstUserAt, byDay, quotaError };
}

function emptyUsageStore(): GeminiUsageStore {
  return { version: 1, sources: {}, daily: {}, ignored: {} };
}

function recomputeDaily(sources: Record<string, GeminiUsageSource>, cutoffDay: string): Record<string, Record<string, GeminiTokenCounts>> {
  const daily: Record<string, Record<string, GeminiTokenCounts>> = {};
  for (const src of Object.values(sources)) {
    for (const [day, counts] of Object.entries(src.byDay)) {
      if (day < cutoffDay || counts.tokens <= 0) continue;
      daily[src.account] ??= {};
      daily[src.account][day] = daily[src.account][day] ? addCounts(daily[src.account][day], counts) : { ...counts };
    }
  }
  return daily;
}

/** Read `~/.acr/gemini-usage.json` (fast local read, safe for `acr hub serve`). */
export function loadGeminiUsage(file = USAGE_FILE): GeminiUsageStore {
  if (!existsSync(file)) return emptyUsageStore();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<GeminiUsageStore>;
    return {
      version: 1,
      sources: parsed.sources && typeof parsed.sources === "object" ? parsed.sources : {},
      daily: parsed.daily && typeof parsed.daily === "object" ? parsed.daily : {},
      ignored: parsed.ignored && typeof parsed.ignored === "object" ? parsed.ignored : {},
    };
  } catch {
    return emptyUsageStore();
  }
}

/** Tokens recorded today (local date) for each Antigravity account. */
export function geminiTokensTodayMap(store: GeminiUsageStore, nowSec: number): Record<string, number> {
  const today = localDateKey(nowSec);
  const out: Record<string, number> = {};
  for (const [account, byDay] of Object.entries(store.daily)) {
    out[account] = byDay[today]?.tokens ?? 0;
  }
  return out;
}

/**
 * Record local token usage for an account under `sourceId` (idempotent per sourceId: re-recording the
 * same session replaces its counts rather than double-counting).
 */
export function recordGeminiTokens(
  account: string,
  sourceId: string,
  byDay: Record<string, GeminiTokenCounts>,
  nowSec: number,
  opts: { mtimeMs?: number; size?: number; file?: string } = {},
): GeminiUsageStore {
  const file = opts.file ?? USAGE_FILE;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const cutoffDay = localDateKey(nowSec - USAGE_RETENTION_DAYS * 86400);
  const prunedByDay: Record<string, GeminiTokenCounts> = {};
  for (const [day, counts] of Object.entries(byDay)) {
    if (day >= cutoffDay && counts.tokens > 0) prunedByDay[day] = counts;
  }
  return (
    withLock(file, () => {
      const store = loadGeminiUsage(file);
      store.sources[sourceId] = {
        account,
        byDay: prunedByDay,
        ...(opts.mtimeMs !== undefined ? { mtimeMs: opts.mtimeMs } : {}),
        ...(opts.size !== undefined ? { size: opts.size } : {}),
      };
      store.daily = recomputeDaily(store.sources, cutoffDay);
      writeAtomic(file, JSON.stringify(store));
      return store;
    }) ?? loadGeminiUsage(file)
  );
}

/** Read active full marks from `~/.acr/gemini-limits.json` (expired marks are filtered out). */
export function loadGeminiFull(nowSec: number, file = LIMITS_FILE): GeminiFullMap {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as GeminiFullMap;
    if (!parsed || typeof parsed !== "object") return {};
    const active: GeminiFullMap = {};
    for (const [id, mark] of Object.entries(parsed)) {
      if (mark && typeof mark.until === "number" && mark.until > nowSec) active[id] = mark;
    }
    return active;
  } catch {
    return {};
  }
}

/**
 * Mark an Antigravity account full for `GEMINI_FULL_HOLD_SEC` (1 hour) after a quota / rate-limit
 * error. Expired entries are pruned on write.
 */
export function markGeminiAccountFull(
  account: string,
  nowSec: number,
  reason: string,
  sessionId?: string,
  file = LIMITS_FILE,
): GeminiFullMark {
  const until = nowSec + GEMINI_FULL_HOLD_SEC;
  const mark: GeminiFullMark = { until, markedAt: nowSec, reason: reason.slice(0, 120), ...(sessionId ? { sessionId } : {}) };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  withLock(file, () => {
    const current = loadGeminiFull(nowSec, file);
    if (!current[account] || current[account].until < until) {
      current[account] = mark;
      writeAtomic(file, JSON.stringify(current));
    }
  });
  return mark;
}

/**
 * Sync local Gemini token usage and transcript quota errors from Antigravity's local `brain` directory.
 * Matches each conversation's `transcript.jsonl` to an acr Gemini session by its embedded `Agent ID:`
 * header (or exact saved prompt within +/- 15 min) and caches `(mtimeMs, size)` so unchanged transcripts
 * are skipped without re-reading.
 */
export function syncGeminiUsage(
  sessions: Session[],
  nowSec: number,
  opts: { brainDir?: string; promptsDir?: string; usageFile?: string; limitsFile?: string } = {},
): { usage: GeminiUsageStore; markedFull: { account: string; reason: string; until: number }[] } {
  const brainDir = opts.brainDir ?? AGY_BRAIN_DIR;
  const promptsDir = opts.promptsDir ?? join(DATA, "prompts");
  const usageFile = opts.usageFile ?? USAGE_FILE;
  const limitsFile = opts.limitsFile ?? LIMITS_FILE;

  const store = loadGeminiUsage(usageFile);
  const markedFull: { account: string; reason: string; until: number }[] = [];
  const geminiSessions = sessions.filter((s) => s.provider === "gemini");
  if (!geminiSessions.length || !existsSync(brainDir)) return { usage: store, markedFull };

  const byId = new Map(geminiSessions.map((s) => [s.id, s]));
  const promptCache = new Map<string, string | null>();
  const savedPrompt = (id: string): string | null => {
    if (promptCache.has(id)) return promptCache.get(id) ?? null;
    const p = join(promptsDir, `${id}.md`);
    const text = existsSync(p) ? readFileSync(p, "utf8").trim() : null;
    promptCache.set(id, text);
    return text;
  };

  // Cache by conversation id too so unmatched non-acr conversations are not re-read every tick (Finding 7).
  const cutoffSec = nowSec - USAGE_RETENTION_DAYS * 86400;
  const cutoffDay = localDateKey(cutoffSec);
  const updates = new Map<string, GeminiUsageSource>();
  const ignoredUpdates = new Map<string, { mtimeMs: number; size: number }>();
  const matchedConvs = new Set<string>();

  let dirs: string[];
  try {
    dirs = readdirSync(brainDir);
  } catch {
    return { usage: store, markedFull };
  }

  for (const convId of dirs) {
    const file = join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
    if (!existsSync(file)) continue;
    let st: { mtimeMs: number; size: number };
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    if (st.mtimeMs / 1000 < cutoffSec || st.size === 0) continue;

    // Fast path: already matched to a session or previously ruled out as non-acr, and unchanged on disk.
    const cached = Object.values(store.sources).find((v) => v.convId === convId && v.mtimeMs === st.mtimeMs && v.size === st.size);
    if (cached) continue;
    const ignored = store.ignored?.[convId];
    if (ignored && ignored.mtimeMs === st.mtimeMs && ignored.size === st.size) continue;

    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const parsed = parseGeminiTranscript(text, Math.floor(st.mtimeMs / 1000));
    let matched: Session | undefined = parsed.agentId ? byId.get(parsed.agentId) : undefined;
    if (!matched && parsed.firstUserPrompt) {
      const refAt = parsed.firstUserAt ?? Math.floor(st.mtimeMs / 1000);
      const fp = parsed.firstUserPrompt;
      matched = geminiSessions.find((s) => {
        if (Math.abs(s.ts - refAt) > 900) return false;
        const saved = savedPrompt(s.id);
        return saved === fp || (fp.length >= 200 && !!saved?.startsWith(fp));
      });
    }
    if (!matched) {
      ignoredUpdates.set(convId, { mtimeMs: st.mtimeMs, size: st.size });
      continue;
    }
    matchedConvs.add(convId);

    const sourceId = `session:${matched.id}`;
    const prev = store.sources[sourceId];
    if (!prev || prev.convId !== convId || prev.mtimeMs !== st.mtimeMs || prev.size !== st.size) {
      const pruned: Record<string, GeminiTokenCounts> = {};
      for (const [day, counts] of Object.entries(parsed.byDay)) {
        if (day >= cutoffDay && counts.tokens > 0) pruned[day] = counts;
      }
      updates.set(sourceId, { account: matched.account, byDay: pruned, convId, mtimeMs: st.mtimeMs, size: st.size });
    }

    // If a quota / rate-limit error happened within GEMINI_FULL_HOLD_SEC in this worker's transcript, mark its account full.
    if (parsed.quotaError && parsed.quotaError.at + GEMINI_FULL_HOLD_SEC > nowSec) {
      const mark = markGeminiAccountFull(matched.account, parsed.quotaError.at, parsed.quotaError.reason, matched.id, limitsFile);
      markedFull.push({ account: matched.account, reason: mark.reason, until: mark.until });
    }
  }

  if (!updates.size && !ignoredUpdates.size) return { usage: store, markedFull };

  mkdirSync(dirname(usageFile), { recursive: true, mode: 0o700 });
  const updated =
    withLock(usageFile, () => {
      const fresh = loadGeminiUsage(usageFile);
      for (const [k, v] of updates) fresh.sources[k] = v;
      const nextIgnored: Record<string, { mtimeMs: number; size: number }> = {};
      for (const [k, v] of Object.entries(fresh.ignored ?? {})) {
        if (v.mtimeMs / 1000 >= cutoffSec && !matchedConvs.has(k)) nextIgnored[k] = v;
      }
      for (const [k, v] of ignoredUpdates) nextIgnored[k] = v;
      fresh.ignored = nextIgnored;
      fresh.daily = recomputeDaily(fresh.sources, cutoffDay);
      writeAtomic(usageFile, JSON.stringify(fresh));
      return fresh;
    }) ?? loadGeminiUsage(usageFile);
  return { usage: updated, markedFull };
}

type SeenQuotaScreens = Record<string, { hash: string; day: string }>;

/** Side file next to `limitsFile` remembering which terminal screen hash already triggered a full mark per session. */
function geminiScreenStateFile(limitsFile: string): string {
  return limitsFile.endsWith(".json") ? `${limitsFile.slice(0, -5)}-screens.json` : `${limitsFile}.screens.json`;
}

function loadSeenQuotaScreens(file: string): SeenQuotaScreens {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as SeenQuotaScreens;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function screenHash(tail: string[]): string {
  const normalized = tail
    .map((line) => line.replace(ANSI_RE, "").trimEnd())
    .join("\n")
    .trimEnd();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 32);
}

/**
 * Inspect live Gemini worker terminals started today for genuine quota / rate-limit error lines
 * and mark affected accounts full for `GEMINI_FULL_HOLD_SEC` (1 hour). Finding 2: skips terminals
 * from previous calendar days so `--keep-open` terminals never re-block a freshly reset account
 * on a later day, and remembers per session the screen hash that triggered a mark so an idle
 * terminal still showing an old quota dialog never re-marks the account after the 1-hour hold
 * expires — only a new screen (different tail) with a quota error triggers a new mark.
 */
export function checkGeminiTerminalQuotaErrors(
  sessions: Session[],
  live: Set<string>,
  nowSec: number,
  readScreen: (handle: string) => string[] = (handle) =>
    orca(["terminal", "read", "--terminal", handle, "--screen"], 4000).terminal?.tail ?? [],
  limitsFile = LIMITS_FILE,
): { sessionId: string; account: string; reason: string; until: number }[] {
  const hits: { sessionId: string; account: string; reason: string; until: number }[] = [];
  const today = localDateKey(nowSec);
  const alreadyFull = loadGeminiFull(nowSec, limitsFile);
  const screensFile = geminiScreenStateFile(limitsFile);
  const seenScreens = loadSeenQuotaScreens(screensFile);
  const newSeen: SeenQuotaScreens = {};
  for (const s of sessions) {
    if (s.provider !== "gemini" || s.mode !== "terminal" || !s.terminal || !live.has(s.terminal)) continue;
    if (localDateKey(s.ts) !== today) continue;
    const existingMark = alreadyFull[s.account];
    if (existingMark && (existingMark.sessionId !== s.id || seenScreens[s.id])) continue;
    let tail: string[];
    try {
      tail = readScreen(s.terminal);
    } catch {
      continue;
    }
    const hash = screenHash(tail);
    if (seenScreens[s.id]?.hash === hash) continue;
    const reason = detectGeminiQuotaError(tail.join("\n"), { screen: true });
    if (!reason) continue;
    seenScreens[s.id] = { hash, day: today };
    newSeen[s.id] = { hash, day: today };
    // Already marked full (e.g. via transcript sync) for this session: remember its screen hash
    // so the same idle dialog will not re-mark once the 1-hour hold expires.
    if (existingMark) continue;
    const mark = markGeminiAccountFull(s.account, nowSec, reason, s.id, limitsFile);
    alreadyFull[s.account] = mark;
    hits.push({ sessionId: s.id, account: s.account, reason: mark.reason, until: mark.until });
  }
  if (Object.keys(newSeen).length) {
    mkdirSync(dirname(screensFile), { recursive: true, mode: 0o700 });
    withLock(screensFile, () => {
      const fresh = loadSeenQuotaScreens(screensFile);
      const next: SeenQuotaScreens = {};
      for (const [id, entry] of Object.entries(fresh)) {
        if (entry && entry.day === today) next[id] = entry;
      }
      Object.assign(next, newSeen);
      writeAtomic(screensFile, JSON.stringify(next));
    });
  }
  return hits;
}

/**
 * Pure decision helper for `acr notify` on a Gemini worker (Finding 8):
 * - Any quota mark (freshly detected OR already recorded for this session by `refresh-facts`) or
 *   transcript `blocked` turn end turns the notification into `"blocked"`;
 * - A `"done"` event before the transcript closed a turn is skipped (kept `"working"`), preventing
 *   premature notifications when Orca emits `"done"` right as the terminal opens.
 */
export function resolveGeminiNotifyOutcome(opts: {
  state: string;
  sessionId: string;
  quotaHitReason?: string;
  fullAccounts: GeminiFullMap;
  turnEnd: { end: "done" | "blocked"; turn: string } | null;
}): { action: "notify"; told: string; turn?: string; quotaReason?: string } | { action: "skip"; reason: string } {
  const existingMark = Object.values(opts.fullAccounts).find((m) => m.sessionId === opts.sessionId);
  const quotaReason = opts.quotaHitReason ?? existingMark?.reason;
  if (quotaReason || opts.turnEnd?.end === "blocked") {
    return { action: "notify", told: "blocked", turn: opts.turnEnd?.turn, quotaReason };
  }
  if (opts.state === "done") {
    if (!opts.turnEnd) return { action: "skip", reason: "skipped: turn not closed in the transcript" };
    return { action: "notify", told: opts.turnEnd.end, turn: opts.turnEnd.turn };
  }
  return { action: "notify", told: opts.state, turn: opts.turnEnd?.turn };
}

// --- own agy folder per account -------------------------------------------------------------

/** Where each Gemini account's own agy home lives (0700). */
export const AGY_PROFILES = join(DATA, "agy");
/** Written by `acr gemini-profiles` once `agy login --status` succeeds in that home. */
const PROFILE_MARK = ".acr-signed-in";
/** agy's own login files (kept in each account's home, never linked). */
const isAgyToken = (name: string) => name.startsWith("antigravity-oauth-token");
/** Per-process state and logs of the shared ~/.gemini/antigravity-cli, never linked into an account home. */
const PROFILE_PRIVATE = new Set([
  "daemon",
  "log",
  "cli.log",
  "crashes",
  "persistent_terminals",
  "presence",
  "plugin_cli_shims",
  "jetski_state.pbtxt",
  "installation_id",
]);

export function geminiProfileDir(id: string, root = AGY_PROFILES): string {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`invalid Gemini account id ${id}`);
  return join(root, id);
}

/**
 * agy keeps its login under `$HOME/.gemini/antigravity-cli` (it ignores ANTIGRAVITY_APP_DATA_DIR,
 * checked 2026-12-20), so each account gets its own HOME: links to the real home's entries, and its
 * own login file. `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` keeps agy off the shared keychain login.
 */
export function geminiProfileHome(id: string, root = AGY_PROFILES): string {
  return join(geminiProfileDir(id, root), "home");
}

export function geminiProfileEnv(id: string, root = AGY_PROFILES): Record<string, string> {
  return { HOME: geminiProfileHome(id, root), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };
}

/** Same, as shell assignments to put before `agy`. */
export function geminiProfilePrefix(id: string, root = AGY_PROFILES): string {
  return Object.entries(geminiProfileEnv(id, root))
    .map(([k, v]) => `${k}=${shq(v)}`)
    .join(" ");
}

/** Marks accounts whose own home is signed in (`profile: true`). */
export function withGeminiProfiles(accounts: GeminiAccount[], root = AGY_PROFILES): GeminiAccount[] {
  return accounts.map((a) => (existsSync(join(geminiProfileDir(a.id, root), PROFILE_MARK)) ? { ...a, profile: true } : a));
}

function linkMissing(fromDir: string, toDir: string, skip: (name: string) => boolean): string[] {
  const linked: string[] = [];
  if (!existsSync(fromDir)) return linked;
  mkdirSync(toDir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(fromDir)) {
    if (skip(name)) continue;
    const target = join(toDir, name);
    try {
      lstatSync(target);
      continue; // already there (a link, or the account's own file)
    } catch {
      symlinkSync(join(fromDir, name), target);
      linked.push(name);
    }
  }
  return linked;
}

/**
 * Build an account's home: every entry of the real home linked, except `.gemini`, rebuilt one level down
 * so that `.gemini/antigravity-cli` shares conversations, brain and settings (resume works on any account,
 * usage keeps one place) but keeps its own login file. Safe to run again: new entries get linked.
 */
export function linkGeminiProfile(home: string, realHome = HOME): string[] {
  const shared = join(realHome, ".gemini", "antigravity-cli");
  return [
    ...linkMissing(realHome, home, (n) => n === ".gemini"),
    ...linkMissing(join(realHome, ".gemini"), join(home, ".gemini"), (n) => n === "antigravity-cli"),
    ...linkMissing(
      shared,
      join(home, ".gemini", "antigravity-cli"),
      (n) => PROFILE_PRIVATE.has(n) || isAgyToken(n) || n.startsWith("settings.json.bak"),
    ),
  ];
}

/**
 * Check every account home (`agy login --status` there), set or clear its mark and link new entries.
 * Homes are created when Badis's account is signed in there; this never signs in by itself.
 */
export function refreshGeminiProfiles(accounts: GeminiAccount[], root = AGY_PROFILES): { id: string; signedIn: boolean }[] {
  const out: { id: string; signedIn: boolean }[] = [];
  for (const a of accounts) {
    const dir = geminiProfileDir(a.id, root);
    if (!existsSync(join(geminiProfileHome(a.id, root), ".gemini", "antigravity-cli"))) continue;
    linkGeminiProfile(geminiProfileHome(a.id, root));
    const r = spawnSync("agy", ["login", "--status"], {
      env: { ...process.env, ...geminiProfileEnv(a.id, root) },
      encoding: "utf8",
      timeout: 20_000,
    });
    const signedIn = r.status === 0 && (!a.email || (r.stdout ?? "").includes(a.email));
    const mark = join(dir, PROFILE_MARK);
    if (signedIn) writeFileSync(mark, `${new Date().toISOString()}\n`, { mode: 0o600 });
    else if (existsSync(mark)) unlinkSync(mark);
    out.push({ id: a.id, signedIn });
  }
  return out;
}

// --- headless live-session tracking ----------------------------------------------------------

function readRunningFile(file = RUNNING_FILE): RunningGemini[] {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as RunningGemini[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function loadRunningGemini(file = RUNNING_FILE, alive: (pid: number) => boolean = pidAlive): RunningGemini[] {
  return readRunningFile(file).filter((r) => typeof r.pid === "number" && alive(r.pid));
}

export const GEMINI_LAUNCH_LOCK_TIMEOUT_MS = 45_000;
export const GEMINI_LAUNCH_LOCK_STALE_MS = 90_000;

/**
 * Serialize `pickGemini -> selectGeminiAccount -> launch/register` so concurrent launches cannot
 * switch accounts under each other. Uses a longer timeout/stale window than short JSON file locks
 * because the critical section runs several synchronous `orca` calls.
 */
export function withGeminiLaunchLock<T>(fn: () => T, file = LAUNCH_LOCK, opts: { timeoutMs?: number; staleMs?: number } = {}): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const wrapped = withLock(file, () => ({ value: fn() }), {
    timeoutMs: opts.timeoutMs ?? GEMINI_LAUNCH_LOCK_TIMEOUT_MS,
    staleMs: opts.staleMs ?? GEMINI_LAUNCH_LOCK_STALE_MS,
  });
  if (!wrapped) throw new Error("timed out waiting for Gemini launch lock");
  return wrapped.value;
}

export function registerRunningGemini(id: string, account: string, file = RUNNING_FILE, profile = false): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  withLock(file, () => {
    const live = loadRunningGemini(file);
    live.push({ id, account, pid: process.pid, ts: Math.floor(Date.now() / 1000), ...(profile ? { profile } : {}) });
    writeAtomic(file, JSON.stringify(live));
  });
}

export function unregisterRunningGemini(id: string, file = RUNNING_FILE): void {
  if (!existsSync(file)) return;
  withLock(file, () => {
    const live = loadRunningGemini(file).filter((r) => r.id !== id);
    writeAtomic(file, JSON.stringify(live));
  });
}

export function withRunningGemini<T>(id: string, account: string, fn: () => T, file = RUNNING_FILE, profile = false): T {
  registerRunningGemini(id, account, file, profile);
  try {
    return fn();
  } finally {
    unregisterRunningGemini(id, file);
  }
}

// --- worker prompt, settings, and launch commands --------------------------------------------

/** Read Badis's global Claude rules and profile so Gemini workers obey the exact same rules. */
export function loadOwnerRules(home = HOME): { claudeMd?: string; userMd?: string } {
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").trim() : undefined);
  return {
    claudeMd: read(join(home, ".claude", "CLAUDE.md")),
    userMd: read(join(home, ".claude", "USER.md")),
  };
}

/**
 * Build the prompt passed to a Gemini worker.
 *
 * Antigravity automatically discovers `AGENTS.md` in the workspace (up to 24 KB per file),
 * but does not read `~/.claude/CLAUDE.md` or `~/.claude/USER.md` and has no `--append-system-prompt`
 * flag. We prepend the worker rules and Badis's profile directly so every Gemini worker follows
 * the same rules without needing workspace access to `~/.claude`.
 */
export function buildGeminiPrompt(
  taskPrompt: string,
  opts: { claudeMd?: string; userMd?: string; project?: string; agentId?: string } = {},
): string {
  const parts = [
    "# Worker rules (acr · Gemini)",
    CHILD_LANGUAGE,
    "Read and obey the project's `AGENTS.md` completely (Antigravity truncates auto-loaded rule files past 24 KB: read the full file before editing).",
    "You are a delegated worker (`ACR_ROLE=worker`): never launch other agents; ask your orchestrator instead.",
  ];
  if (opts.agentId) parts.push(`Agent ID: ${opts.agentId}`);
  if (opts.project) parts.push(`Project workspace: ${opts.project}`);
  if (opts.claudeMd) parts.push("## Global rules (~/.claude/CLAUDE.md)", opts.claudeMd);
  if (opts.userMd) parts.push("## Owner profile (~/.claude/USER.md)", opts.userMd);
  parts.push("## Mission", taskPrompt);
  return `${parts.join("\n\n")}\n`;
}

/** Read existing trustedWorkspaces from `~/.gemini/antigravity-cli/settings.json` (never writes to it). */
export function readExistingAgyTrustedWorkspaces(file = AGY_SETTINGS_PATH): string[] {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { trustedWorkspaces?: unknown };
    return Array.isArray(parsed.trustedWorkspaces) ? parsed.trustedWorkspaces.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * If `dir` is a git worktree (its `.git` is a file pointing to `<mainRepo>/.git/worktrees/<name>`),
 * return `<mainRepo>/.git` so `agy --add-dir` grants sandbox write access for git commits/branches.
 */
export function gitWorktreeCommonDir(dir: string): string | undefined {
  const dotGit = join(dir, ".git");
  if (!existsSync(dotGit)) return undefined;
  try {
    if (!statSync(dotGit).isFile()) return undefined;
    const raw = readFileSync(dotGit, "utf8");
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(raw);
    if (!m) return undefined;
    const gitdir = resolve(dir, m[1]);
    const commondirFile = join(gitdir, "commondir");
    if (existsSync(commondirFile)) {
      const rel = readFileSync(commondirFile, "utf8").trim();
      const common = resolve(gitdir, rel);
      return existsSync(common) ? common : undefined;
    }
    const idx = gitdir.lastIndexOf("/worktrees/");
    if (idx > 0) {
      const common = gitdir.slice(0, idx);
      return existsSync(common) ? common : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface OrcaWorktreeShowResult {
  worktree?: {
    path?: string | null;
    git?: { path?: string | null } | null;
  } | null;
}

/**
 * Resolve an Orca worktree selector (`path:`, `id:`, `identity:`, `name:`, `branch:`, `issue:`,
 * `active`, `current`, ...) to its filesystem path.
 *
 * `path:<path>` and `id:<repoId>::<path>` embed the path directly and resolve without spawning Orca.
 * All other selectors delegate to `orca worktree show --worktree <selector>` so Orca's own matching
 * (`identity.key`, `displayName`, `refs/heads/` branch normalization, pagination, repo scope) is used
 * rather than guessing field names on `orca worktree ps`.
 */
export function resolveWorktreePath(
  selector: string,
  showWorktree: (sel: string) => OrcaWorktreeShowResult | undefined = (sel) =>
    orca(["worktree", "show", "--worktree", sel], 4000) as OrcaWorktreeShowResult,
): string | undefined {
  if (!selector) return undefined;
  if (selector.startsWith("path:")) {
    const p = selector.slice(5);
    return p || undefined;
  }
  if (selector.startsWith("id:")) {
    const value = selector.slice(3);
    const sep = value.indexOf("::");
    if (sep >= 0) {
      const p = value.slice(sep + 2);
      if (p) return p;
    }
  }
  try {
    const shown = showWorktree(selector);
    const path = shown?.worktree?.path ?? shown?.worktree?.git?.path;
    return typeof path === "string" && path ? path : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Session-only `--settings` JSON for `agy`.
 * Pre-trusts `project` when `trusted` is true and `worktreePath` only when `worktreeTrusted` (defaults
 * to `trusted` when omitted) is true, without modifying the owner's `~/.gemini/antigravity-cli/settings.json`.
 */
export function geminiSettings(opts: {
  project: string;
  worktreePath?: string;
  trusted: boolean;
  worktreeTrusted?: boolean;
  existingTrusted?: string[];
}): string {
  const workspaces = new Set<string>(opts.existingTrusted ?? []);
  if (opts.trusted) workspaces.add(opts.project);
  if (opts.worktreePath && (opts.worktreeTrusted ?? opts.trusted)) workspaces.add(opts.worktreePath);
  return JSON.stringify({ trustedWorkspaces: [...workspaces] });
}

function saveGeminiSettings(
  id: string,
  opts: { project: string; worktreePath?: string; trusted: boolean; worktreeTrusted?: boolean },
): string {
  mkdirSync(join(DATA, "hooks"), { recursive: true, mode: 0o700 });
  const file = join(DATA, "hooks", `${id}.agy.json`);
  const content = geminiSettings({ ...opts, existingTrusted: readExistingAgyTrustedWorkspaces() });
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

/**
 * Shell command run in an Orca terminal for a Gemini worker.
 * Always passes `--dangerously-skip-permissions` (guards run in ~/.gemini/config/hooks.json, like
 * Claude workers' bypass mode, so a worker never waits on a permission prompt) and `--no-server` so the worker runs its own embedded language server with this
 * terminal's `ACR_ROLE=worker`, `ACR_AGENT_ID`, `ORCA_TERMINAL_HANDLE` and active account.
 */
export function geminiTerminalCommand(
  promptFile: string,
  settingsFile: string,
  id: string,
  model: string = GEMINI_MODEL,
  addDirs: string[] = [],
  profile?: string,
): string {
  const extras = addDirs.map((d) => ` --add-dir ${shq(d)}`).join("");
  const own = profile ? ` ${geminiProfilePrefix(profile)}` : "";
  return `${CHILD_ENV}${own} ACR_AGENT_ID=${shq(id)} agy --no-server --dangerously-skip-permissions --model ${shq(model)} --mode auto --settings ${shq(settingsFile)}${extras} -i="$(cat ${shq(promptFile)})"`;
}

/**
 * Arguments for a headless `agy` run.
 * `agy`'s `-p` / `--print` requires the prompt as its flag value (unlike Claude's `-p` boolean
 * that reads stdin), so we pass `-p=<prompt>` (with `=` so prompts starting with `-` are safe).
 * `--no-server` isolates the embedded language server to this worker's environment and account.
 */
export function geminiHeadlessArgs(settingsFile: string, model: string = GEMINI_MODEL, prompt = "", addDirs: string[] = []): string[] {
  const extras = addDirs.flatMap((d) => ["--add-dir", d]);
  return [
    "--no-server",
    "--dangerously-skip-permissions",
    "--model",
    model,
    "--mode",
    "auto",
    "--output-format",
    "text",
    "--settings",
    settingsFile,
    ...extras,
    `-p=${prompt}`,
  ];
}

/** Environment for a headless Gemini run: drops Orca per-terminal variables so the child stands alone. */
export function geminiHeadlessEnv(parent: NodeJS.ProcessEnv, id: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && !k.startsWith("ORCA_")) env[k] = v;
  return { ...env, JARVIS_CHILD: "1", BRAIN_SYNC: "1", ACR_ROLE: "worker", ACR_PROVIDER: "gemini", ACR_AGENT_ID: id };
}

/** Open a visible Orca terminal running `agy` on the already-selected Antigravity account. */
export function launchGeminiTerminal(opts: {
  prompt: string;
  id: string;
  title: string;
  project: string;
  worktree: string;
  worktreePath?: string;
  trusted: boolean;
  trustedRoots?: string[];
  model?: string;
  /** Account id whose own agy folder to use (account signed in there); else the shared login. */
  profile?: string;
}): string {
  const model = opts.model ?? GEMINI_MODEL;
  if (opts.profile) linkGeminiProfile(geminiProfileHome(opts.profile)); // entries added to the real home since
  const fullPrompt = buildGeminiPrompt(opts.prompt, { ...loadOwnerRules(), project: opts.project, agentId: opts.id });
  const promptFile = savePrompt(opts.id, fullPrompt);
  const worktreePath = "worktreePath" in opts ? opts.worktreePath : resolveWorktreePath(opts.worktree);
  const worktreeTrusted = worktreePath ? (opts.trustedRoots ? isTrusted(worktreePath, opts.trustedRoots) : opts.trusted) : false;
  const settingsFile = saveGeminiSettings(opts.id, {
    project: opts.project,
    worktreePath,
    trusted: opts.trusted,
    worktreeTrusted,
  });
  const gitCommon = gitWorktreeCommonDir(worktreePath ?? opts.project);
  const addDirs = gitCommon ? [gitCommon] : [];
  const result = orca(
    [
      "terminal",
      "create",
      "--worktree",
      opts.worktree,
      "--title",
      opts.title,
      "--command",
      geminiTerminalCommand(promptFile, settingsFile, opts.id, model, addDirs, opts.profile),
      "--keep-open",
    ],
    15_000,
  );
  return result?.terminal?.handle ?? result?.handle ?? "";
}

/**
 * Brief startup check for an `agy` terminal.
 * Unlike Claude Code, Orca's `tui-idle` wait does not recognise `agy` as idle, so we poll `--screen`
 * directly to detect whether `agy` started cleanly or stopped on a folder-trust prompt.
 */
export function checkGeminiStartup(handle: string, timeoutMs = 15_000): "ready" | "needs-owner" | "timeout" {
  const deadline = Date.now() + timeoutMs;
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  while (Date.now() < deadline) {
    try {
      const t = orca(["terminal", "read", "--terminal", handle, "--screen"], 4000).terminal;
      const text = (t?.tail ?? []).join("\n");
      if (/trust this (folder|workspace)/i.test(text)) return "needs-owner";
      if (/antigravity|gemini|thinking|mode:|ctrl\+/i.test(text)) return "ready";
    } catch {
      // terminal still initializing
    }
    pause();
  }
  return "timeout";
}

/** Run Antigravity CLI headless (`agy -p=`) in `project`; returns its text answer and stderr. */
export function runGeminiHeadless(opts: {
  id: string;
  account: GeminiAccount;
  prompt: string;
  project: string;
  trusted: boolean;
  model?: string;
  alreadyRegistered?: boolean;
}): {
  ok: boolean;
  output: string;
  stderr: string;
} {
  const model = opts.model ?? GEMINI_MODEL;
  const fullPrompt = buildGeminiPrompt(opts.prompt, { ...loadOwnerRules(), project: opts.project, agentId: opts.id });
  const settingsFile = saveGeminiSettings(opts.id, { project: opts.project, trusted: opts.trusted });
  if (opts.account.profile) linkGeminiProfile(geminiProfileHome(opts.account.id));
  const gitCommon = gitWorktreeCommonDir(opts.project);
  const addDirs = gitCommon ? [gitCommon] : [];
  const exec = () => {
    const r = spawnSync("agy", geminiHeadlessArgs(settingsFile, model, fullPrompt, addDirs), {
      cwd: opts.project,
      env: { ...geminiHeadlessEnv(process.env, opts.id), ...(opts.account.profile ? geminiProfileEnv(opts.account.id) : {}) },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    const stdout = (r.stdout || "").trim();
    const stderr = (r.stderr || "").trim();
    return { ok: r.status === 0, output: stdout || stderr, stderr };
  };
  return opts.alreadyRegistered ? exec() : withRunningGemini(opts.id, opts.account.id, exec, undefined, !!opts.account.profile);
}
