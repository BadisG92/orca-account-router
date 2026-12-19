// Tests for Antigravity (`agy`) transcript reading, live activity, pending choices (ask_question
// and permission prompts), and dialog key sequences.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkedState } from "../src/agent-state.ts";
import { buildGeminiPrompt, resolveGeminiNotifyOutcome } from "../src/gemini.ts";
import {
  agyPermissionOnScreen,
  agyTurnRunningOnScreen,
  findGeminiTranscript,
  geminiActivityLine,
  geminiLastMessages,
  geminiLastTurnEnd,
  geminiPendingDialog,
  unwrapUserRequest,
  waitForGeminiTurnEnd,
} from "../src/gemini-transcript.ts";
import { dialogKeys } from "../src/hub.ts";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "acr-gemini-transcript-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeTranscript(
  brainDir: string,
  convId: string,
  entries: Record<string, unknown>[],
  fullEntries?: Record<string, unknown>[],
): string {
  const logs = join(brainDir, convId, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const file = join(logs, "transcript.jsonl");
  writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  if (fullEntries) {
    writeFileSync(join(logs, "transcript_full.jsonl"), `${fullEntries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  }
  return file;
}

test("unwrapUserRequest strips USER_REQUEST and trailing metadata/settings tags", () => {
  const raw =
    "<USER_REQUEST>\nHello world\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-19\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nchanged\n</USER_SETTINGS_CHANGE>";
  assert.equal(unwrapUserRequest(raw), "Hello world");
  assert.equal(unwrapUserRequest("<USER_REQUEST>\nTruncated prompt without closing tag"), "Truncated prompt without closing tag");
});

test("findGeminiTranscript + geminiLastMessages: extracts clean mission, hides thinking/tool outputs/system", () => {
  withTempDir((dir) => {
    const brain = join(dir, "brain");
    const agentId = "20261219-a1b2c3";
    const fullPrompt = buildGeminiPrompt("Vérifie le bouton Envoyer sur iOS.", {
      agentId,
      project: "/Users/badis/Projects/le-hub",
      claudeMd: "X".repeat(5000),
      userMd: "Y".repeat(1000),
    });
    const compactPrompt = `<USER_REQUEST>\n${fullPrompt.slice(0, 4000)}`;
    const fullWrapped = `<USER_REQUEST>\n${fullPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>`;

    const file = writeTranscript(
      brain,
      "conv-1111",
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-19T17:00:00Z",
          content: compactPrompt,
          truncated_fields: ["content"],
        },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-19T17:00:01Z",
          content: "System hook text never shown",
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-19T17:00:05Z",
          thinking: "Internal secret reasoning never shown",
          tool_calls: [{ name: "read_file", args: { Path: '"/Users/badis/Projects/le-hub/App/Composer.swift"' } }],
        },
        {
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-19T17:00:06Z",
          content: "RAW_FILE_CONTENTS_NEVER_LEAKED",
        },
        {
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-19T17:00:15Z",
          thinking: "Drafting reply",
          content: "Le bouton Envoyer est bien actif après la dictée.",
        },
        {
          step_index: 5,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-19T17:01:00Z",
          content:
            "<USER_REQUEST>\n[HUD] Mission de Badis : Ajoute un test unitaire.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>",
        },
        {
          step_index: 6,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-19T17:01:20Z",
          content: "Test ajouté et vérifié.",
        },
      ],
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-19T17:00:00Z",
          content: fullWrapped,
        },
      ],
    );

    const found = findGeminiTranscript({ id: agentId, ts: Math.floor(Date.parse("2026-12-19T17:00:00Z") / 1000) }, { brainDir: brain });
    assert.equal(found, file);

    const msgs = geminiLastMessages(file);
    assert.equal(msgs.length, 4);
    assert.equal(msgs[0].role, "user");
    assert.equal(msgs[0].text, "Vérifie le bouton Envoyer sur iOS.");
    assert.equal(msgs[1].role, "assistant");
    assert.equal(msgs[1].text, "Le bouton Envoyer est bien actif après la dictée.");
    assert.equal(msgs[2].role, "user");
    assert.equal(msgs[2].text, "[HUD] Mission de Badis : Ajoute un test unitaire.");
    assert.equal(msgs[3].role, "assistant");
    assert.equal(msgs[3].text, "Test ajouté et vérifié.");
    assert.equal(JSON.stringify(msgs).includes("RAW_FILE_CONTENTS"), false);
    assert.equal(JSON.stringify(msgs).includes("Internal secret"), false);
    assert.equal(JSON.stringify(msgs).includes("System hook text"), false);

    assert.equal(geminiActivityLine(file), "Test ajouté et vérifié.");
    assert.equal(geminiLastTurnEnd(file)?.end, "done");
    assert.equal(checkedState("working", file, Date.now() / 1000, "gemini"), "done");
  });
});

test("geminiActivityLine + geminiLastTurnEnd while tool calls are running vs error", () => {
  withTempDir((dir) => {
    const brain = join(dir, "brain");
    const runningFile = writeTranscript(brain, "conv-run", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T17:10:00Z",
        content: "<USER_REQUEST>\nLance les tests\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T17:10:02Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"just check"', toolSummary: '"Run test suite"' } }],
      },
      { step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-19T17:10:03Z", content: "running..." },
    ]);
    assert.equal(geminiActivityLine(runningFile), "Lance les tests");
    assert.equal(geminiLastTurnEnd(runningFile), null);
    assert.equal(checkedState("working", runningFile, Date.now() / 1000, "gemini"), "working");

    const errorFile = writeTranscript(brain, "conv-err", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T17:10:00Z",
        content: "<USER_REQUEST>\nGo\n</USER_REQUEST>",
      },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "ERROR", created_at: "2026-12-19T17:10:05Z", error: "RESOURCE_EXHAUSTED" },
    ]);
    assert.equal(geminiLastTurnEnd(errorFile)?.end, "blocked");
    assert.equal(checkedState("working", errorFile, Date.now() / 1000, "gemini"), "blocked");
  });
});

test("geminiPendingDialog + dialogKeys: ask_question and permission prompts match agy screen", () => {
  withTempDir((dir) => {
    const brain = join(dir, "brain");
    const qFile = writeTranscript(brain, "conv-q", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T18:16:00Z",
        content: "<USER_REQUEST>\nAsk me\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T18:16:44Z",
        tool_calls: [
          {
            name: "ask_question",
            args: {
              questions: JSON.stringify([{ is_multi_select: false, options: ["Rouge", "Bleu"], question: "Couleur ?" }]),
            },
          },
        ],
      },
    ]);

    const qPending = geminiPendingDialog(qFile, "working");
    assert.ok(qPending && qPending.kind === "question");
    assert.equal(qPending.question, "Couleur ?");
    assert.deepEqual(qPending.options, [
      { label: "Rouge", description: "" },
      { label: "Bleu", description: "" },
    ]);
    assert.equal(qPending.answerable, true);

    const agyQuestionScreen = [
      "Question 1/1: Couleur ?",
      "> 1. Rouge",
      "  2. Bleu",
      "  3. Write-in...",
      "  ↑/↓ Navigate · enter Select · esc Skip",
      "esc to cancel    auto · Gemini Neon · high · ⚑ 1 needs you",
    ];
    assert.deepEqual(dialogKeys(qPending, agyQuestionScreen, 2), ["2"]);
    assert.deepEqual(dialogKeys(qPending, agyQuestionScreen, 0), ["\x1b"]);

    const permFile = writeTranscript(brain, "conv-perm", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T18:19:00Z",
        content: "<USER_REQUEST>\nRun cmd\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T18:19:10Z",
        tool_calls: [
          {
            name: "run_command",
            args: { BypassSandbox: "false", CommandLine: '"echo PERM-TEST"', toolSummary: '"Echo permission test"' },
          },
        ],
      },
    ]);

    const agyPermScreen = [
      "Requesting permission for:",
      "   echo PERM-TEST",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'echo'",
      "  3. Yes, and always allow for commands that start with 'echo' (Persist to settings.json)",
      "  4. No, cancel",
      "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
      "esc to cancel    Gemini Neon · high · ⚑ 1 needs you",
    ];
    assert.equal(agyPermissionOnScreen(agyPermScreen), true);
    assert.equal(agyTurnRunningOnScreen(agyPermScreen), true);
    assert.equal(geminiPendingDialog(permFile, "working"), null); // without waiting state or permission screen, tool may just be running
    const pPending = geminiPendingDialog(permFile, "working", agyPermScreen);
    assert.ok(pPending && pPending.kind === "permission");
    assert.equal(pPending.detail, "echo PERM-TEST");
    assert.deepEqual(dialogKeys(pPending, agyPermScreen, 1), ["1"]);
    assert.deepEqual(dialogKeys(pPending, agyPermScreen, 0), ["\x1b"]);
  });
});

test("geminiLastTurnEnd closes silent DONE turns with empty or omitted content (New 2)", () => {
  withTempDir((dir) => {
    const brain = join(dir, "brain");

    // Silent turn close after writing report.md (empty content, thinking only, no tool calls).
    const silentEmpty = writeTranscript(brain, "conv-silent-empty", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T19:00:00Z",
        content: "<USER_REQUEST>\nWrite report.md and stop.\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T19:00:05Z",
        tool_calls: [{ name: "write_file", args: { Path: '"/tmp/report.md"' } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-19T19:00:06Z",
        content: "Wrote /tmp/report.md",
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T19:00:10Z",
        thinking: "Report is written, done.",
        content: "",
        tool_calls: [],
      },
    ]);
    const endEmpty = geminiLastTurnEnd(silentEmpty);
    assert.deepEqual(endEmpty, {
      end: "done",
      uuid: "step:3",
      at: Math.floor(Date.parse("2026-12-19T19:00:10Z") / 1000),
      turn: "step:3",
    });
    assert.equal(checkedState("working", silentEmpty, Date.now() / 1000, "gemini"), "done");
    assert.deepEqual(
      resolveGeminiNotifyOutcome({
        state: "done",
        sessionId: "20261219-silent1",
        fullAccounts: {},
        turnEnd: endEmpty,
      }),
      { action: "notify", told: "done", turn: "step:3" },
    );

    // Omitted `content` and omitted `tool_calls` with status DONE also closes the turn.
    const silentOmitted = writeTranscript(brain, "conv-silent-omitted", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T19:05:00Z",
        content: "<USER_REQUEST>\nDone silently\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T19:05:02Z",
      },
    ]);
    assert.equal(geminiLastTurnEnd(silentOmitted)?.end, "done");

    // Still-running planner step or DONE step with pending tool_calls must NOT close the turn.
    const stillRunning = writeTranscript(brain, "conv-still-running", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T19:06:00Z",
        content: "<USER_REQUEST>\nWorking\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "RUNNING",
        created_at: "2026-12-19T19:06:01Z",
        thinking: "Thinking...",
      },
    ]);
    assert.equal(geminiLastTurnEnd(stillRunning), null);
    assert.equal(checkedState("working", stillRunning, Date.now() / 1000, "gemini"), "working");
  });
});

test("findGeminiTranscript handles line 0 > 64 KiB and waitForGeminiTurnEnd retries late transcript flush (New 5)", () => {
  withTempDir((dir) => {
    const brain = join(dir, "brain");
    const promptsDir = join(dir, "prompts");
    mkdirSync(promptsDir, { recursive: true });

    // 1. Line 0 exceeding 64 KiB (escaped CLAUDE.md + USER.md + long brief) is still parsed by findGeminiTranscript.
    const agentId = "20261219-bighead";
    const bigPrompt = buildGeminiPrompt(`Brief:\n${'line "quoted"\n'.repeat(3000)}`, {
      agentId,
      project: "/Users/badis/Projects/orca-account-router",
      claudeMd: "Rule\n".repeat(4000),
      userMd: "Pref\n".repeat(4000),
    });
    const bigEntry = {
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-19T20:00:00Z",
      content: `<USER_REQUEST>\n${bigPrompt}\n</USER_REQUEST>`,
    };
    assert.ok(Buffer.byteLength(JSON.stringify(bigEntry), "utf8") > 64 * 1024, "test fixture line 0 must exceed 64 KiB");
    const bigFile = writeTranscript(brain, "conv-big-id", [bigEntry]);
    const ts = Math.floor(Date.parse("2026-12-19T20:00:00Z") / 1000);
    assert.equal(findGeminiTranscript({ id: agentId, ts }, { brainDir: brain, promptsDir }), bigFile);

    // Prompt-fallback matching also works when line 0 exceeds 64 KiB without Agent ID.
    const legacyId = "20261219-biglegacy";
    const legacyPrompt = `Long legacy brief:\n${'alpha "beta"\n'.repeat(5500)}`;
    writeFileSync(join(promptsDir, `${legacyId}.md`), `${legacyPrompt}\n`);
    const legacyEntry = {
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-19T20:01:00Z",
      content: `<USER_REQUEST>\n${legacyPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
    };
    assert.ok(Buffer.byteLength(JSON.stringify(legacyEntry), "utf8") > 64 * 1024);
    const legacyFile = writeTranscript(brain, "conv-big-legacy", [legacyEntry]);
    assert.equal(findGeminiTranscript({ id: legacyId, ts: ts + 60 }, { brainDir: brain, promptsDir }), legacyFile);

    // 2. waitForGeminiTurnEnd: immediate return (0 sleeps) when turn is already closed.
    const doneFile = writeTranscript(brain, "conv-wait-done", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T20:05:00Z",
        content: "<USER_REQUEST>\nHi\n</USER_REQUEST>",
      },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-19T20:05:02Z", content: "Done." },
    ]);
    const sleeps0: number[] = [];
    const immediate = waitForGeminiTurnEnd(doneFile, { sleep: (ms) => sleeps0.push(ms) });
    assert.equal(immediate.end?.end, "done");
    assert.equal(immediate.retried, false);
    assert.deepEqual(sleeps0, []);

    // 3. waitForGeminiTurnEnd: catches a closing PLANNER_RESPONSE flushed slightly after Orca emitted "done".
    const delayedFile = writeTranscript(brain, "conv-wait-delayed", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T20:06:00Z",
        content: "<USER_REQUEST>\nWork\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T20:06:02Z",
        tool_calls: [{ name: "write_file", args: { Path: '"/tmp/out.md"' } }],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-19T20:06:03Z", content: "Wrote /tmp/out.md" },
    ]);
    const sleepsDelayed: number[] = [];
    const delayed = waitForGeminiTurnEnd(delayedFile, {
      attempts: 7,
      delayMs: 500,
      sleep: (ms) => {
        sleepsDelayed.push(ms);
        if (sleepsDelayed.length === 2) {
          appendFileSync(
            delayedFile,
            `${JSON.stringify({
              step_index: 3,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2026-12-19T20:06:04Z",
              content: "All set.",
            })}\n`,
          );
        }
      },
    });
    assert.equal(delayed.end?.end, "done");
    assert.equal(delayed.end?.turn, "step:3");
    assert.equal(delayed.retried, true);
    assert.deepEqual(sleepsDelayed, [500, 500]);

    // 4. waitForGeminiTurnEnd: stops after `attempts` with `end: null` and sleeps `attempts - 1` times when still open.
    const openFile = writeTranscript(brain, "conv-wait-open", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T20:07:00Z",
        content: "<USER_REQUEST>\nStill going\n</USER_REQUEST>",
      },
    ]);
    const sleepsOpen: number[] = [];
    const stillOpen = waitForGeminiTurnEnd(openFile, { attempts: 4, delayMs: 250, sleep: (ms) => sleepsOpen.push(ms) });
    assert.equal(stillOpen.end, null);
    assert.equal(stillOpen.retried, true);
    assert.deepEqual(sleepsOpen, [250, 250, 250]);
  });
});
