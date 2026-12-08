// What the phone dashboard (a Claude artifact on the orchestrator account) shows, built from
// local state only. It names accounts by their short id, never by email, and holds no secret:
// accounts, usage, orchestrators, agents and their tasks.
//
// Also keeps ~/.acr/usage-history.jsonl (one sample per tick, 48 h) for the usage chart, and
// ~/.acr/agent-states.json (last status Orca reported for each agent).

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { effectivePct } from "./pick.ts";
import { DATA, writeAtomic } from "./store.ts";
import { type SystemStats, systemStats } from "./system.ts";
import type { AccountState, Orchestrator, Session } from "./types.ts";

const HISTORY = join(DATA, "usage-history.jsonl");
const AGENT_STATES = join(DATA, "agent-states.json");

// u: account id -> [5 h %, 7 d %]; m: Mac memory used %; c: Mac CPU %.
type Sample = { ts: number; u: Record<string, [number | null, number | null]>; m?: number; c?: number };

function trySystem(): SystemStats | undefined {
  try {
    return systemStats();
  } catch {
    return undefined; // Mac stats are a bonus: never block the usage data
  }
}

export function recordSample(states: AccountState[], now: number): void {
  const u: Sample["u"] = {};
  for (const s of states) {
    u[s.account.id] = [
      s.usage?.fiveHour ? effectivePct(s.usage.fiveHour, now) : null,
      s.usage?.sevenDay ? effectivePct(s.usage.sevenDay, now) : null,
    ];
  }
  const sys = trySystem();
  const sample: Sample = { ts: now, u };
  if (sys) {
    sample.m = Math.round((sys.mem.used / sys.mem.total) * 100);
    sample.c = sys.cpu.pct;
  }
  appendFileSync(HISTORY, `${JSON.stringify(sample)}\n`, { mode: 0o600 });
  // Keep 48 h: rewrite the file when it holds older lines.
  const lines = readFileSync(HISTORY, "utf8").split("\n").filter(Boolean);
  const keep = lines.filter((l) => (JSON.parse(l) as Sample).ts > now - 48 * 3600);
  if (keep.length < lines.length) writeAtomic(HISTORY, `${keep.join("\n")}\n`);
}

function history(now: number): Sample[] {
  if (!existsSync(HISTORY)) return [];
  const all = readFileSync(HISTORY, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Sample)
    .filter((s) => s.ts > now - 24 * 3600);
  // One point per 15 minutes is plenty for a phone chart and keeps the document small.
  const out: Sample[] = [];
  for (const s of all) if (!out.length || s.ts - out[out.length - 1].ts >= 900) out.push(s);
  return out;
}

export function readAgentStates(): Record<string, { state: string; at: number }> {
  return existsSync(AGENT_STATES) ? JSON.parse(readFileSync(AGENT_STATES, "utf8")) : {};
}

export function writeAgentState(sessionId: string, state: string, now: number): void {
  const all = readAgentStates();
  all[sessionId] = { state, at: now };
  writeAtomic(AGENT_STATES, JSON.stringify(all));
}

export interface Snapshot {
  ts: number;
  accounts: {
    id: string;
    role: string;
    loggedIn: boolean;
    five: number | null;
    fiveReset: number | null;
    seven: number | null;
    sevenReset: number | null;
    seenAt: number | null;
    agents: number;
  }[];
  orchestrators: { project: string; account: string; running: boolean; model: string }[];
  agents: {
    id: string;
    ts: number;
    project: string;
    account: string;
    task: string;
    model: string;
    mode: string;
    state: string; // working | waiting | done | ended | subtask | from-orca
    last: number; // last status change Orca reported (end time, roughly, once ended)
    reason: string;
    parent: boolean;
  }[];
  history: Sample[];
  system?: SystemStats;
}

export function buildSnapshot(
  states: AccountState[],
  sessions: Session[],
  orchestrators: Orchestrator[],
  live: Set<string>,
  now: number,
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
    project: s.project.split("/").pop() ?? s.project,
    account: s.account,
    task: s.task,
    model: s.model,
    mode: s.mode,
    state: stateOf(s),
    last: agentStates[s.id]?.at ?? s.ts,
    reason: s.reason,
    parent: !!s.parent,
  }));
  return {
    ts: now,
    accounts: states.map((s) => {
      const f = s.usage?.fiveHour;
      const w = s.usage?.sevenDay;
      return {
        id: s.account.id,
        role: s.account.role,
        loggedIn: s.loggedIn,
        five: f ? effectivePct(f, now) : null,
        fiveReset: f && f.resetsAt > now ? f.resetsAt : null,
        seven: w ? effectivePct(w, now) : null,
        sevenReset: w && w.resetsAt > now ? w.resetsAt : null,
        seenAt: s.usage?.ts ?? null,
        agents: agents.filter((a) => a.account === s.account.id && ["working", "waiting", "blocked", "done"].includes(a.state)).length,
      };
    }),
    orchestrators: orchestrators.map((o) => ({
      project: o.name,
      account: o.account ?? "?",
      running: !!o.terminal && live.has(o.terminal),
      model: o.model,
    })),
    agents: agents.reverse(),
    history: history(now),
    system: trySystem(),
  };
}
