// Actions shared by the CLI, the HUD inbox and the Le Hub server (hub-cli.ts): typing into an
// Orca terminal, answering an approval as someone, sending a mission to an orchestrator.
// All text typed into a terminal is one line (oneLine), so Enter is pressed only once.

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Answerer,
  type Approval,
  answerApproval,
  answerTargets,
  answerText,
  answerTextForOrchestrator,
  loadRoles,
  oneLine,
  updateApprovals,
} from "./approvals.ts";
import { missionText } from "./hud.ts";
import { liveTerminals, orca } from "./launch.ts";
import { loadOrchestrators } from "./orchestrator.ts";
import { DATA, readSessions } from "./store.ts";
import type { Provider } from "./types.ts";

const now = () => Math.floor(Date.now() / 1000);

// While an agent is moved to another account (mover.ts), its terminal is a bare shell for a few
// seconds, or longer when the move failed: a text typed there would be run as a command. Its mark holds
// it back until Claude Code is seen there again (`acr move` checks every tick).
const holdFile = (terminal: string) => join(DATA, "moving", terminal);

export function holdTerminal(terminal: string, on: boolean): void {
  mkdirSync(join(DATA, "moving"), { recursive: true, mode: 0o700 });
  if (on) writeFileSync(holdFile(terminal), "", { mode: 0o600 });
  else rmSync(holdFile(terminal), { force: true });
}

export const terminalHeld = (terminal: string): boolean => existsSync(holdFile(terminal));

export function heldTerminals(): string[] {
  try {
    return readdirSync(join(DATA, "moving"));
  } catch {
    return []; // none yet
  }
}

/** Type text into a terminal if it is still open; false when it is closed, held (being moved) or Orca refuses. */
export function typeInto(terminal: string | undefined, text: string, live = liveTerminals()): boolean {
  if (!terminal || !live.has(terminal) || terminalHeld(terminal)) return false;
  try {
    orca(["terminal", "send", "--terminal", terminal, "--text", oneLine(text), "--enter"]);
    return true;
  } catch {
    return false; // closed in the meantime (« Command failed »): the caller keeps it to retry
  }
}

/** The terminal of the orchestrator registered for a project (by its short name). */
export function projectOrchestratorTerminal(project: string): string | undefined {
  return loadOrchestrators().find((o) => o.name === project)?.terminal;
}

/** The texts to type for an answer, by terminal (see answerTargets). */
export function answerDeliveries(a: Approval, live: Set<string>): { terminal: string; text: string }[] {
  const targets = answerTargets(a, live, projectOrchestratorTerminal(a.project));
  const askerLive = targets.some((t) => t.asker);
  return targets.map((t) => ({ terminal: t.terminal, text: t.asker ? answerText(a) : answerTextForOrchestrator(a, askerLive) }));
}

/** Record where an answer was typed (none: kept for `acr tick` to retry). */
export function recordAnswerDelivery(id: string, typed: string[]): void {
  updateApprovals((list) => {
    const a = list.find((x) => x.id === id);
    if (a) Object.assign(a, { answerDelivered: typed.length > 0, answerTo: [...new Set([...(a.answerTo ?? []), ...typed])] });
  });
}

/** Type an answer wherever it should go now; returns the terminals it reached. */
export function deliverAnswer(a: Approval, live = liveTerminals()): string[] {
  const typed = answerDeliveries(a, live)
    .filter((d) => typeInto(d.terminal, d.text, live))
    .map((d) => d.terminal);
  recordAnswerDelivery(a.id, typed);
  return typed;
}

/** Record an answer and type it to the asker (and its orchestrator). Returns a French note for the HUD. */
export function applyAnswer(id: string, answer: string, by: Answerer, from?: "jarvis"): string {
  const a = updateApprovals((list) => answerApproval(list, id, answer, by, now(), from));
  const typed = deliverAnswer(a);
  if (!typed.length) return `réponse enregistrée ; terminal de ${a.project} fermé, acr la retransmettra à son orchestrateur`;
  return typed.includes(a.terminal) ? `réponse transmise à ${a.project}` : `réponse transmise à l'orchestrateur de ${a.project}`;
}

/** Terminal of a mission target: "jarvis" / "friday" (roles.json), an orchestrator's name, or a worker session id. */
export function missionTerminal(target: string): { known: boolean; terminal?: string; provider?: Provider; isAgent?: boolean } {
  const roles = loadRoles();
  if (target === "jarvis" || target === "friday") {
    const t = roles[target] ?? loadOrchestrators().find((o) => o.name === target)?.terminal;
    return { known: true, terminal: t, provider: "claude" };
  }
  const o = loadOrchestrators().find((x) => x.name === target);
  if (o) return { known: true, terminal: o.terminal, provider: "claude" };
  const s = readSessions().findLast((x) => x.id === target && x.mode === "terminal");
  if (s) return { known: true, terminal: s.terminal, provider: s.provider ?? "claude", isAgent: true };
  return { known: false };
}

/** Type "[HUD] Mission de Badis : …" into the target's terminal. Throws (French) when it cannot. */
export function sendMission(target: string, text: string, live = liveTerminals()): string {
  const { known, terminal } = missionTerminal(target);
  if (!known) throw new Error(`orchestrateur ${target} inconnu`);
  if (!typeInto(terminal, missionText(text), live)) throw new Error(`${target} n'est pas lancé : mission non transmise`);
  return `mission transmise à ${target}`;
}
