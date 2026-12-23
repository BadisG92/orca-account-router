import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerOf } from "../src/snapshot.ts";

const home = "/Users/x";
const orchestrators = [
  { project: home, name: "jarvis" },
  { project: `${home}/Projects/ryze`, name: "ryze" },
  { project: `${home}/Projects/distribution`, name: "distribution" },
];
const owner = (path: string) => ownerOf(`${home}/${path}`, orchestrators, home);

test("an agent belongs to the orchestrator of its project, its worktrees and its side copies", () => {
  assert.equal(owner("Projects/ryze"), "ryze");
  assert.equal(owner("Projects/ryze/ios"), "ryze");
  assert.equal(owner("orca/workspaces/distribution/coach-film"), "distribution");
  assert.equal(owner("Projects/ryze.worktrees/fix"), "ryze");
  assert.equal(owner("Projects/ryze-audit-21"), "ryze");
});

test("a folder without its own orchestrator is Jarvis's", () => {
  assert.equal(ownerOf(home, orchestrators, home), "jarvis");
  assert.equal(owner("dotfiles"), "jarvis");
  assert.equal(owner("orca/workspaces/nuagi/one"), "jarvis");
});

test("without any orchestrator around, the folder names the agent", () => {
  assert.equal(ownerOf("/tmp/thing", orchestrators, home), "thing");
});
