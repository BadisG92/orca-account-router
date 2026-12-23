// Moves blocked agents to another account, by the rules of move.ts: stops the agent's Claude Code
// (at rest, so nothing is cut), resumes its conversation in the same terminal on the new account,
// checks that it really runs there, then logs it and tells the agent and its orchestrator.
// The effects come in as `MoverDeps`, so that the sequence is tested without Orca or Claude.

import { randomUUID } from "node:crypto";
import type { StartupOutcome } from "./launch.ts";
import { failedNote, type MoveDecision, type MoveFacts, moveDecision, movedNote, RESUME_TEXT, resumeModel, stayNote } from "./move.ts";
import type { Account, Config, Session } from "./types.ts";

/** A worker's running Claude Code, from ps and `<configDir>/sessions/<pid>.json`. */
export interface Running {
  pid: number;
  conversation: string; // Claude Code session id
  cwd: string;
  status?: string;
}

/** The facts, and what only the mover needs. */
export type AgentFacts = MoveFacts & { lastModel?: string };

export interface MoverDeps {
  now(): number;
  home: string;
  sleep(ms: number): void;
  config(): Config;
  /** Everything moveDecision looks at, read now. */
  facts(s: Session, to?: string): AgentFacts;
  /** The agent's Claude Code on `account`, or undefined when there is not exactly one. */
  running(s: Session, account: Account): Running | undefined;
  /** SIGTERM, then wait for the process to end; false when it does not. */
  stop(pid: number): boolean;
  /** Type the resume command in the agent's terminal and answer its usual start screens. */
  resume(s: Session, to: Account, at: Running, conversation: string): { outcome: StartupOutcome; why?: string };
  /** Is any Claude Code of this agent still there, on whatever account? */
  alive(s: Session): boolean;
  /** After a failed move, with no Claude Code left: the original conversation again, on its own account. */
  restore(s: Session, from: Account, at: Running): boolean;
  /** Hold back what others type in its terminal while Claude Code is not there to read it. */
  hold(s: Session, on: boolean): void;
  /** Type a line to the agent; false when the screen never shows it. */
  say(s: Session, text: string): boolean;
  /** Record the session on its new account. */
  log(s: Session): void;
  /** Remember that the move failed for this limit (MoveFacts.failed). */
  failed(s: Session, limit: string): void;
  state(id: string, state: string): void;
  /** Tell the agent's orchestrator, once per `event`. */
  tell(s: Session, event: string, text: string): void;
}

export interface MoveResult {
  id: string;
  outcome: "moved" | "left" | "stayed" | "failed";
  from: string;
  to?: string;
  why: string;
}

/** Decide for one agent and, when it may move, move it. */
export function moveAgent(session: Session, d: MoverDeps, to?: string): MoveResult {
  let f = d.facts(session, to);
  // Just blocked: its hooks and Orca are still reporting the end of the turn, let them finish first.
  const age = f.limit ? d.now() - f.limit.at : Number.POSITIVE_INFINITY;
  if (f.limit?.uuid && !f.limit.uuid.startsWith("screen:") && age < SETTLE_S) {
    d.sleep((SETTLE_S - age) * 1000);
    f = d.facts(session, to);
  }
  // The model it really runs (an agent stopped by Fable's own limit went on in Opus).
  const s: Session = { ...session, model: resumeModel(session.model, f.lastModel) };
  const cfg = d.config();
  const result = (outcome: MoveResult["outcome"], why: string, target?: string): MoveResult => ({
    id: s.id,
    outcome,
    from: s.account,
    ...(target ? { to: target } : {}),
    why,
  });
  const event = f.limit?.uuid ?? "";
  const resetsAt = f.limit?.resetsAt;
  const settle = (r: Exclude<MoveDecision, { action: "move" }>): MoveResult => {
    if (r.action === "leave") return result("left", r.reason);
    if (f.limit) d.tell(s, `stay:${event}`, stayNote(s, f.limit, resetsAt, r.reason));
    return result("stayed", r.reason);
  };
  const decision = moveDecision({ ...f, session: s }, cfg, d.now(), d.home);
  if (decision.action !== "move") return settle(decision);
  const from = cfg.accounts.find((a) => a.id === s.account) as Account;
  const target = decision.to;
  const at = d.running(s, from);
  if (!at) return settle({ action: "stay", reason: "son processus Claude Code est introuvable" });
  // Hold what others type, then read again right before stopping it: it may have started a turn, or
  // Badis taken his word back.
  d.hold(s, true);
  let again: MoveDecision;
  try {
    again = moveDecision({ ...d.facts(session, target.id), session: s }, d.config(), d.now(), d.home);
  } catch (e) {
    d.hold(s, false);
    throw e; // nothing touched yet: looked at again next time
  }
  if (again.action !== "move") {
    d.hold(s, false);
    return settle(again);
  }

  // From here on the agent is stopped: whatever goes wrong ends in fail(), which never throws.
  const attempt = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined; // Orca or ps does not answer
    }
  };
  // Never leave the agent switched off: it would have gone on by itself at the reset.
  const fail = (why: string): MoveResult => {
    // Unknown counts as alive: nothing is typed over a Claude Code that may be there.
    const gone = attempt(() => d.alive(s)) === false;
    const restored = gone && attempt(() => d.restore(s, from, at)) === true;
    if (restored || attempt(() => d.alive(s))) attempt(() => d.hold(s, false));
    attempt(() => d.failed(s, event));
    attempt(() => d.state(s.id, "blocked"));
    attempt(() => d.tell(s, `fail:${event}`, failedNote(s, target.id, why, at.conversation, restored)));
    return result("failed", why, target.id);
  };
  const conversation = randomUUID();
  try {
    if (!d.stop(at.pid)) return fail("son Claude Code ne s'est pas arrêté");
    const started = d.resume(s, target, at, conversation);
    // A timeout is a slow start as often as a failure: the proof below decides.
    if (started.outcome === "blocked" || started.outcome === "needs-owner")
      return fail(`écran inattendu au redémarrage (${started.why ?? started.outcome})`);
    // Proof that it runs on the new account, in the new conversation: Claude Code's own file there.
    // Longer while a Claude Code is there: a large conversation is slow to load on a busy Mac.
    let proven = false;
    for (let i = 0; i < 90 && !proven; i++) {
      if (i) d.sleep(1000);
      proven = d.running(s, target)?.conversation === conversation;
      if (!proven && i >= 20 && attempt(() => d.alive(s)) === false) break;
    }
    if (!proven) return fail(`rien ne prouve que la conversation tourne sur ${target.id}`);
  } catch (e) {
    return fail(`Orca n'a pas relancé la conversation (${(e as Error).message.split("\n")[0].slice(0, 120)})`);
  }

  const moved: Session = {
    ...s,
    ts: d.now(),
    movedAt: d.now(),
    account: target.id,
    reason: `moved from ${from.id} (${f.limit?.kind === "week" ? "weekly" : "5 h"} limit): ${decision.reason}`,
    movedFrom: from.id,
    claudeSession: conversation,
  };
  d.log(moved);
  const resumed = d.say(moved, RESUME_TEXT);
  d.hold(s, false);
  d.state(s.id, resumed ? "working" : "waiting");
  d.tell(moved, `moved:${event}`, movedNote(s, from.id, target.id, resumed));
  return result("moved", resumed ? decision.reason : "ligne de reprise non confirmée", target.id);
}

/** Seconds left to the end-of-turn reports (worker hook: 10 s) before an agent just blocked is moved. */
export const SETTLE_S = 15;
