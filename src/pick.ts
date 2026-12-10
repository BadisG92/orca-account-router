// The choice of account: a pure function of the config, each account's state and the request.
// No I/O here, so every rule is covered by tests (test/pick.test.ts).

import type { Account, AccountState, Config, PickRequest, PickResult, Size, Window } from "./types.ts";

// Rough share of a 5-hour window a task consumes, in percentage points. Deliberately pessimistic:
// it only decides whether an account has room, and keeps launches from piling on one account
// before its usage snapshot refreshes.
export const COST_5H: Record<Size, number> = { s: 3, m: 8, l: 20 };
export const COST_7D: Record<Size, number> = { s: 0.5, m: 1.5, l: 4 };

// How much faster than the base cost a model drains the quota (Fable draws down usage faster than
// Opus; Haiku far slower). Unknown models count as 1.
export const MODEL_WEIGHT: Record<string, number> = { fable: 2, haiku: 0.5 };

// Weekly quota is use-it-or-lose-it: whatever is left at the weekly reset is gone. Among workers
// with room, acr therefore prefers the one that must spend the most per day to use its week
// (weekly room / days until its weekly reset). Accounts within this share of the best are
// considered equal, and the most 5-hour room wins among them.
export const URGENCY_TIE = 0.8;

// Close to its weekly cap, an account can block an agent in the middle of its task: the costs above
// are rough and a task can run for hours. A worker is only chosen with less weekly room than this
// left after the task (and the ones in flight) when no other worker has more.
export const WEEK_MARGIN: Record<Size, number> = { s: 2, m: 5, l: 10 };

/** Usage of a window right now: once its reset time has passed, the window is back to 0 %. */
export function effectivePct(w: Window | undefined, now: number): number {
  if (!w) return 0; // never used on this Mac: assume a fresh window
  return now >= w.resetsAt ? 0 : w.usedPct;
}

/** Does `project` match a glob like "~/Projects/acme-*" or "*"? Only "*" wildcards are supported. */
export function matchesProject(glob: string, project: string, home: string): boolean {
  if (glob === "*") return true;
  const g = glob.startsWith("~/") ? home + glob.slice(1) : glob;
  const re = new RegExp(`^${g.split("*").map(escapeRe).join(".*")}(/.*)?$`);
  return re.test(project);
}

function escapeRe(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Longest pinned prefix that contains the project, if any. */
export function pinFor(cfg: Config, project: string, home: string): string | undefined {
  let best: { len: number; id: string } | undefined;
  for (const [prefix, id] of Object.entries(cfg.pins)) {
    const p = prefix.startsWith("~/") ? home + prefix.slice(1) : prefix;
    if ((project === p || project.startsWith(p.endsWith("/") ? p : `${p}/`)) && (!best || p.length > best.len)) {
      best = { len: p.length, id };
    }
  }
  return best?.id;
}

interface Headroom {
  five: number; // points left in the 5-hour window after this task and in-flight ones
  seven: number;
  fiveUsed: number;
  sevenUsed: number;
  fiveKnown: boolean; // a 5-hour reading exists (still inside its window, or past its reset: then 0 %)
}

export function headroom(s: AccountState, cfg: Config, size: Size, now: number, model = "any"): Headroom {
  const w = MODEL_WEIGHT[model] ?? 1;
  const pending5 = s.inFlight.reduce((sum, z) => sum + COST_5H[z], 0);
  const pending7 = s.inFlight.reduce((sum, z) => sum + COST_7D[z], 0);
  const fiveUsed = effectivePct(s.usage?.fiveHour, now) + pending5;
  const sevenUsed = effectivePct(s.usage?.sevenDay, now) + pending7;
  return {
    five: cfg.thresholds.fiveHourMax - fiveUsed - COST_5H[size] * w,
    seven: cfg.thresholds.sevenDayMax - sevenUsed - COST_7D[size] * w,
    fiveUsed,
    sevenUsed,
    fiveKnown: !!s.usage?.fiveHour,
  };
}

/** Days until the weekly window resets (7 when unknown: a fresh week). */
export function daysToWeeklyReset(s: AccountState, now: number): number {
  const r = s.usage?.sevenDay?.resetsAt;
  return r && r > now ? (r - now) / 86400 : 7;
}

/** Weekly room the account must spend per day so that none of it is lost at the reset. */
export function weeklyUrgency(s: AccountState, h: Headroom, now: number): number {
  return Math.max(h.seven, 0) / Math.max(daysToWeeklyReset(s, now), 0.25);
}

function allowsModel(a: Account, model: string): boolean {
  // "any": the launcher did not say which model (e.g. an agent started from Orca's UI).
  return model === "any" || a.models.includes("*") || a.models.includes(model);
}

/** May this account serve this project with this model (explicit config)? */
export function eligible(a: Account, req: PickRequest, home: string): boolean {
  return a.projects.some((g) => matchesProject(g, req.project, home)) && allowsModel(a, req.model);
}

function describe(h: Headroom): string {
  return `5h ${h.fiveKnown ? `${Math.round(h.fiveUsed)}%` : "unknown"}, 7d ${Math.round(h.sevenUsed)}%`;
}

function resetHint(s: AccountState, now: number): string {
  const r = s.usage?.fiveHour?.resetsAt;
  if (!r || r <= now) return "";
  const d = new Date(r * 1000);
  return ` (5h window resets at ${d.toTimeString().slice(0, 5)})`;
}

/**
 * Rules, in order:
 * 1. A forced account (caller's choice) is used if it exists, is logged in and may serve the project.
 * 2. A pinned account for the project (mission account) is used, or the launch is refused: work is
 *    never silently moved to another account.
 * 3. Otherwise, among eligible logged-in workers with room in both windows, the one whose weekly
 *    quota would be lost first wins (weekly room per day left before its reset, see URGENCY_TIE);
 *    among comparable ones, the most 5-hour room. Workers that would keep less than WEEK_MARGIN of
 *    weekly room only come in when no worker keeps more, and workers with no 5-hour reading come
 *    after those with one.
 * 4. The orchestrator account is a backup only when no worker can take the task.
 */
export function pick(cfg: Config, states: AccountState[], req: PickRequest, now: number, home: string): PickResult {
  const byId = new Map(states.map((s) => [s.account.id, s]));

  if (req.account) {
    const s = byId.get(req.account);
    if (!s) return { ok: false, reason: `unknown account "${req.account}"` };
    if (!s.loggedIn) return { ok: false, reason: `account "${req.account}" is not logged in` };
    if (!s.account.projects.some((g) => matchesProject(g, req.project, home)))
      return { ok: false, reason: `account "${req.account}" may not serve ${req.project}` };
    return { ok: true, account: s.account, reason: `forced by caller (${describe(headroom(s, cfg, req.size, now, req.model))})` };
  }

  const pinned = pinFor(cfg, req.project, home);
  if (pinned) {
    const s = byId.get(pinned);
    if (!s) return { ok: false, reason: `project is pinned to unknown account "${pinned}"` };
    if (!s.loggedIn) return { ok: false, reason: `pinned account "${pinned}" is not logged in` };
    const h = headroom(s, cfg, req.size, now, req.model);
    if (h.five < 0 || h.seven < 0)
      return { ok: false, reason: `pinned account "${pinned}" has no room (${describe(h)})${resetHint(s, now)}` };
    const full = req.modelFull?.[pinned];
    if (full) return { ok: false, reason: `pinned account "${pinned}" has hit its ${full} limit: launch with another --model (opus)` };
    return { ok: true, account: s.account, reason: `pinned to this project (${describe(h)})` };
  }

  const candidates = states.filter((s) => eligible(s.account, req, home));
  const workers = candidates.filter((s) => s.account.role === "worker");
  const usable = (list: AccountState[]) =>
    list
      .filter((s) => s.loggedIn && !req.modelFull?.[s.account.id])
      .map((s) => ({ s, h: headroom(s, cfg, req.size, now, req.model) }))
      .filter(({ h }) => h.five >= 0 && h.seven >= 0)
      .sort((a, b) => b.h.five - a.h.five || b.h.seven - a.h.seven);

  const all = usable(workers).map((x) => ({ ...x, u: weeklyUrgency(x.s, x.h, now) }));
  const margin = WEEK_MARGIN[req.size] * (MODEL_WEIGHT[req.model] ?? 1);
  const roomy = all.filter((x) => x.h.seven >= margin);
  // An unknown 5-hour window (no reading: mergeReadings keeps the last one while inside its window)
  // counts as 0 % but ranks after every account with a known reading.
  const known = (list: typeof all) => list.filter((x) => x.h.fiveKnown);
  const unknown = (list: typeof all) => list.filter((x) => !x.h.fiveKnown);
  const ok = [known(roomy), unknown(roomy), known(all), unknown(all)].find((l) => l.length) ?? [];
  if (ok.length) {
    const top = Math.max(...ok.map((x) => x.u));
    const best = ok.filter((x) => x.u >= top * URGENCY_TIE)[0]; // already sorted by 5h room
    const soonest = ok.length > 1 && best.u > Math.max(...ok.filter((x) => x !== best).map((x) => x.u)) / URGENCY_TIE;
    const days = daysToWeeklyReset(best.s, now);
    const tight = !roomy.length ? "; close to its weekly limit, no worker has more room" : "";
    const why = (soonest ? `week resets soonest with room (in ${days.toFixed(1)} d)` : "most room among workers") + tight;
    return { ok: true, account: best.s.account, reason: `${why} (${describe(best.h)})` };
  }

  const backup = usable(candidates.filter((s) => s.account.role === "orchestrator"))[0];
  if (backup) {
    const why = workers.length ? "every eligible worker is full or signed out" : "no worker may serve this project";
    return { ok: true, account: backup.s.account, reason: `backup: ${why} (${describe(backup.h)})` };
  }

  if (!candidates.length) return { ok: false, reason: `no account may serve ${req.project} with model ${req.model}` };
  const soonest = candidates
    .map((s) => s.usage?.fiveHour?.resetsAt ?? 0)
    .filter((r) => r > now)
    .sort((a, b) => a - b)[0];
  const when = soonest ? ` (next 5h reset at ${new Date(soonest * 1000).toTimeString().slice(0, 5)})` : "";
  const modelFull = candidates.filter((s) => req.modelFull?.[s.account.id]).map((s) => `${s.account.id} ${req.modelFull?.[s.account.id]}`);
  if (modelFull.length) return { ok: false, reason: `model limit reached (${modelFull.join(", ")}): launch with another --model (opus)` };
  return { ok: false, reason: `every eligible account is full or signed out${when}` };
}
