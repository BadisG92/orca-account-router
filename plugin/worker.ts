// Orca plugin worker for orca-account-router. It holds no logic of its own: every decision is made
// by the local `acr` CLI (src/ in this repository), so it is the same whether an agent is started
// from Orca's UI, by the orchestrator or by a script.
//
// What it does:
// 1. agent.launch.before: for a Claude agent on this Mac, asks `acr route` which account to use and
//    prefixes the command with CLAUDE_CONFIG_DIR='<that account's folder>'. A prefix is required:
//    Orca applies its own account variables after hooks, so `env` would be overwritten.
// 2. agent.status.changed: passes the change to `acr notify`, which tells the orchestrator that
//    launched that agent (if any) that it finished or is waiting.
// 3. Status bar: every minute, shows each account's 5-hour usage from `acr status --json`.
// No network, no credentials: acr only reads local files and asks the Keychain whether an item exists.

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OrcaWorkerApi } from "orca/worker";

const HOME = homedir();
const ACR = join(HOME, ".local/bin/acr");
// Orca filters the worker's environment; give acr's wrapper a PATH where it finds node and orca.
const ENV = {
  HOME,
  PATH: [join(HOME, ".local/bin"), join(HOME, ".local/share/mise/shims"), "/opt/homebrew/bin", "/usr/bin", "/bin"].join(":"),
};

type Workspace = { id: string; path: string; hostId: string | null };
type AccountView = {
  id: string;
  role: string;
  loggedIn: boolean;
  fiveHour: number | null;
  fiveHourResetsAt: number | null;
  sevenDay: number | null;
  running: number;
};

/** Run acr with a hard timeout and parse its JSON output. */
function acr(args: string[], timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile(ACR, args, { env: ENV, timeout: timeoutMs, encoding: "utf8" }, (err, stdout) => {
      if (err && !stdout) return reject(err);
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(e);
      }
    });
  });
}

/** Single-quote for a POSIX shell. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Model alias from a command line such as `claude --model claude-opus-5-5 …`, or "any". */
function modelOf(command: string): string {
  const m = /--model[ =]['"]?([\w.-]+)/.exec(command)?.[1] ?? "";
  return ["opus", "sonnet", "haiku", "fable"].find((a) => m.includes(a)) ?? "any";
}

const isWsl = (p: string) => /^(\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/)/i.test(p);
const hhmm = (epoch: number) => new Date(epoch * 1000).toTimeString().slice(0, 5);

export default function activate(orca: OrcaWorkerApi) {
  let workspaces = new Map<string, Workspace>();

  async function loadWorkspaces() {
    const r = await orca.host.call("workspace.list", undefined);
    workspaces = new Map(r.workspaces.map((w) => [w.id, w]));
  }

  // Some callers name a worktree "<repoId>::<path>" instead of its identity id: match on the path.
  function byLegacyId(id: string): Workspace | undefined {
    const path = id.includes("::") ? id.slice(id.indexOf("::") + 2) : "";
    return path ? [...workspaces.values()].find((w) => w.path === path) : undefined;
  }

  async function refreshStatusBar() {
    try {
      const d = await acr(["status", "--json"], 15_000);
      const accounts: AccountView[] = d.accounts ?? [];
      const pct = (v: number | null) => (v === null ? "?" : `${Math.round(v)}%`);
      const text = accounts.map((a) => `${a.id} ${a.loggedIn ? pct(a.fiveHour) : "off"}`).join(" · ");
      const tooltip = accounts
        .map(
          (a) =>
            `${a.id} (${a.role}): 5h ${pct(a.fiveHour)}${a.fiveHourResetsAt ? ` until ${hhmm(a.fiveHourResetsAt)}` : ""}, 7d ${pct(a.sevenDay)}, ${a.running} agent(s)`,
        )
        .join("\n");
      const workers = accounts.filter((a) => a.role === "worker" && a.loggedIn);
      const tight = workers.length > 0 && workers.every((a) => (a.fiveHour ?? 0) >= 80);
      await orca.host.call("statusBar.update", { id: "usage", text: `Claude ${text}`, tooltip, tone: tight ? "warning" : undefined });
    } catch (e) {
      orca.log(`status refresh failed: ${(e as Error).message}`);
    }
  }

  orca.hooks.on("agent.launch.before", async (event, next) => {
    // Leave alone: other agents, launches that already chose an account, unknown or remote workspaces.
    if (event.agent !== "claude" || !event.command || /CLAUDE_CONFIG_DIR=/.test(event.command) || !event.workspaceId) return;
    if (!workspaces.has(event.workspaceId)) await loadWorkspaces();
    const ws = workspaces.get(event.workspaceId) ?? byLegacyId(event.workspaceId);
    if (!ws || (ws.hostId !== null && ws.hostId !== "local") || isWsl(ws.path)) {
      orca.log(`not routed: workspace ${event.workspaceId} is ${ws ? `on ${ws.hostId}` : "unknown"}`);
      return;
    }

    const r = await acr(["route", "--project", ws.path, "--model", modelOf(event.command), "--json"], 1_500);
    if (r.ok) {
      orca.log(`${ws.path}: ${r.account} (${r.reason})`);
      void refreshStatusBar();
      return next({ ...event, command: `CLAUDE_CONFIG_DIR=${shq(r.configDir)} ${event.command}` });
    }
    // A deliberate refusal (pinned account full, no account allowed) stops the launch with the reason;
    // an internal error lets Orca launch as usual.
    if (r.reason) return { deny: `acr: ${r.reason}` };
    orca.log(`route error, launching unchanged: ${r.error}`);
  });

  orca.events.on("agent.status.changed", (e) => {
    const args = ["notify", "--state", e.state, "--pane", e.paneKey];
    if (e.terminalId) args.push("--terminal", e.terminalId);
    if (e.sessionId) args.push("--session", e.sessionId); // Claude Code session id (host API 1.8)
    acr(args, 10_000).catch(() => {
      // acr notify prints nothing: a JSON parse error here is expected and harmless
    });
  });

  orca.commands.register("acr.status", async () => {
    const d = await acr(["status", "--json"], 15_000);
    void refreshStatusBar();
    return (d.accounts as AccountView[])
      .map((a) => `${a.id}: 5h ${a.fiveHour ?? "?"}%, 7d ${a.sevenDay ?? "?"}%, ${a.running} agent(s)${a.loggedIn ? "" : " (signed out)"}`)
      .join("\n");
  });
  orca.commands.register("acr.refresh", async () => {
    await refreshStatusBar();
    return "refreshed";
  });

  void loadWorkspaces().catch((e) => orca.log(`workspace.list failed: ${e.message}`));
  void refreshStatusBar();
  const timer = setInterval(() => void refreshStatusBar(), 60_000);
  return { dispose: () => clearInterval(timer) };
}
