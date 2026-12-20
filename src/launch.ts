// Starting agents on a chosen account, and discovering Orca's managed accounts.
// The only process we start are `orca` (Orca's CLI) and the official `claude` binary.

import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA, ensureData, HOME } from "./store.ts";
import type { Account, Config, Effort } from "./types.ts";

/** Quote a string for a POSIX shell: wrap in single quotes, escape inner single quotes. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** Check a `--effort` value; throws with the list of accepted levels. */
/**
 * Effort when none is asked for: Fable, kept for design and very hard tasks, runs at medium (its
 * own default is high); every other model keeps Claude Code's default (token plan, q-2b0c17).
 */
export function defaultEffort(model: string): Effort | undefined {
  return /fable/i.test(model) ? "medium" : undefined;
}

export function parseEffort(value: string): Effort {
  if (!(EFFORTS as readonly string[]).includes(value)) throw new Error(`--effort must be one of ${EFFORTS.join(", ")} (got "${value}")`);
  return value as Effort;
}

/** ` --effort <level>` for a shell command, or nothing when no effort was asked (Claude Code's default). */
export function effortFlag(effort: Effort | undefined): string {
  return effort ? ` --effort ${shq(parseEffort(effort))}` : "";
}

export function newSessionId(): string {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

/** Run Orca's CLI and return the parsed `result` of its JSON output. */
export function orca(args: string[], timeoutMs?: number): any {
  const out = execFileSync("orca", [...args, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
  const parsed = JSON.parse(out);
  if (parsed.ok === false) throw new Error(`orca ${args[0]} ${args[1] ?? ""}: ${JSON.stringify(parsed.error ?? parsed)}`);
  return parsed.result;
}

// Environment for delegated agents. Our Jarvis hooks (prediction, brain journal) are for the
// owner's own conversations, so they are switched off in agents driven by the orchestrator.
// ACR_ROLE=worker makes acr refuse to launch further agents from inside them (see roles.ts).
const CHILD_ENV = "JARVIS_CHILD=1 ACR_ROLE=worker";

/**
 * The shell command an Orca terminal runs. The prompt is kept in a file so that no quoting of
 * user text is needed, and an explicit CLAUDE_CONFIG_DIR wins over Orca's selected account.
 */
export function terminalCommand(
  a: Account,
  model: string,
  promptFile: string,
  effort?: Effort,
  settingsFile?: string,
  review = false,
): string {
  const settings = settingsFile ? ` --settings ${shq(settingsFile)}` : "";
  const system = review ? `${CHILD_LANGUAGE} ${REVIEW_RULE}` : CHILD_LANGUAGE;
  return `${CHILD_ENV} CLAUDE_CONFIG_DIR=${shq(a.configDir)} claude --model ${shq(model)}${effortFlag(effort)}${settings} --append-system-prompt ${shq(system)} "$(cat ${shq(promptFile)})"`;
}

const ACR_BIN = join(import.meta.dirname, "..", "bin", "acr");

/**
 * Settings every agent acr starts runs with (workers and orchestrators, never Jarvis nor Badis's own
 * sessions). Prompt suggestions reread the whole context at each end of turn, and nobody reads them
 * in an agent's terminal (owner's decision 2026-12-15, q-ab6f57). Applied at the next launch.
 */
export const AGENT_SETTINGS = { promptSuggestionEnabled: false };

/**
 * Hooks of one acr worker, loaded with `claude --settings` on top of the owner's settings (which are
 * not changed): at each end of turn (Stop) and each dialog waiting for an answer (Notification),
 * Claude Code itself calls `acr worker-hook`, which tells the orchestrator that launched it.
 */
export function workerSettings(id: string, bin = ACR_BIN): string {
  const hook = (event: string) => [
    { hooks: [{ type: "command", command: `${shq(bin)} worker-hook ${event} --agent ${shq(id)}`, timeout: 10 }] },
  ];
  return JSON.stringify({ ...AGENT_SETTINGS, hooks: { Stop: hook("stop"), Notification: hook("notification") } });
}

function saveWorkerSettings(id: string): string {
  mkdirSync(join(DATA, "hooks"), { recursive: true, mode: 0o700 });
  const file = join(DATA, "hooks", `${id}.json`);
  writeFileSync(file, workerSettings(id), { mode: 0o600 });
  return file;
}

// What an agent writes between tool calls shows on Badis's phone (Le Hub's feed and conversations): French,
// whatever language its brief, the code or its own thinking are in.
// Badis is only notified of what goes through acr ask: a question left in a terminal waits unseen
// (four times in the night of 2026-12-12, from orchestrators).
export const ASK_RULE =
  'Anything that waits for a decision or an answer from Badis, including your answer to a question he asked you through acr, goes through `acr ask --badis "…"`: it is the only way he is notified. Information for him that waits for nothing (a status, a result, « pour info ») goes through `acr tell --badis "…"` instead: never an acr ask with a single option such as « Ok » or « Reçu ». Your terminal is for your report.';

export const CHILD_LANGUAGE = `Badis reads your messages on his phone: write every message to him, including the short progress lines between tool calls, in plain French. Code, commits and files stay in English. ${ASK_RULE}`;

// Agents that change code review their own diff before reporting, so the orchestrator gets checked work.
export const REVIEW_RULE =
  "Before your final report, run `/code-review` on your diff, fix what is confirmed, at most 3 rounds, and list what remains.";

/**
 * Whether a delegated Claude task changes code, from what acr already knows: `--mechanical` marks
 * builds, screenshots and readings, and Sonnet or Haiku are only asked for such work (token plan
 * q-2b0c17: code runs in Opus, Fable for design or very hard work). Anything else counts as code.
 */
export function changesCode(model: string, mechanical = false): boolean {
  return !mechanical && !/sonnet|haiku/i.test(model);
}

export function savePrompt(id: string, prompt: string): string {
  ensureData();
  const file = join(DATA, "prompts", `${id}.md`);
  writeFileSync(file, prompt, { mode: 0o600 });
  return file;
}

/** Open a visible Orca terminal running Claude Code on `a`. Returns the terminal handle. */
export function launchTerminal(opts: {
  account: Account;
  model: string;
  effort?: Effort;
  prompt: string;
  id: string;
  title: string;
  worktree: string;
  review?: boolean;
}): string {
  const file = savePrompt(opts.id, opts.prompt);
  const result = orca([
    "terminal",
    "create",
    "--worktree",
    opts.worktree,
    "--title",
    opts.title,
    "--command",
    terminalCommand(opts.account, opts.model, file, opts.effort, saveWorkerSettings(opts.id), opts.review),
    "--keep-open",
  ]);
  return result?.terminal?.handle ?? result?.handle ?? "";
}

/**
 * Where an Orca terminal lives: its pane key ("<tabId>:<leafId>", as agent status events name it)
 * and its worktree folder (the agent's working directory, where its transcript is kept).
 */
export function terminalPlace(handle: string): { paneKey?: string; cwd?: string } {
  try {
    const t = (orca(["terminal", "list"]).terminals ?? []).find((x: { handle: string }) => x.handle === handle);
    return t ? { paneKey: `${t.tabId}:${t.leafId}`, cwd: t.worktreePath || undefined } : {};
  } catch {
    return {};
  }
}

/** Is Claude Code in this terminal idle (no turn running)? Waits at most ~1.5 s. */
export function isIdle(handle: string): boolean {
  try {
    orca(["terminal", "wait", "--terminal", handle, "--for", "tui-idle", "--timeout-ms", "1500"]);
    return true;
  } catch {
    return false;
  }
}

/** Is `project` inside one of the configured trusted roots? */
export function isTrusted(project: string, roots: string[]): boolean {
  return roots.some((r) => {
    const root = r.startsWith("~/") ? HOME + r.slice(1) : r;
    return project === root || project.startsWith(`${root}/`);
  });
}

function screenText(handle: string): string {
  // --screen returns the visible screen; the default "tail" can miss the last menu lines.
  const t = orca(["terminal", "read", "--terminal", handle, "--screen"]).terminal;
  return (t?.tail ?? []).join("\n");
}

/**
 * Claude Code can show screens before the agent starts, which would block an unattended launch:
 * - first use of an account: theme picker, then security notes ("Press Enter to continue");
 * - first launch of an account in a project: "do you trust this folder?" (default: "No, exit").
 * We answer them through the terminal, as a person would, and Claude Code records the answers
 * itself; we never edit its files. The folder question is answered "Yes" only for trusted roots.
 * Returns "trusted", "ready" (no folder question), "needs-owner" or "timeout" (screen not recognised).
 */
export function answerStartupScreens(
  handle: string,
  trusted: boolean,
  timeoutMs = 60_000,
): "trusted" | "ready" | "needs-owner" | "timeout" {
  const deadline = Date.now() + timeoutMs;
  const enter = () => orca(["terminal", "send", "--terminal", handle, "--text", "", "--enter"]);
  while (Date.now() < deadline) {
    try {
      orca(["terminal", "wait", "--terminal", handle, "--for", "tui-idle", "--timeout-ms", "4000"]);
    } catch {
      // still busy: read anyway
    }
    const text = screenText(handle);
    if (/Yes, I trust this folder/.test(text)) {
      if (!trusted) return "needs-owner";
      orca(["terminal", "send", "--terminal", handle, "--text", "\u001b[B"]); // arrow down to "Yes"
      enter();
      return "trusted";
    }
    // Offer to switch the default permission mode: decline, keep the owner's settings.
    if (/Make auto mode your default/.test(text)) {
      orca(["terminal", "send", "--terminal", handle, "--text", "\u001b"]);
      continue;
    }
    // First use of an account: keep the default theme, acknowledge the security notes.
    if (/Choose the text style|Syntax theme:|Press Enter to continue/.test(text)) {
      enter();
      continue;
    }
    // Claude Code's footer (model · folder · /effort) or a running turn: the agent is up.
    if (/\/effort|esc to interrupt|for shortcuts/.test(text)) return "ready";
  }
  return "timeout";
}

/** Arguments of a headless `claude -p` run (the prompt goes on stdin). */
// Since Claude Code 2.1.339 (and for `claude -p` since 2.1.341), continuing a conversation started
// on another account stops on a "This session belongs to another account" screen (up to 60 s).
// Sessions are shared between account folders on purpose (orchestrator failover, `--resume` from any
// account): this documented variable turns that screen off. Claude Code itself is not modified.
export const NO_ACCOUNT_DIALOG = "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1";

/** Environment of a headless run: the caller's, minus Orca's per-terminal variables, on `account`. */
export function headlessEnv(parent: NodeJS.ProcessEnv, account: Account): Record<string, string> {
  // Drop Orca's per-terminal variables so the child is not mistaken for the parent's session.
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && !k.startsWith("ORCA_")) env[k] = v;
  const [name, value] = NO_ACCOUNT_DIALOG.split("=");
  return { ...env, CLAUDE_CONFIG_DIR: account.configDir, JARVIS_CHILD: "1", BRAIN_SYNC: "1", ACR_ROLE: "worker", [name]: value };
}

export function headlessArgs(opts: { model: string; effort?: Effort; budgetUsd?: number; review?: boolean }): string[] {
  // JSON, not text: text prints only the last turn, while JSON (Claude Code >= 2.1.353) also carries
  // the earlier turns of a run that waited on a background task or sub-agent (`earlier_results`).
  const args = ["-p", "--model", opts.model, "--output-format", "json"];
  if (opts.effort) args.push("--effort", parseEffort(opts.effort));
  if (opts.budgetUsd) args.push("--max-budget-usd", String(opts.budgetUsd));
  if (opts.review) args.push("--append-system-prompt", REVIEW_RULE);
  return args;
}

/** Separator printed between the turns of a headless run. */
export const TURN_SEPARATOR = "\n\n---\n\n";

/**
 * The text of a `claude -p --output-format json` run: every turn's answer in order
 * (`earlier_results`, present only when the run had several turns, then `result`).
 * Anything that is not such JSON (an old Claude Code, a crash message) is returned as is.
 */
export function headlessText(stdout: string): string {
  const raw = stdout.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!parsed || typeof parsed !== "object" || typeof (parsed as { result?: unknown }).result !== "string") return raw;
  const { result, earlier_results } = parsed as { result: string; earlier_results?: unknown };
  const earlier = Array.isArray(earlier_results) ? earlier_results.filter((t): t is string => typeof t === "string") : [];
  return [...earlier, result]
    .map((t) => t.trim())
    .filter(Boolean)
    .join(TURN_SEPARATOR);
}

/** Run Claude Code headless (`claude -p`) on `a` in `project`; returns the text of all its turns. */
export function runHeadless(opts: {
  account: Account;
  model: string;
  effort?: Effort;
  prompt: string;
  project: string;
  budgetUsd?: number;
  review?: boolean;
}): {
  ok: boolean;
  output: string;
} {
  const r = spawnSync("claude", headlessArgs(opts), {
    cwd: opts.project,
    env: headlessEnv(process.env, opts.account),
    input: opts.prompt,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: r.status === 0, output: r.stdout?.trim() ? headlessText(r.stdout) : (r.stderr || "").trim() };
}

/** Handles of the Orca terminals that still exist (to tell running sessions from finished ones). */
export function liveTerminals(): Set<string> {
  return readLiveTerminals() ?? new Set();
}

/**
 * The live terminals, or undefined when Orca did not answer within 8 s (busy or not running) or
 * listed only part of them (`--limit` makes that unlikely: over 100 terminals stay open some days).
 */
export function readLiveTerminals(): Set<string> | undefined {
  try {
    const r = orca(["terminal", "list", "--limit", "100000"], 8000);
    if (r.truncated) return undefined;
    return new Set((r.terminals ?? []).map((t: { handle: string }) => t.handle));
  } catch {
    return undefined;
  }
}

/** Build accounts.json from Orca's managed Claude accounts, keeping existing entries as they are. */
export function discoverAccounts(existing: Config | undefined): Config {
  const claude = orca(["account", "list"]).claude;
  const selected = join(HOME, "Library/Application Support/orca/claude-profiles/selected-host");
  const orchestratorHome = existsSync(selected) ? readFileSync(selected, "utf8").trim() : "";
  const cfg: Config = existing ?? {
    version: 1,
    accounts: [],
    pins: {},
    thresholds: { fiveHourMax: 90, sevenDayMax: 95 },
    trustedRoots: ["~/Projects", "~/dotfiles", "~/Brain"],
  };
  const known = new Set(cfg.accounts.map((a) => a.configDir));
  const ids = new Set(cfg.accounts.map((a) => a.id));
  for (const o of claude.accounts ?? []) {
    if (known.has(o.home)) continue;
    const isOrchestrator = o.home === orchestratorHome && !cfg.accounts.some((a) => a.role === "orchestrator");
    let id = isOrchestrator
      ? "perso"
      : String(o.email ?? "acct")
          .split("@")[0]
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, "-")
          .slice(0, 24);
    for (let n = 2; ids.has(id); n++) id = `${id.replace(/-\d+$/, "")}-${n}`;
    ids.add(id);
    cfg.accounts.push({
      id,
      label: o.email ?? id,
      email: o.email,
      configDir: o.home,
      role: isOrchestrator ? "orchestrator" : "worker",
      models: ["*"],
      projects: ["*"],
    });
  }
  return cfg;
}
