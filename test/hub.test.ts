import assert from "node:assert/strict";
import { test } from "node:test";
import type { Approval } from "../src/approvals.ts";
import {
  apnsDisposition,
  changeKey,
  checkAnswerable,
  checkReadable,
  HubError,
  type HubSnapshot,
  infoPushPayload,
  orchestratorGuard,
  PRIVATE_BODY,
  PRIVATE_INFO_BODY,
  pairingDecision,
  parseAnswerBody,
  parseDeviceBody,
  parseJournal,
  parseMissionBody,
  parseRange,
  parseWhois,
  pushPayload,
  rememberPushed,
  resolveBind,
  tokenMatches,
  toPush,
  upsertDevice,
  urgentKey,
} from "../src/hub.ts";

const status = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof HubError ? e.status : -1;
  }
  return 0;
};

test("binding: Tailscale IPv4 or an explicit 127.0.0.1, nothing else", () => {
  assert.deepEqual(resolveBind({ tailscaleIp: "100.95.212.119\n" }), { host: "100.95.212.119" });
  assert.deepEqual(resolveBind({ override: "127.0.0.1", tailscaleIp: "100.95.212.119" }), { host: "127.0.0.1" });
  for (const override of ["0.0.0.0", "::", "192.168.1.10", "", "localhost"]) assert.ok("error" in resolveBind({ override }), override);
  for (const ip of ["", "0.0.0.0", "192.168.1.10", "100.63.0.1", "100.128.0.1", "10.0.0.1", "100.300.1.1"]) {
    assert.ok("error" in resolveBind({ tailscaleIp: ip }), ip);
  }
  assert.ok("error" in resolveBind({}));
});

test("auth: exact bearer token only", () => {
  const t = "s3cret-token_ABC";
  assert.equal(tokenMatches(`Bearer ${t}`, t), true);
  for (const h of [undefined, "", t, `bearer ${t}`, `Bearer ${t}x`, "Bearer ", `Basic ${t}`])
    assert.equal(tokenMatches(h, t), false, String(h));
  assert.equal(tokenMatches("Bearer ", ""), false); // an empty server token never matches
});

const whoisJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    Node: { Name: "iphone-13-pro.tail1.ts.net.", ComputedName: "iphone-13-pro", Tags: null, Sharer: null, User: 7, ...over },
    UserProfile: { ID: 7 },
  });

test("pairing: allowed node of the same user, while open", () => {
  const peer = parseWhois(whoisJson());
  assert.deepEqual(peer, { name: "iphone-13-pro", user: 7, tagged: false, shared: false });
  const fresh = { claimed: false, allowed: ["iphone-13-pro"] };
  assert.equal(pairingDecision(peer, fresh, 7, 100).ok, true);
  // claimed: closed unless reopened (and the window not over)
  assert.equal(pairingDecision(peer, { ...fresh, claimed: true }, 7, 100).ok, false);
  assert.equal(pairingDecision(peer, { ...fresh, claimed: true, openUntil: 200 }, 7, 100).ok, true);
  assert.equal(pairingDecision(peer, { ...fresh, claimed: true, openUntil: 200 }, 7, 200).ok, false);
  // other device, other user, tagged or shared node, unknown peer
  assert.equal(pairingDecision(parseWhois(whoisJson({ ComputedName: "tablet" })), fresh, 7, 100).ok, false);
  assert.equal(pairingDecision(peer, fresh, 8, 100).ok, false);
  assert.equal(pairingDecision(peer, fresh, undefined, 100).ok, false);
  assert.equal(pairingDecision(parseWhois(whoisJson({ Tags: ["tag:server"] })), fresh, 7, 100).ok, false);
  assert.equal(pairingDecision(parseWhois(whoisJson({ Sharer: 99 })), fresh, 7, 100).ok, false);
  assert.equal(pairingDecision(undefined, fresh, 7, 100).ok, false);
  assert.equal(parseWhois("not json"), undefined);
  assert.equal(parseWhois("{}"), undefined);
});

test("validation: bodies", () => {
  assert.deepEqual(parseAnswerBody({ answer: "oui" }), { answer: "oui", attachments: [] });
  for (const b of [
    undefined,
    null,
    [],
    "oui",
    {},
    { answer: "" },
    { answer: 3 },
    { answer: "x".repeat(50_001) },
    { answer: "", attachments: [] },
  ]) {
    assert.equal(
      status(() => parseAnswerBody(b)),
      400,
      JSON.stringify(b),
    );
  }
  const ok = { requestId: "6F9619FF-8B86-D011-B42D-00C04FC964FF", target: "ryze", text: "Lance\nles tests" };
  assert.deepEqual(parseMissionBody(ok), {
    requestId: "6f9619ff-8b86-d011-b42d-00c04fc964ff",
    target: "ryze",
    text: "Lance\nles tests",
    attachments: [],
  });
  for (const b of [
    { ...ok, requestId: "1" },
    { ...ok, target: "../etc" },
    { ...ok, target: "a b" },
    { ...ok, target: "x;touch y" },
    { ...ok, text: "" },
    { ...ok, text: "x".repeat(50_001) },
  ]) {
    assert.equal(
      status(() => parseMissionBody(b)),
      400,
      JSON.stringify(b).slice(0, 80),
    );
  }
  const tok = "ab".repeat(32);
  assert.deepEqual(parseDeviceBody({ token: tok.toUpperCase(), environment: "sandbox" }, 5), { token: tok, environment: "sandbox", at: 5 });
  for (const b of [{ token: "zz", environment: "sandbox" }, { token: tok, environment: "prod" }, { token: tok }]) {
    assert.equal(
      status(() => parseDeviceBody(b, 5)),
      400,
    );
  }
  const list = upsertDevice(upsertDevice([], { token: "a", environment: "sandbox", at: 1 }), {
    token: "a",
    environment: "production",
    at: 2,
  });
  assert.deepEqual(list, [{ token: "a", environment: "production", at: 2 }]);
});

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: "q-abc123",
  at: 1,
  project: "ryze",
  terminal: "t",
  question: "Déployer en production ?",
  options: ["oui", "non"],
  critical: true,
  status: "pending",
  ...over,
});

test("answers: 404 unknown, 409 already answered", () => {
  const list = [approval(), approval({ id: "q-000000", status: "answered", answer: "non", by: "badis" })];
  assert.equal(checkAnswerable(list, "q-abc123").id, "q-abc123");
  assert.equal(
    status(() => checkAnswerable(list, "q-ffffff")),
    404,
  );
  assert.equal(
    status(() => checkAnswerable(list, "q-000000")),
    409,
  );
});

test("idle guard: never interrupt a turn", () => {
  assert.equal(orchestratorGuard("stop", { running: true, idle: true }), undefined);
  assert.equal(orchestratorGuard("stop", { running: true, idle: false })?.status, 409);
  assert.equal(orchestratorGuard("stop", { running: false, idle: false })?.status, 409);
  assert.equal(orchestratorGuard("restart", { running: true, idle: true }), undefined);
  assert.equal(orchestratorGuard("restart", { running: true, idle: false })?.status, 409);
  assert.equal(orchestratorGuard("restart", { running: false, idle: false }), undefined);
});

test("push payload: APPROVAL with a clear yes/no, else QUESTION", () => {
  assert.deepEqual(pushPayload(approval()), {
    aps: {
      alert: { title: "Décision · ryze", body: "Déployer en production ?" },
      sound: "default",
      "interruption-level": "time-sensitive",
      category: "APPROVAL",
      "mutable-content": 1,
    },
    approvalId: "q-abc123",
    project: "ryze",
    critical: true,
    approve: "oui",
    refuse: "non",
  });
  const en = pushPayload(approval({ options: ["Approve", "Refuse", "later"] }));
  assert.equal((en.aps as { category: string }).category, "APPROVAL");
  assert.equal(en.approve, "Approve");
  const q = pushPayload(approval({ options: ["v1", "v2"], question: "x".repeat(300) }));
  assert.equal((q.aps as { category: string }).category, "QUESTION");
  assert.equal("approve" in q || "refuse" in q, false);
  assert.equal((q.aps as { alert: { body: string } }).alert.body.length, 180);
  assert.equal((pushPayload(approval({ options: [] })).aps as { category: string }).category, "QUESTION");
});

test("push payload: a critical approval says so, for the app's notification extension", () => {
  assert.equal(pushPayload(approval()).critical, true);
  assert.equal("critical" in pushPayload(approval({ critical: false })), false);
});

test("push payload of a private project: its title, nothing of the question, no answer from the lock screen", () => {
  const p = pushPayload(approval(), { private: true });
  const aps = p.aps as { alert: { title: string; body: string }; category: string };
  assert.deepEqual(aps.alert, { title: "Décision · ryze", body: PRIVATE_BODY });
  assert.equal(aps.category, "QUESTION");
  assert.equal("approve" in p || "refuse" in p, false);
});

test("push: once per new pending critical approval; unregistered tokens dropped", () => {
  const list = [
    approval(),
    approval({ id: "q-111111", critical: false }),
    approval({ id: "q-222222", status: "answered" }),
    approval({ id: "q-333333", critical: false, forBadis: true }),
  ];
  assert.deepEqual(
    toPush(list, []).map((a) => a.id),
    ["q-abc123", "q-333333"],
  );
  assert.deepEqual(toPush(list, ["q-abc123", "q-333333"]), []);
  assert.equal(apnsDisposition(200, undefined), "ok");
  assert.equal(apnsDisposition(410, "Unregistered"), "drop");
  assert.equal(apnsDisposition(400, "BadDeviceToken"), "drop");
  assert.equal(apnsDisposition(403, "ExpiredProviderToken"), "error");
  assert.equal(apnsDisposition(0, "timeout"), "error");
});

test("over 200 unread informations: each one is pushed once, never in a loop", () => {
  const list = Array.from(
    { length: 250 },
    (_, i) => ({ id: `q-${i}`, kind: "info", status: "unread", forBadis: true }) as unknown as Approval,
  );
  let pushed: string[] = [];
  for (const a of toPush(list, pushed)) pushed = rememberPushed(list, pushed, a.id);
  assert.deepEqual(toPush(list, pushed), []);
  // Closed ones are still cut.
  const read = list.map((a) => ({ ...a, status: "read" }) as Approval);
  assert.equal(rememberPushed(read, pushed, "q-new").length, 200);
});

test("journal: entries of the last days", () => {
  const md = "# Journal\n\nintro\n\n## 2026-12-08 14:24 — B\n- fait\n\n## 2026-12-01 09:00 — A\n- vieux\n";
  assert.deepEqual(parseJournal("p", md, "2026-12-02"), [
    { project: "p", date: "2026-12-08 14:24", markdown: "## 2026-12-08 14:24 — B\n- fait" },
  ]);
});

test("urgentKey: activity, times and working/done can wait; needing Badis cannot", () => {
  const base = {
    ts: 1,
    approvals: [],
    orchestrators: [{ id: "orch:a", project: "a", state: "working", activity: "lit un fichier" }],
    agents: [{ id: "x", project: "a", state: "working", activity: "compile", last: 10 }],
    hud: [],
  } as unknown as HubSnapshot;
  const moved = structuredClone(base) as unknown as {
    orchestrators: { activity: string; state: string }[];
    agents: { activity: string; last: number }[];
  };
  moved.orchestrators[0].activity = "écrit un test";
  moved.agents[0].activity = "teste";
  moved.agents[0].last = 20;
  assert.equal(urgentKey(moved as unknown as HubSnapshot), urgentKey(base));
  assert.notEqual(changeKey(moved as unknown as HubSnapshot), changeKey(base));
  moved.orchestrators[0].state = "done";
  assert.equal(urgentKey(moved as unknown as HubSnapshot), urgentKey(base), "working to done can wait");
  moved.orchestrators[0].state = "waiting";
  assert.notEqual(urgentKey(moved as unknown as HubSnapshot), urgentKey(base));
});

test("parseRange: one byte range of a file, as AVPlayer asks", () => {
  assert.equal(parseRange(undefined, 1000), null);
  assert.deepEqual(parseRange("bytes=0-1", 1000), { start: 0, end: 1 });
  assert.deepEqual(parseRange("bytes=500-", 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange("bytes=900-5000", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=-10", 1000), { start: 990, end: 999 });
  assert.equal(parseRange("bytes=1000-", 1000), "unsatisfiable");
  assert.equal(parseRange("bytes=5-2", 1000), "unsatisfiable");
  assert.equal(parseRange("bytes=0-1,5-6", 1000), null); // several ranges: the whole file
});

test("informations: nothing to answer, read only by id, pushed once while unread when for Badis", () => {
  const info = approval({
    id: "q-444444",
    kind: "info",
    status: "unread",
    forBadis: true,
    critical: false,
    options: [],
    question: "Build 42 en ligne.",
  });
  const list = [
    approval(),
    info,
    approval({ id: "q-555555", kind: "info", status: "read", forBadis: true }),
    approval({ id: "q-666666", kind: "info", status: "unread" }),
  ];
  assert.equal(
    status(() => checkAnswerable(list, "q-444444")),
    409,
  );
  assert.equal(checkReadable(list, "q-444444").id, "q-444444");
  assert.equal(
    status(() => checkReadable(list, "q-abc123")),
    409,
  );
  assert.equal(
    status(() => checkReadable(list, "q-ffffff")),
    404,
  );
  assert.deepEqual(
    toPush(list, []).map((a) => a.id),
    ["q-abc123", "q-444444"],
  );
  const p = infoPushPayload(info);
  const aps = p.aps as { alert: { title: string; body: string }; category: string };
  assert.deepEqual(aps.alert, { title: "Info · ryze", body: "Build 42 en ligne." });
  assert.equal(aps.category, "INFO");
  assert.equal(p.infoId, "q-444444");
  assert.equal("approvalId" in p || "interruption-level" in aps, false);
  assert.equal((infoPushPayload(info, { private: true }).aps as { alert: { body: string } }).alert.body, PRIVATE_INFO_BODY);
});
