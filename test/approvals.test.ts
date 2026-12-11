import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type Approval,
  answerApproval,
  answerText,
  loadApprovals,
  MAX_DETAIL,
  newApproval,
  parseOptions,
  pendingApprovals,
  projectOf,
  questionText,
  roleFor,
  updateApprovals,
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
