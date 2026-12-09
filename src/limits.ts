// Per-model weekly limits (Fable…), as the plan reports them. The status line only carries the
// 5-hour and 7-day windows; Claude Code's own `get_usage` control request also returns the scoped
// rows. acr asks each account's Claude Code (no model call, no hook, nothing saved), never its token.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "./approvals.ts";
import { DATA, HOME, writeAtomic } from "./store.ts";

export interface ScopedLimit {
  name: string; // the server's label: "Fable", or a surface
  pct: number;
  resetsAt: number | null; // epoch seconds
}

/** The scoped weekly rows of a `get_usage` answer. */
export function scopedLimits(usage: unknown): ScopedLimit[] {
  const rows = (usage as { rate_limits?: { limits?: unknown[] } })?.rate_limits?.limits;
  if (!Array.isArray(rows)) return [];
  const out: ScopedLimit[] = [];
  for (const r of rows as {
    kind?: string;
    percent?: number;
    percent_precise?: number;
    resets_at?: string;
    scope?: {
      model?: { display_name?: string };
      surface?: { display_name?: string };
    };
  }[]) {
    if (r.kind !== "weekly_scoped") continue;
    const name = r.scope?.model?.display_name ?? r.scope?.surface?.display_name;
    const pct = r.percent_precise ?? r.percent;
    if (!name || typeof pct !== "number") continue;
    const reset = r.resets_at ? Date.parse(r.resets_at) / 1000 : Number.NaN;
    out.push({
      name,
      pct,
      resetsAt: Number.isFinite(reset) ? Math.round(reset) : null,
    });
  }
  return out;
}

const CLAUDE = existsSync(join(HOME, ".local/bin/claude")) ? join(HOME, ".local/bin/claude") : "claude";
const QUIET_DIR = join(DATA, "usage-probe"); // an empty folder: no project settings, no CLAUDE.md

/** Ask one account's Claude Code for its plan usage. */
export function fetchLimits(configDir: string, timeoutMs = 30_000): Promise<ScopedLimit[]> {
  mkdirSync(QUIET_DIR, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawn(
      CLAUDE,
      [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--setting-sources",
        "local",
        "--settings",
        '{"disableAllHooks":true}',
        "--strict-mcp-config",
        "--no-session-persistence",
        "--disable-slash-commands",
      ],
      {
        cwd: QUIET_DIR,
        env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    let buf = "";
    let settled = false;
    const finish = (err: Error | null, value: ScopedLimit[] = []) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("no usage answer")), timeoutMs);
    child.on("error", (e) => finish(e));
    child.on("exit", () => finish(new Error("claude exited without a usage answer")));
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        try {
          const m = JSON.parse(line);
          if (m.type === "control_response" && m.response?.request_id === "usage") {
            if (m.response.subtype !== "success") finish(new Error(String(m.response.error ?? "usage refused")));
            else finish(null, scopedLimits(m.response.response));
          }
        } catch {
          // not JSON: ignore
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "usage", request: { subtype: "get_usage" } })}\n`);
  });
}

// --- read before a launch (Badis's choice, 2026-12-09) ------------------------------------------
// Badis does not want acr to load Anthropic's servers: the plan's per-model limits are asked only
// right before acr launches an agent on a model that has one (Fable), at most once an hour per
// account, and kept in ~/.acr/limits.json. Le Hub only shows the last readings.

export const LIMITS_FILE = join(DATA, "limits.json");
export const LIMITS_TTL = 3600; // seconds: one reading per account and hour at most
export const FULL_PCT = 95; // a model's weekly limit this used counts as full: the new agent would stop soon

export interface CachedLimits {
  at: number; // epoch seconds of the reading (or of the failed attempt: not retried for an hour either)
  limits: ScopedLimit[];
  error?: string;
}

/** Models that have their own weekly limit on the plan: only launches on these read the limits. */
export function hasModelLimit(model: string): boolean {
  return /fable/i.test(model);
}

/** Is `model`'s own weekly limit full in these readings (reset not passed yet)? */
export function modelLimitFull(limits: ScopedLimit[], model: string, now: number): ScopedLimit | undefined {
  return limits.find(
    (l) => model.toLowerCase().includes(l.name.toLowerCase()) && l.pct >= FULL_PCT && (l.resetsAt === null || l.resetsAt > now),
  );
}

/** Is a cached reading still good: under an hour old and no limit has reset since? */
export function cacheFresh(c: CachedLimits | undefined, now: number): c is CachedLimits {
  if (!c || now - c.at >= LIMITS_TTL) return false;
  return !c.limits.some((l) => l.resetsAt !== null && l.resetsAt <= now && l.resetsAt > c.at);
}

/** The last readings, by account (Le Hub shows them, never starts one). */
export function readCache(): Record<string, CachedLimits> {
  try {
    return JSON.parse(readFileSync(LIMITS_FILE, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Per-model limits of an account, from the cache when fresh, else read once (~3 s) through a child
 * `node limits.ts <configDir>` (fetchLimits is asynchronous, the launch path is not). Never throws:
 * a failed reading is cached as empty (unknown, so not full) with its error.
 */
export function limitsFor(accountId: string, configDir: string, now: number): CachedLimits {
  const hit = readCache()[accountId];
  if (cacheFresh(hit, now)) return hit;
  let fresh: CachedLimits;
  try {
    const out = execFileSync(process.execPath, [import.meta.filename, configDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 40_000,
    });
    fresh = { at: now, limits: JSON.parse(out) as ScopedLimit[] };
  } catch (e) {
    fresh = { at: now, limits: [], error: (e as Error).message.split("\n")[0].slice(0, 200) };
  }
  withLock(LIMITS_FILE, () => {
    const all = readCache();
    all[accountId] = fresh;
    writeAtomic(LIMITS_FILE, `${JSON.stringify(all, null, 2)}\n`);
  });
  return fresh;
}

// `node src/limits.ts <configDir>`: one reading, printed as JSON (used by limitsFor).
if (import.meta.main) {
  fetchLimits(process.argv[2] ?? "")
    .then((l) => console.log(JSON.stringify(l)))
    .catch((e) => {
      console.error((e as Error).message);
      process.exit(1);
    });
}
