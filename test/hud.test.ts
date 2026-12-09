import assert from "node:assert/strict";
import { test } from "node:test";
import { missionText } from "../src/hud.ts";
import { splitArgs } from "../src/orchestrator.ts";

test("HUD mission text is one line", () => {
  assert.equal(missionText("a\nb"), "[HUD] Mission de Badis : a b");
});

test("extra args split like a shell, without expansion", () => {
  assert.deepEqual(splitArgs("--channels plugin:telegram@claude-plugins-official"), [
    "--channels",
    "plugin:telegram@claude-plugins-official",
  ]);
  assert.deepEqual(splitArgs(`--x "a b" '$(rm)' ''`), ["--x", "a b", "$(rm)", ""]);
  assert.deepEqual(splitArgs("  "), []);
  assert.throws(() => splitArgs('--x "a'), /unclosed/);
});

test("orchestrator command carries the extra args, quoted, on resume too", async () => {
  const { orchestratorCommand } = await import("../src/orchestrator.ts");
  const o = {
    project: "/p/friday",
    name: "friday",
    model: "sonnet",
    sessionId: "s1",
    startedAt: 0,
    extraArgs: "--channels plugin:telegram@claude-plugins-official",
  };
  const a = { id: "perso", label: "p", configDir: "/c", role: "orchestrator" as const, models: ["*"], projects: ["*"] };
  const cmd = orchestratorCommand(o, a, true);
  assert.match(cmd, /--resume s1 --remote-control 'Jarvis · friday' '--channels' 'plugin:telegram@claude-plugins-official'$/);
  assert.doesNotMatch(orchestratorCommand({ ...o, extraArgs: undefined }, a, true), /channels/);
});
