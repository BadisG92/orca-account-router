// Weekly pace per account: how many points of its 7-day window it used over the last 24 h, from the
// readings `acr tick` keeps in ~/.acr/usage-history.jsonl (local only), and when the window would
// reach 100 % at that pace. Before the window's reset, the account will hit the wall: acr runs its
// tasks marked mechanical in Sonnet instead of Opus, and Friday tells Badis once a week (owner's
// decision 2026-12-13, q-0d7def).

import { join } from "node:path";
import { DATA, readJsonl } from "./store.ts";

export const BURN_WINDOW = 24 * 3600;
const MIN_SPAN = 2 * 3600; // fewer hours of readings say nothing about a day

export interface Burn {
  perDay: number; // weekly-window points used per 24 h
  exhaustAt: number | null; // when the window reaches 100 % at that pace (null: nothing used)
  beforeReset: boolean; // ... and that comes before the window's reset
}

/**
 * Pace from readings of one account's weekly window (`pct` null when unknown). A drop is a reset
 * (or a stale reading corrected), never negative use: only rises count.
 */
export function burnOf(
  points: { ts: number; pct: number | null }[],
  current: number | null,
  resetAt: number | null,
  now: number,
): Burn | null {
  const pts = points
    .filter((p): p is { ts: number; pct: number } => p.pct !== null && p.ts > now - BURN_WINDOW && p.ts <= now)
    .sort((a, b) => a.ts - b.ts);
  if (pts.length < 2) return null;
  const span = pts[pts.length - 1].ts - pts[0].ts;
  if (span < MIN_SPAN) return null;
  let used = 0;
  for (let i = 1; i < pts.length; i++) used += Math.max(0, pts[i].pct - pts[i - 1].pct);
  const perDay = Math.round((used / span) * BURN_WINDOW * 10) / 10;
  const cur = current ?? pts[pts.length - 1].pct;
  const exhaustAt = cur >= 100 ? now : perDay > 0 ? Math.round(now + ((100 - cur) / perDay) * BURN_WINDOW) : null;
  return { perDay, exhaustAt, beforeReset: exhaustAt !== null && resetAt !== null && exhaustAt < resetAt };
}

/** A task marked mechanical (builds, readings, screenshots) runs in Sonnet on an account heading for the wall; code stays in Opus. */
export function mechanicalModel(model: string, burn: Burn | null | undefined): string | undefined {
  return burn?.beforeReset && /opus/i.test(model) ? "sonnet" : undefined;
}

const day = (t: number) => new Date(t * 1000).toLocaleString("fr-FR", { weekday: "short", hour: "2-digit", minute: "2-digit" });

/** « 18,5 %/24 h, vide jeu. 21:40 (avant la remise à zéro) ». */
export function burnLabel(b: Burn | null | undefined): string {
  if (!b) return "–";
  const pace = `${String(b.perDay).replace(".", ",")} %/24 h`;
  if (b.exhaustAt === null) return pace;
  return `${pace}, vide ${day(b.exhaustAt)}${b.beforeReset ? " (**avant la remise à zéro**)" : ""}`;
}

/** What Friday gets for the accounts newly heading for the wall this week (she tells Badis). */
export function burnAlertText(accounts: { id: string; burn: Burn; current: number | null; resetAt: number }[]): string {
  const lines = accounts.map(
    (a) =>
      `${a.id} (${a.current ?? "?"} %, ${String(a.burn.perDay).replace(".", ",")} %/24 h) vide ${day(a.burn.exhaustAt ?? 0)}, remise à zéro ${day(a.resetAt)}`,
  );
  return (
    `[acr] Quota hebdo : au rythme des dernières 24 h, ${accounts.length > 1 ? "ces comptes seront vides" : "ce compte sera vide"} avant la remise à zéro : ${lines.join(" ; ")}. ` +
    "acr y lance désormais les tâches mécaniques en Sonnet (le code reste en Opus). Préviens Badis."
  );
}

// --- effects ---------------------------------------------------------------------------------

interface Sample {
  ts: number;
  u: Record<string, [number | null, number | null]>;
}

const HISTORY = join(DATA, "usage-history.jsonl");

/** Each account's pace, from the local readings. */
export function accountBurns(
  states: { account: { id: string }; usage?: { sevenDay?: { resetsAt: number } } }[],
  current: (id: string) => number | null,
  now: number,
): Record<string, Burn | null> {
  const samples = readJsonl<Sample>(HISTORY).filter((s) => s.ts > now - BURN_WINDOW);
  const out: Record<string, Burn | null> = {};
  for (const s of states) {
    const id = s.account.id;
    const reset = s.usage?.sevenDay?.resetsAt;
    out[id] = burnOf(
      samples.map((x) => ({ ts: x.ts, pct: x.u[id]?.[1] ?? null })),
      current(id),
      reset && reset > now ? reset : null,
      now,
    );
  }
  return out;
}
