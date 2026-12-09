// Local state: config, usage snapshots, Keychain presence check and the session log.
// Everything lives in ~/.acr (override with ACR_HOME). No secret is ever read or written.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { Account, AccountState, Config, Session, Size, Usage } from "./types.ts";

export const HOME = homedir();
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
    execFileSync("/usr/bin/security", ["find-generic-password", "-s", keychainService(configDir), "-a", userInfo().username], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/** Read the usage snapshot our status line writes into each account folder (.acr-usage.json). */
export function readUsage(configDir: string): Usage | undefined {
  const file = join(configDir, ".acr-usage.json");
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const win = (w: { used_percentage?: number; resets_at?: number } | undefined) =>
      w && typeof w.used_percentage === "number" && typeof w.resets_at === "number"
        ? { usedPct: w.used_percentage, resetsAt: w.resets_at }
        : undefined;
    return { fiveHour: win(raw.rate_limits?.five_hour), sevenDay: win(raw.rate_limits?.seven_day), ts: raw.ts ?? 0 };
  } catch {
    return undefined; // a half-written or foreign file is treated as "no data"
  }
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

export function readSessions(): Session[] {
  return readJsonl<Session>(SESSIONS_FILE);
}

export function logSession(s: Session): void {
  ensureData();
  appendFileSync(SESSIONS_FILE, `${JSON.stringify(s)}\n`, { mode: 0o600 });
}

/** Current state of every account: logged in, usage, and launches newer than its snapshot. */
export function accountStates(cfg: Config, sessions = readSessions()): AccountState[] {
  return cfg.accounts.map((account: Account) => {
    const usage = readUsage(account.configDir);
    const since = usage?.ts ?? 0;
    // Launches after the snapshot are not reflected in it yet; count them so that several
    // launches in a row spread over accounts. Ignore anything older than 5 hours.
    const horizon = Date.now() / 1000 - 5 * 3600;
    const inFlight: Size[] = sessions.filter((s) => s.account === account.id && s.ts > since && s.ts > horizon).map((s) => s.size);
    return { account, loggedIn: isLoggedIn(account.configDir), usage, inFlight };
  });
}
