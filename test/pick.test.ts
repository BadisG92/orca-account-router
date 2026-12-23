import assert from "node:assert/strict";
import { test } from "node:test";
import { effectivePct, matchesProject, pick, pinFor } from "../src/pick.ts";
import type { Account, AccountState, Config, Role } from "../src/types.ts";

const HOME = "/Users/me";
const NOW = 1_000_000;

function acct(id: string, role: Role = "worker", extra: Partial<Account> = {}): Account {
  return { id, label: id, configDir: `/p/${id}`, role, models: ["*"], projects: ["*"], ...extra };
}

function state(a: Account, five?: number, seven?: number, extra: Partial<AccountState> = {}): AccountState {
  const usage =
    five === undefined
      ? undefined
      : { fiveHour: { usedPct: five, resetsAt: NOW + 3600 }, sevenDay: { usedPct: seven ?? 0, resetsAt: NOW + 86400 }, ts: NOW - 60 };
  return { account: a, loggedIn: true, usage, inFlight: [], ...extra };
}

function cfg(accounts: Account[], pins: Record<string, string> = {}): Config {
  return { version: 1, accounts, pins, thresholds: { fiveHourMax: 90, sevenDayMax: 95 }, trustedRoots: [] };
}

const req = { project: `${HOME}/Projects/app`, model: "sonnet", size: "m" as const };

test("picks the worker with the most 5h room, never the orchestrator", () => {
  const [o, a, b] = [acct("perso", "orchestrator"), acct("a"), acct("b")];
  const r = pick(cfg([o, a, b]), [state(o, 0), state(a, 60), state(b, 20)], req, NOW, HOME);
  assert.ok(r.ok);
  assert.equal(r.account.id, "b");
});

test("ties on 5h are broken by 7d room", () => {
  const [a, b] = [acct("a"), acct("b")];
  const r = pick(cfg([a, b]), [state(a, 10, 80), state(b, 10, 30)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "b");
});

test("orchestrator is a backup only when every worker is full", () => {
  const [o, a] = [acct("perso", "orchestrator"), acct("a")];
  const r = pick(cfg([o, a]), [state(o, 10), state(a, 89)], req, NOW, HOME);
  assert.ok(r.ok);
  assert.equal(r.account.id, "perso");
  assert.match(r.reason, /^backup/);
});

test("a signed-out worker is skipped", () => {
  const [a, b] = [acct("a"), acct("b")];
  const r = pick(cfg([a, b]), [state(a, 0, 0, { loggedIn: false }), state(b, 50)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "b");
});

test("weekly limit excludes an account even with 5h room", () => {
  const [a, b] = [acct("a"), acct("b")];
  const r = pick(cfg([a, b]), [state(a, 0, 94), state(b, 40, 10)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "b");
});

test("a window past its reset counts as empty", () => {
  assert.equal(effectivePct({ usedPct: 99, resetsAt: NOW - 1 }, NOW), 0);
  assert.equal(effectivePct({ usedPct: 42, resetsAt: NOW + 1 }, NOW), 42);
});

test("in-flight launches count against an account", () => {
  const [a, b] = [acct("a"), acct("b")];
  const r = pick(cfg([a, b]), [state(a, 10, 0, { inFlight: ["l", "l"] }), state(b, 30)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "b");
});

test("pinned project uses its account, or refuses rather than moving the work", () => {
  const [a, b] = [acct("a"), acct("client")];
  const c = cfg([a, b], { "~/Projects/app": "client" });
  const ok = pick(c, [state(a, 0), state(b, 50)], req, NOW, HOME);
  assert.ok(ok.ok && ok.account.id === "client");
  const full = pick(c, [state(a, 0), state(b, 88)], req, NOW, HOME);
  assert.equal(full.ok, false);
  assert.match(full.reason, /pinned account "client" has no room/);
});

test("project and model eligibility are enforced", () => {
  const a = acct("a", "worker", { projects: ["~/Projects/other"] });
  const b = acct("b", "worker", { models: ["haiku"] });
  const c = acct("c");
  const r = pick(cfg([a, b, c]), [state(a, 0), state(b, 0), state(c, 70)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "c");
  const none = pick(cfg([a, b]), [state(a, 0), state(b, 0)], req, NOW, HOME);
  assert.equal(none.ok, false);
});

test("forced account must exist, be logged in and allowed on the project", () => {
  const [a, b] = [acct("a"), acct("b", "worker", { projects: ["~/Projects/other"] })];
  const c = cfg([a, b]);
  const states = [state(a, 99), state(b, 0)];
  assert.ok(pick(c, states, { ...req, account: "a" }, NOW, HOME).ok, "forced even when busy");
  assert.equal(pick(c, states, { ...req, account: "b" }, NOW, HOME).ok, false);
  assert.equal(pick(c, states, { ...req, account: "zz" }, NOW, HOME).ok, false);
});

test("everything full gives a refusal with a reason", () => {
  const [o, a] = [acct("perso", "orchestrator"), acct("a")];
  const r = pick(cfg([o, a]), [state(o, 95), state(a, 95)], req, NOW, HOME);
  assert.equal(r.ok, false);
  assert.match(r.reason, /full or signed out/);
});

test("globs and pins match path boundaries", () => {
  assert.ok(matchesProject("~/Projects/acme-*", `${HOME}/Projects/acme-web/src`, HOME));
  assert.ok(!matchesProject("~/Projects/app", `${HOME}/Projects/app2`, HOME));
  const c = cfg([acct("x"), acct("y")], { "~/Projects": "x", "~/Projects/app": "y" });
  assert.equal(pinFor(c, `${HOME}/Projects/app/sub`, HOME), "y");
  assert.equal(pinFor(c, `${HOME}/Projects/app2`, HOME), "x");
  assert.equal(pinFor(c, "/elsewhere", HOME), undefined);
});

function withWeeklyReset(s: AccountState, days: number): AccountState {
  const usage = s.usage;
  if (usage?.sevenDay) usage.sevenDay.resetsAt = NOW + days * 86400;
  return s;
}

test("the week that resets first wins: its unused quota would be lost", () => {
  const [a, b] = [acct("a"), acct("b")];
  const r = pick(cfg([a, b]), [withWeeklyReset(state(a, 0, 4), 6), withWeeklyReset(state(b, 10, 5), 1.8)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "b");
  assert.match(r.reason, /week resets soonest/);
});

test("the soonest weekly reset wins even with less room: what is left at the reset is lost", () => {
  const [a, b] = [acct("a"), acct("b")];
  const r = pick(cfg([a, b]), [withWeeklyReset(state(a, 50, 60), 5), withWeeklyReset(state(b, 0, 10), 5.5)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "a");
  assert.match(r.reason, /week resets soonest among workers with room \(in 5\.0 d\)/);
});

test("same weekly reset: the 5h window that resets soonest wins, then the most 5h room", () => {
  const [a, b, c] = [acct("a"), acct("b"), acct("c")];
  const five = (s: AccountState, hours: number) => {
    if (s.usage?.fiveHour) s.usage.fiveHour.resetsAt = NOW + hours * 3600;
    return s;
  };
  const r = pick(cfg([a, b, c]), [five(state(a, 10, 20), 4), five(state(b, 40, 20), 1), five(state(c, 0, 20), 3)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "b");
  assert.match(r.reason, /5h window resets soonest among workers with room/);
  // Equal resets everywhere: the most 5h room.
  const tie = pick(cfg([a, b]), [state(a, 30, 20), state(b, 10, 20)], req, NOW, HOME);
  assert.ok(tie.ok && tie.account.id === "b");
  assert.match(tie.reason, /same resets as a, most 5h room/);
});

test("a worker out of 5h room stays out until its reset, however soon its week resets", () => {
  const [a, b] = [acct("a"), acct("b")];
  const blocked = withWeeklyReset(state(a, 89, 10), 0.2);
  const r = pick(cfg([a, b]), [blocked, withWeeklyReset(state(b, 30, 10), 6)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "b");
  // Past its 5h reset, the window is empty again and its soon week wins.
  const later = pick(cfg([a, b]), [blocked, withWeeklyReset(state(b, 30, 10), 6)], req, NOW + 3600, HOME);
  assert.ok(later.ok && later.account.id === "a");
});

test("an account with no weekly reading counts as a fresh week: it resets last", () => {
  const [a, b] = [acct("a"), acct("b")];
  const fresh = state(a, 0, 0);
  if (fresh.usage) fresh.usage.sevenDay = undefined;
  const r = pick(cfg([a, b]), [fresh, withWeeklyReset(state(b, 50, 50), 6.5)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "b");
});

test("a soon reset does not override a full 5h window", () => {
  const [a, b] = [acct("a"), acct("b")];
  const r = pick(cfg([a, b]), [withWeeklyReset(state(a, 85, 0), 0.5), withWeeklyReset(state(b, 0, 0), 6)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "b");
});

test("fable counts double: a large fable task needs twice the 5h room", () => {
  const a = acct("a");
  const fable = { ...req, model: "fable", size: "l" as const };
  assert.ok(pick(cfg([a]), [state(a, 45)], { ...req, size: "l" }, NOW, HOME).ok);
  assert.ok(!pick(cfg([a]), [state(a, 55)], fable, NOW, HOME).ok);
});

test("an account whose Fable limit is full is not chosen for Fable (read just before the launch)", () => {
  const [o, a, b] = [acct("perso", "orchestrator"), acct("support"), acct("badis")];
  const fable = { ...req, model: "fable", size: "s" as const };
  // support would win on its week resetting first, but its Fable is full
  const states = [state(o, 0), state(a, 10, 60), state(b, 10, 20)];
  const r = pick(cfg([o, a, b]), states, { ...fable, modelFull: { support: "Fable 100 %" } }, NOW, HOME);
  assert.ok(r.ok && r.account.id === "badis");
  const all = pick(cfg([a, b]), states.slice(1), { ...fable, modelFull: { support: "Fable 100 %", badis: "Fable 97 %" } }, NOW, HOME);
  assert.ok(!all.ok);
  assert.match(all.reason, /model limit reached \(support Fable 100 %, badis Fable 97 %\): launch with another --model \(opus\)/);
  const pinned = pick(
    { ...cfg([a, b]), pins: { [`${HOME}/Projects/app`]: "support" } },
    states.slice(1),
    { ...fable, modelFull: { support: "Fable 100 %" } },
    NOW,
    HOME,
  );
  assert.ok(!pinned.ok);
  assert.match(pinned.reason, /pinned account "support" has hit its Fable 100 % limit/);
});

// 2026-12-10: support at 83-92 % of its week, resetting in a few hours, kept winning « week resets
// soonest with room » and risked blocking a long agent in the middle of its task.
test("an account near its weekly cap is no longer favoured for a task that could reach it", () => {
  const [o, sup, b] = [acct("perso", "orchestrator"), acct("support"), acct("badis")];
  const st = (a: Account, five: number, seven: number, reset: number) => ({
    account: a,
    loggedIn: true,
    usage: { fiveHour: { usedPct: five, resetsAt: NOW + 3600 }, sevenDay: { usedPct: seven, resetsAt: NOW + reset }, ts: NOW - 60 },
    inFlight: [],
  });
  const states = (supWeek: number) => [st(o, 20, 56, 4 * 86400), st(sup, 10, supWeek, 4 * 3600), st(b, 20, 45, 5.7 * 86400)];
  const at = (supWeek: number, size: "s" | "m" | "l") =>
    pick(cfg([o, sup, b]), states(supWeek), { ...req, model: "opus", size }, NOW, HOME);
  // Plenty of weekly room left: its expiring week is spent first.
  const early = at(60, "l");
  assert.ok(early.ok && early.account.id === "support" && /week resets soonest/.test(early.reason));
  // 83 %: a long task (could use ~10 points) goes elsewhere; a feature-sized one still spends the week.
  const long = at(83, "l");
  assert.ok(long.ok && long.account.id === "badis", long.ok ? long.reason : "");
  const feature = at(83, "m");
  assert.ok(feature.ok && feature.account.id === "support");
  // 90 %: only small tasks.
  const at90 = at(90, "m");
  assert.ok(at90.ok && at90.account.id === "badis");
  const small = at(90, "s");
  assert.ok(small.ok && small.account.id === "support");
  // Fable drains twice as fast: twice the margin.
  const fable = pick(cfg([o, sup, b]), states(83), { ...req, model: "fable", size: "m" }, NOW, HOME);
  assert.ok(fable.ok && fable.account.id === "badis");
});

test("a worker near its weekly cap is still used when no worker has more room", () => {
  const [o, a] = [acct("perso", "orchestrator"), acct("a")];
  const r = pick(cfg([o, a]), [state(o, 10, 50), state(a, 10, 90)], { ...req, size: "m" }, NOW, HOME);
  assert.ok(r.ok && r.account.id === "a");
  assert.match(r.reason, /close to its weekly limit/);
});

// 2026-12-10: support had no 5-hour reading and counted as 0 %, i.e. the most 5-hour room of all.
test("an account with no 5-hour reading ranks after accounts with one, and is still used alone", () => {
  const [a, b] = [acct("support"), acct("badis")];
  const blind: AccountState = {
    account: a,
    loggedIn: true,
    usage: { sevenDay: { usedPct: 40, resetsAt: NOW + 86400 }, ts: NOW - 60 }, // weekly known, 5-hour unknown
    inFlight: [],
  };
  const r = pick(cfg([a, b]), [blind, state(b, 60, 40)], req, NOW, HOME);
  assert.ok(r.ok && r.account.id === "badis", r.ok ? r.reason : "");
  const alone = pick(cfg([a]), [blind], req, NOW, HOME);
  assert.ok(alone.ok && alone.account.id === "support");
  assert.match(alone.reason, /5h unknown/);
});

test("for Fable, the account's own Fable week counts when fuller than its week", () => {
  const [a, b] = [acct("a"), acct("b")];
  const states = [withWeeklyReset(state(a, 10, 40), 2), withWeeklyReset(state(b, 10, 40), 5)];
  const fable = { ...req, model: "fable", size: "s" as const };
  // a resets first, but its Fable week is nearly full: b keeps the margin, so b wins.
  const r = pick(
    cfg([a, b]),
    states,
    { ...fable, modelWeek: { a: { usedPct: 92, resetsAt: NOW + 2 * 86400 }, b: { usedPct: 20, resetsAt: null } } },
    NOW,
    HOME,
  );
  assert.ok(r.ok && r.account.id === "b");
  // Without the Fable reading, the soonest week wins as usual.
  const plain = pick(cfg([a, b]), states, fable, NOW, HOME);
  assert.ok(plain.ok && plain.account.id === "a");
  assert.match(r.reason, /7d 40%/);
});

test("a model given by its full id matches an account's alias, with the alias's weight", () => {
  const a = acct("a", "worker", { models: ["opus", "fable"] });
  const full = { ...req, model: "claude-fable-5-2" };
  assert.ok(pick(cfg([a]), [state(a, 70)], full, NOW, HOME).ok);
  assert.equal(pick(cfg([a]), [state(a, 80)], full, NOW, HOME).ok, false, "Fable counts double: 80 + 16 > 90");
  assert.equal(pick(cfg([a]), [state(a, 0)], { ...req, model: "claude-haiku-5-5" }, NOW, HOME).ok, false);
});
