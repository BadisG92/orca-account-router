import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type Approval,
  answerApproval,
  answerTargets,
  answerText,
  answerTextForOrchestrator,
  askerFolder,
  INFO_READ_TTL,
  INFO_UNREAD_TTL,
  infoText,
  loadApprovals,
  MAX_DETAIL,
  newApproval,
  notAQuestion,
  parseOptions,
  pendingApprovals,
  projectOf,
  questionText,
  readInfo,
  roleFor,
  staleCheckDay,
  staleQuestions,
  staleText,
  undeliveredAnswers,
  updateApprovals,
  visibleInfos,
  withdrawApproval,
} from "../src/approvals.ts";

const ask = (list: Approval[], critical = false) =>
  newApproval(
    { question: "Déployer\nen prod ?", options: parseOptions(" oui | non ||"), critical, project: "ryze", terminal: "term_a" },
    list,
    100,
  );

test("a question is recorded pending, on one line, with its options", () => {
  const a = ask([]);
  assert.match(a.id, /^q-[0-9a-f]{6}$/);
  assert.equal(a.question, "Déployer en prod ?");
  assert.deepEqual(a.options, ["oui", "non"]);
  assert.equal(a.status, "pending");
  assert.equal(a.delivered, false);
  assert.throws(() => newApproval({ question: "  ", project: "p", terminal: "" }, [], 1), /empty/);
});

test("normal questions go to Jarvis, critical ones to Friday", () => {
  assert.equal(roleFor(ask([])), "jarvis");
  assert.equal(roleFor(ask([], true)), "friday");
  assert.match(questionText(ask([], true)), /CRITIQUE .*--by badis/);
  assert.match(questionText(ask([])), /--by jarvis/);
});

test("answering records who and when, once", () => {
  const list = [ask([])];
  const id = list[0].id;
  const a = answerApproval(list, id, "oui", "jarvis", 200);
  assert.equal(a.status, "answered");
  assert.equal(a.by, "jarvis");
  assert.equal(a.answeredAt, 200);
  assert.equal(answerText(a), `[acr] Réponse à ${id} : oui (Jarvis)`);
  assert.equal(pendingApprovals(list).length, 0);
  assert.throws(() => answerApproval(list, id, "non", "badis", 300), /already answered/);
  assert.throws(() => answerApproval(list, "q-000000", "x", "badis", 300), /no question/);
});

test("Jarvis never answers a critical question", () => {
  const list = [ask([], true)];
  assert.throws(() => answerApproval(list, list[0].id, "oui", "jarvis", 2), /only Badis/);
  assert.throws(() => answerApproval(list, list[0].id, "oui", "someone" as "badis", 2), /--by/);
  assert.equal(answerApproval(list, list[0].id, "non", "badis", 2).by, "badis");
});

test("a question asked to Badis skips Jarvis and only Badis answers it", () => {
  const a = newApproval({ question: "Je continue ?", forBadis: true, project: "jarvis", terminal: "term_j" }, [], 1);
  assert.equal(a.forBadis, true);
  assert.equal(a.delivered, true, "nothing to deliver to Jarvis or Friday");
  const list = [a];
  assert.throws(() => answerApproval(list, a.id, "oui", "jarvis", 2), /only he/);
  assert.equal(answerApproval(list, a.id, "oui", "badis", 2).answer, "oui");
});

test("a question carries at most 4 absolute PNG/JPEG pictures", () => {
  const base = { question: "Laquelle ?", forBadis: true, project: "ink-slayer", terminal: "t" };
  assert.deepEqual(newApproval({ ...base, images: ["/p/a.png", "/p/b.JPG"] }, [], 1).images, ["/p/a.png", "/p/b.JPG"]);
  assert.equal(newApproval(base, [], 1).images, undefined);
  assert.throws(() => newApproval({ ...base, images: ["a.png"] }, [], 1), /absolute/);
  assert.throws(() => newApproval({ ...base, images: ["/p/a.gif"] }, [], 1), /PNG/);
  assert.throws(() => newApproval({ ...base, images: ["/1.png", "/2.png", "/3.png", "/4.png", "/5.png"] }, [], 1), /at most 4/);
});

test("project name from the asker's folder", () => {
  const orch = [{ project: "/h/Projects/ryze", name: "ryze" }];
  assert.equal(projectOf("/h/Projects/ryze/ios", orch, "/h"), "ryze");
  assert.equal(projectOf("/h/Projects/media-forge/x", orch, "/h"), "media-forge");
  assert.equal(projectOf("/h", orch, "/h"), "h");
  const withJarvis = [{ project: "/h", name: "jarvis" }, ...orch];
  assert.equal(projectOf("/h/Projects/ryze/ios", withJarvis, "/h"), "ryze", "deepest wins");
  assert.equal(projectOf("/h/Projects/media-forge", withJarvis, "/h"), "media-forge", "a project folder beats the home folder");
  assert.equal(projectOf("/h/Brain", withJarvis, "/h"), "jarvis");
});

test("the store survives a round trip and keeps every concurrent question", () => {
  const file = join(mkdtempSync(join(tmpdir(), "acr-")), "approvals.json");
  for (let i = 0; i < 5; i++) updateApprovals((list) => void list.push(ask(list)), file);
  const ids = loadApprovals(file).map((a) => a.id);
  assert.equal(new Set(ids).size, 5);
  updateApprovals((list) => answerApproval(list, ids[2], "ok", "badis", 9), file);
  assert.equal(pendingApprovals(loadApprovals(file)).length, 4);
});

test("a withdrawn question leaves the queue and can no longer be answered", () => {
  const list: Approval[] = [];
  const a = ask(list);
  list.push(a);
  withdrawApproval(list, a.id, "  answered in the terminal ", 50);
  assert.equal(pendingApprovals(list).length, 0);
  assert.equal(list[0].status, "withdrawn");
  assert.equal(list[0].answer, "answered in the terminal");
  assert.throws(() => answerApproval(list, a.id, "oui", "badis", 60), /withdrawn/);
  assert.throws(() => withdrawApproval(list, a.id, "", 70), /already withdrawn/);
  assert.throws(() => withdrawApproval(list, "q-nope", "", 70), /no question/);
});

test("a question may carry a detail on several lines, read in full on the phone", () => {
  const base = { question: "P1 : Ryze, diagnostiquer les essais US ?", forBadis: true, project: "jarvis", terminal: "t" };
  const a = newApproval({ ...base, detail: "## P1\r\n- **Effort** : 1 h   \n\n\n\n- Risque : nul\n" }, [], 1);
  assert.equal(a.detail, "## P1\n- **Effort** : 1 h\n\n- Risque : nul");
  assert.equal(newApproval({ ...base, detail: "  \n " }, [], 1).detail, undefined);
  assert.equal(newApproval(base, [], 1).detail, undefined);
  assert.throws(() => newApproval({ ...base, detail: "x".repeat(MAX_DETAIL + 1) }, [], 1), /detail is longer/);
});

// 2026-12-12: questions of ink-slayer agents were filed under « jarvis » or « ink-slayer-etats »
// (their worktree folder) and Badis's answers to closed agents were lost.
test("askerFolder: the launch's project first, then the scope, the main repository, the folder last", () => {
  const cwd = "/Users/me/orca/workspaces/ink-slayer/etats";
  assert.equal(
    askerFolder({ launched: "/Users/me/Projects/ink-slayer", gitRoot: "/Users/me/Projects/ink-slayer", cwd }),
    "/Users/me/Projects/ink-slayer",
  );
  assert.equal(
    askerFolder({ explicit: "/Users/me/Projects/ryze", launched: "/Users/me/Projects/ink-slayer", cwd }),
    "/Users/me/Projects/ryze",
  );
  assert.equal(askerFolder({ gitRoot: "/Users/me/Projects/ink-slayer", cwd }), "/Users/me/Projects/ink-slayer");
  assert.equal(askerFolder({ cwd }), cwd);
  // Jarvis's terminal (registered orchestrator, no ACR_SCOPE) in ~/Projects/revery-silk: still Jarvis's.
  const silk = "/Users/me/Projects/revery-silk";
  assert.equal(askerFolder({ orchestrator: "/Users/me", gitRoot: silk, cwd: silk }), "/Users/me");
  assert.equal(
    askerFolder({ scope: "/Users/me/Projects/ryze", orchestrator: "/Users/me", gitRoot: silk, cwd: silk }),
    "/Users/me/Projects/ryze",
  );
  const orchestrators = [
    { name: "jarvis", project: "/Users/me" },
    { name: "ink-slayer", project: "/Users/me/Projects/ink-slayer" },
  ];
  assert.equal(projectOf(askerFolder({ gitRoot: "/Users/me/Projects/ink-slayer", cwd }), orchestrators, "/Users/me"), "ink-slayer");
  assert.equal(projectOf(cwd, orchestrators, "/Users/me"), "jarvis"); // what happened before
});

test("answerTargets: the asker while open; its orchestrator too when it is an agent, alone when it is gone", () => {
  const live = new Set(["t-agent", "t-orch", "t-proj"]);
  // An agent launched by an orchestrator: both.
  assert.deepEqual(answerTargets({ terminal: "t-agent", parent: "t-orch" }, live, "t-proj"), [
    { terminal: "t-agent", asker: true },
    { terminal: "t-orch", asker: false },
  ]);
  // A plain terminal (no launch): only itself.
  assert.deepEqual(answerTargets({ terminal: "t-agent" }, live, "t-proj"), [{ terminal: "t-agent", asker: true }]);
  // The asker closed: its launcher, else the project's orchestrator.
  assert.deepEqual(answerTargets({ terminal: "t-gone", parent: "t-orch" }, live, "t-proj"), [{ terminal: "t-orch", asker: false }]);
  assert.deepEqual(answerTargets({ terminal: "t-gone", parent: "t-closed" }, live, "t-proj"), [{ terminal: "t-proj", asker: false }]);
  // Nobody up: nothing now, `acr tick` retries.
  assert.deepEqual(answerTargets({ terminal: "t-gone" }, new Set(), "t-proj"), []);
});

test("an answer that reached no terminal stays listed for a week, and the orchestrator gets the whole context", () => {
  const list: Approval[] = [];
  const a = newApproval({ question: "Le rendu te va ?", project: "ink-slayer", terminal: "t-agent", parent: "t-orch" }, list, 1000);
  assert.equal(a.parent, "t-orch");
  list.push(a);
  answerApproval(list, a.id, "Oui, plus lent", "badis", 2000);
  assert.deepEqual(undeliveredAnswers(list, 3000), []); // not tried yet (or before this field existed)
  a.answerDelivered = false;
  assert.deepEqual(undeliveredAnswers(list, 3000), [a]);
  assert.deepEqual(undeliveredAnswers(list, 2000 + 8 * 86400), []);
  const text = answerTextForOrchestrator(a, false);
  assert.match(text, /Réponse de Badis à q-[0-9a-f]{6}, posée par un agent de ink-slayer \(« Le rendu te va \? »\) : Oui, plus lent/);
  assert.match(text, /terminal t-agent est fermé/);
});

const tell = (list: Approval[], at = 100, forBadis = true) =>
  newApproval({ question: "Build 42\nen ligne.", forBadis, project: "ryze", terminal: "term_a", info: true }, list, at);

test("acr tell: an information is never pending, has no options, cannot be answered, may be withdrawn", () => {
  const list: Approval[] = [];
  const i = tell(list);
  list.push(i);
  assert.equal(i.kind, "info");
  assert.equal(i.status, "unread");
  assert.equal(i.question, "Build 42 en ligne.");
  assert.deepEqual(pendingApprovals(list), []);
  assert.throws(() => newApproval({ question: "x", options: ["Ok"], project: "p", terminal: "t", info: true }, [], 1), /no options/);
  assert.throws(() => answerApproval(list, i.id, "ok", "badis", 200), /nothing to answer/);
  assert.match(infoText(i), /^\[acr\] Info q-[0-9a-f]{6} de ryze \(rien à répondre\) : Build 42 en ligne\.$/);
  withdrawApproval(list, i.id, "test", 300);
  assert.equal(i.status, "withdrawn");
  assert.throws(() => withdrawApproval(list, i.id, "", 400), /already withdrawn/);
});

test("informations: read once (idempotent), shown 24 h after read or 7 days unread, newest first", () => {
  const list: Approval[] = [];
  const a = tell(list, 1000);
  list.push(a);
  const b = tell(list, 2000);
  list.push(b, ask(list));
  assert.deepEqual(
    visibleInfos(list, 3000).map((x) => x.id),
    [b.id, a.id],
  );
  readInfo(list, a.id, 5000);
  readInfo(list, a.id, 9000);
  assert.equal(a.status, "read");
  assert.equal(a.readAt, 5000);
  assert.deepEqual(
    visibleInfos(list, 5000 + INFO_READ_TTL).map((x) => x.id),
    [b.id],
  );
  assert.deepEqual(visibleInfos(list, 2000 + INFO_UNREAD_TTL), []);
  assert.throws(() => readInfo(list, list[2].id, 1), /is a question/);
  assert.throws(() => readInfo(list, "q-ffffff", 1), /no message/);
});

test("acr ask refuses what asks nothing, and only that", () => {
  for (const [q, o] of [
    ["Le build est en ligne.", ["Ok"]],
    ["Déployer ?", ["Oui"]],
    ["Build 42 envoyé", ["Ok", "Reçu"]],
    ["Fini.", ["OK.", "Noté", "Merci !"]],
    ["Le rendu est prêt. Rien à répondre.", []],
    ["Résumé du jour (pas besoin de répondre)", []],
    ["Pour info : la file de 15 min est vide", []],
    ["FYI the build passed", []],
  ] as [string, string[]][])
    assert.ok(notAQuestion(q, o), q);
  for (const [q, o] of [
    ["Déployer en prod ?", ["oui", "non"]],
    ["Quel nom pour l'app ?", []],
    ["Donne-moi le code reçu par SMS", []],
    ["Pour info, on garde la v2 ?", []],
    ["Valider la maquette", ["Ok", "Refaire"]],
    ["Quel compte utiliser", []],
  ] as [string, string[]][])
    assert.equal(notAQuestion(q, o), undefined, q);
});

test("stale questions: pending over 3 days, oldest first; the morning check once a day from 08:00", () => {
  const list: Approval[] = [];
  const day = 86400;
  const old = newApproval({ question: "Q1 ?", project: "ryze", terminal: "t" }, list, 0);
  const older = newApproval({ question: "Q0 ?", project: "ryze", terminal: "t" }, [old], -day);
  const fresh = newApproval({ question: "Q2 ?", project: "ryze", terminal: "t" }, [old, older], 2 * day);
  const info = newApproval({ question: "i", project: "ryze", terminal: "t", info: true }, [old, older, fresh], -9 * day);
  list.push(old, older, fresh, info);
  assert.deepEqual(
    staleQuestions(list, 3 * day + 10).map((a) => a.id),
    [older.id, old.id],
  );
  assert.match(
    staleText([older], 3 * day + 10),
    new RegExp(`^\\[acr\\] .*${older.id} \\(4 j\\) : Q0 \\?.*acr withdraw <id>.*--replaces <id>`),
  );
  assert.equal(staleCheckDay(new Date(2026, 11, 18, 7, 59), undefined), undefined);
  assert.equal(staleCheckDay(new Date(2026, 11, 18, 8, 0), undefined), "2026-12-18");
  assert.equal(staleCheckDay(new Date(2026, 11, 18, 23, 0), "2026-12-18"), undefined);
  assert.equal(staleCheckDay(new Date(2026, 11, 19, 9, 0), "2026-12-18"), "2026-12-19");
});
