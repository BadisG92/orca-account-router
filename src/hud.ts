// The HUD write path: what Badis does on the phone dashboard comes back to the Mac.
//
// The page writes documents "inbox/<id>" into its artifact database: an answer to a pending
// approval, or a mission for an orchestrator. acr cannot read that database (only Claude's
// Artifacts tools can), so the publisher session copies the inbox into a new file
// ~/.acr/hud-inbox/<push>.json on each push, with the Write tool, which is the only tool it may
// use outside the Artifacts ones (Write is allowed in that one folder only, every other tool is
// denied: see publish.ts). Then it deletes the documents it copied. acr applies the file here:
//   answer  -> same rules as `acr answer <id> "<text>" --by badis`
//   mission -> typed into that orchestrator's terminal, prefixed "[HUD] Mission de Badis :"
// Every item is checked: the file content is treated as untrusted data. Results go to
// ~/.acr/hud-log.jsonl (shown on the page), which also stops an item from being applied twice.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { oneLine } from "./approvals.ts";
import { DATA } from "./store.ts";

export const INBOX_DIR = join(DATA, "hud-inbox");
export const HUD_LOG = join(DATA, "hud-log.jsonl");

export type InboxItem =
  | { id: string; kind: "answer"; approval: string; answer: string }
  | { id: string; kind: "mission"; target: string; text: string };

export interface HudResult {
  id: string;
  at: number;
  kind: string;
  target: string; // approval id or orchestrator name
  ok: boolean;
  note: string; // French, shown on the page
}

const DOC_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() && v.length <= max ? v : undefined);

/**
 * Parse what the publisher wrote: an array of {id, data} (data = the page's document). Items
 * that do not match exactly one of the two shapes are returned as `rejected` with a reason.
 */
export function parseInbox(text: string): { items: InboxItem[]; rejected: { id: string; why: string }[] } {
  const items: InboxItem[] = [];
  const rejected: { id: string; why: string }[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { items, rejected: [{ id: "?", why: "fichier illisible" }] };
  }
  if (!Array.isArray(raw)) return { items, rejected: [{ id: "?", why: "pas une liste" }] };
  for (const entry of raw) {
    const e = (entry ?? {}) as Record<string, unknown>;
    const id =
      String(e.id ?? "?")
        .split("/")
        .pop() ?? "?";
    const d = (e.data && typeof e.data === "object" ? e.data : e) as Record<string, unknown>;
    if (!DOC_ID.test(id)) {
      rejected.push({ id: "?", why: "identifiant invalide" });
      continue;
    }
    if (d.kind === "answer") {
      const approval = str(d.approval, 32);
      const answer = str(d.answer, 2000);
      if (approval && answer) items.push({ id, kind: "answer", approval, answer });
      else rejected.push({ id, why: "réponse incomplète" });
    } else if (d.kind === "mission") {
      const target = str(d.orchestrator, 64);
      const text = str(d.text, 4000);
      if (target && NAME.test(target) && text) items.push({ id, kind: "mission", target, text: oneLine(text) });
      else rejected.push({ id, why: "mission incomplète" });
    } else rejected.push({ id, why: "type inconnu" });
  }
  return { items, rejected };
}

/** Message typed into an orchestrator's terminal for a HUD mission. */
export function missionText(text: string): string {
  return `[HUD] Mission de Badis : ${oneLine(text)}`;
}

export function readHudLog(file = HUD_LOG): HudResult[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as HudResult);
}

export function logHud(r: HudResult, file = HUD_LOG): void {
  appendFileSync(file, `${JSON.stringify(r)}\n`, { mode: 0o600 });
}

/**
 * Apply parsed items with the given effects (cli.ts passes the real ones, tests fakes). An item
 * already in the log is skipped. Each effect returns a French note, or throws to refuse.
 */
export function applyItems(
  items: InboxItem[],
  seen: Set<string>,
  effects: { answer: (approval: string, text: string) => string; mission: (target: string, text: string) => string },
  now: number,
): HudResult[] {
  const out: HudResult[] = [];
  for (const it of items) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    const target = it.kind === "answer" ? it.approval : it.target;
    try {
      const note = it.kind === "answer" ? effects.answer(it.approval, it.answer) : effects.mission(it.target, it.text);
      out.push({ id: it.id, at: now, kind: it.kind, target, ok: true, note });
    } catch (e) {
      out.push({ id: it.id, at: now, kind: it.kind, target, ok: false, note: (e as Error).message });
    }
  }
  return out;
}
