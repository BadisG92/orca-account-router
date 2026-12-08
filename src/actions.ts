// Actions shared by the CLI, the HUD inbox and the Le Hub server (hub-cli.ts): typing into an
// Orca terminal, answering an approval as someone, sending a mission to an orchestrator.
// All text typed into a terminal is one line (oneLine), so Enter is pressed only once.

import { type Answerer, answerApproval, answerText, loadRoles, oneLine, updateApprovals } from "./approvals.ts";
import { missionText } from "./hud.ts";
import { liveTerminals, orca } from "./launch.ts";
import { loadOrchestrators } from "./orchestrator.ts";

const now = () => Math.floor(Date.now() / 1000);

/** Type text into a terminal if it is still open. */
export function typeInto(terminal: string | undefined, text: string, live = liveTerminals()): boolean {
  if (!terminal || !live.has(terminal)) return false;
  orca(["terminal", "send", "--terminal", terminal, "--text", oneLine(text), "--enter"]);
  return true;
}

/** Record an answer and type it into the asker's terminal. Returns a French note for the HUD. */
export function applyAnswer(id: string, answer: string, by: Answerer): string {
  const a = updateApprovals((list) => answerApproval(list, id, answer, by, now()));
  return typeInto(a.terminal, answerText(a)) ? `réponse transmise à ${a.project}` : `réponse enregistrée ; terminal de ${a.project} fermé`;
}

/** Terminal of a mission target: "jarvis" / "friday" (roles.json) or an orchestrator's name. */
export function missionTerminal(target: string): { known: boolean; terminal?: string } {
  const roles = loadRoles();
  if (target === "jarvis" || target === "friday") {
    const t = roles[target] ?? loadOrchestrators().find((o) => o.name === target)?.terminal;
    return { known: true, terminal: t };
  }
  const o = loadOrchestrators().find((x) => x.name === target);
  return { known: !!o, terminal: o?.terminal };
}

/** Type "[HUD] Mission de Badis : …" into the target's terminal. Throws (French) when it cannot. */
export function sendMission(target: string, text: string, live = liveTerminals()): string {
  const { known, terminal } = missionTerminal(target);
  if (!known) throw new Error(`orchestrateur ${target} inconnu`);
  if (!typeInto(terminal, missionText(text), live)) throw new Error(`${target} n'est pas lancé : mission non transmise`);
  return `mission transmise à ${target}`;
}
