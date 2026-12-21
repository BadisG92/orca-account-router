// Orca's « waiting » for an agent, end to end through `acr notify` with a fake `orca` on PATH:
// dropped when the screen shows the agent busy or on a start screen acr is answering (the false
// « attend une réponse » of 2026-12-21, seconds after three launches), told when a dialog really
// waits (the code-review sub-agent's Bash prompt the same day), and checked once more later.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dialogShown, startScreensPending, startupAlert } from "../src/launch.ts";

const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "src", "cli.ts");
const AGENT = "term_agent";
const PARENT = "term_parent";

// Real screens (see startup-screens.test.ts).
const BUSY = `──────────────────────────────────────────
❯
──────────────────────────────────────────
  Opus 5.5 · ink-slayer (main) · ctx 48% · $18.11
  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt`;
const BASH_PERMISSION = `⏺ Task(Review the diff)
  ⎿  Bash(git diff main...HEAD --stat)
──────────────────────────────────────────
 Bash command

   git diff main...HEAD --stat

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for git diff commands in /Users/badis/dotfiles
   3. No, and tell Claude what to do differently (esc)
 Esc to cancel · Tab to amend`;
const FOLDER_TRUST = ` Trust this folder?
 /Users/badis/Brain
 Files here can run code without asking.
 ❯ No, exit
   Yes, I trust this folder
 enter to confirm · esc to cancel`;

// A fake `orca`: terminal list / read / send, screens from files, sends appended to sent.log.
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FAKE_ORCA;
const a = process.argv.slice(2);
const arg = (k) => a[a.indexOf(k) + 1];
const out = (result) => process.stdout.write(JSON.stringify({ ok: true, result }));
if (a[0] === "terminal" && a[1] === "list") out({ terminals: [{ handle: "${AGENT}" }, { handle: "${PARENT}" }] });
else if (a[0] === "terminal" && a[1] === "read") {
  const f = path.join(dir, "screen-" + arg("--terminal") + ".txt");
  out({ terminal: { tail: fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\\n") : [] } });
} else if (a[0] === "terminal" && a[1] === "send") {
  fs.appendFileSync(path.join(dir, "sent.log"), arg("--terminal") + " " + arg("--text") + "\\n");
  out({});
} else out({});
`;

function setup(launchedSecondsAgo: number) {
  const dir = mkdtempSync(join(tmpdir(), "acr-waiting-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "orca"), FAKE_ORCA);
  chmodSync(join(bin, "orca"), 0o755);
  const data = join(dir, "acr");
  mkdirSync(data);
  const session = {
    id: "20261221-test01",
    ts: Math.floor(Date.now() / 1000) - launchedSecondsAgo,
    provider: "claude",
    account: "ink",
    project: dir,
    task: "Tâche de test",
    model: "opus",
    size: "m",
    mode: "terminal",
    parent: PARENT,
    terminal: AGENT,
  };
  writeFileSync(join(data, "sessions.jsonl"), `${JSON.stringify(session)}\n`);
  writeFileSync(join(dir, `screen-${PARENT}.txt`), BUSY); // the orchestrator is busy: told at once
  const screen = (text: string) => writeFileSync(join(dir, `screen-${AGENT}.txt`), text);
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: process.env.HOME ?? "",
    ACR_HOME: data,
    FAKE_ORCA: dir,
    ACR_RECHECK_MS: "1500",
  };
  const notify = () =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "notify", "--state", "waiting", "--terminal", AGENT], {
      env,
      encoding: "utf8",
    });
  const sent = () => (existsSync(join(dir, "sent.log")) ? readFileSync(join(dir, "sent.log"), "utf8") : "");
  const log = () =>
    readFileSync(join(data, "notify.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  const state = () => JSON.parse(readFileSync(join(data, "agent-states.json"), "utf8"))[session.id]?.state;
  return { dir, data, session, screen, notify, sent, log, state, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a « waiting » seconds after the launch, on a busy screen, is not told; checked once more, still nothing", async () => {
  const t = setup(5);
  try {
    t.screen(BUSY);
    assert.equal(t.notify().status, 0);
    assert.match(t.log()[0].outcome, /^skipped: screen shows no question/);
    assert.equal(t.state(), "working");
    assert.equal(t.sent(), "");
    await sleep(3500); // the detached recheck (ACR_RECHECK_MS 1.5 s)
    assert.equal(t.log().at(-1).source, "recheck");
    assert.equal(t.log().at(-1).outcome, "no dialog on screen");
    assert.equal(t.sent(), "");
  } finally {
    t.done();
  }
});

test("a « waiting » with a permission prompt on screen is told", () => {
  const t = setup(600);
  try {
    t.screen(BASH_PERMISSION);
    t.notify();
    assert.equal(t.log()[0].outcome, "told waiting");
    assert.equal(t.state(), "waiting");
    assert.match(t.sent(), new RegExp(`^${PARENT} \\[acr\\] L'agent « Tâche de test » \\(compte ink\\) attend une réponse\\.`));
  } finally {
    t.done();
  }
});

test("a dropped « waiting » is checked once more: a dialog drawn meanwhile is told", async () => {
  const t = setup(600);
  try {
    t.screen(BUSY);
    t.notify();
    assert.equal(t.sent(), "");
    t.screen(BASH_PERMISSION);
    await sleep(3500);
    const last = t.log().at(-1);
    assert.equal(last.source, "recheck");
    assert.equal(last.outcome, "told waiting");
    assert.match(t.sent(), /attend une réponse/);
    assert.equal(t.state(), "waiting");
  } finally {
    t.done();
  }
});

test("a trust screen is a false alarm only while acr launch answers it; refused by acr, it is told", () => {
  const t = setup(5);
  try {
    t.screen(FOLDER_TRUST);
    t.notify();
    assert.match(t.log()[0].outcome, /^skipped/, "launch still answering");
    // acr launch recorded that it left the screen for Badis (needs-owner): Orca's word is true.
    mkdirSync(join(t.data, "startup"));
    writeFileSync(join(t.data, "startup", `${t.session.id}.txt`), "needs-owner");
    t.notify();
    assert.equal(t.log().at(-1).outcome, "told waiting");
    assert.match(t.sent(), /attend une réponse/);
  } finally {
    t.done();
  }
});

test("start screens are pending only until acr launch records their outcome, 60 s at most", () => {
  assert.equal(startScreensPending(undefined, 5), true);
  assert.equal(startScreensPending(undefined, 61), false);
  assert.equal(startScreensPending("trusted", 5), false);
  assert.equal(startScreensPending("needs-owner", 5), false);
  assert.match(startupAlert("needs-owner") ?? "", /hors trustedRoots/);
  assert.match(startupAlert("blocked") ?? "", /ne valide pas tout seul/);
  assert.equal(startupAlert("trusted"), undefined);
  assert.equal(startupAlert("ready"), undefined);
  assert.equal(startupAlert("timeout"), undefined);
});

test("dialogShown needs a known dialog with its choices below any running turn or start screen", () => {
  assert.equal(dialogShown(BASH_PERMISSION), true);
  assert.equal(dialogShown(`${BUSY}\n${BASH_PERMISSION}`), true);
  assert.equal(dialogShown(BUSY), false);
  assert.equal(dialogShown(FOLDER_TRUST), false);
  assert.equal(dialogShown(`⏺ Do you want to keep the old API? I'll assume yes.\n${BUSY}`), false);
  assert.equal(dialogShown("⏺ Do you want to keep the old API?\n> "), false, "prose without choices");
  assert.equal(dialogShown(""), false);
  const idlePrompt = '⏺ Would you like to proceed with option B?\n──────────\n❯ Try "refactor the parser"\n──────────';
  assert.equal(dialogShown(idlePrompt), false, "a question in the reply above the input box");
  const mcp = " Tool use\n Do you want to proceed?\n ❯ No\n   Yes\n Esc to cancel";
  assert.equal(dialogShown(mcp), true);
});

test("replaceAgentState writes only over the state it expects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-states-"));
  try {
    const r = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--input-type=module",
        "-e",
        `import { replaceAgentState, writeAgentState, readAgentStates } from ${JSON.stringify(join(ROOT, "src", "snapshot.ts"))};
const wa = writeAgentState("a", "waiting", 100);
const first = replaceAgentState("a", wa, "working", 101);
const wb = writeAgentState("b", "waiting", 100);
writeAgentState("b", "waiting", 100); // the worker's hook, during the screen check, in the same second
const second = replaceAgentState("b", wb, "working", 100);
console.log(JSON.stringify({ first, second, states: readAgentStates() }));`,
      ],
      { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ACR_HOME: dir }, encoding: "utf8" },
    );
    const out = JSON.parse(r.stdout);
    assert.equal(out.first, true);
    assert.equal(out.states.a.state, "working");
    assert.equal(out.second, false);
    assert.equal(out.states.b.state, "waiting");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
