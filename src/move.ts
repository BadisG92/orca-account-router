// Moving an agent stopped by its account's 5-hour or weekly limit to another of Badis's accounts:
// the rules, all pure (tested in test/move.test.ts). mover.ts applies them.
// Badis allowed it once for all (q-e616ee, 2026-12-23: « Oui, à chaque fois »), recorded in
// accounts.json as `autoMove`: only between his accounts of one e-mail domain, only an agent at rest
// and stopped by the limit, the original conversation kept, and it can be switched off at any time.

import type { Approval } from "./approvals.ts";
import { badisSaidYes } from "./freeze.ts";
import { backgroundOnScreen, turnRunningOnScreen } from "./hub.ts";
import { dialogShown } from "./launch.ts";
import { pick, pinFor } from "./pick.ts";
import { type AccountLimit, parseAccountLimit } from "./transcript.ts";
import type { Account, AccountState, Config, PickRequest, Session } from "./types.ts";

/** A reset this close is waited for: the agent goes on by itself, without rereading its conversation. */
export const RESET_SOON = 15 * 60;
/** How long after the reset an agent has to go on by itself before its orchestrator is told. */
const RESUME_GRACE = 5 * 60;
/** The same agent moves at most this often in MOVE_WINDOW. */
export const MAX_MOVES = 2;
export const MOVE_WINDOW = 5 * 3600;

/** Is Badis's permission recorded and still on (accounts.json `autoMove`, backed by his « oui »)? */
export function autoMoveAllowed(cfg: Config, approvals: Approval[]): boolean {
  return cfg.autoMove?.allowed === true && badisSaidYes(cfg.autoMove.by, approvals);
}

/** Lines of the session log that moved an agent (those of 2026-12-23 at night only say so in their reason). */
const isMove = (s: Session) => !!s.movedFrom || s.reason.startsWith("moved from ");

/** How many times this agent moved in the last 5 hours. */
export function recentMoves(log: Session[], id: string, now: number): number {
  return log.filter((s) => s.id === id && isMove(s) && s.ts > now - MOVE_WINDOW).length;
}

/** When this agent last moved (epoch seconds, 0 = never): a limit hit before that is already dealt with. */
export function lastMoveAt(log: Session[], id: string): number {
  return Math.max(0, ...log.filter((s) => s.id === id && s.movedFrom).map((s) => s.ts));
}

/** Agents each account received in the last 5 hours, to spread the next ones. */
export function receivedMoves(log: Session[], now: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of log) if (isMove(s) && s.ts > now - MOVE_WINDOW) out[s.account] = (out[s.account] ?? 0) + 1;
  return out;
}

const domain = (a: Account): string => /@([^@\s]+)$/.exec(a.email ?? a.label)?.[1].toLowerCase() ?? "";

/** Accounts an agent of `from` may go to: other workers whose e-mail is in the same domain. */
export function moveTargets(states: AccountState[], from: Account): AccountState[] {
  const own = domain(from);
  if (!own) return [];
  return states.filter((s) => s.account.id !== from.id && s.account.role === "worker" && domain(s.account) === own);
}

/**
 * The account limit shown on the agent's screen, for an agent whose conversation is not found. The
 * last notice counts, unless a turn ended after it (« ✻ Crunched for 2m · done 2:12 AM »).
 */
export function limitOnScreen(tail: string[], now: number): AccountLimit | undefined {
  const at = tail.findLastIndex((l) => /^\s*⎿\s+You've hit your /.test(l));
  if (at < 0 || tail.slice(at + 1).some((l) => /^\s*✻ .* · done\b/.test(l))) return undefined;
  // The screen has no date: a reset already past today reads as tomorrow's, so look 5 hours back.
  const said = parseAccountLimit(tail[at], now - MOVE_WINDOW);
  // Further away than its window is long: that notice is an old one, its limit has been reset since.
  if (said?.resetsAt && said.resetsAt - now > (said.kind === "week" ? 7 * 86400 : MOVE_WINDOW)) return undefined;
  return said && { ...said, at: now, uuid: `screen:${tail[at].trim()}` };
}

/** « Waiting for 2 background agents to finish » and the « 1 shell » of Claude Code's footer count too. */
const BACKGROUND_FOOTER = /^\s*⏵⏵ .*· \d+ (shells?|monitors?|background tasks?|agents?)\b|Waiting for \d+ background agents?/;

/** What the mover knows of an agent when it decides. */
export interface MoveFacts {
  session: Session;
  limit?: AccountLimit; // the limit its conversation (or screen) stopped on
  screen: string[]; // its terminal, just read (empty: unreadable)
  status?: string; // Claude Code's own word on the process: "idle", "busy", "shell" (a background command)
  background: number; // background tasks its conversation shows still running
  log: Session[]; // the whole session log
  states: AccountState[]; // with their load
  request: Pick<PickRequest, "modelFull" | "modelWeek">;
  allowed: boolean; // autoMoveAllowed
  to?: string; // account asked for by hand
  failed?: string; // the limit (its uuid) an earlier move of this agent failed on
}

/**
 * `move`: go. `leave`: nothing to do and nothing to say (not blocked, or at work). `stay`: blocked
 * and not moved, the orchestrator is told why, once.
 */
export type MoveDecision =
  | { action: "move"; to: Account; reason: string }
  | { action: "leave"; reason: string }
  | { action: "stay"; reason: string };

export function moveDecision(f: MoveFacts, cfg: Config, now: number, home: string): MoveDecision {
  const s = f.session;
  const leave = (reason: string): MoveDecision => ({ action: "leave", reason });
  const stay = (reason: string): MoveDecision => ({ action: "stay", reason });
  if (s.provider === "gemini" || s.mode !== "terminal" || !s.terminal) return leave("pas un agent Claude dans un terminal");
  if (!f.limit) return leave("pas arrêté par la limite de son compte");
  if (f.limit.at <= lastMoveAt(f.log, s.id)) return leave("déjà déplacé pour cette limite");
  if (turnRunningOnScreen(f.screen) || f.status === "busy") return leave("il travaille");
  // Once per limit: a move that fails would fail again every 5 minutes. By hand, it can be tried again.
  if (!f.to && f.failed && f.failed === f.limit.uuid) return leave("déplacement déjà raté pour cette limite");
  const from = cfg.accounts.find((a) => a.id === s.account);
  if (!from) return stay(`compte ${s.account} inconnu`);
  const resetsAt = f.limit.resetsAt ?? resetOf(f.states, s.account, f.limit.kind);
  if (!resetsAt) return stay("heure de remise à zéro inconnue");
  if (resetsAt <= now) {
    // Claude Code goes on by itself at the reset, but not always. Older ones are not news.
    const since = now - resetsAt;
    return since > RESUME_GRACE && since < 2 * 3600
      ? stay("la limite est levée mais il n'a pas repris, écris-lui de continuer")
      : leave("la limite est déjà remise à zéro");
  }
  // Blocked for sure from here on: whatever keeps it there is said (its « bloqué » notice was left to us).
  if (!f.screen.some((l) => l.trim())) return stay("son écran est illisible");
  if (dialogShown(f.screen.join("\n"))) return stay("une question attend à son écran");
  if (resetsAt - now <= RESET_SOON) return stay("la remise à zéro est dans moins de 15 min");
  if (f.background || f.status === "shell" || backgroundOnScreen(f.screen) || f.screen.some((l) => BACKGROUND_FOOTER.test(l)))
    return stay("une commande tourne encore en arrière-plan et serait coupée");
  if (recentMoves(f.log, s.id, now) >= MAX_MOVES) return stay(`déjà déplacé ${MAX_MOVES} fois en 5 h`);
  if (!f.allowed) return stay("pas d'accord de Badis enregistré (autoMove dans accounts.json)");
  const pinned = pinFor(cfg, s.project, home);
  if (pinned && pinned !== f.to) return stay(`projet réservé au compte ${pinned}`);
  const targets = moveTargets(f.states, from);
  if (f.to && !targets.some((t) => t.account.id === f.to))
    return stay(`${f.to} n'est pas un autre compte agent du même domaine que ${from.id}`);
  const r = pick(
    cfg,
    f.to ? targets.filter((t) => t.account.id === f.to) : targets,
    { project: s.project, model: s.model, size: s.size, received: receivedMoves(f.log, now), ...f.request },
    now,
    home,
  );
  if (!r.ok) return stay(f.to ? `pas de place sur ${f.to}` : "aucun autre compte n'a de place");
  return { action: "move", to: r.account, reason: r.reason };
}

function resetOf(states: AccountState[], id: string, kind: AccountLimit["kind"]): number | undefined {
  const u = states.find((s) => s.account.id === id)?.usage;
  return (kind === "week" ? u?.sevenDay : u?.fiveHour)?.resetsAt;
}

/** The model to resume with: the launch's, unless the agent was switched to another since (/model). */
export function resumeModel(launched: string, last: string | undefined): string {
  if (!last || last === launched || last.includes(launched.toLowerCase())) return launched;
  return last;
}

/** The running Claude Code process of an acr worker, from `ps -Axo pid=,args=` lines: exactly one, or none. */
export function workerPid(ps: string[], id: string): number | undefined {
  const hits = ps.filter((l) => /^\s*\d+\s+(\S*\/)?claude\s/.test(l) && l.includes(`/hooks/${id}.json`));
  return hits.length === 1 ? Number.parseInt(hits[0], 10) : undefined;
}

const hhmm = (t: number) => new Date(t * 1000).toLocaleString("fr-FR", { weekday: "short", hour: "2-digit", minute: "2-digit" });
const limitName = (l: AccountLimit) => (l.kind === "week" ? "limite de la semaine" : "limite de 5 h");

/** The one line the orchestrator gets for an agent that moved. */
export const movedNote = (s: Session, from: string, to: string, resumed: boolean): string =>
  `[acr] L'agent « ${s.task} » est passé de ${from} à ${to} (compte plein)${
    resumed ? ", il reprend seul : rien à faire." : ", mais la ligne de reprise ne s'affiche pas : écris-lui de continuer."
  }`;

/** The one line the orchestrator gets for an agent that stays blocked. */
export function stayNote(s: Session, limit: AccountLimit, resetsAt: number | undefined, why: string): string {
  const when = resetsAt ? `, remise à zéro ${hhmm(resetsAt)}` : "";
  return `[acr] L'agent « ${s.task} » est arrêté : ${limitName(limit)} du compte ${s.account} atteinte${when}. Pas déplacé : ${why}.`;
}

/** The one line the orchestrator gets when a move stopped halfway. */
export const failedNote = (s: Session, to: string, why: string, conversation: string, restored: boolean): string =>
  `[acr] L'agent « ${s.task} » n'a pas pu passer de ${s.account} à ${to} : ${why}. ${
    restored
      ? `Remis sur ${s.account}, il attend la remise à zéro : écris-lui alors de continuer.`
      : `Sa conversation est intacte (${conversation}) : regarde son terminal ${s.terminal} et relance-le.`
  }`;

/** What the agent reads when it wakes up on its new account. */
export const RESUME_TEXT =
  "[acr] Ton compte avait atteint sa limite : tu continues sur un autre compte, avec la même conversation. Vérifie où en était ta dernière action, puis reprends là où tu en étais.";
