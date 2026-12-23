// Moving an agent stopped by its account's limit: the rules (move.ts), the sequence with fake effects
// (mover.ts), and what the orchestrator is told, end to end through `acr notify` and `acr move` with a
// fake `orca`. Screens: real ones of the night of 2026-12-23, texts and addresses replaced.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Approval } from "../src/approvals.ts";
import { readStartupScreen, resumeCommand, startupStep } from "../src/launch.ts";
import {
  autoMoveAllowed,
  limitOnScreen,
  type MoveDecision,
  type MoveFacts,
  moveDecision,
  moveTargets,
  receivedMoves,
  recentMoves,
  resumeModel,
  workerPid,
} from "../src/move.ts";
import { type AgentFacts, type MoverDeps, moveAgent } from "../src/mover.ts";
import { type AccountLimit, accountLimit, lastModel, parseAccountLimit } from "../src/transcript.ts";
import type { Account, AccountState, Config, Session } from "../src/types.ts";

const screen = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "screens", `${name}.txt`), "utf8").split("\n");
const NOW = Math.floor(new Date(2026, 11, 23, 2, 20).getTime() / 1000);
const AT_440 = Math.floor(new Date(2026, 11, 23, 4, 40).getTime() / 1000);
const HOME = "/Users/me";

const acct = (id: string, extra: Partial<Account> = {}): Account => ({
  ...{ id, label: id, email: `${id}@example.com`, configDir: `/p/${id}`, role: "worker", models: ["*"], projects: ["*"] },
  ...extra,
});
const perso = acct("perso", { role: "orchestrator", email: "someone@home.test" });
const [hub, badis, ink] = [acct("hub"), acct("badis"), acct("ink")];
const client = acct("client", { email: "agents@client.test" });
const cfg = (extra: Partial<Config> = {}): Config => ({
  version: 1,
  accounts: [perso, hub, badis, ink, client],
  pins: {},
  thresholds: { fiveHourMax: 90, sevenDayMax: 95 },
  trustedRoots: [],
  ...extra,
});
const state = (a: Account, five = 0): AccountState => ({
  account: a,
  loggedIn: true,
  inFlight: [],
  usage: { ts: NOW, fiveHour: { usedPct: five, resetsAt: AT_440 }, sevenDay: { usedPct: 20, resetsAt: NOW + 3 * 86400 } },
});
const states = [state(perso), state(hub, 100), state(badis), state(ink), state(client)];
const session: Session = {
  ...{ id: "20261223-aaaaaa", ts: NOW - 7200, account: "hub", project: `${HOME}/Projects/app`, task: "Tâche", model: "opus", size: "m" },
  ...{ mode: "terminal", reason: "week resets soonest", terminal: "term_agent", parent: "term_parent", cwd: `${HOME}/Projects/app` },
};
const limit: AccountLimit = { kind: "5h", resetsAt: AT_440, at: NOW - 60, uuid: "err-1" };
const moved = (ago: number, to = "badis", id = session.id): Session => ({ ...session, id, ts: NOW - ago, account: to, movedFrom: "hub" });
const facts = (extra: Partial<MoveFacts> = {}): MoveFacts => ({
  ...{ session, limit, screen: screen("limit-idle"), status: "idle", background: 0, log: [session], states, request: {}, allowed: true },
  ...extra,
});
const decide = (extra: Partial<MoveFacts> = {}, c = cfg()) => moveDecision(facts(extra), c, NOW, HOME);
const isStay = (d: MoveDecision, why: RegExp) => {
  assert.equal(d.action, "stay");
  assert.match(d.reason, why);
};
const isLeave = (d: MoveDecision, why: RegExp) => {
  assert.equal(d.action, "leave");
  assert.match(d.reason, why);
};

test("limit texts: 5-hour and weekly, next reset in local time; a per-model limit is not one", () => {
  assert.deepEqual(parseAccountLimit("You've hit your 5-hour limit · resets 4:40am (Europe/Paris)", NOW), { kind: "5h", resetsAt: AT_440 });
  const late = Math.floor(new Date(2026, 11, 22, 23, 50).getTime() / 1000);
  assert.equal(parseAccountLimit("You've hit your 5-hour limit · resets 4:40am", late)?.resetsAt, AT_440, "tomorrow morning");
  const noon = parseAccountLimit("You've hit your weekly limit · resets 12pm", NOW);
  assert.deepEqual(noon, { kind: "week", resetsAt: Math.floor(new Date(2026, 11, 23, 12).getTime() / 1000) });
  const jan = parseAccountLimit("You've hit your weekly limit · resets Jan 2 at 9pm (Europe/Paris)", NOW);
  assert.equal(jan?.resetsAt, Math.floor(new Date(2027, 0, 2, 21).getTime() / 1000));
  assert.deepEqual(parseAccountLimit("You've hit your weekly limit", NOW), { kind: "week" });
  assert.equal(parseAccountLimit("You've hit your Fable limit · resets 9pm. /model to switch models.", NOW), undefined);
});

test("limit on screen: the last notice counts, not one a finished turn left behind", () => {
  assert.equal(limitOnScreen(screen("limit-idle"), NOW)?.resetsAt, AT_440);
  assert.equal(limitOnScreen(screen("limit-over"), NOW), undefined);
  assert.equal(limitOnScreen(screen("limit-idle"), AT_440 + 6 * 3600), undefined, "10:40: this morning's notice, not tomorrow's");
  assert.equal(limitOnScreen(["❯ You've hit your 5-hour limit, dit-il"], NOW), undefined, "someone's words");
});

test("a blocked agent at rest moves to another worker of the same e-mail domain", () => {
  const d = decide();
  assert.ok(d.action === "move" && ["badis", "ink"].includes(d.to.id));
  assert.deepEqual(
    moveTargets(states, hub).map((s) => s.account.id),
    ["badis", "ink"],
    "never the orchestrator's account, the one it left, nor another domain",
  );
  assert.deepEqual(moveTargets(states, perso), []);
});

test("nothing is done nor said for an agent that is not blocked, or at work", () => {
  isLeave(decide({ limit: undefined }), /pas arrêté/);
  isLeave(decide({ screen: [...screen("limit-idle"), "  ⏵⏵ bypass permissions on · esc to interrupt"] }), /travaille/);
  isLeave(decide({ status: "busy" }), /travaille/);
  isLeave(decide({ limit: { ...limit, resetsAt: NOW - 1 } }), /déjà remise à zéro/);
  isLeave(decide({ log: [session, moved(30)] }), /déjà déplacé pour cette limite/);
  isLeave(decide({ session: { ...session, provider: "gemini" } }), /pas un agent Claude/);
});

test("blocked, but its screen is unreadable or asks something: said, never silent", () => {
  isStay(decide({ screen: [] }), /illisible/);
  isStay(decide({ screen: [" Do you want to proceed?", " ❯ 1. Yes", "   2. No"] }), /question/);
});

test("the limit is over but the agent did not go on: said, unless it is old news", () => {
  const over = (ago: number) => decide({ limit: { ...limit, resetsAt: NOW - ago } });
  isLeave(over(60), /déjà remise à zéro/);
  isStay(over(600), /n'a pas repris/);
  isLeave(over(3 * 3600), /déjà remise à zéro/);
});

test("a move that failed is not tried again for the same limit, except by hand", () => {
  isLeave(decide({ failed: limit.uuid }), /déjà raté/);
  assert.equal(decide({ failed: limit.uuid, to: "ink" }).action, "move");
  assert.equal(decide({ failed: "an older limit" }).action, "move");
});

test("a reset within 15 minutes is waited for", () => {
  isStay(decide({ limit: { ...limit, resetsAt: NOW + 15 * 60 } }), /moins de 15 min/);
  assert.equal(decide({ limit: { ...limit, resetsAt: NOW + 15 * 60 + 1 } }).action, "move");
});

test("an agent with a background command is never moved, however it shows", () => {
  isStay(decide({ background: 1 }), /arrière-plan/);
  isStay(decide({ status: "shell" }), /arrière-plan/);
  isStay(decide({ screen: screen("limit-shell") }), /arrière-plan/);
  isStay(decide({ screen: [...screen("limit-idle"), "✻ Waiting for 2 background agents to finish"] }), /arrière-plan/);
});

test("at most twice in 5 hours, by the mover or by hand", () => {
  assert.equal(decide({ log: [session, moved(3600)] }).action, "move");
  isStay(decide({ log: [session, moved(3600), moved(7200)] }), /déjà déplacé 2 fois/);
  assert.equal(decide({ log: [session, moved(3600), moved(5 * 3600 + 1)] }).action, "move");
  const byProto = { ...session, ts: NOW - 60, account: "badis", reason: "moved from hub (5 h limit), asked by Badis" };
  assert.equal(recentMoves([session, byProto], session.id, NOW), 1);
});

test("no move without Badis's recorded « oui », nor once switched off", () => {
  isStay(decide({ allowed: false }), /pas d'accord de Badis/);
  const yes = [{ id: "q-1", status: "answered", by: "badis", answer: "Oui, à chaque fois (recommandé)" }] as Approval[];
  const on = cfg({ autoMove: { allowed: true, by: "q-1" } });
  assert.equal(autoMoveAllowed(on, yes), true);
  assert.equal(autoMoveAllowed(cfg(), yes), false);
  assert.equal(autoMoveAllowed(cfg({ autoMove: { allowed: false, by: "q-1" } }), yes), false);
  assert.equal(autoMoveAllowed(cfg({ autoMove: { allowed: true, by: "q-2" } }), yes), false);
  assert.equal(autoMoveAllowed(on, [{ ...yes[0], by: "jarvis" }] as Approval[]), false);
  assert.equal(autoMoveAllowed(on, [{ ...yes[0], answer: "C'était le cas avant ?" }] as Approval[]), false);
});

test("stays when no other account has room, or the project is pinned", () => {
  isStay(decide({ states: [state(perso), state(hub, 100), state(badis, 95), state(ink, 89), state(client)] }), /aucun autre compte/);
  isStay(decide({}, cfg({ pins: { "~/Projects/app": "hub" } })), /réservé au compte hub/);
});

test("by hand: the account asked for, with the same guards", () => {
  const d = decide({ to: "ink" });
  assert.ok(d.action === "move" && d.to.id === "ink");
  for (const to of ["perso", "hub", "client"]) isStay(decide({ to }), /pas un autre compte agent/);
  isStay(decide({ to: "ink", states: [state(hub, 100), state(badis), state(ink, 95)] }), /pas de place sur ink/);
  isLeave(decide({ to: "ink", status: "busy" }), /travaille/);
  isStay(decide({ to: "ink", allowed: false }), /pas d'accord/);
});

test("ten agents blocked together are spread over the other accounts", () => {
  const log: Session[] = [session];
  for (let i = 0; i < 10; i++) {
    const s = { ...session, id: `20261223-${i}` };
    const d = decide({ session: s, log });
    assert.ok(d.action === "move");
    log.push(moved(0, d.to.id, s.id));
  }
  assert.deepEqual(receivedMoves(log, NOW), { badis: 5, ink: 5 });
});

test("the resumed agent keeps the model it really runs", () => {
  assert.equal(resumeModel("opus", "claude-opus-5-6"), "opus");
  assert.equal(resumeModel("fable", "claude-opus-5-6"), "claude-opus-5-6");
  assert.equal(resumeModel("opus", undefined), "opus");
});

test("the agent's process: one claude started with its own hooks file", () => {
  const line = (pid: number, id: string, bin = "claude") => `${pid} ${bin} --model opus --settings /Users/me/.acr/hooks/${id}.json --x`;
  assert.equal(workerPid([line(12, "a-1"), line(13, "a-2")], "a-1"), 12);
  assert.equal(workerPid([` ${line(12, "a-1", "/opt/bin/claude")}`], "a-1"), 12);
  assert.equal(workerPid([line(12, "a-1"), line(13, "a-1")], "a-1"), undefined);
  assert.equal(workerPid([line(12, "a-1", "rg")], "a-1"), undefined);
});

test("resume command: a fork in the same folder, own hooks, no account dialog", () => {
  const c = resumeCommand(badis, {
    cwd: "/w/it's",
    model: "opus",
    effort: "high",
    settingsFile: "/h/a.json",
    review: true,
    from: "old",
    to: "new",
  });
  assert.match(c, /^clear; cd '\/w\/it'\\''s' && /);
  assert.match(
    c,
    /ACR_ROLE=worker CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 CLAUDE_CONFIG_DIR='\/p\/badis' claude --model 'opus' --effort 'high' --settings '\/h\/a.json'/,
  );
  assert.match(c, /--resume 'old' --fork-session --session-id 'new'$/);
  const back = resumeCommand(hub, { cwd: "/w", model: "opus", settingsFile: "/h/a.json", review: false, from: "old" });
  assert.match(back, /--resume 'old'$/);
  assert.doesNotMatch(back, /DISABLE_ACCOUNT_DIALOG|fork/);
});

test("the account dialogs, if they ever show, are never answered", () => {
  for (const name of ["other-account", "copy-session"]) {
    const s = readStartupScreen(screen(name).join("\n"));
    assert.equal(s.kind, "account", name);
    const step = startupStep(s, true, "summary", { downs: 0, waits: 0, trusted: false, resumed: false });
    assert.ok("done" in step && step.done === "blocked" && !("key" in step));
  }
  const quoted = [...screen("other-account"), "❯", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"].join("\n");
  assert.equal(readStartupScreen(quoted).kind, "ready", "only text of the conversation, above the footer");
});

// --- the sequence, with fake effects ---------------------------------------------------------------

function fake(over: Partial<MoverDeps> = {}, f: Partial<AgentFacts> = {}) {
  const calls: string[] = [];
  const told: string[] = [];
  const logged: Session[] = [];
  let conversation = "old";
  const d: MoverDeps = {
    now: () => NOW,
    home: HOME,
    sleep: () => {},
    config: () => cfg(),
    facts: () => ({ ...facts(), lastModel: "claude-opus-5-6", ...f }),
    running: (_s, a) => ((conversation === "old") === (a.id === "hub") ? { pid: 7, conversation, cwd: "/w" } : undefined),
    stop: (pid) => !!calls.push(`stop ${pid}`),
    resume: (_s, to, _at, c) => {
      calls.push(`resume ${to.id}`);
      conversation = c;
      return { outcome: "ready" };
    },
    alive: () => false,
    restore: (_s, a) => !!calls.push(`restore ${a.id}`),
    hold: (_s, on) => void calls.push(on ? "hold" : "release"),
    failed: (_s, l) => void calls.push(`failed ${l}`),
    say: () => !!calls.push("say"),
    log: (s) => {
      logged.push(s);
      calls.push(`log ${s.account}`);
    },
    state: (_id, st) => void calls.push(`state ${st}`),
    tell: (_s, _e, text) => void told.push(text),
    ...over,
  };
  return { d, calls, told, logged };
}

test("a move: stop, resume, log once it runs there, tell the agent, one line to the orchestrator", () => {
  const t = fake();
  const r = moveAgent(session, t.d);
  assert.equal(r.outcome, "moved");
  assert.deepEqual(t.calls, ["hold", "stop 7", `resume ${r.to}`, `log ${r.to}`, "say", "release", "state working"]);
  assert.equal(t.told.length, 1);
  assert.match(t.told[0], new RegExp(`passé de hub à ${r.to} .*reprend seul`));
  assert.equal(t.logged[0].movedFrom, "hub");
  assert.match(t.logged[0].claudeSession ?? "", /^[0-9a-f-]{36}$/);
});

test("not allowed: nothing is touched, one line says why", () => {
  const t = fake({}, { allowed: false });
  assert.equal(moveAgent(session, t.d).outcome, "stayed");
  assert.deepEqual(t.calls, []);
  assert.equal(t.told.length, 1);
  assert.match(t.told[0], /limite de 5 h du compte hub.*Pas déplacé : pas d'accord de Badis/);
});

test("a turn started, or a permission withdrawn, between the decision and the stop: left alone", () => {
  for (const [second, outcome] of [
    [{ status: "busy" }, "left"],
    [{ allowed: false }, "stayed"],
  ] as const) {
    let reads = 0;
    const t = fake({ facts: () => ({ ...facts(), ...(reads++ ? second : {}) }) });
    assert.equal(moveAgent(session, t.d).outcome, outcome);
    assert.deepEqual(t.calls, ["hold", "release"]);
  }
});

test("a move that stops halfway is reported, blocked, and never logged as moved", () => {
  const cases: [Partial<MoverDeps>, RegExp][] = [
    [{ resume: () => ({ outcome: "blocked", why: "unknown dialog" }) }, /écran inattendu.*unknown dialog/],
    [{ resume: () => ({ outcome: "timeout" }) }, /rien ne prouve/],
    [{ resume: () => ({ outcome: "ready" }) }, /rien ne prouve/], // up, but not in the new conversation
    [
      {
        resume: () => {
          throw new Error("orca: no answer");
        },
      },
      /n'a pas relancé/,
    ],
  ];
  for (const [over, why] of cases) {
    const t = fake(over);
    assert.equal(moveAgent(session, t.d).outcome, "failed");
    assert.equal(t.logged.length, 0);
    assert.ok(t.calls.includes("state blocked"));
    assert.equal(t.told.length, 1);
    assert.match(t.told[0], why);
    assert.match(t.told[0], /Remis sur hub/);
    assert.deepEqual(t.calls.slice(-4), ["restore hub", "release", "failed err-1", "state blocked"]);
  }
});

test("a failed move restores nothing over a Claude Code still there, and keeps the shell closed when it cannot restore", () => {
  const stuck = fake({ stop: () => false, alive: () => true });
  assert.equal(moveAgent(session, stuck.d).outcome, "failed");
  assert.ok(!stuck.calls.includes("restore hub") && stuck.calls.includes("release"));
  assert.match(stuck.told[0], /ne s'est pas arrêté.*conversation est intacte \(old\)/);
  const lost = fake({ resume: () => ({ outcome: "blocked" }), restore: () => false });
  assert.equal(moveAgent(session, lost.d).outcome, "failed");
  assert.ok(!lost.calls.includes("release"));
  assert.match(lost.told[0], /relance-le/);
});

test("ps or Orca failing once the agent is stopped never leaves it unsaid nor its messages lost", () => {
  const down = () => {
    throw new Error("ps timed out");
  };
  const t = fake({ alive: down, resume: down, state: down, failed: down });
  assert.equal(moveAgent(session, t.d).outcome, "failed");
  assert.deepEqual(t.calls, ["hold", "stop 7"], "not known to be gone: nothing typed over it, messages still held");
  assert.match(t.told[0], /relance-le/);
  let reads = 0;
  const early = fake({ facts: () => (reads++ ? down() : facts()) });
  assert.throws(() => moveAgent(session, early.d), /timed out/);
  assert.deepEqual(early.calls, ["hold", "release"], "nothing was stopped");
});

test("a slow start that ends up running on the new account is a move, not a failure", () => {
  const t = fake();
  const resume = t.d.resume;
  t.d.resume = (...a) => ({ ...resume(...a), outcome: "timeout" });
  assert.equal(moveAgent(session, t.d).outcome, "moved");
});

test("a resume line that never shows is said, not hidden", () => {
  const t = fake({ say: () => false });
  assert.equal(moveAgent(session, t.d).outcome, "moved");
  assert.ok(t.calls.includes("state waiting"));
  assert.match(t.told[0], /écris-lui de continuer/);
});

test("an agent blocked seconds ago is read again once its end of turn is reported", () => {
  const waits: number[] = [];
  let reads = 0;
  const fresh = { ...limit, at: NOW - 5 };
  const t = fake({ sleep: (ms) => void waits.push(ms), facts: () => ({ ...facts({ limit: reads++ ? undefined : fresh }) }) });
  assert.equal(moveAgent(session, t.d).outcome, "left");
  assert.deepEqual(waits, [10_000]);
});

// --- end to end, with a fake orca --------------------------------------------------------------------

const FAKE_ORCA = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), dir = process.env.FAKE_ORCA, a = process.argv.slice(2);
const arg = (k) => a[a.indexOf(k) + 1], out = (result) => process.stdout.write(JSON.stringify({ ok: true, result }));
if (a[1] === "list") out({ terminals: [{ handle: "term_agent" }, { handle: "term_parent" }] });
else if (a[1] === "read") out({ terminal: { tail: fs.readFileSync(path.join(dir, arg("--terminal") + ".txt"), "utf8").split("\\n") } });
else { if (a[1] === "send") fs.appendFileSync(path.join(dir, "sent.log"), arg("--terminal") + " " + arg("--text") + "\\n"); out({}); }
`;

const entry = (e: object, at: number) => JSON.stringify({ timestamp: new Date(at * 1000).toISOString(), ...e });

test("Orca reports a blocked agent: one line to the orchestrator, no « attend une réponse », not repeated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-move-"));
  try {
    const now = Math.floor(Date.now() / 1000);
    const [bin, data, home] = ["bin", "acr", "profile"].map((d) => join(dir, d));
    const folder = join(home, "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"));
    for (const d of [bin, join(data, "prompts"), folder]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, "orca"), FAKE_ORCA);
    chmodSync(join(bin, "orca"), 0o755);
    const s = { ...session, ts: now - 5, project: dir, cwd: dir };
    writeFileSync(join(data, "sessions.jsonl"), `${JSON.stringify(s)}\n`);
    writeFileSync(join(data, "accounts.json"), JSON.stringify(cfg({ accounts: [{ ...hub, configDir: home }] })));
    writeFileSync(join(data, "prompts", `${s.id}.md`), "Le brief");
    const file = join(folder, "11111111-1111-4111-8111-111111111111.jsonl");
    const lines = [
      entry({ type: "user", uuid: "u1", message: { role: "user", content: "Le brief" } }, now - 100),
      entry(
        { type: "assistant", uuid: "a1", message: { model: "claude-opus-5-6", content: [{ type: "text", text: "Je lis." }] } },
        now - 90,
      ),
      entry(
        {
          ...{ type: "assistant", uuid: "a2", isApiErrorMessage: true, quotaLimits: { resetsAt: now + 9000 } },
          message: {
            model: "<synthetic>",
            content: [{ type: "text", text: "You've hit your 5-hour limit · resets 4:40am (Europe/Paris)" }],
          },
        },
        now - 60,
      ),
      entry({ type: "user", uuid: "u2", message: { role: "user", content: "<command-name>/status</command-name>" } }, now - 50),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`);
    assert.deepEqual(accountLimit(file), { kind: "5h", resetsAt: now + 9000, at: now - 60, uuid: "a2" });
    assert.equal(lastModel(file), "claude-opus-5-6");
    writeFileSync(join(dir, "term_agent.txt"), screen("limit-idle").join("\n"));
    writeFileSync(join(dir, "term_parent.txt"), "  ⏵⏵ bypass permissions on · esc to interrupt");
    const env = { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: process.env.HOME ?? "", ACR_HOME: data, FAKE_ORCA: dir };
    const acr = (...args: string[]) =>
      spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "..", "src", "cli.ts"), ...args], {
        env,
        encoding: "utf8",
      });
    const sent = () => (existsSync(join(dir, "sent.log")) ? readFileSync(join(dir, "sent.log"), "utf8") : "");
    acr("notify", "--state", "blocked", "--terminal", "term_agent");
    for (let i = 0; i < 100 && !sent(); i++) await new Promise((r) => setTimeout(r, 100)); // the detached mover
    acr("notify", "--state", "waiting", "--terminal", "term_agent");
    for (let i = 0; i < 100 && existsSync(join(data, "mover.lock")); i++) await new Promise((r) => setTimeout(r, 100));
    acr("move"); // as acr tick does every 5 minutes
    assert.equal(sent().trim().split("\n").length, 1, sent());
    // While an agent is moved, what others type waits: its terminal is a bare shell.
    const held = `const { holdTerminal, typeInto } = await import(${JSON.stringify(join(import.meta.dirname, "..", "src", "actions.ts"))});
      const live = new Set(["term_held"]);
      holdTerminal("term_held", true); const during = typeInto("term_held", "x", live);
      holdTerminal("term_held", false); console.log(during, typeInto("term_held", "x", live));`;
    const typed = spawnSync(process.execPath, ["--input-type=module", "-e", held], { env: { ...env, FAKE_ORCA: bin }, encoding: "utf8" });
    assert.equal(typed.stdout.trim(), "false true", typed.stderr);
    assert.match(sent(), /^term_parent \[acr\] L'agent « Tâche » est arrêté : limite de 5 h du compte hub/);
    assert.doesNotMatch(sent(), /attend une réponse/);
    // Le Hub (checkedState on agentTranscript): blocked in the old conversation, at work in the new one.
    const fork = "22222222-2222-4222-8222-222222222222";
    const line = entry({ type: "user", uuid: "u3", message: { role: "user", content: "[acr] Ton compte avait atteint sa limite" } }, now);
    writeFileSync(join(folder, `${fork}.jsonl`), `${[...lines, line].join("\n")}\n`);
    const code = `const { agentTranscript, checkedState } = await import(${JSON.stringify(join(import.meta.dirname, "..", "src", "agent-state.ts"))});
      const s = JSON.parse(process.argv[1]);
      const shown = (x) => checkedState("working", agentTranscript(x));
      console.log(shown(s), shown({ ...s, claudeSession: "${fork}" }));`;
    const shown = spawnSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify(s)], { env, encoding: "utf8" });
    assert.equal(shown.stdout.trim(), "blocked working", shown.stderr);
    const byWorker = spawnSync(process.execPath, [join(import.meta.dirname, "..", "src", "cli.ts"), "move", s.id], {
      env: { ...env, ACR_ROLE: "worker" },
      encoding: "utf8",
    });
    assert.match(byWorker.stderr, /may not launch/);
  } finally {
    // A detached mover may still be writing there.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
