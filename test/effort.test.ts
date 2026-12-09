import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHILD_LANGUAGE, EFFORTS, effortFlag, headlessArgs, parseEffort, shq, terminalCommand } from "../src/launch.ts";
import { orchestratorCommand } from "../src/orchestrator.ts";
import type { Effort } from "../src/types.ts";

const account = { id: "w1", label: "w", configDir: "/c", role: "worker" as const, models: ["*"], projects: ["*"] };

test("parseEffort: accepts Claude Code's five levels, rejects anything else with the list", () => {
  assert.deepEqual([...EFFORTS], ["low", "medium", "high", "xhigh", "max"]);
  for (const e of EFFORTS) assert.equal(parseEffort(e), e);
  for (const bad of ["", "HIGH", "ultra", "high; echo x", " high"]) {
    assert.throws(() => parseEffort(bad), /--effort must be one of low, medium, high, xhigh, max/);
  }
});

test("effortFlag: nothing when omitted, refuses a value that is not a level", () => {
  assert.equal(effortFlag(undefined), "");
  assert.equal(effortFlag("xhigh"), " --effort 'xhigh'");
  // e.g. a hand-edited orchestrators.json: never reaches the shell command
  assert.throws(() => effortFlag("$(echo x)" as Effort));
});

test("terminal command: --effort only when given", () => {
  assert.equal(
    terminalCommand(account, "sonnet", "/p.md"),
    `JARVIS_CHILD=1 ACR_ROLE=worker CLAUDE_CONFIG_DIR='/c' claude --model 'sonnet' --append-system-prompt ${shq(CHILD_LANGUAGE)} "$(cat '/p.md')"`,
  );
  assert.equal(
    terminalCommand(account, "sonnet", "/p.md", "high"),
    `JARVIS_CHILD=1 ACR_ROLE=worker CLAUDE_CONFIG_DIR='/c' claude --model 'sonnet' --effort 'high' --append-system-prompt ${shq(CHILD_LANGUAGE)} "$(cat '/p.md')"`,
  );
});

test("headless args: --effort only when given", () => {
  assert.deepEqual(headlessArgs({ model: "haiku" }), ["-p", "--model", "haiku", "--output-format", "text"]);
  assert.deepEqual(headlessArgs({ model: "haiku", effort: "low", budgetUsd: 0.5 }), [
    "-p",
    "--model",
    "haiku",
    "--output-format",
    "text",
    "--effort",
    "low",
    "--max-budget-usd",
    "0.5",
  ]);
  assert.throws(() => headlessArgs({ model: "haiku", effort: "nope" as Effort }));
});

test("orchestrator command: stored effort is passed on first start and on resume, absent otherwise", () => {
  const o = { project: "/p/x", name: "x", model: "opus", sessionId: "s1", startedAt: 0 };
  const orch = { ...account, role: "orchestrator" as const };
  assert.match(orchestratorCommand({ ...o, effort: "max" }, orch, true), / claude --model 'opus' --effort 'max' --resume s1 /);
  assert.doesNotMatch(orchestratorCommand(o, orch, true), /--effort/);
  // extra args still come last
  assert.match(orchestratorCommand({ ...o, effort: "low", extraArgs: "--foo" }, orch, true), /--effort 'low' --resume s1 .* '--foo'$/);
});

// The CLI itself, with HOME set to an empty temp folder: an invalid value stops before anything starts.
test("cli: an invalid --effort is refused with a clear message", () => {
  const home = mkdtempSync(join(tmpdir(), "acr-effort-"));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, ACR_HOME: join(home, ".acr") },
    });
  for (const cmd of [
    ["pick", "--project", home],
    ["launch", "--project", home, "--task", "t", "--prompt", "p"],
    ["run", "--project", home, "--task", "t", "--prompt", "p"],
    ["orchestrator", "start", home],
  ]) {
    const r = run(...cmd, "--effort", "turbo");
    assert.equal(r.status, 1, cmd.join(" "));
    assert.match(r.stderr, /acr: --effort must be one of low, medium, high, xhigh, max \(got "turbo"\)/);
  }
});
