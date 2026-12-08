// The choice of account: a pure function of the config, each account's state and the request.
// No I/O here, so every rule is covered by tests (test/pick.test.ts).

import type { Account, AccountState, Config, PickRequest, PickResult, Size, Window } from "./types.ts";

// Rough share of a 5-hour window a task consumes, in percentage points. Deliberately pessimistic:
// it only decides whether an account has room, and keeps launches from piling on one account
// before its usage snapshot refreshes.
export const COST_5H: Record<Size, number> = { s: 3, m: 8, l: 20 };
export const COST_7D: Record<Size, number> = { s: 0.5, m: 1.5, l: 4 };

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
}

export function headroom(s: AccountState, cfg: Config, size: Size, now: number): Headroom {
  const pending5 = s.inFlight.reduce((sum, z) => sum + COST_5H[z], 0);
  const pending7 = s.inFlight.reduce((sum, z) => sum + COST_7D[z], 0);
  const fiveUsed = effectivePct(s.usage?.fiveHour, now) + pending5;
  const sevenUsed = effectivePct(s.usage?.sevenDay, now) + pending7;
  return {
    five: cfg.thresholds.fiveHourMax - fiveUsed - COST_5H[size],
    seven: cfg.thresholds.sevenDayMax - sevenUsed - COST_7D[size],
    fiveUsed,
    sevenUsed,
  };
}

function allowsModel(a: Account, model: string): boolean {
  // "any": the launcher did not say which model (e.g. an agent started from Orca's UI).
  return model === "any" || a.models.includes("*") || a.models.includes(model);
}

function eligible(a: Account, req: PickRequest, home: string): boolean {
  return a.projects.some((g) => matchesProject(g, req.project, home)) && allowsModel(a, req.model);
}

function describe(h: Headroom): string {
  return `5h ${Math.round(h.fiveUsed)}%, 7d ${Math.round(h.sevenUsed)}%`;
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
 * 3. Otherwise, among eligible logged-in workers with room in both windows, the one with the most
 *    5-hour room wins (ties: most 7-day room).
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
    return { ok: true, account: s.account, reason: `forced by caller (${describe(headroom(s, cfg, req.size, now))})` };
  }

  const pinned = pinFor(cfg, req.project, home);
  if (pinned) {
    const s = byId.get(pinned);
    if (!s) return { ok: false, reason: `project is pinned to unknown account "${pinned}"` };
    if (!s.loggedIn) return { ok: false, reason: `pinned account "${pinned}" is not logged in` };
    const h = headroom(s, cfg, req.size, now);
    if (h.five < 0 || h.seven < 0)
      return { ok: false, reason: `pinned account "${pinned}" has no room (${describe(h)})${resetHint(s, now)}` };
    return { ok: true, account: s.account, reason: `pinned to this project (${describe(h)})` };
  }

  const candidates = states.filter((s) => eligible(s.account, req, home));
  const workers = candidates.filter((s) => s.account.role === "worker");
  const usable = (list: AccountState[]) =>
    list
      .filter((s) => s.loggedIn)
      .map((s) => ({ s, h: headroom(s, cfg, req.size, now) }))
      .filter(({ h }) => h.five >= 0 && h.seven >= 0)
      .sort((a, b) => b.h.five - a.h.five || b.h.seven - a.h.seven);

  const best = usable(workers)[0];
  if (best) return { ok: true, account: best.s.account, reason: `most room among workers (${describe(best.h)})` };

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
  return { ok: false, reason: `every eligible account is full or signed out${when}` };
}
