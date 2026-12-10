// Live Activity rules (src/hub.ts): token validation, content-state, what to send when.
// Contract: ~/Projects/le-hub/docs/live-activity-push.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ContentState,
  contentState,
  cut,
  HubError,
  type HubSnapshot,
  LIVE_MAX_AGE,
  type LiveState,
  type LiveTokens,
  liveAfter,
  liveDecision,
  liveOnToken,
  parseActivityBody,
  WITHHELD,
} from "../src/hub.ts";

type Orch = HubSnapshot["orchestrators"][number];
type Agent = HubSnapshot["agents"][number];
type Appr = HubSnapshot["approvals"][number];

const orch = (project: string, state: string, more: Partial<Orch> = {}): Orch => ({
  id: `orch:${project}`,
  project,
  account: "perso",
  running: true,
  model: "opus",
  state,
  since: 100,
  activity: null,
  pending: null,
  ...more,
});

const agent = (id: string, project: string, state: string, more: Partial<Agent> = {}): Agent => ({
  id,
  ts: 1,
  project,
  account: "support",
  task: "",
  model: "opus",
  mode: "terminal",
  state,
  last: 100,
  reason: "",
  parent: true,
  activity: null,
  pending: null,
  ...more,
});

const appr = (id: string, project: string, critical: boolean, at: number, question = "Publier ?"): Appr => ({
  id,
  project,
  question,
  options: ["oui", "non"],
  critical,
  at,
});

const snap = (o: Orch[], a: Agent[], approvals: Appr[] = []): HubSnapshot =>
  ({ ts: 1, accounts: [], orchestrators: o, agents: a, approvals, hud: [], jarvis: true, history: [] }) as unknown as HubSnapshot;

// --- validation ------------------------------------------------------------------------------

test("activities body: kind, hex token, environment", () => {
  const ok = parseActivityBody({ kind: "update", token: "AB".repeat(32), environment: "sandbox" }, 9);
  assert.deepEqual(ok, { kind: "update", token: "ab".repeat(32), environment: "sandbox", at: 9 });
  const bad: unknown[] = [
    undefined,
    [],
    { kind: "end", token: "ab".repeat(32), environment: "sandbox" },
    { kind: "start", token: "ab", environment: "sandbox" },
    { kind: "start", token: "zz".repeat(32), environment: "sandbox" },
    { kind: "start", token: "ab".repeat(32), environment: "staging" },
    { kind: "start", token: "ab".repeat(101), environment: "production" },
  ];
  for (const b of bad) assert.throws(() => parseActivityBody(b, 0), HubError, JSON.stringify(b));
});

// --- content-state ---------------------------------------------------------------------------

test("content-state: the spec's example, with exactly its keys and types", () => {
  const s = snap(
    [orch("le-hub", "working", { activity: "Écrit les tests" }), orch("ryze", "done")],
    [agent("3f1c-uuid", "ryze", "working", { task: "Build the app" })],
    [appr("q-aaaaaa", "ryze", true, 50, "Publier la build 1.2 ?")],
  );
  const c = contentState(s, 1796760100);
  assert.deepEqual(c, {
    workingCount: 2,
    pendingDecisions: 1,
    criticalDecisions: 1,
    updatedAt: 1796760100,
    lines: [
      { id: "orch:le-hub", title: "le-hub", project: "le-hub", activity: "Écrit les tests" },
      { id: "3f1c-uuid", title: "Build the app", project: "ryze", activity: null },
    ],
    waitingCount: 1,
    waiting: { project: "ryze", ask: "Publier la build 1.2 ?", critical: true },
  });
  // What iOS's JSONDecoder needs: these names, these types, nothing missing.
  const json = JSON.parse(JSON.stringify(c)) as Record<string, unknown>;
  for (const k of ["workingCount", "pendingDecisions", "criticalDecisions", "updatedAt", "waitingCount"]) {
    assert.ok(Number.isInteger(json[k]), k);
  }
  for (const l of json.lines as Record<string, unknown>[]) {
    assert.deepEqual(Object.keys(l).sort(), ["activity", "id", "project", "title"]);
    assert.equal(typeof l.id, "string");
    assert.equal(typeof l.title, "string");
    assert.ok(l.activity === null || typeof l.activity === "string");
  }
  const w = json.waiting as Record<string, unknown>;
  assert.deepEqual(Object.keys(w).sort(), ["ask", "critical", "project"]);
  assert.equal(typeof w.critical, "boolean");
  assert.ok(JSON.stringify(c).length < 1024);
});

test("content-state: queued, done and ended sessions are not working; 3 lines, orchestrators first, newest agent first", () => {
  const s = snap(
    [orch("a", "working"), orch("b", "working")],
    [
      agent("x-old", "p", "working", { last: 10, task: "old" }),
      agent("x-new", "p", "working", { last: 20, task: "new" }),
      agent("x-q", "p", "queued", { last: 30 }),
      agent("x-d", "p", "done", { last: 40 }),
      agent("x-e", "p", "ended", { last: 50 }),
    ],
  );
  const c = contentState(s, 1);
  assert.equal(c.workingCount, 4);
  assert.deepEqual(
    c.lines.map((l) => l.id),
    ["orch:a", "orch:b", "x-new"],
  );
  assert.equal(c.waitingCount, 0);
  assert.equal(c.waiting, undefined);
  assert.ok(!("waiting" in c), "no waiting key when nothing waits");
});

test("content-state: an agent without a task is titled by its project; titles and activities cut to 80", () => {
  const long = "é".repeat(100);
  const c = contentState(snap([orch("p", "working", { activity: long })], [agent("x", "ryze", "working", { task: "  " })]), 1);
  assert.equal(c.lines[1].title, "ryze");
  assert.equal(Array.from(c.lines[0].activity ?? "").length, 80);
  assert.ok(c.lines[0].activity?.endsWith("…"));
  assert.equal(cut("court"), "court");
  assert.equal(Array.from(cut("😀".repeat(90))).length, 80);
});

test("content-state: waiting counts decisions and questions; decision first, critical first", () => {
  const s = snap(
    [
      orch("asker", "waiting", { activity: "Je te demande" }), // has a decision: counted once, as it
      orch("blocked", "blocked", {
        since: 300,
        pending: { kind: "question", id: "t", at: 1, header: "H", question: "Quelle couleur ?", options: [], answerable: true },
      }),
      orch("limit", "blocked", { activity: "You've hit your session limit · resets 5pm" }), // not a question
      orch("off", "waiting", { running: false }), // terminal down: does not count
    ],
    [agent("x", "p", "waiting", { last: 200, activity: "Je bloque" })],
    [appr("q-111111", "asker", false, 10, "Normale ?"), appr("q-222222", "asker", true, 20, "Critique ?")],
  );
  const c = contentState(s, 1);
  assert.equal(c.pendingDecisions, 2);
  assert.equal(c.criticalDecisions, 1);
  assert.equal(c.waitingCount, 4); // 2 decisions + blocked + agent x
  assert.deepEqual(c.waiting, { project: "asker", ask: "Critique ?", critical: true });
  // Without decisions: the newest question, its dialog before its activity.
  const q = contentState(snap(s.orchestrators, s.agents), 1);
  assert.deepEqual(q.waiting, { project: "blocked", ask: "Quelle couleur ?", critical: false });
  const perm = contentState(
    snap([orch("o", "waiting", { pending: { kind: "permission", id: "t", at: 1, what: "Commande : ls", detail: "ls" } })], []),
    1,
  );
  assert.equal(perm.waiting?.ask, "Demande d’autorisation · Commande : ls");
});

test("content-state: a private project shows no text", () => {
  const s = snap(
    [],
    [agent("x", "secret", "working", { task: "Lettre à X", activity: "Écrit" })],
    [appr("q-333333", "secret", false, 1, "Envoyer à X ?")],
  );
  const c = contentState(s, 1, ["secret"]);
  assert.deepEqual(c.lines, [{ id: "x", title: "secret", project: "secret", activity: null }]);
  assert.equal(c.waiting?.ask, WITHHELD);
});

// --- send decisions --------------------------------------------------------------------------

const T0 = 1_800_000_000;
const fresh: LiveState = { active: false, timestamp: 0 };
const tok = (token: string) => ({ token, environment: "production" as const, at: T0 });
const both: LiveTokens = { start: tok("aa"), update: tok("bb") };
const startOnly: LiveTokens = { start: tok("aa") };
const cs = (working: number, decisions = 0, critical = 0, line = "x"): ContentState => ({
  workingCount: working,
  pendingDecisions: decisions,
  criticalDecisions: critical,
  updatedAt: T0,
  lines: working ? [{ id: "orch:p", title: "p", project: "p", activity: line }] : [],
  waitingCount: decisions,
});

test("start: when work begins and no activity runs, with the push-to-start token, once", () => {
  assert.deepEqual(liveDecision(fresh, cs(0), startOnly, T0), []);
  assert.deepEqual(liveDecision(fresh, cs(1), {}, T0), [], "no token: nothing");
  const [s] = liveDecision(fresh, cs(1, 0, 0, "Écrit les tests"), startOnly, T0);
  assert.equal(s.event, "start");
  assert.equal(s.to, "start");
  assert.equal(s.priority, 10);
  assert.deepEqual(s.payload.aps, {
    timestamp: T0,
    event: "start",
    "attributes-type": "AgentsActivityAttributes",
    attributes: { startedAt: T0 },
    "content-state": cs(1, 0, 0, "Écrit les tests"),
    "stale-date": T0 + 300,
    "input-push-token": 1,
    alert: { title: "Agents au travail", body: "p : Écrit les tests" },
  });
  assert.ok(!("sound" in s.payload.aps));
  // Sent: not again while it lasts, even before the update token comes back.
  const after = liveAfter(fresh, cs(1), [s], false, T0);
  assert.deepEqual(liveDecision(after, cs(2), startOnly, T0 + 60), []);
  // A wait alone starts it too.
  assert.equal(liveDecision(fresh, cs(0, 1), startOnly, T0)[0]?.event, "start");
  // Activity over without an update token: the next 0 -> more starts again.
  const idle = liveAfter(after, cs(0), [], false, T0 + 100);
  assert.equal(liveDecision(idle, cs(1), startOnly, T0 + 200)[0]?.event, "start");
});

test("update token received: the activity counts from the start that created it", () => {
  const sent = liveAfter(fresh, cs(1), liveDecision(fresh, cs(1), startOnly, T0), false, T0);
  const s = liveOnToken(sent, "update", false, T0 + 5);
  assert.equal(s.startedAt, T0);
  assert.equal(s.startSentAt, undefined);
  assert.equal(liveOnToken(fresh, "update", false, T0 + 5).startedAt, T0 + 5, "started by the app itself");
  assert.equal(liveOnToken(s, "update", true, T0 + 99).startedAt, T0, "a renewed token does not restart the count");
});

const running = (at: number, c: ContentState): LiveState =>
  liveAfter(
    { active: true, timestamp: at, startedAt: at },
    c,
    [{ event: "update", to: "update", priority: 5, payload: { aps: { timestamp: at } } }],
    false,
    at,
  );

test("update: at once (priority 10) when counts change, else at most every 30 s at priority 5", () => {
  const prev = running(T0, cs(1, 0, 0, "a"));
  assert.deepEqual(liveDecision(prev, cs(1, 0, 0, "a"), both, T0 + 10), [], "nothing changed");
  assert.deepEqual(liveDecision(prev, cs(1, 0, 0, "b"), both, T0 + 10), [], "lines moved: wait 30 s");
  const [u] = liveDecision(prev, cs(1, 0, 0, "b"), both, T0 + 30);
  assert.equal(u.event, "update");
  assert.equal(u.to, "update");
  assert.equal(u.priority, 5);
  assert.deepEqual(u.payload.aps, { timestamp: T0 + 30, event: "update", "content-state": cs(1, 0, 0, "b"), "stale-date": T0 + 330 });
  for (const c of [cs(2), cs(1, 1), cs(1, 1, 1)]) {
    const [x] = liveDecision(prev, c, both, T0 + 1);
    assert.equal(x.priority, 10, JSON.stringify(c));
  }
  // Unchanged for 4 minutes: refreshed before the stale date.
  assert.equal(liveDecision(prev, cs(1, 0, 0, "a"), both, T0 + 240)[0]?.priority, 5);
});

test("timestamps always grow, even when the clock does not", () => {
  const prev = running(T0, cs(1));
  const [u] = liveDecision(prev, cs(3), both, T0 - 50);
  assert.equal(u.payload.aps.timestamp, T0 + 1);
  const restart = liveDecision({ ...prev, startedAt: T0 - LIVE_MAX_AGE }, cs(1), both, T0);
  assert.deepEqual(
    restart.map((x) => x.payload.aps.timestamp),
    [T0 + 1, T0 + 2],
  );
});

test("end: when nobody works nor waits; dismissal 5 min later; the activity is forgotten", () => {
  const prev = running(T0, cs(1));
  assert.deepEqual(
    liveDecision(prev, cs(0, 1), both, T0 + 5).map((x) => x.event),
    ["update"],
    "a wait keeps it",
  );
  const [e] = liveDecision(prev, cs(0), both, T0 + 5);
  assert.equal(e.event, "end");
  assert.equal(e.to, "update");
  assert.deepEqual(e.payload.aps, { timestamp: T0 + 5, event: "end", "content-state": cs(0), "dismissal-date": T0 + 305 });
  const after = liveAfter(prev, cs(0), [e], false, T0 + 5);
  assert.equal(after.startedAt, undefined);
  assert.equal(after.active, false);
  assert.equal(after.timestamp, T0 + 5);
  // Next work: a new start (the caller dropped the update token).
  assert.equal(liveDecision(after, cs(1), startOnly, T0 + 60)[0]?.event, "start");
});

test("8 h limit: end then start a new one; end only without a push-to-start token", () => {
  const prev = { ...running(T0, cs(1)), startedAt: T0 - LIVE_MAX_AGE + 1 };
  assert.deepEqual(liveDecision(prev, cs(1), both, T0 - 1), [], "not yet");
  const r = liveDecision(prev, cs(1), both, T0 + 1);
  assert.deepEqual(
    r.map((x) => `${x.event}>${x.to}`),
    ["end>update", "start>start"],
  );
  const after = liveAfter(prev, cs(1), r, false, T0 + 1);
  assert.equal(after.startSentAt, T0 + 1);
  assert.equal(after.active, true);
  assert.deepEqual(
    liveDecision(prev, cs(1), { update: both.update }, T0 + 1).map((x) => x.event),
    ["end"],
  );
});

test("a failed send waits a minute; a failed start is tried again", () => {
  const [s] = liveDecision(fresh, cs(1), startOnly, T0);
  const failed = liveAfter(fresh, cs(1), [], true, T0);
  assert.equal(failed.active, false);
  assert.deepEqual(liveDecision(failed, cs(1), startOnly, T0 + 30), []);
  assert.equal(liveDecision(failed, cs(1), startOnly, T0 + 60)[0]?.event, s.event);
});

test("content-state: an agent waiting on its background tasks counts as working", () => {
  const s = snap([], [agent("bg-uuid", "ink-slayer", "background", { task: "Reliques" }), agent("d-uuid", "ryze", "done")], []);
  const c = contentState(s, 1796760100);
  assert.equal(c.workingCount, 1);
  assert.deepEqual(
    c.lines.map((l) => l.id),
    ["bg-uuid"],
  );
});
