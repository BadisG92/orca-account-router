// HUD log: what Badis did from the phone (answers to questions, missions for an orchestrator) and
// how acr handled it, in ~/.acr/hud-log.jsonl. Le Hub shows it and writes to it.
// (The first phone dashboard, an artifact fed by a "publisher" session, was retired on 2026-12-09.)

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { oneLine } from "./approvals.ts";
import { DATA, readJsonl } from "./store.ts";

export const HUD_LOG = join(DATA, "hud-log.jsonl");

export interface HudResult {
  id: string;
  at: number;
  kind: string;
  target: string; // approval id or orchestrator name
  ok: boolean;
  note: string; // French, shown on the page
}

/** Message typed into an orchestrator's terminal for a HUD mission. */
export function missionText(text: string): string {
  return `[HUD] Mission de Badis : ${oneLine(text)}`;
}

export function readHudLog(file = HUD_LOG): HudResult[] {
  return readJsonl<HudResult>(file);
}

export function logHud(r: HudResult, file = HUD_LOG): void {
  appendFileSync(file, `${JSON.stringify(r)}\n`, { mode: 0o600 });
}
