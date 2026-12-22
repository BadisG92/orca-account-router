import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Approval } from "../src/approvals.ts";
import { forceAllowed, freezeBlocks } from "../src/freeze.ts";

const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "src", "cli.ts");

const f = { until: 4_000_000_000, allow: ["revery-silk"] };
const q = (status: Approval["status"], answer?: string, by: Approval["by"] = "badis") =>
  ({ id: "q-1", at: 0, project: "p", terminal: "t", question: "?", options: [], critical: false, status, answer, by }) as Approval;

test("no freeze lets everything through", () => {
  assert.equal(freezeBlocks(undefined, "/p/ink-slayer", undefined, []).ok, true);
});
test("a freeze refuses other projects for Claude (default and explicit)", () => {
  assert.equal(freezeBlocks(f, "/p/ink-slayer", undefined, []).ok, false);
  assert.equal(freezeBlocks(f, "/p/ink-slayer", undefined, [], "claude").ok, false);
});
test("a freeze allows Gemini launches and runs (even with --account on non-allowed projects)", () => {
  assert.equal(freezeBlocks(f, "/p/ink-slayer", undefined, [], "gemini").ok, true);
  assert.equal(freezeBlocks(f, "/p/ink-slayer", undefined, [], "gemini", "gemini-dev").ok, true);
});
test("an allowed project still launches for Claude unless --account is forced without approval", () => {
  assert.equal(freezeBlocks(f, "/p/revery-silk/", undefined, []).ok, true);
  assert.equal(freezeBlocks(f, "/p/revery-silk/", undefined, [], "claude", "perso").ok, false);
  assert.equal(freezeBlocks(f, "/p/revery-silk/", "q-1", [q("answered", "oui")], "claude", "perso").ok, true);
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

test("CLI launch/run under active freeze: Claude is refused, Gemini passes the freeze check", () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-freeze-cli-"));
  try {
    writeFileSync(join(dir, "freeze.json"), JSON.stringify({ until: 4_000_000_000, allow: ["revery-silk"], reason: "save Claude quota" }));
    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [CLI, ...args], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ACR_HOME: dir },
      });

    // Omitting --task stops right after the freeze check (no Orca / agy / claude invoked).
    for (const sub of ["launch", "run"]) {
      const claudeDefault = runCli([sub, "--project", dir]);
      assert.equal(claudeDefault.status, 1);
      assert.match(claudeDefault.stderr, /agents frozen until/);

      const claudeExplicit = runCli([sub, "--provider", "claude", "--project", dir]);
      assert.equal(claudeExplicit.status, 1);
      assert.match(claudeExplicit.stderr, /agents frozen until/);

      const gemini = runCli([sub, "--provider", "gemini", "--project", dir]);
      assert.equal(gemini.status, 1);
      assert.doesNotMatch(gemini.stderr, /frozen/);
      assert.match(gemini.stderr, /--task is required/);

      const geminiAccount = runCli([sub, "--provider", "gemini", "--account", "gemini-dev", "--project", dir]);
      assert.equal(geminiAccount.status, 1);
      assert.doesNotMatch(geminiAccount.stderr, /frozen|--account is not allowed/);
      assert.match(geminiAccount.stderr, /--task is required/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--force: a plain shell passes, agents and Claude sessions need Badis's oui", () => {
  assert.equal(forceAllowed({}, undefined, []).ok, true);
  for (const env of [{ ACR_ROLE: "orchestrator" }, { ACR_ROLE: "worker" }, { CLAUDECODE: "1" }]) {
    assert.equal(forceAllowed(env, undefined, []).ok, false);
    assert.equal(forceAllowed(env, "q-1", [q("pending")]).ok, false);
    assert.equal(forceAllowed(env, "q-1", [q("answered", "oui", "jarvis")]).ok, false);
    assert.equal(forceAllowed(env, "q-1", [q("answered", "oui")]).ok, true);
  }
});

test("CLI: launch and run refuse --force inside a Claude session, before starting anything", () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-force-cli-"));
  try {
    const runCli = (sub: string, env: Record<string, string>) =>
      spawnSync(process.execPath, [CLI, sub, "--force", "--project", dir], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ACR_HOME: dir, ...env },
      });
    for (const sub of ["launch", "run"]) {
      assert.match(runCli(sub, { CLAUDECODE: "1" }).stderr, /--force is reserved to Badis/);
      // Omitting --task stops a plain shell right after the check.
      assert.match(runCli(sub, {}).stderr, /--task is required/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
