import assert from "node:assert/strict";
import { test } from "node:test";
import type { Approval } from "../src/approvals.ts";
import { freezeBlocks } from "../src/freeze.ts";

const f = { until: 4_000_000_000, allow: ["revery-silk"] };
const q = (status: Approval["status"], answer?: string, by: Approval["by"] = "badis") =>
  ({ id: "q-1", at: 0, project: "p", terminal: "t", question: "?", options: [], critical: false, status, answer, by }) as Approval;

test("no freeze lets everything through", () => {
  assert.equal(freezeBlocks(undefined, "/p/ink-slayer", undefined, []).ok, true);
});
test("a freeze refuses other projects", () => {
  const r = freezeBlocks(f, "/p/ink-slayer", undefined, []);
  assert.equal(r.ok, false);
});
test("an allowed project still launches", () => {
  assert.equal(freezeBlocks(f, "/p/revery-silk/", undefined, []).ok, true);
});
test("a question Badis answered oui unlocks", () => {
  assert.equal(freezeBlocks(f, "/p/ink", "q-1", [q("answered", "oui")]).ok, true);
});
test("a pending, refused or non-Badis answer does not unlock", () => {
  assert.equal(freezeBlocks(f, "/p/ink", "q-1", [q("pending")]).ok, false);
  assert.equal(freezeBlocks(f, "/p/ink", "q-1", [q("answered", "non")]).ok, false);
  assert.equal(freezeBlocks(f, "/p/ink", "q-1", [q("answered", "oui", "jarvis")]).ok, false);
  assert.equal(freezeBlocks(f, "/p/ink", "q-2", [q("answered", "oui")]).ok, false);
});
