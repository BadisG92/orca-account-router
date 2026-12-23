// Shared types. Nothing here ever holds a credential: accounts are identified by their
// Claude Code config folder, and Claude Code keeps the tokens in the macOS Keychain itself.

export type Role = "orchestrator" | "worker";
export type Size = "s" | "m" | "l";
export type Provider = "claude" | "gemini";

export interface GeminiAccount {
  id: string; // short name, "gemini-<local>", [a-z0-9-], used in titles, snapshots and logs
  orcaId: string; // Orca's managed Antigravity account UUID (for `orca account select`)
  label: string;
  email?: string; // local only: never included in Le Hub snapshots
  active: boolean; // currently selected in Orca
  loggedIn: boolean;
  projects: string[]; // project path globs this account may serve, or ["*"]
  /** Signed in its own agy folder (~/.acr/agy/<id>): runs beside any other session, no Orca switch. */
  profile?: boolean;
}

export interface GeminiConfig {
  off?: string; // id of the question where Badis dropped Gemini agents: accounts hidden, launches refused
  pins?: Record<string, string>; // project path prefix -> gemini account id
  projects?: Record<string, string[]>; // gemini account id -> allowed project path globs
}

export interface Account {
  id: string; // short name, [a-z0-9-], used in titles and logs
  label: string;
  email?: string;
  configDir: string; // CLAUDE_CONFIG_DIR of this account (an Orca managed profile folder)
  role: Role; // orchestrator = reserved, used only as a last-resort backup for delegated work
  models: string[]; // model aliases this account may run: "opus", "sonnet", "haiku", "fable", or "*"
  projects: string[]; // project path globs this account may serve, or ["*"]
}

export interface Config {
  version: 1;
  accounts: Account[];
  pins: Record<string, string>; // project path prefix -> account id (e.g. one account per client mission)
  thresholds: { fiveHourMax: number; sevenDayMax: number }; // % above which an account takes no new work
  // Folders whose projects an agent may trust on its own when Claude Code asks "do you trust this
  // folder?" (the owner's own code). Anything else waits for the owner.
  trustedRoots: string[];
  // Badis's standing permission to resume an agent blocked by its account's limit on another of his
  // accounts (move.ts): `by` is the acr question he answered « oui ». Absent or not allowed: no move.
  autoMove?: { allowed: boolean; by: string };
  // Optional overrides (pins, project allowlists) for Orca-managed Antigravity (Gemini) accounts.
  gemini?: GeminiConfig;
}

export interface Window {
  usedPct: number;
  resetsAt: number; // epoch seconds
}

export interface Usage {
  fiveHour?: Window;
  sevenDay?: Window;
  ts: number; // when the snapshot was written (epoch seconds)
}

// Claude Code's `--effort` levels (how hard the model thinks). Absent = Claude Code's default.
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface Session {
  id: string;
  ts: number; // launch time (epoch seconds)
  provider?: Provider; // absent in older logs = "claude"
  account: string;
  geminiProfile?: boolean; // Gemini session started in its account's own agy folder (not the shared login)
  project: string;
  task: string;
  model: string;
  effort?: Effort; // --effort given at launch; absent = Claude Code's default
  size: Size;
  mode: "terminal" | "headless" | "orca"; // orca = started from Orca's UI, routed by the plugin
  reason: string;
  terminal?: string; // Orca terminal handle, for terminal sessions
  paneKey?: string; // Orca pane key of that terminal (agent status events name panes this way)
  cwd?: string; // that terminal's working directory (an Orca worktree): where its transcript is kept
  parent?: string; // Orca terminal handle of the orchestrator that launched it (gets notified)
  // Agent moved to `account` because its account was full (move.ts): the account it left, and the
  // Claude Code session it goes on in (a fork: the original conversation stays as it was).
  movedFrom?: string;
  movedAt?: number; // when (epoch seconds): `ts` stays the launch time once the log is read (readSessions)
  claudeSession?: string;
}

export interface Orchestrator {
  project: string; // absolute path; the orchestrator may only delegate inside it
  name: string; // shown as the Remote Control session name "Jarvis · <name>"
  model: string;
  // Claude Code --effort level; absent = Claude Code's default. Kept for restarts like extraArgs.
  effort?: Effort;
  sessionId: string; // fixed Claude Code session id, so a restart resumes the same conversation
  // Set by `acr orchestrator restart --fresh`: the new session starts by reading the state written
  // in the Brain instead of greeting Badis. Cleared once that session exists.
  fresh?: boolean;
  terminal?: string; // current Orca terminal handle
  account?: string; // account it currently runs on (the orchestrator account, or a worker while that one is full)
  startedAt: number;
  // Extra Claude Code CLI arguments, as typed (e.g. "--channels plugin:telegram@claude-plugins-official"
  // for Friday). Kept so that `acr tick` restarts the orchestrator the same way.
  extraArgs?: string;
  // Extra environment (NAME -> value, or "keychain:<service>" read from the macOS keychain at
  // each start, e.g. Friday's Telegram bot token). Kept for restarts like extraArgs.
  env?: Record<string, string>;
  // Stopped on purpose (Le Hub "stop"): `acr tick` does not restart it until a restart/start.
  paused?: boolean;
}

export interface PickRequest {
  project: string; // absolute path
  model: string; // alias
  size: Size;
  account?: string; // forced by the caller (orchestrator or user)
  // Accounts whose own weekly limit for `model` is full (Fable…), read just before the launch.
  modelFull?: Record<string, string>; // account id -> why, e.g. "Fable 100 %"
  // The requested model's own weekly use per account (same reading): counts instead of the
  // account's week when higher.
  modelWeek?: Record<string, { usedPct: number; resetsAt: number | null }>;
  // Moving a blocked agent (move.ts): agents each account already received in the last 5 hours. The
  // accounts that received the fewest come first, so that one full account does not fill the next.
  received?: Record<string, number>;
}

export interface AccountState {
  account: Account;
  loggedIn: boolean;
  usage?: Usage;
  inFlight: Size[]; // sessions launched since the last usage snapshot of this account
  // Agents working on it now and how fast its 5-hour window rises, in points per hour (pace.ts).
  // Absent = not read: the account is judged on its current use only.
  load?: { agents: number; perHour: number };
}

export type PickResult = { ok: true; account: Account; reason: string } | { ok: false; reason: string };
