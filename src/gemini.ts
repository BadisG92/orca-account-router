// Gemini (Antigravity CLI, `agy`) as a second worker provider alongside Claude Code.
//
// Accounts come from Orca (`orca account list --json`), never by reading credentials or vault files.
// Quota is NOT read over the network: no `agy usage` call is made here (owner's local-only rule).
// Every Gemini worker runs `gemini-4-neon-high` only, and acr never switches the active Antigravity
// account while another Gemini session is running.

import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { pidAlive } from "./admission.ts";
import { withLock } from "./approvals.ts";
import { CHILD_LANGUAGE, orca, savePrompt, shq } from "./launch.ts";
import { COST_5H, matchesProject } from "./pick.ts";
import { DATA, HOME, writeAtomic } from "./store.ts";
import type { GeminiAccount, GeminiConfig, Provider, Session, Size } from "./types.ts";

const runAsync = promisify(execFile);

// Badis's rule: every Gemini agent runs Gemini Neon High, nothing else.
export const GEMINI_MODEL = "gemini-4-neon-high";
export const PROVIDERS: readonly Provider[] = ["claude", "gemini"];

const AGY_SETTINGS_PATH = join(HOME, ".gemini", "antigravity-cli", "settings.json");
const RUNNING_FILE = join(DATA, "gemini-running.json");
const CHILD_ENV = "JARVIS_CHILD=1 ACR_ROLE=worker ACR_PROVIDER=gemini";

export interface RunningGemini {
  id: string;
  account: string;
  pid: number;
  ts: number;
}

export interface GeminiPickRequest {
  project: string;
  size: Size;
  account?: string;
  pins?: Record<string, string>;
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
 * Claude defaults to "opus" and accepts any alias; Gemini is strictly locked to GEMINI_MODEL.
 */
export function resolveModel(provider: Provider, rawModel: string | undefined): string {
  if (provider === "claude") return rawModel ?? "opus";
  if (rawModel !== undefined && rawModel !== GEMINI_MODEL) {
    throw new Error(`Gemini provider only allows model "${GEMINI_MODEL}" (got "${rawModel}")`);
  }
  return GEMINI_MODEL;
}

/** Gemini Neon High has fixed high effort; reject conflicting --effort flags. */
export function validateGeminiEffort(rawEffort: string | undefined): void {
  if (rawEffort !== undefined && rawEffort !== "high") {
    throw new Error(`Gemini model "${GEMINI_MODEL}" has fixed high effort; omit --effort (got "${rawEffort}")`);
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

/** Read Orca-managed Antigravity accounts synchronously (CLI commands). Returns [] if Orca is unavailable. */
export function readGeminiAccounts(cfg?: GeminiConfig): GeminiAccount[] {
  try {
    return parseGeminiAccounts(orca(["account", "list"], 8000), cfg);
  } catch {
    return [];
  }
}

/** Read Orca-managed Antigravity accounts without blocking the event loop (for `facts.ts` / hub). */
export async function readGeminiAccountsAsync(cfg?: GeminiConfig): Promise<GeminiAccount[] | undefined> {
  try {
    const { stdout } = await runAsync("orca", ["account", "list", "--json"], { timeout: 8000, maxBuffer: 4 << 20 });
    const parsed = JSON.parse(stdout) as { ok?: boolean; result?: unknown };
    if (parsed.ok === false) return undefined;
    return parseGeminiAccounts(parsed.result, cfg);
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
    if (s.provider !== "gemini") continue;
    if (s.mode === "terminal" && s.terminal && liveTerminals.has(s.terminal)) {
      active.push({ id: s.id, account: s.account });
    }
  }
  for (const h of liveHeadless) active.push({ id: h.id, account: h.account });
  return active;
}

/**
 * Choose which Antigravity account to run a Gemini worker on (pure function, tested in test/gemini.test.ts).
 *
 * Rules:
 * 1. Never switch the active Antigravity account while another Gemini session is running: `agy` shares
 *    one active login on the host, so switching would pull the account out from under a live session.
 *    While one runs, we keep using the active account (when eligible) or refuse if another was requested.
 * 2. When no Gemini session is running: honor `--account` or a project pin; otherwise spread the load
 *    across eligible logged-in accounts by lowest 5 h weighted load, fewest 24 h launches, least recently
 *    used, and finally the currently active account (avoids unnecessary switches when tied).
 */
export function pickGemini(
  accounts: GeminiAccount[],
  sessions: Session[],
  liveTerminals: Set<string>,
  req: GeminiPickRequest,
  now: number,
  home: string,
  liveHeadless: RunningGemini[] = [],
): GeminiPickResult {
  if (!accounts.length) return { ok: false, reason: "no managed Antigravity accounts found in Orca" };

  const matchAccount = (selector: string): GeminiAccount | undefined =>
    accounts.find((a) => a.id === selector || a.orcaId === selector || (a.email && a.email === selector));
  const allowsProject = (a: GeminiAccount) => a.projects.some((g) => matchesProject(g, req.project, home));

  const running = runningGeminiSessions(sessions, liveTerminals, liveHeadless);
  const pinned = pinForGemini(req.pins, req.project, home);

  if (running.length) {
    const locked = accounts.find((a) => a.active) ?? accounts.find((a) => a.id === running[0].account);
    if (!locked) return { ok: false, reason: "a Gemini session is running on an unknown account; wait for it to finish" };
    if (req.account) {
      const wanted = matchAccount(req.account);
      if (!wanted) return { ok: false, reason: `unknown Gemini account "${req.account}"` };
      if (wanted.id !== locked.id) {
        return {
          ok: false,
          reason: `cannot switch Antigravity account to "${wanted.id}" while a Gemini session is running on "${locked.id}"`,
        };
      }
    }
    if (pinned && pinned !== locked.id) {
      return {
        ok: false,
        reason: `project is pinned to "${pinned}", but a Gemini session is running on "${locked.id}"; wait for it to finish`,
      };
    }
    if (!locked.loggedIn) return { ok: false, reason: `active Gemini account "${locked.id}" is signed out` };
    if (!allowsProject(locked)) {
      return {
        ok: false,
        reason: `a Gemini session is running on "${locked.id}" (not allowed on ${req.project}); wait for it to finish`,
      };
    }
    return {
      ok: true,
      account: locked,
      switchAccount: false,
      reason: "keeping active account while another Gemini session runs",
    };
  }

  if (req.account) {
    const a = matchAccount(req.account);
    if (!a) return { ok: false, reason: `unknown Gemini account "${req.account}"` };
    if (!a.loggedIn) return { ok: false, reason: `Gemini account "${a.id}" is not logged in` };
    if (!allowsProject(a)) return { ok: false, reason: `Gemini account "${a.id}" may not serve ${req.project}` };
    return { ok: true, account: a, switchAccount: !a.active, reason: "forced by caller" };
  }

  if (pinned) {
    const a = matchAccount(pinned);
    if (!a) return { ok: false, reason: `project is pinned to unknown Gemini account "${pinned}"` };
    if (!a.loggedIn) return { ok: false, reason: `pinned Gemini account "${a.id}" is not logged in` };
    return { ok: true, account: a, switchAccount: !a.active, reason: "pinned to this project" };
  }

  const eligible = accounts.filter((a) => a.loggedIn && allowsProject(a));
  if (!eligible.length) return { ok: false, reason: `no logged-in Gemini account may serve ${req.project}` };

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
  const why =
    best.count24h === 0
      ? "least recent Gemini load (0 launches in 24h; quota not read locally)"
      : `least recent Gemini load (${best.count5h} in 5h, ${best.count24h} in 24h; quota not read locally)`;
  return { ok: true, account: best.a, switchAccount: !best.a.active, reason: why };
}

/** Switch Orca's active Antigravity account before launching a Gemini worker. */
export function selectGeminiAccount(account: GeminiAccount): void {
  orca(["account", "select", "--agent", "antigravity", "--account", account.orcaId]);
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

export function withRunningGemini<T>(id: string, account: string, fn: () => T, file = RUNNING_FILE): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const add = () =>
    withLock(file, () => {
      const live = loadRunningGemini(file);
      live.push({ id, account, pid: process.pid, ts: Math.floor(Date.now() / 1000) });
      writeAtomic(file, JSON.stringify(live));
    });
  const remove = () =>
    withLock(file, () => {
      const live = loadRunningGemini(file).filter((r) => r.id !== id);
      writeAtomic(file, JSON.stringify(live));
    });
  add();
  try {
    return fn();
  } finally {
    remove();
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
export function buildGeminiPrompt(taskPrompt: string, opts: { claudeMd?: string; userMd?: string; project?: string } = {}): string {
  const parts = [
    "# Worker rules (acr · Gemini)",
    CHILD_LANGUAGE,
    "Read and obey the project's `AGENTS.md` completely (Antigravity truncates auto-loaded rule files past 24 KB: read the full file before editing).",
    "You are a delegated worker (`ACR_ROLE=worker`): never launch other agents; ask your orchestrator instead.",
  ];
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
 * Session-only `--settings` JSON for `agy`.
 * When `trusted` is true (project inside acr's `trustedRoots`), pre-trusts the workspace for this
 * session so the agent does not block on Antigravity's first-run folder trust prompt, without
 * modifying the owner's `~/.gemini/antigravity-cli/settings.json`.
 */
export function geminiSettings(opts: { project: string; worktreePath?: string; trusted: boolean; existingTrusted?: string[] }): string {
  const workspaces = new Set<string>(opts.existingTrusted ?? []);
  if (opts.trusted) {
    workspaces.add(opts.project);
    if (opts.worktreePath) workspaces.add(opts.worktreePath);
  }
  return JSON.stringify({ trustedWorkspaces: [...workspaces] });
}

function saveGeminiSettings(id: string, opts: { project: string; worktreePath?: string; trusted: boolean }): string {
  mkdirSync(join(DATA, "hooks"), { recursive: true, mode: 0o700 });
  const file = join(DATA, "hooks", `${id}.agy.json`);
  const content = geminiSettings({ ...opts, existingTrusted: readExistingAgyTrustedWorkspaces() });
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

/** Shell command run in an Orca terminal for a Gemini worker. */
export function geminiTerminalCommand(promptFile: string, settingsFile: string, id: string): string {
  return `${CHILD_ENV} ACR_AGENT_ID=${shq(id)} agy --model ${shq(GEMINI_MODEL)} --mode auto --settings ${shq(settingsFile)} -i "$(cat ${shq(promptFile)})"`;
}

/** Arguments for a headless `agy -p` run (prompt goes on stdin). */
export function geminiHeadlessArgs(settingsFile: string): string[] {
  return ["-p", "--model", GEMINI_MODEL, "--mode", "auto", "--output-format", "text", "--settings", settingsFile];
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
  trusted: boolean;
}): string {
  const fullPrompt = buildGeminiPrompt(opts.prompt, { ...loadOwnerRules(), project: opts.project });
  const promptFile = savePrompt(opts.id, fullPrompt);
  const worktreePath = opts.worktree.startsWith("path:") ? opts.worktree.slice(5) : undefined;
  const settingsFile = saveGeminiSettings(opts.id, { project: opts.project, worktreePath, trusted: opts.trusted });
  const result = orca([
    "terminal",
    "create",
    "--worktree",
    opts.worktree,
    "--title",
    opts.title,
    "--command",
    geminiTerminalCommand(promptFile, settingsFile, opts.id),
    "--keep-open",
  ]);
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

/** Run Antigravity CLI headless (`agy -p`) in `project`; returns its text answer. */
export function runGeminiHeadless(opts: { id: string; account: GeminiAccount; prompt: string; project: string; trusted: boolean }): {
  ok: boolean;
  output: string;
} {
  const fullPrompt = buildGeminiPrompt(opts.prompt, { ...loadOwnerRules(), project: opts.project });
  const settingsFile = saveGeminiSettings(opts.id, { project: opts.project, trusted: opts.trusted });
  return withRunningGemini(opts.id, opts.account.id, () => {
    const r = spawnSync("agy", geminiHeadlessArgs(settingsFile), {
      cwd: opts.project,
      env: geminiHeadlessEnv(process.env, opts.id),
      input: fullPrompt,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: r.status === 0, output: (r.stdout || r.stderr || "").trim() };
  });
}
