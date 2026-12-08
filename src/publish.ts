// Sends the dashboard snapshot to the phone dashboard: a Claude artifact owned by the orchestrator
// account, whose database document "state/current" the page shows live.
//
// Only Claude can write an artifact's database, through its Artifacts tools, and those load in
// interactive sessions only (not in `claude -p`). So acr keeps one small interactive session for
// this ("publisher": orchestrator account, Haiku, no Remote Control, no shell, edit or web tools) and types one PUSH message into it when the snapshot changed, clearing its
// context first. The snapshot holds no credentials: account ids, usage, projects, task titles.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isIdle, orca, shq } from "./launch.ts";
import type { Snapshot } from "./snapshot.ts";
import { DATA, writeAtomic } from "./store.ts";
import type { Account } from "./types.ts";

const STATE_FILE = join(DATA, "publisher.json");

// Push when something meaningful changed (at most every 10 min), and at least hourly so the page
// can tell the Mac is alive.
export const MIN_INTERVAL = 600;
export const HEARTBEAT = 3600;

interface PublisherState {
  slug: string;
  terminal?: string;
  lastHash?: string;
  lastPush?: number;
}

export function loadPublisher(): PublisherState | undefined {
  return existsSync(STATE_FILE) ? (JSON.parse(readFileSync(STATE_FILE, "utf8")) as PublisherState) : undefined;
}

export function savePublisher(s: PublisherState): void {
  writeAtomic(STATE_FILE, `${JSON.stringify(s, null, 2)}\n`);
}

/** Hash of what matters on the page: usage rounded to 5 points, agents and their states, orchestrators. */
export function significantHash(s: Snapshot): string {
  const key = {
    a: s.accounts.map((a) => [
      a.id,
      a.loggedIn,
      a.five == null ? null : Math.round(a.five / 5),
      a.seven == null ? null : Math.round(a.seven / 5),
      a.agents,
    ]),
    o: s.orchestrators,
    g: s.agents.map((g) => [g.id, g.state]),
    // Mac: memory in 10-point steps and its pressure level, so a strained Mac shows up quickly.
    m: s.system ? [Math.round((s.system.mem.used / s.system.mem.total) * 10), s.system.mem.pressure] : null,
  };
  return createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 16);
}

/** Pure decision: should this snapshot be pushed now? */
export function shouldPush(hash: string, last: { lastHash?: string; lastPush?: number }, now: number, force = false): boolean {
  if (force || !last.lastPush) return true;
  const since = now - last.lastPush;
  return (hash !== last.lastHash && since >= MIN_INTERVAL) || since >= HEARTBEAT;
}

/** The single-line message typed into the publisher session: full instructions + the JSON. */
export function pushMessage(slug: string, s: Snapshot): string {
  return (
    "PUSH. Do only this, then reply OK: load the tools with ToolSearch (select:mcp__claude-artifacts__db_get,mcp__claude-artifacts__db_write); " +
    `call db_get with slug "${slug}" and path "state/current" to learn its version (it may not exist); ` +
    `call db_write with slug "${slug}" and ops [{"op":"set","path":"state/current","data":<JSON below>,"ifVersion":<that version, omitted if the document does not exist>}]. ` +
    `If refused for a version conflict, get the version again and retry once. JSON: ${JSON.stringify(s)}`
  );
}

export function startPublisher(account: Account, project: string): string {
  const env = `JARVIS_CHILD=1 BRAIN_SYNC=1 CLAUDE_CONFIG_DIR=${shq(account.configDir)}`;
  const settings = shq(JSON.stringify({ remoteControlAtStartup: false }));
  // --tools would also drop the Artifacts tools; deny the risky built-ins instead.
  const deny = shq("Bash Edit Write NotebookEdit WebFetch WebSearch Agent");
  const command = `${env} claude --model haiku --disallowedTools ${deny} --settings ${settings}`;
  const r = orca([
    "terminal",
    "create",
    "--worktree",
    `path:${project}`,
    "--title",
    "[acr] publication du tableau de bord",
    "--command",
    command,
    "--keep-open",
  ]);
  return r?.terminal?.handle ?? "";
}

/** Type the push into the publisher session (clearing its context first). Returns false if busy. */
export function sendPush(terminal: string, slug: string, s: Snapshot): boolean {
  if (!isIdle(terminal)) return false;
  orca(["terminal", "send", "--terminal", terminal, "--text", "/clear", "--enter"]);
  isIdle(terminal);
  orca(["terminal", "send", "--terminal", terminal, "--text", pushMessage(slug, s), "--enter"]);
  return true;
}
