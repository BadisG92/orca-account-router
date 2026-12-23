import { randomUUID } from "node:crypto";
// What the phone dashboard (a Claude artifact on the orchestrator account) shows, built from
// local state only. It names accounts by their short id, never by email, and holds no secret:
// accounts, usage, orchestrators, agents and their tasks.
//
// Also keeps ~/.acr/usage-history.jsonl (one sample per tick, 48 h) for the usage chart, and
// ~/.acr/agent-states.json (last status Orca reported for each agent).

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { liveItems, loadQueue, pidAlive } from "./admission.ts";
import { agentTranscript, checkStates, orchTranscript } from "./agent-state.ts";
import { type Approval, loadApprovals, loadRoles, pendingApprovals, undeliveredAnswers, visibleInfos, withLock } from "./approvals.ts";
import { accountBurns, type Burn } from "./burn.ts";
import type { FableWeek } from "./fable.ts";
import { facts } from "./facts.ts";
import { type GeminiFullMap, geminiTokensTodayMap, geminiUsageLabel, loadGeminiFull, loadGeminiUsage } from "./gemini.ts";
import { readHudLog } from "./hud.ts";
import type { ScopedLimit } from "./limits.ts";
import { loadOrchestrators } from "./orchestrator.ts";
import { effectivePct } from "./pick.ts";
import { openPath } from "./question-media.ts";
import { accountStates, DATA, loadConfig, loggedInDirs, readJsonl, readSessions, writeAtomic } from "./store.ts";
import { quickStats, type SystemStats, systemStats } from "./system.ts";
import type { AccountState, GeminiAccount, Orchestrator, Provider, Session } from "./types.ts";
import type { VideoInfo } from "./video.ts";

const HISTORY = join(DATA, "usage-history.jsonl");
const AGENT_STATES = join(DATA, "agent-states.json");

// u: account id -> [5 h %, 7 d %]; m: Mac memory used %; c: Mac CPU %.
type Sample = { ts: number; u: Record<string, [number | null, number | null]>; m?: number; c?: number };

// Mac stats are a bonus: never block the usage data.
const attempt = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

export function recordSample(states: AccountState[], now: number): void {
  const u: Sample["u"] = {};
  for (const s of states) {
    u[s.account.id] = [
      s.usage?.fiveHour ? effectivePct(s.usage.fiveHour, now) : null,
      s.usage?.sevenDay ? effectivePct(s.usage.sevenDay, now) : null,
    ];
  }
  const sys = attempt(quickStats);
  const sample: Sample = { ts: now, u };
  if (sys) {
    sample.m = Math.round((sys.mem.used / sys.mem.total) * 100);
    sample.c = sys.cpu.pct;
  }
  appendFileSync(HISTORY, `${JSON.stringify(sample)}\n`, { mode: 0o600 });
  // Keep 48 h: rewrite the file when it holds older lines.
  const all = readJsonl<Sample>(HISTORY);
  const keep = all.filter((s) => s.ts > now - 48 * 3600);
  if (keep.length < all.length) writeAtomic(HISTORY, `${keep.map((s) => JSON.stringify(s)).join("\n")}\n`);
}

function history(now: number): Sample[] {
  const all = readJsonl<Sample>(HISTORY).filter((s) => s.ts > now - 24 * 3600);
  // One point per 15 minutes is plenty for a phone chart and keeps the document small.
  const out: Sample[] = [];
  for (const s of all) if (!out.length || s.ts - out[out.length - 1].ts >= 900) out.push(s);
  return out;
}

export function readAgentStates(): Record<string, { state: string; at: number; w?: string }> {
  if (!existsSync(AGENT_STATES)) return {};
  try {
    return JSON.parse(readFileSync(AGENT_STATES, "utf8"));
  } catch {
    return {}; // a convenience cache: never let it break the snapshot (states come back with the next event)
  }
}

// Under a lock: two `acr notify` at the same moment would each read, change and write the file,
// and the second write would drop the first one's state. Each write gets its own token (`w`), so
// that replaceAgentState can tell it from another write of the same state in the same second.
export function writeAgentState(sessionId: string, state: string, now: number): string {
  const w = randomUUID();
  withLock(AGENT_STATES, () => {
    const all = readAgentStates();
    all[sessionId] = { state, at: now, w };
    writeAtomic(AGENT_STATES, JSON.stringify(all));
  });
  return w;
}

/**
 * Writes `state` only if the agent's recorded state is still the write `expected` (its token from
 * writeAgentState): a slow check (acr notify reading the screen) must not overwrite what another
 * event recorded meanwhile, such as the worker's Notification hook marking a real permission
 * prompt, even in the same second. False when it changed.
 */
export function replaceAgentState(sessionId: string, expected: string, state: string, now: number, w: string = randomUUID()): boolean {
  return (
    withLock(AGENT_STATES, () => {
      const all = readAgentStates();
      if (all[sessionId]?.w !== expected) return false;
      all[sessionId] = { state, at: now, w };
      writeAtomic(AGENT_STATES, JSON.stringify(all));
      return true;
    }) === true
  );
}

export interface Snapshot {
  ts: number;
  accounts: {
    id: string;
    provider?: Provider; // absent from older servers = "claude"
    role: string;
    loggedIn: boolean;
    active?: boolean; // for Gemini accounts: currently selected in Orca
    five: number | null;
    fiveReset: number | null;
    seven: number | null;
    sevenReset: number | null;
    seenAt: number | null;
    agents: number;
    fable?: FableWeek | null; // added by the hub: Fable used this week (null until first counted)
    limits?: ScopedLimit[] | null; // added by the hub: per-model weekly limits the plan reports (Fable…)
    limitsAt?: number | null; // when those limits were read (before a Fable launch, at most hourly)
    burn?: Burn | null; // weekly pace over 24 h and projected exhaustion (burn.ts)
    tokensToday?: number; // for Gemini accounts: local tokens consumed today
    usageLabel?: string; // for Gemini accounts: "utilisé aujourd'hui : N tokens"
    fullUntil?: number | null; // for Gemini accounts: epoch seconds when the full hold expires, else null
  }[];
  // state: last status Orca reported for its terminal (working | waiting | done), "stopped" when
  // the terminal is gone, "running" when no status was seen yet.
  orchestrators: { project: string; account: string; running: boolean; model: string; state: string; since: number | null }[];
  approvals: {
    id: string;
    project: string;
    question: string;
    options: string[];
    critical: boolean;
    at: number;
    images?: string[];
    videos?: VideoInfo[]; // paths on the Mac: Le Hub serves them by id
    detail?: string;
  }[];
  // Informations (acr tell): nothing to answer, never pending. Kept out of `approvals`, which older
  // builds of Le Hub list as decisions. Shown until 24 h after read, or 7 days unread.
  infos: {
    id: string;
    project: string;
    message: string;
    at: number;
    read: boolean;
    readAt?: number;
    forBadis: boolean;
    images?: string[];
    videos?: VideoInfo[];
    detail?: string;
  }[];
  // Answers that reached no terminal yet (the asker had closed, no orchestrator up): `acr tick`
  // retries them to the project's orchestrator.
  undeliveredAnswers: { id: string; project: string; question: string; answer: string; answeredAt: number }[];
  hud: { id: string; at: number; kind: string; target: string; ok: boolean; note: string }[]; // last HUD actions applied
  jarvis: boolean; // Jarvis's terminal is up: the page offers it as a mission target
  agents: {
    id: string;
    ts: number;
    provider?: Provider; // absent from older servers = "claude"
    project: string;
    account: string;
    task: string;
    model: string;
    mode: string;
    state: string; // working | waiting | done | ended | subtask | from-orca | queued (waiting for the Mac to have room)
    last: number; // last status change Orca reported (end time, roughly, once ended)
    reason: string;
    parent: boolean;
  }[];
  history: Sample[];
  system?: SystemStats;
}

/** A question's pictures and videos as Le Hub opens them: the frozen copies (same names), else the originals. */
function openMedia(a: Approval): { images?: string[]; videos?: VideoInfo[] } {
  return {
    ...(a.images?.length ? { images: a.images.map((p) => openPath(a, p)) } : {}),
    ...(a.videos?.length ? { videos: a.videos.map((x) => ({ ...x, path: openPath(a, x.path) })) } : {}),
  };
}

/**
 * The orchestrator in charge of a folder, by name, so that no agent shows up without one in Le Hub:
 * its own project, a worktree of it (~/orca/workspaces/<project>/…, <project>.worktrees/…), a side
 * copy (<project>-audit), else the orchestrator of the folder around (Jarvis's is the home folder).
 */
export function ownerOf(path: string, orchestrators: { project: string; name: string }[], home = homedir()): string {
  const under = (dir: string) => path === dir || path.startsWith(`${dir}/`);
  const workspaces = join(home, "orca/workspaces");
  const side = orchestrators.filter(
    (o) => under(join(workspaces, basename(o.project))) || path.startsWith(`${o.project}.worktrees/`) || path.startsWith(`${o.project}-`),
  );
  const around = orchestrators.filter((o) => under(o.project));
  const deepest = (list: typeof orchestrators) => list.toSorted((a, b) => b.project.length - a.project.length)[0];
  const own = deepest(around.filter((o) => o.project !== home));
  return (own ?? deepest(side) ?? deepest(around))?.name ?? (basename(path) || path);
}

export function buildSnapshot(
  states: AccountState[],
  sessions: Session[],
  orchestrators: Orchestrator[],
  live: Set<string>,
  now: number,
  system: SystemStats | undefined, // Mac health, read beforehand without blocking (undefined: unreadable)
  geminiAccounts: GeminiAccount[] = [],
  geminiUsageToday: Record<string, number> = {},
  geminiFull: GeminiFullMap = {},
): Snapshot {
  const agentStates = readAgentStates();
  const recent = sessions.filter((s) => s.ts > now - 48 * 3600).slice(-80);
  const stateOf = (s: Session): string => {
    if (s.mode === "headless") return "subtask";
    if (s.mode === "orca") return "from-orca";
    if (!s.terminal || !live.has(s.terminal)) return "ended";
    return agentStates[s.id]?.state ?? "working";
  };
  const agents = recent.map((s) => ({
    id: s.id,
    ts: s.ts,
    provider: s.provider ?? ("claude" as Provider),
    project: ownerOf(s.project, orchestrators),
    account: s.account,
    task: s.task,
    model: s.model,
    mode: s.mode,
    state: stateOf(s),
    last: agentStates[s.id]?.at ?? s.ts,
    reason: s.reason,
    parent: !!s.parent,
  }));
  const seven = (id: string) => {
    const w = states.find((x) => x.account.id === id)?.usage?.sevenDay;
    return w ? effectivePct(w, now) : null;
  };
  const burns = attempt(() => accountBurns(states, seven, now)) ?? {};
  const activeStates = ["working", "background", "waiting", "blocked", "done"];
  const claudeAccounts: Snapshot["accounts"] = states.map((s) => {
    const f = s.usage?.fiveHour;
    const w = s.usage?.sevenDay;
    return {
      id: s.account.id,
      provider: "claude",
      role: s.account.role,
      loggedIn: s.loggedIn,
      five: f ? effectivePct(f, now) : null,
      fiveReset: f && f.resetsAt > now ? f.resetsAt : null,
      seven: w ? effectivePct(w, now) : null,
      sevenReset: w && w.resetsAt > now ? w.resetsAt : null,
      seenAt: s.usage?.ts ?? null,
      agents: agents.filter((a) => a.account === s.account.id && activeStates.includes(a.state)).length,
      burn: burns[s.account.id] ?? null,
    };
  });
  const gemini: Snapshot["accounts"] = geminiAccounts.map((g) => {
    const tokensToday = geminiUsageToday[g.id] ?? 0;
    const mark = geminiFull[g.id];
    const fullUntil = mark && mark.until > now ? mark.until : null;
    return {
      id: g.id,
      provider: "gemini",
      role: "worker",
      loggedIn: g.loggedIn,
      active: g.active,
      five: null,
      fiveReset: null,
      seven: null,
      sevenReset: null,
      seenAt: null,
      agents: agents.filter((a) => a.account === g.id && activeStates.includes(a.state)).length,
      burn: null,
      tokensToday,
      usageLabel: geminiUsageLabel(tokensToday),
      fullUntil,
    };
  });
  return {
    ts: now,
    accounts: [...claudeAccounts, ...gemini],
    orchestrators: orchestrators.map((o) => {
      const running = !!o.terminal && live.has(o.terminal);
      const st = agentStates[`orch:${o.name}`];
      return {
        project: o.name,
        account: o.account ?? "?",
        running,
        model: o.model,
        state: running ? (st?.state ?? "running") : "stopped",
        since: running ? (st?.at ?? null) : null,
      };
    }),
    approvals: pendingApprovals(loadApprovals()).map((a) => ({
      id: a.id,
      project: a.project,
      question: a.question,
      options: a.options,
      critical: a.critical,
      at: a.at,
      ...openMedia(a),
      ...(a.detail ? { detail: a.detail } : {}),
    })),
    infos: visibleInfos(loadApprovals(), now).map((a) => ({
      id: a.id,
      project: a.project,
      message: a.question,
      at: a.at,
      read: a.status === "read",
      ...(a.readAt ? { readAt: a.readAt } : {}),
      forBadis: !!a.forBadis,
      ...openMedia(a),
      ...(a.detail ? { detail: a.detail } : {}),
    })),
    undeliveredAnswers: undeliveredAnswers(loadApprovals(), now).map((a) => ({
      id: a.id,
      project: a.project,
      question: a.question,
      answer: a.answer ?? "",
      answeredAt: a.answeredAt ?? 0,
    })),
    hud: readHudLog()
      .filter((r) => r.at > now - 48 * 3600)
      .slice(-8)
      .reverse(),
    jarvis: !!loadRoles().jarvis && live.has(loadRoles().jarvis as string),
    // Launches waiting for the Mac to have room (admission.ts), newest first like the agents: « en file ».
    agents: [...queuedAgents(orchestrators), ...agents.reverse()],
    history: history(now),
    system,
  };
}

function queuedAgents(orchestrators: Orchestrator[]): Snapshot["agents"] {
  return liveItems(loadQueue(), pidAlive)
    .reverse()
    .map((q) => ({
      id: q.id,
      ts: q.ts,
      provider: q.provider ?? ("claude" as Provider),
      project: ownerOf(q.project, orchestrators),
      account: "", // chosen when it starts
      task: q.task,
      model: q.model,
      mode: q.mode,
      state: "queued",
      last: q.ts,
      reason: q.reason,
      parent: !!q.parent,
    }));
}

/**
 * The snapshot of this moment, fast: live terminals and per-app memory come from facts.ts (a few
 * seconds old at most while snapshots are being asked for), everything else is read now. Every
 * command it runs (sysctl, vm_stat, security, ps) is asynchronous: `acr hub serve` builds snapshots
 * in its own process and must keep answering (GET /v1/health) while the Mac is saturated.
 */
export async function currentSnapshot(): Promise<Snapshot> {
  const f = await facts();
  const cfg = loadConfig();
  const [system, loggedIn] = await Promise.all([systemStats(f.memory, f.simulators ?? null).catch(() => undefined), loggedInDirs(cfg)]);
  const sessions = readSessions();
  const now = Math.floor(Date.now() / 1000);
  const orchestrators = loadOrchestrators();
  const states = accountStates(cfg, sessions, (dir) => loggedIn.has(dir));
  const geminiAccounts = f.geminiAccounts ?? [];
  const geminiUsageToday = geminiAccounts.length ? geminiTokensTodayMap(loadGeminiUsage(), now) : {};
  const geminiFull = geminiAccounts.length ? loadGeminiFull(now) : {};
  const built = buildSnapshot(
    states,
    sessions,
    orchestrators,
    new Set(f.terminals),
    now,
    system,
    geminiAccounts,
    geminiUsageToday,
    geminiFull,
  );
  // Orca can miss the end of a turn: a "working" agent whose transcript closed its turn is shown done.
  const byId = new Map(sessions.map((x) => [x.id, x]));
  const snap = checkStates(
    built,
    (id) => {
      const s = byId.get(id);
      return s ? agentTranscript(s) : undefined;
    },
    (name) => {
      const o = orchestrators.find((x) => x.name === name);
      return o ? orchTranscript(o) : undefined;
    },
  );
  return snap;
}
