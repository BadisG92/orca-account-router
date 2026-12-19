// A freeze on new agents (acr freeze): while active, acr launch and acr run refuse every new agent,
// except for a project Badis allowed or a launch citing a question he answered "oui".
// Stored in ~/.acr/freeze.json; it always has an end date so a forgotten freeze cannot block forever.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Approval } from "./approvals.ts";
import { DATA } from "./store.ts";

export interface Freeze {
  until: number; // epoch seconds
  allow: string[]; // project names (last path segment) still allowed
  reason?: string;
}

export const FREEZE_FILE = join(DATA, "freeze.json");

export function loadFreeze(file = FREEZE_FILE, now = Date.now() / 1000): Freeze | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const f = JSON.parse(readFileSync(file, "utf8")) as Freeze;
    return f.until > now ? f : undefined;
  } catch {
    return undefined;
  }
}

export function saveFreeze(f: Freeze | undefined, file = FREEZE_FILE): void {
  writeFileSync(file, `${JSON.stringify(f ?? { until: 0, allow: [] }, null, 2)}\n`);
}

const YES = /^\s*(oui|yes|ok|lance|go)\b/i;

export function freezeBlocks(
  f: Freeze | undefined,
  project: string,
  approved: string | undefined,
  approvals: Approval[],
): { ok: true } | { ok: false; reason: string } {
  if (!f) return { ok: true };
  const name = project.replace(/\/+$/, "").split("/").pop() ?? project;
  if (f.allow.includes(name)) return { ok: true };
  if (approved) {
    const a = approvals.find((x) => x.id === approved);
    if (a?.status === "answered" && a.by === "badis" && YES.test(a.answer ?? "")) return { ok: true };
  }
  const end = new Date(f.until * 1000).toLocaleString("fr-FR", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return {
    ok: false,
    reason: `agents frozen until ${end}${f.reason ? ` (${f.reason})` : ""}: no new agent. Finish what runs. If Badis asked for this work, cite his answer with --approved <q-id> (a question he answered "oui").`,
  };
}
