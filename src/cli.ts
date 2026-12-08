// acr — orca-account-router command line.
//   acr init                          discover Orca's managed Claude accounts into ~/.acr/accounts.json
//   acr status [--json]               accounts, usage, running agents
//   acr pick   --project P [--model M] [--size s|m|l] [--account A] [--json]
//   acr launch --project P --task T (--prompt X | --prompt-file F) [--model M] [--size s|m|l] [--account A] [--worktree SEL] [--json]
//   acr run    --project P --task T (--prompt X | --prompt-file F) [--model M] [--size s|m|l] [--account A] [--budget USD]
//   acr route  --project P [--model M]    (used by the Orca plugin) pick, record, print {configDir} as JSON
//   acr dashboard                     rewrite ~/.acr/DASHBOARD.md and dashboard.json

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeDashboard } from "./dashboard.ts";
import { answerStartupScreens, discoverAccounts, isTrusted, launchTerminal, liveTerminals, newSessionId, runHeadless } from "./launch.ts";
import { pick } from "./pick.ts";
import { accountStates, CONFIG_FILE, ensureData, HOME, loadConfig, logSession, readSessions, writeAtomic } from "./store.ts";
import type { PickRequest, Session, Size } from "./types.ts";

const { positionals, values: v } = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: "string" },
    task: { type: "string" },
    prompt: { type: "string" },
    "prompt-file": { type: "string" },
    model: { type: "string", default: "sonnet" },
    size: { type: "string", default: "m" },
    account: { type: "string" },
    worktree: { type: "string" },
    budget: { type: "string" },
    json: { type: "boolean", default: false },
  },
});

const now = () => Math.floor(Date.now() / 1000);
const fail = (msg: string): never => {
  console.error(`acr: ${msg}`);
  process.exit(1);
};

function request(): PickRequest {
  if (!v.project) fail("--project is required");
  const project = realpathSync(resolve(v.project as string));
  if (!["s", "m", "l"].includes(v.size as string)) fail("--size must be s, m or l");
  return { project, model: v.model as string, size: v.size as Size, account: v.account };
}

function promptText(): string {
  if (v.prompt) return v.prompt;
  if (v["prompt-file"]) return readFileSync(v["prompt-file"], "utf8");
  return fail("--prompt or --prompt-file is required");
}

function refresh(): void {
  try {
    const cfg = loadConfig();
    const sessions = readSessions();
    writeDashboard(accountStates(cfg, sessions), sessions, liveTerminals());
  } catch {
    // the dashboard is a convenience; never let it break a launch
  }
}

function choose(req: PickRequest) {
  const cfg = loadConfig();
  return pick(cfg, accountStates(cfg), req, now(), HOME);
}

function cmdInit(): void {
  ensureData();
  const existing = existsSync(CONFIG_FILE) ? loadConfig() : undefined;
  const cfg = discoverAccounts(existing);
  writeAtomic(CONFIG_FILE, `${JSON.stringify(cfg, null, 2)}\n`);
  console.log(`${CONFIG_FILE}: ${cfg.accounts.map((a) => `${a.id} (${a.role})`).join(", ")}`);
  refresh();
}

function cmdStatus(): void {
  const cfg = loadConfig();
  const sessions = readSessions();
  const states = accountStates(cfg, sessions);
  const live = liveTerminals();
  writeDashboard(states, sessions, live);
  if (v.json) {
    console.log(readFileSync(`${CONFIG_FILE.replace(/accounts\.json$/, "")}dashboard.json`, "utf8"));
    return;
  }
  console.log(readFileSync(`${CONFIG_FILE.replace(/accounts\.json$/, "")}DASHBOARD.md`, "utf8"));
}

function cmdPick(): void {
  const r = choose(request());
  if (v.json) console.log(JSON.stringify(r.ok ? { ok: true, account: r.account.id, configDir: r.account.configDir, reason: r.reason } : r));
  else console.log(r.ok ? `${r.account.id}: ${r.reason}` : `refused: ${r.reason}`);
  if (!r.ok) process.exit(2);
}

function cmdLaunch(headless: boolean): void {
  const req = request();
  const task = (v.task as string) ?? fail("--task is required (a short title)");
  const prompt = promptText();
  const r = choose(req);
  if (!r.ok) fail(`refused: ${r.reason}`);
  if (!r.ok) return;
  const id = newSessionId();
  const session: Session = {
    id,
    ts: now(),
    account: r.account.id,
    project: req.project,
    task,
    model: req.model,
    size: req.size,
    mode: headless ? "headless" : "terminal",
    reason: r.reason,
  };
  if (headless) {
    logSession(session);
    refresh();
    const budget = v.budget ? Number(v.budget) : undefined;
    const out = runHeadless({ account: r.account, model: req.model, prompt, project: req.project, budgetUsd: budget });
    console.log(out.output);
    if (!out.ok) process.exit(1);
    return;
  }
  session.terminal = launchTerminal({
    account: r.account,
    model: req.model,
    prompt,
    id,
    title: `[${r.account.id}] ${task}`.slice(0, 60),
    worktree: (v.worktree as string) ?? `path:${req.project}`,
  });
  logSession(session);
  refresh();
  const trust = session.terminal ? answerStartupScreens(session.terminal, isTrusted(req.project, loadConfig().trustedRoots)) : "ready";
  if (trust === "needs-owner") console.error(`acr: ${req.project} is outside trustedRoots; answer Claude Code's trust question in Orca`);
  if (trust === "timeout") console.error(`acr: could not confirm the agent started; check terminal ${session.terminal}`);
  if (v.json) console.log(JSON.stringify({ ...session, trust }));
  else console.log(`${id} on ${r.account.id} (${r.reason}); terminal ${session.terminal || "?"}`);
}

/** For agents started from Orca's UI: choose, record the launch, answer in JSON. Never throws. */
function cmdRoute(): void {
  try {
    const req = request();
    const r = choose(req);
    if (!r.ok) {
      console.log(JSON.stringify({ ok: false, reason: r.reason }));
      return;
    }
    logSession({
      id: newSessionId(),
      ts: now(),
      account: r.account.id,
      project: req.project,
      task: "lancé depuis Orca",
      model: req.model,
      size: req.size,
      mode: "orca",
      reason: r.reason,
    });
    console.log(JSON.stringify({ ok: true, account: r.account.id, configDir: r.account.configDir, reason: r.reason }));
    refresh();
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: (e as Error).message }));
  }
}

const commands: Record<string, () => void> = {
  route: cmdRoute,
  init: cmdInit,
  status: cmdStatus,
  pick: cmdPick,
  launch: () => cmdLaunch(false),
  run: () => cmdLaunch(true),
  dashboard: refresh,
};

const cmd = commands[positionals[0] ?? ""];
if (!cmd) fail(`usage: acr ${Object.keys(commands).join("|")} [options] (see the top of src/cli.ts)`);
try {
  cmd?.();
} catch (e) {
  fail((e as Error).message);
}
