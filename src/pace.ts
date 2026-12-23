// How fast each account's 5-hour window fills right now, so that a launch does not go to an account
// that its own agents will empty before the window resets (night of 2026-12-23: 10 agents stopped on
// hub at 02:12, launched there while its window rose by 30 to 50 points an hour). Local files only.

import { join } from "node:path";
import { knownTerminals } from "./facts.ts";
import { effectivePct } from "./pick.ts";
import { readAgentStates } from "./snapshot.ts";
import { DATA, readJsonl } from "./store.ts";
import type { AccountState, Session } from "./types.ts";

export interface Reading {
  ts: number;
  pct: number | null;
}

const MIN_SPAN = 600; // under 10 minutes of readings, a rise says nothing

const RESET_DROP = 5; // smaller drops are readings out of order

/**
 * Points of the 5-hour window used per hour (pure): the faster of the last half hour and the last
 * hour, so that a burst of launches shows quickly. A drop is a reset, never negative use.
 * `sinceReset`: only what came after the last reset counts (no agent at work any more: the pace that
 * filled the previous window says nothing about the new one).
 */
export function fiveHourRate(all: Reading[], now: number, sinceReset = false): number {
  const reset = sinceReset ? all.findLastIndex((r, i) => i > 0 && (all[i - 1].pct ?? 0) - (r.pct ?? 100) >= RESET_DROP) : -1;
  const readings = all.slice(Math.max(0, reset));
  const over = (span: number): number => {
    const pts = readings
      .filter((p): p is { ts: number; pct: number } => p.pct !== null && p.ts >= now - span && p.ts <= now)
      .sort((a, b) => a.ts - b.ts);
    if (pts.length < 2) return 0;
    const seconds = pts[pts.length - 1].ts - pts[0].ts;
    if (seconds < MIN_SPAN) return 0;
    let used = 0;
    for (let i = 1; i < pts.length; i++) used += Math.max(0, pts[i].pct - pts[i - 1].pct);
    return (used / seconds) * 3600;
  };
  return Math.max(over(1800), over(3600));
}

/**
 * Agents really working on each account (pure): Claude agents in a live terminal whose last recorded
 * state is "working". One launched in the last 10 minutes counts without a state or a listed terminal
 * (both lists are a few minutes old). `live` undefined: the terminals are unknown, states decide.
 */
export function workingAgents(
  sessions: Session[],
  states: Record<string, { state: string }>,
  live: Set<string> | undefined,
  now: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of sessions) {
    if (s.provider === "gemini" || s.mode !== "terminal" || !s.terminal || s.ts < now - 48 * 3600) continue;
    const recent = (s.movedAt ?? s.ts) > now - 600;
    if (live && !live.has(s.terminal) && !recent) continue;
    const state = states[s.id]?.state ?? (recent ? "working" : undefined);
    if (state === "working") out[s.account] = (out[s.account] ?? 0) + 1;
  }
  return out;
}

/** The account states with their load (agents at work, recent rise), for pick(). */
export function withLoads(states: AccountState[], sessions: Session[], now: number): AccountState[] {
  const samples = readJsonl<{ ts: number; u: Record<string, [number | null, number | null]> }>(join(DATA, "usage-history.jsonl")).filter(
    (s) => s.ts > now - 3600,
  );
  const known = knownTerminals();
  const agents = workingAgents(sessions, readAgentStates(), known?.length ? new Set(known) : undefined, now);
  return states.map((s) => {
    const id = s.account.id;
    const readings: Reading[] = samples.map((x) => ({ ts: x.ts, pct: x.u[id]?.[0] ?? null }));
    // The history is 5 minutes behind at most: end it on the current reading.
    const five = s.usage?.fiveHour;
    if (five) readings.push({ ts: now, pct: effectivePct(five, now) });
    const working = agents[id] ?? 0;
    return { ...s, load: { agents: working, perHour: fiveHourRate(readings, now, working === 0) } };
  });
}
