// Local state: config, usage snapshots, Keychain presence check and the session log.
// Everything lives in ~/.acr (override with ACR_HOME). No secret is ever read or written.

import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { Account, AccountState, Config, Session, Size, Usage, Window } from "./types.ts";

// The account's real home, not $HOME: Gemini workers run with HOME set to their account's own agy home.
export const HOME = userInfo().homedir || homedir();
export const DATA = process.env.ACR_HOME ?? join(HOME, ".acr");
export const CONFIG_FILE = join(DATA, "accounts.json");
export const SESSIONS_FILE = join(DATA, "sessions.jsonl");

const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function ensureData(): void {
  mkdirSync(join(DATA, "prompts"), { recursive: true, mode: 0o700 });
}

/** Write a file atomically (temp file + rename), so readers never see half a file. */
export function writeAtomic(path: string, content: string): void {
  // One temp file per writer: concurrent acr processes (e.g. two `acr notify`) sharing one
  // `.tmp` interleaved their bytes and renamed a corrupt file into place.
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Load and validate accounts.json. Throws with a readable message on any mistake. */
export function loadConfig(file = CONFIG_FILE): Config {
  if (!existsSync(file)) throw new Error(`no config at ${file}: run "acr init" first`);
  const cfg = JSON.parse(readFileSync(file, "utf8")) as Config;
  if (cfg.version !== 1) throw new Error("accounts.json: unsupported version");
  cfg.pins ??= {};
  cfg.thresholds ??= { fiveHourMax: 90, sevenDayMax: 95 };
  cfg.trustedRoots ??= ["~/Projects", "~/dotfiles", "~/Brain"];
  const seen = new Set<string>();
  for (const a of cfg.accounts) {
    // Ids end up in titles, logs and file names: keep them to a safe alphabet.
    if (!ID_RE.test(a.id)) throw new Error(`accounts.json: invalid id "${a.id}" (use a-z, 0-9, -)`);
    if (seen.has(a.id)) throw new Error(`accounts.json: duplicate id "${a.id}"`);
    seen.add(a.id);
    if (a.role !== "orchestrator" && a.role !== "worker") throw new Error(`accounts.json: bad role for "${a.id}"`);
    if (!a.configDir?.startsWith("/")) throw new Error(`accounts.json: configDir of "${a.id}" must be absolute`);
    a.models ??= ["*"];
    a.projects ??= ["*"];
  }
  for (const id of Object.values(cfg.pins)) {
    if (!seen.has(id)) throw new Error(`accounts.json: pin to unknown account "${id}"`);
  }
  return cfg;
}

/**
 * Keychain service name Claude Code uses for a config folder: the first 8 hex chars of the
 * folder's sha256 (the default ~/.claude uses the bare name).
 */
export function keychainService(configDir: string): string {
  if (configDir === join(HOME, ".claude")) return "Claude Code-credentials";
  const h = createHash("sha256").update(configDir).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${h}`;
}

/**
 * Is this account logged in? We only ask whether the Keychain item exists. Without `-w` the
 * `security` tool prints the item's attributes, never the secret, and we discard its output.
 */
export function isLoggedIn(configDir: string): boolean {
  try {
    execFileSync("/usr/bin/security", keychainLookup(configDir), { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const keychainLookup = (configDir: string) => ["find-generic-password", "-s", keychainService(configDir), "-a", userInfo().username];

/** isLoggedIn() for every account, without blocking the event loop (for `acr hub serve`). */
export async function loggedInDirs(cfg: Config): Promise<Set<string>> {
  const check = (dir: string) =>
    new Promise<boolean>((done) => {
      execFile("/usr/bin/security", keychainLookup(dir), { timeout: 10_000 }, (err) => done(!err));
    });
  const dirs = cfg.accounts.map((a) => a.configDir);
  const ok = await Promise.all(dirs.map(check));
  return new Set(dirs.filter((_, i) => ok[i]));
}

/**
 * The account's usage, from what our status line writes into its folder: the last reading
 * (.acr-usage.json) and every distinct reading of each session (.acr-usage.jsonl, see mergeReadings).
 */
export function readUsage(configDir: string, now = Math.floor(Date.now() / 1000)): Usage | undefined {
  let last: RawReading | undefined;
  const file = join(configDir, ".acr-usage.json");
  try {
    if (existsSync(file)) last = readingAsOfChange(file, JSON.parse(readFileSync(file, "utf8")));
  } catch {
    // a half-written or foreign file is treated as "no data"
  }
  return mergeReadings(currentReadings(last, readJsonl<RawReading>(join(configDir, ".acr-usage.jsonl"))), now);
}

/**
 * The readings that still say something about the account (pure), out of the log and the last redraw
 * (`last`, dated by readingAsOfChange). Left out:
 * - a redraw older than the log's newest line. Its figures were logged when they changed, so either
 *   the log still has them or it has moved on: it keeps only its last 300-400 lines. On 2026-12-22,
 *   idle support sessions kept redrawing the 66 to 99 % of 19-21 December, from before a reset used
 *   by hand; once the 100 % lines were trimmed, manualResetAt could no longer tell, and each redraw
 *   made the account look full (true figure: 16 %).
 * - the line an idle session writes when its 5-hour window ends: its old weekly figure, new date.
 * - everything before a reset used by hand.
 */
export function currentReadings(last: RawReading | undefined, log: RawReading[]): RawReading[] {
  const newest = Math.max(...log.map((r) => r.ts ?? 0)); // -Infinity without a log
  const previous = new Map<string, RawWindow | undefined>();
  const kept = (last && (last.ts ?? 0) >= newest ? [...log, last] : log).filter((r) => {
    const week = r.rate_limits?.seven_day;
    if (!r.session_id) return true;
    const before = previous.get(r.session_id);
    previous.set(r.session_id, week);
    const repeated = before && before.used_percentage === week?.used_percentage && before.resets_at === week?.resets_at;
    return !(repeated && !r.rate_limits?.five_hour);
  });
  const reset = manualResetAt(log);
  return reset === undefined ? kept : kept.filter((r) => (r.ts ?? 0) >= reset);
}

/** Smaller drops are sessions answering out of order, not a reset. */
const RESET_DROP = 10;

/**
 * When the owner last used a limit reset (clau.de/reset), or undefined (pure): the weekly figure
 * falls by 10 points or more while its reset date stays the same (support, 2026-12-22: 100 % to 0 %,
 * still « resets Dec 24 »). Only the log counts: a line is written when a session's figures change,
 * unlike .acr-usage.json. An idle session also writes one, with its old weekly figure, when its
 * 5-hour window ends and disappears (contact 30 to 14 %, ink 27 to 14 %): a drop counts only with a
 * 5-hour window still open. Both windows restart at a reset, so older readings no longer say anything.
 */
export function manualResetAt(log: RawReading[]): number | undefined {
  let at: number | undefined;
  let high: { pct: number; resetsAt: number } | undefined;
  for (const r of log.toSorted((a, b) => (a.ts ?? 0) - (b.ts ?? 0))) {
    const w = r.rate_limits?.seven_day;
    if (typeof w?.used_percentage !== "number" || typeof w.resets_at !== "number" || typeof r.ts !== "number") continue;
    const live = (r.rate_limits?.five_hour?.resets_at ?? 0) > r.ts;
    if (live && high && high.resetsAt === w.resets_at && high.pct - w.used_percentage >= RESET_DROP) {
      at = r.ts;
      high = undefined;
    }
    if (!high || high.resetsAt !== w.resets_at || w.used_percentage > high.pct) high = { pct: w.used_percentage, resetsAt: w.resets_at };
  }
  return at;
}

type RawWindow = { used_percentage?: number; resets_at?: number };
export type RawReading = { rate_limits?: { five_hour?: RawWindow; seven_day?: RawWindow }; ts?: number; session_id?: string };

/**
 * The status line rewrites .acr-usage.json at every redraw with the time of the redraw, but an idle
 * session keeps showing the figures of its last request: contact showed a 39 % week, true on
 * 2026-12-10, as if read a day later (its other sessions said 74 %). The session's key file
 * (`.acr-usage.json.<session>.last`) is written only when its figures change: its time is the
 * reading's real time.
 */
function readingAsOfChange(file: string, r: RawReading): RawReading {
  if (!r.session_id || !/^[0-9a-f-]+$/.test(r.session_id)) return r;
  const key = `${file}.${r.session_id}.last`;
  try {
    if (readFileSync(key, "utf8") !== JSON.stringify(r.rate_limits)) return r;
    return { ...r, ts: Math.min(r.ts ?? 0, Math.floor(statSync(key).mtimeMs / 1000)) };
  } catch {
    return r;
  }
}

/** Reset dates this close (seconds) are the same window. */
const SAME_WINDOW = 60;

/**
 * One usage out of several readings. Sessions of one account do not all report the same windows:
 * a reading can lack the 5-hour window (a `claude -p` automation on the support account did, and
 * hid a 17 % window), and an idle session shows the figures of its last request. Every session of
 * an account reports the same account-wide figures at the same moment (checked 2026-12-12: Fable
 * and Opus sessions of support side by side), and use only grows inside a window: per window, the
 * highest use among readings not reset yet is the true one, however old; a lower one is stale.
 * Two windows not reset yet: the one that resets later is the current one (a reset used by hand
 * starts a new 5-hour window while the old one still has hours to run).
 * When every 5-hour reading is past its reset, the window is known to be fresh (0 %): it is kept,
 * expired, rather than reported unknown (owner's rule, 2026-12-12).
 */
export function mergeReadings(readings: RawReading[], now: number): Usage | undefined {
  if (!readings.length) return undefined;
  const latest = Math.max(...readings.map((r) => r.ts ?? 0));
  const best = (pick: (r: RawReading) => RawWindow | undefined, keepExpired = false): Window | undefined => {
    let out: Window | undefined;
    let expired: Window | undefined; // the last window that has reset
    for (const r of readings) {
      const w = pick(r);
      if (!w || typeof w.used_percentage !== "number" || typeof w.resets_at !== "number") continue;
      if (w.resets_at <= now) {
        if (!expired || w.resets_at > expired.resetsAt) expired = { usedPct: w.used_percentage, resetsAt: w.resets_at };
      } else if (
        !out ||
        w.resets_at > out.resetsAt + SAME_WINDOW ||
        (w.resets_at >= out.resetsAt - SAME_WINDOW && w.used_percentage > out.usedPct)
      )
        out = { usedPct: w.used_percentage, resetsAt: w.resets_at };
    }
    return out ?? (keepExpired ? expired : undefined);
  };
  return {
    fiveHour: best((r) => r.rate_limits?.five_hour, true), // expired: effectivePct gives 0 %
    sevenDay: best((r) => r.rate_limits?.seven_day),
    ts: latest,
  };
}

/**
 * Lines of a JSON Lines file. A line that does not parse (a write cut short by a crash or a full
 * disk) is skipped: one bad line must not take down every reader of the log.
 */
export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const out: T[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // skipped, see above
    }
  }
  return out;
}

/** Every line of the log, moves included: which account an agent was on, and since when. */
export function readSessionLog(file = SESSIONS_FILE): Session[] {
  return readJsonl<Session>(file);
}

/**
 * One session per id. An agent moved to another account gets a second line in the log: the newest
 * line wins (its account, reason, terminal), at the place and start time of the first one, because
 * the agent's transcript is found by when it was launched.
 */
export function readSessions(file = SESSIONS_FILE): Session[] {
  const byId = new Map<string, Session>();
  for (const s of readSessionLog(file)) {
    const first = byId.get(s.id);
    byId.set(s.id, first ? { ...s, ts: first.ts } : s);
  }
  return [...byId.values()];
}

export function logSession(s: Session): void {
  ensureData();
  appendFileSync(SESSIONS_FILE, `${JSON.stringify(s)}\n`, { mode: 0o600 });
}

/** Current state of every account: logged in, usage, and launches newer than its snapshot. */
export function accountStates(
  cfg: Config,
  sessions = readSessions(),
  loggedIn: (configDir: string) => boolean = isLoggedIn,
): AccountState[] {
  return cfg.accounts.map((account: Account) => {
    const usage = readUsage(account.configDir);
    const since = usage?.ts ?? 0;
    // Launches after the snapshot are not reflected in it yet; count them so that several
    // launches in a row spread over accounts. Ignore anything older than 5 hours.
    const horizon = Date.now() / 1000 - 5 * 3600;
    const inFlight: Size[] = sessions
      .filter((s) => s.account === account.id && (s.movedAt ?? s.ts) > since && (s.movedAt ?? s.ts) > horizon)
      .map((s) => s.size);
    return { account, loggedIn: loggedIn(account.configDir), usage, inFlight };
  });
}
