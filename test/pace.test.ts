import assert from "node:assert/strict";
import { test } from "node:test";
import { fiveHourRate, workingAgents } from "../src/pace.ts";
import { AGENT_PACE, pick } from "../src/pick.ts";
import type { Account, AccountState, Config, Session } from "../src/types.ts";

const NOW = 1_000_000;
const H = 3600;
const readings = (...pcts: (number | null)[]) => pcts.map((pct, i) => ({ ts: NOW - (pcts.length - 1 - i) * 300, pct }));

test("rise per hour: the faster of the last half hour and the last hour, resets are not negative use", () => {
  // One reading every 5 minutes. Flat then +10 in the last half hour: 20 an hour.
  assert.equal(Math.round(fiveHourRate(readings(5, 5, 5, 5, 5, 5, 5, 7, 9, 11, 13, 14, 15), NOW)), 20);
  // 74 % then a reset to 0 and 4 points: only the rises count.
  assert.equal(Math.round(fiveHourRate(readings(72, 74, 0, 2, 4), NOW)), 18);
  assert.equal(fiveHourRate(readings(10, 90), NOW), 0, "5 minutes of readings say nothing");
  assert.equal(fiveHourRate(readings(null, null, null), NOW), 0);
  assert.equal(fiveHourRate([], NOW), 0);
  // No agent at work any more: the pace that filled the window before its reset does not count.
  const filled = readings(60, 70, 80, 90, 100, 0, 0, 0, 1);
  assert.ok(fiveHourRate(filled, NOW) > 60);
  assert.equal(Math.round(fiveHourRate(filled, NOW, true)), 4);
});

test("agents at work: live terminal and state « working »; a launch of the last 10 minutes counts at once", () => {
  const s = (id: string, extra: Partial<Session> = {}): Session => ({
    ...{ id, ts: NOW - 2 * H, account: "hub", project: "/p", task: "t", model: "opus", size: "m", mode: "terminal", reason: "" },
    terminal: `term_${id}`,
    ...extra,
  });
  const sessions = [
    s("working"),
    s("done"),
    s("closed"),
    s("unknown"),
    s("new", { ts: NOW - 60 }),
    s("other", { account: "ink" }),
    s("run", { mode: "headless" }),
    s("gem", { provider: "gemini" }),
  ];
  const states = Object.fromEntries(["working", "closed", "other", "run", "gem"].map((id) => [id, { state: "working" }]));
  const live = new Set(["term_working", "term_done", "term_unknown", "term_other", "term_gem"]);
  assert.deepEqual(workingAgents(sessions, { ...states, done: { state: "done" } }, live, NOW), { hub: 2, ink: 1 });
});

const acct = (id: string, role: Account["role"] = "worker"): Account => ({
  ...{ id, label: id, configDir: `/p/${id}`, role, models: ["*"], projects: ["*"] },
});
const cfg = (accounts: Account[], pins = {}): Config => ({
  ...{ version: 1, accounts, pins, thresholds: { fiveHourMax: 90, sevenDayMax: 95 }, trustedRoots: [] },
});
/** An account: 5-hour use and hours to its reset, days to its weekly reset, agents at work, rise per hour. */
const at = (a: Account, five: number, hours: number, days: number, agents = 0, perHour = 0): AccountState => ({
  account: a,
  loggedIn: true,
  usage: { ts: NOW, fiveHour: { usedPct: five, resetsAt: NOW + hours * H }, sevenDay: { usedPct: 40, resetsAt: NOW + days * 24 * H } },
  inFlight: [],
  load: { agents, perHour },
});
const req = { project: "/x", model: "opus", size: "m" as const };
const [hub, support, contact] = [acct("hub"), acct("support"), acct("contact")];
const choose = (states: AccountState[], r = {}) => pick(cfg(states.map((s) => s.account)), states, { ...req, ...r }, NOW, "/h");

test("2026-12-23 01:46: hub at 81 %, 10 agents, 52 points an hour, 2 h 54 left: the launch goes elsewhere", () => {
  const r = choose([at(hub, 81, 2.9, 1.1, 10, 52), at(support, 0, 5, 1.8), at(contact, 3, 2.7, 5.5)]);
  assert.ok(r.ok && r.account.id === "support");
  assert.match(r.reason, /skipped, 5h window would fill before its reset: hub/);
});

test("the same use with little time left before the reset stays on the week that resets first", () => {
  const r = choose([at(hub, 72, 0.3, 1.2, 4, 15), at(support, 0, 5, 1.8)]);
  assert.ok(r.ok && r.account.id === "hub");
});

test("agents just launched count before the readings show their use", () => {
  const agents = Math.ceil(80 / (AGENT_PACE * 5));
  const r = choose([at(hub, 5, 5, 1.1, agents, 0), at(support, 5, 5, 1.8)]);
  assert.ok(r.ok && r.account.id === "support");
});

test("when no 5-hour window lasts, the one that lasts best is used, not the orchestrator's", () => {
  const perso = acct("perso", "orchestrator");
  const r = choose([at(perso, 0, 5, 3), at(hub, 60, 4, 1.1, 8, 40), at(support, 30, 4, 1.8, 5, 20)]);
  assert.ok(r.ok && r.account.id === "support");
  assert.match(r.reason, /lasts best/);
});

test("without a load (not read), accounts are judged on their current use as before", () => {
  const { load, ...plain } = at(hub, 60, 4, 1.1, 8, 40);
  const r = choose([plain, at(support, 0, 5, 1.8)]);
  assert.ok(load && r.ok && r.account.id === "hub");
});

test("moved agents are spread: the account that received the fewest comes first", () => {
  const states = [at(support, 0, 5, 1.8), at(contact, 3, 2.7, 5.5)];
  const first = choose(states, { received: {} });
  assert.ok(first.ok && first.account.id === "support");
  const second = choose(states, { received: { support: 1 } });
  assert.ok(second.ok && second.account.id === "contact");
  assert.match(second.reason, /fewest agents moved to it/);
});
