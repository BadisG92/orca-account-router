// A freeze on new Claude agents (acr freeze): while active, acr launch and acr run refuse every
// new Claude agent, except for a project Badis allowed or a launch citing a question he answered
// "oui". Gemini (Antigravity) agents have their own quota and are never blocked by a freeze.
// Stored in ~/.acr/freeze.json; it always has an end date so a forgotten freeze cannot block forever.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Approval } from "./approvals.ts";
import { DATA } from "./store.ts";
import type { Provider } from "./types.ts";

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

/** Did Badis himself answer "oui" to the question cited with --approved? */
export function badisSaidYes(approved: string | undefined, approvals: Approval[]): boolean {
  return Boolean(
    approved && approvals.some((x) => x.id === approved && x.status === "answered" && x.by === "badis" && YES.test(x.answer ?? "")),
  );
}

/**
 * Did someone other than the author agree to show Badis a visual the fresh eye calls « amateur »
 * (look.ts)? A « oui » from Badis or Jarvis to a question naming that look; Jarvis's own question
 * is typed back to him, so only Badis can answer that one.
 */
export function lookApproved(id: string, approved: string, approvals: Approval[], jarvis: string | undefined): boolean {
  if (badisSaidYes(approved, approvals)) return approvals.some((x) => x.id === approved && x.question.includes(id));
  return approvals.some(
    (x) =>
      x.id === approved &&
      x.status === "answered" &&
      x.by === "jarvis" &&
      x.terminal !== jarvis &&
      x.question.includes(id) &&
      YES.test(x.answer ?? ""),
  );
}

/**
 * --force (start although the Mac is saturated) is Badis's: refused to anything launched by acr
 * (ACR_ROLE) or running inside a Claude Code session (CLAUDECODE, which covers Jarvis's home
 * terminal), unless it cites a question he answered "oui". A plain shell is Badis. Like roles.ts,
 * this prevents accidents, not a determined agent.
 */
export function forceAllowed(
  env: Record<string, string | undefined>,
  approved: string | undefined,
  approvals: Approval[],
): { ok: true } | { ok: false; reason: string } {
  if ((!env.ACR_ROLE && !env.CLAUDECODE) || badisSaidYes(approved, approvals)) return { ok: true };
  return {
    ok: false,
    reason:
      '--force is reserved to Badis. Launch without it: the agent is queued and starts by itself when the Mac has room. If Badis asked for it, cite his answer with --approved <q-id> (a question he answered "oui").',
  };
}

export function freezeBlocks(
  f: Freeze | undefined,
  project: string,
  approved: string | undefined,
  approvals: Approval[],
  provider: Provider = "claude",
  account?: string,
): { ok: true } | { ok: false; reason: string } {
  // Freeze saves Claude quota only; Gemini (Antigravity) has its own quota and passes.
  if (!f || provider !== "claude") return { ok: true };
  const name = project.replace(/\/+$/, "").split("/").pop() ?? project;
  const projectAllowed = f.allow.includes(name);
  const badisApproved = badisSaidYes(approved, approvals);
  if (!projectAllowed && !badisApproved) {
    const end = new Date(f.until * 1000).toLocaleString("fr-FR", { weekday: "short", hour: "2-digit", minute: "2-digit" });
    return {
      ok: false,
      reason: `agents frozen until ${end}${f.reason ? ` (${f.reason})` : ""}: no new agent. Finish what runs. If Badis asked for this work, cite his answer with --approved <q-id> (a question he answered "oui").`,
    };
  }
  if (account && !badisApproved) return { ok: false, reason: "--account is not allowed during a freeze" };
  return { ok: true };
}
