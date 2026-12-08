import assert from "node:assert/strict";
import { test } from "node:test";
import { applyItems, missionText, parseInbox } from "../src/hud.ts";
import { splitArgs } from "../src/orchestrator.ts";
import { PENDING_INTERVAL, shouldPush } from "../src/publish.ts";

test("inbox: valid answers and missions pass, anything else is rejected", () => {
  const file = JSON.stringify([
    { id: "a1", version: 1, data: { kind: "answer", approval: "q-abc123", answer: "oui" } },
    { id: "inbox/m1", data: { kind: "mission", orchestrator: "ryze", text: "Lance les tests\net rends compte" } },
    { id: "bad id!", data: { kind: "answer", approval: "q", answer: "x" } },
    { id: "m2", data: { kind: "mission", orchestrator: "../etc", text: "x" } },
    { id: "x1", data: { kind: "shell", cmd: "rm -rf" } },
    { id: "a2", data: { kind: "answer", approval: "q-1", answer: 5 } },
  ]);
  const { items, rejected } = parseInbox(file);
  assert.deepEqual(items, [
    { id: "a1", kind: "answer", approval: "q-abc123", answer: "oui" },
    { id: "m1", kind: "mission", target: "ryze", text: "Lance les tests et rends compte" },
  ]);
  assert.deepEqual(
    rejected.map((r) => r.why),
    ["identifiant invalide", "mission incomplète", "type inconnu", "réponse incomplète"],
  );
  assert.equal(parseInbox("not json").rejected[0].why, "fichier illisible");
  assert.equal(parseInbox("[]").items.length, 0);
});

test("inbox: applied once, refusals logged", () => {
  const seen = new Set(["old"]);
  const calls: string[] = [];
  const effects = {
    answer: (id: string, t: string) => {
      calls.push(`answer ${id} ${t}`);
      return "ok";
    },
    mission: (target: string) => {
      throw new Error(`${target} n'est pas lancé`);
    },
  };
  const items = [
    { id: "old", kind: "answer" as const, approval: "q-1", answer: "x" },
    { id: "n1", kind: "answer" as const, approval: "q-2", answer: "oui" },
    { id: "n2", kind: "mission" as const, target: "ryze", text: "go" },
  ];
  const r = applyItems(items, seen, effects, 5);
  assert.deepEqual(calls, ["answer q-2 oui"]);
  assert.deepEqual(
    r.map((x) => [x.id, x.ok, x.note]),
    [
      ["n1", true, "ok"],
      ["n2", false, "ryze n'est pas lancé"],
    ],
  );
  assert.equal(applyItems(items, seen, effects, 6).length, 0, "second pass applies nothing");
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

test("pending approvals: pushed at once when new, then every tick", () => {
  const last = { lastHash: "h", lastPush: 1000 };
  assert.ok(shouldPush("new", last, 1001, false, 1), "new question: at once");
  assert.equal(shouldPush("h", last, 1000 + PENDING_INTERVAL - 1, false, 1), false);
  assert.ok(shouldPush("h", last, 1000 + PENDING_INTERVAL, false, 1));
  assert.equal(shouldPush("new", last, 1001, false, 0), false, "no question: usual minimum interval");
});

test("publisher permissions: database tools and one inbox file only", async () => {
  const { publisherDecision, hookAnswer } = await import("../src/publish.ts");
  const dir = "/home/u/.acr/hud-inbox";
  assert.ok(publisherDecision("mcp__claude-artifacts__db_write", {}, dir).allow);
  assert.ok(publisherDecision("Write", { file_path: `${dir}/1796765558.json` }, dir).allow);
  for (const p of [`${dir}/../evil.json`, `${dir}/x.json`, `${dir}/sub/1.json`, "relative/1.json", "/etc/1.json", `${dir}/1.json.sh`]) {
    assert.equal(publisherDecision("Write", { file_path: p }, dir).allow, false, p);
  }
  for (const t of ["Bash", "Edit", "mcp__claude-artifacts__publish_version", "mcp__claude-artifacts__delete_artifact"]) {
    assert.equal(publisherDecision(t, {}, dir).allow, false, t);
  }
  assert.deepEqual(JSON.parse(hookAnswer({ allow: true, why: "" })).hookSpecificOutput.decision, { behavior: "allow" });
  assert.equal(JSON.parse(hookAnswer({ allow: false, why: "no" })).hookSpecificOutput.decision.behavior, "deny");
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
