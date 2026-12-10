import assert from "node:assert/strict";
import { test } from "node:test";
import { envPrefix, fallbackModel, followRoles, modelSwitchNote, modelSwitchText, parseEnv } from "../src/orchestrator.ts";
import type { Session } from "../src/types.ts";

test("envPrefix: plain values are quoted, keychain values are looked up at start", () => {
  assert.equal(envPrefix({}), "");
  assert.equal(envPrefix({ A: "x y" }), " A='x y'");
  assert.equal(
    envPrefix({ TELEGRAM_BOT_TOKEN: "keychain:friday-telegram" }),
    ` TELEGRAM_BOT_TOKEN="$(security find-generic-password -s 'friday-telegram' -w)"`,
  );
  assert.throws(() => envPrefix({ "A;rm": "x" }));
  assert.throws(() => envPrefix({ A: "keychain:" }));
});

test("envPrefix: a hostile service name stays one quoted word", () => {
  assert.equal(envPrefix({ T: "keychain:a'$(rm)" }), ` T="$(security find-generic-password -s 'a'\\''$(rm)' -w)"`);
});

test("parseEnv: merges, empty value removes, rejects malformed", () => {
  assert.deepEqual(parseEnv(["A=1", "B=keychain:s"]), { A: "1", B: "keychain:s" });
  assert.deepEqual(parseEnv(["A="], { A: "1", B: "2" }), { B: "2" });
  assert.deepEqual(parseEnv(["A=x=y"]), { A: "x=y" });
  assert.throws(() => parseEnv(["noequals"]));
  assert.throws(() => parseEnv(["=v"]));
});

test("followRoles: moves roles that named the old terminal", () => {
  assert.deepEqual(followRoles({ jarvis: "t1", friday: "t2" }, "t2", "t3"), { jarvis: "t1", friday: "t3" });
  assert.equal(followRoles({ jarvis: "t1" }, "t9", "t3"), undefined);
  assert.equal(followRoles({ jarvis: "t1" }, undefined, "t3"), undefined);
  assert.equal(followRoles({ jarvis: "t1" }, "t1", ""), undefined);
});

test("orchestrator command puts the env before claude, secret looked up, never inlined", async () => {
  const { orchestratorCommand } = await import("../src/orchestrator.ts");
  const o = {
    project: "/p/friday",
    name: "friday",
    model: "sonnet",
    sessionId: "s1",
    startedAt: 0,
    env: { TELEGRAM_STATE_DIR: "/h/.config/friday/telegram", TELEGRAM_BOT_TOKEN: "keychain:friday-telegram" },
  };
  const a = { id: "perso", label: "p", configDir: "/c", role: "orchestrator" as const, models: ["*"], projects: ["*"] };
  const cmd = orchestratorCommand(o, a, true);
  assert.match(
    cmd,
    /CLAUDE_CONFIG_DIR='\/c' CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 TELEGRAM_STATE_DIR='\/h\/.config\/friday\/telegram' TELEGRAM_BOT_TOKEN="\$\(security find-generic-password -s 'friday-telegram' -w\)" claude /,
  );
});

test("model limit: switch to Opus (Sonnet when Opus is the limited model), in French", () => {
  assert.equal(fallbackModel("Fable"), "opus");
  assert.equal(fallbackModel("Opus"), "sonnet");
  assert.equal(modelSwitchText("Fable", "opus"), "Limite Fable atteinte : tu es passé en Opus, reprends où tu en étais.");
  const s = { id: "x", task: "Fauve au dragon", account: "support" } as Session;
  assert.match(
    modelSwitchNote(s, "Fable", "opus"),
    /« Fauve au dragon » \(compte support\) a atteint sa limite Fable : acr l'a passé en Opus \(même compte, même session\)/,
  );
});
