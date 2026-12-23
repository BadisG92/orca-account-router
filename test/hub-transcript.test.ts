// Transcripts (temporary files) and the APNs JWT (a throwaway key): no keychain, no network.
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkedState } from "../src/agent-state.ts";
import { apnsJwt, lineToPem, pemToLine } from "../src/apns.ts";
import { backgroundOnScreen, dialogKeys, dialogOnScreen, lastTypedShows, turnRunningOnScreen } from "../src/hub.ts";
import {
  activityLine,
  backgroundRunning,
  findByPrompt,
  findBySessionId,
  lastApiError,
  lastMessages,
  lastTurnEnd,
  modelLimit,
  pendingDialog,
  projectDirName,
  toolPhrase,
  turnEnd,
} from "../src/transcript.ts";

const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const user = (content: unknown, ts = "2026-12-08T10:00:00.000Z", extra = {}) => ({
  type: "user",
  timestamp: ts,
  message: { role: "user", content },
  ...extra,
});
const asst = (content: unknown[], ts = "2026-12-08T10:00:01.000Z") => ({
  type: "assistant",
  timestamp: ts,
  message: { role: "assistant", content },
});

function transcript(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "acr-hub-"));
  mkdirSync(join(dir, "-Users-x-proj"));
  const file = join(dir, "-Users-x-proj", "0d34b5ba-f5f1-4503-a4f6-688aa7f4b2a1.jsonl");
  writeFileSync(
    file,
    [
      line({ type: "mode", mode: "normal" }),
      line(user("Mission : fais le serveur")),
      line(asst([{ type: "thinking", thinking: "secret thoughts" }])),
      line(asst([{ type: "tool_use", name: "Bash", input: { command: "cat ~/.env" } }])),
      line(user([{ type: "tool_result", content: "API_KEY=abc" }])),
      line(user("<system-reminder>noise</system-reminder>")),
      line(user("meta", undefined, { isMeta: true })),
      line(
        asst([
          { type: "text", text: "Je lance les tests.\nDétail" },
          { type: "tool_use", name: "Read", input: { file_path: "/etc/x" } },
        ]),
      ),
      line(asst([{ type: "tool_use", name: "Edit", input: { file_path: "/Users/x/proj/src/hub.ts" } }])),
    ].join(""),
  );
  return { dir, file };
}

test("transcript: text messages only, no tool payloads", () => {
  const { file } = transcript();
  const msgs = lastMessages(file);
  assert.deepEqual(msgs, [
    { role: "user", text: "Mission : fais le serveur", at: 1796724000 },
    { role: "assistant", text: "Je lance les tests.\nDétail", at: 1796724001 },
  ]);
  const all = JSON.stringify(msgs);
  for (const leak of ["API_KEY", ".env", "/etc/x", "secret thoughts", "noise"]) assert.equal(all.includes(leak), false, leak);
  assert.equal(activityLine(file), "Modifie hub.ts");
  writeFileSync(file, line(asst([{ type: "text", text: `  \n${"a".repeat(300)}\nsuite` }])), { flag: "a" });
  assert.equal(activityLine(file)?.length, 160);
  assert.equal(lastMessages(file, 1).length, 1);
});

test("transcript: a message typed while the session was busy is part of the conversation", () => {
  const { file } = transcript();
  const queued = (prompt: unknown) =>
    `${JSON.stringify({ type: "attachment", isSidechain: false, timestamp: "2026-12-09T15:39:35.087Z", attachment: { type: "queued_command", prompt } })}\n`;
  writeFileSync(file, queued("[HUD] Mission de Badis : remplis l'accueil") + queued("<system-reminder>x</system-reminder>"), { flag: "a" });
  const msgs = lastMessages(file);
  assert.deepEqual(msgs.at(-1), { role: "user", text: "[HUD] Mission de Badis : remplis l'accueil", at: 1796830775 });
  assert.equal(activityLine(file), "Modifie hub.ts", "the turn is still the agent's");
});

test("transcript: tool calls said in words, never the command", () => {
  assert.equal(
    toolPhrase({ name: "Bash", input: { command: "cat ~/.env", description: "Vérifie la config" } }),
    "Commande : Vérifie la config",
  );
  assert.equal(toolPhrase({ name: "Bash", input: { command: "ls", description: "Wait for the agent to go idle" } }), "Lance une commande");
  assert.equal(
    toolPhrase({
      name: "Bash",
      input: { command: "orca terminal wait --terminal t --for tui-idle; orca terminal read --terminal t", description: "Wait" },
    }),
    "Attend que son agent ait fini",
  );
  assert.equal(toolPhrase({ name: "Bash", input: { command: "acr launch --project p", description: "Launch" } }), "Lance un agent");
  assert.equal(toolPhrase({ name: "SendMessage", input: { to: "media-forge-dc", message: "x" } }), "Écrit à media-forge");
  assert.equal(toolPhrase({ name: "Bash", input: { command: "cat ~/.env" } }), "Lance une commande");
  assert.equal(toolPhrase({ name: "Read", input: { file_path: "/etc/x" } }), "Lit x");
  assert.equal(toolPhrase({ name: "Agent", input: { description: "Review the diff" } }), "Confie à un sous-agent : Review the diff");
  assert.equal(toolPhrase({ name: "WebSearch", input: { query: "swiftui sheet" } }), "Cherche sur le web : swiftui sheet");
  assert.equal(toolPhrase({ name: "mcp__claude_ai_Google_Drive__search_files", input: {} }), "Utilise Google Drive : search files");
  assert.equal(toolPhrase({ name: "Frobnicate", input: {} }), "Utilise Frobnicate");
});

test("transcript: a vague tool call gives way to the agent's last words in the turn", () => {
  const { file } = transcript();
  writeFileSync(file, line(asst([{ type: "tool_use", name: "Bash", input: { command: "ls" } }])), { flag: "a" });
  assert.equal(activityLine(file), "Je lance les tests.");
  writeFileSync(file, line(user("Mission : autre chose")) + line(asst([{ type: "tool_use", name: "Bash", input: {} }])), { flag: "a" });
  assert.equal(activityLine(file), "Lance une commande");
});

test("pending: an open AskUserQuestion, or an open call while Orca says waiting", () => {
  const { file } = transcript();
  // ends on an Edit call with no result: running, unless Orca says it waits (permission prompt)
  assert.equal(pendingDialog(file, "working"), null);
  writeFileSync(
    file,
    line(
      asst([
        { type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "trash hello.txt", description: "Move hello file to Trash" } },
      ]),
    ),
    { flag: "a" },
  );
  assert.deepEqual(pendingDialog(file, "waiting"), {
    kind: "permission",
    id: "toolu_b",
    at: 1796724001,
    what: "Lance une commande",
    detail: "trash hello.txt",
  });
  writeFileSync(file, line(user([{ type: "tool_result", tool_use_id: "toolu_b", content: "" }])), { flag: "a" });
  assert.equal(pendingDialog(file, "waiting"), null);
  const ask = {
    questions: [
      {
        header: "Couleur",
        question: "Quelle couleur préfères-tu ?",
        multiSelect: false,
        options: [
          { label: "Rouge", description: "Choisir le rouge" },
          { label: "Bleu", description: "Choisir le bleu" },
        ],
      },
    ],
  };
  writeFileSync(file, line(asst([{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: ask }])), { flag: "a" });
  const q = pendingDialog(file, "working");
  assert.equal(q?.kind, "question");
  assert.equal(q?.kind === "question" && q.answerable, true);
  // what Claude Code 2.1 draws for these two dialogs
  const screen = [
    "  Ask · Couleur",
    "  Quelle couleur préfères-tu ?",
    "  ❯ 1. Rouge",
    "       Choisir le rouge",
    "    2. Bleu",
    "  ↑/↓ to navigate · Enter to select · Esc to cancel",
  ];
  assert.equal(q && dialogOnScreen(q, screen), true);
  assert.equal(q && dialogOnScreen(q, ["❯ "]), false);
  const perm = { kind: "permission" as const, id: "x", at: null, what: "", detail: "" };
  assert.equal(dialogOnScreen(perm, [" Bash command", " Do you want to proceed?", " ❯ 1. Yes", "   4. No"]), true);
  assert.equal(dialogOnScreen(perm, screen), false);
  const bash = [" Bash command", " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again", "   4. No", " Esc to cancel"];
  assert.deepEqual(dialogKeys(perm, bash, 1), ["1"]);
  assert.deepEqual(dialogKeys(perm, bash, 0), ["\x1b"]);
  const mcp = [
    " Tool use",
    " Claude Artifacts — Delete this artifact Tool: (MCP)",
    " Do you want to proceed?",
    " ❯ No",
    "   Yes",
    " Tab to amend · ctrl+x r to report unwanted prompt · Esc to cancel",
  ];
  assert.deepEqual(dialogKeys(perm, mcp, 1), ["\x1b[B", "\r"], "No first: one arrow down, then Enter");
  assert.deepEqual(dialogKeys(perm, mcp, 0), ["\x1b"]);
});

test("transcript: found by session id or by the launch prompt", () => {
  const { dir, file } = transcript();
  assert.equal(findBySessionId(dir, "0d34b5ba-f5f1-4503-a4f6-688aa7f4b2a1"), file);
  assert.equal(findBySessionId(dir, "../../etc/passwd"), undefined);
  const now = Math.floor(Date.now() / 1000);
  assert.equal(findByPrompt(dir, now, "Mission : fais le serveur\n\nplus de détails"), undefined); // prompt longer than the first message
  assert.equal(findByPrompt(dir, now, "Mission : fais le serveur"), file);
  assert.equal(findByPrompt(dir, now - 3600, "Mission : fais le serveur"), undefined); // created too long after
  assert.equal(findByPrompt(dir, now, "autre chose"), undefined);
});

test("transcript: briefs sharing a long header are told apart (regression: false « Bloqué » of 2026-12-09)", () => {
  // Three agents launched in the same minute from one project: every brief starts with the same
  // 300-character header. The oldest transcript (another agent, stopped on a Fable limit) used to
  // be given to all three.
  const dir = mkdtempSync(join(tmpdir(), "acr-hub-"));
  const header = `## Sur le Mac (depuis le 9 décembre)\n${"Règles communes du projet. ".repeat(12)}\n\n`;
  const make = (folder: string, name: string, brief: string, error?: string) => {
    mkdirSync(join(dir, folder), { recursive: true });
    const f = join(dir, folder, `${name}.jsonl`);
    const end = error
      ? { ...asst([{ type: "text", text: error }]), isApiErrorMessage: true, uuid: "err-1" }
      : asst([{ type: "text", text: "ok" }]);
    writeFileSync(f, line(user(brief)) + line(end));
    return f;
  };
  const pilote = make(
    projectDirName("/Users/b/ws/ink/pilote"),
    "a",
    `${header}Mission : pilote`,
    "You've hit your Fable limit · resets 9pm (Europe/Paris). /model to switch models.",
  );
  const fauve = make(projectDirName("/Users/b/ws/ink/fauve"), "b", `${header}Mission : fauve`);
  const bom = make(projectDirName("/Users/b/ws/ink/bom"), "c", `${header}Mission : bom`);
  const now = Math.floor(Date.now() / 1000);
  assert.equal(findByPrompt(dir, now, `${header}Mission : fauve\n`), fauve, "whole prompt, not its first 200 characters");
  assert.equal(findByPrompt(dir, now, `${header}Mission : bom`, { cwd: "/Users/b/ws/ink/bom" }), bom);
  assert.equal(
    findByPrompt(dir, now, `${header}Mission : fauve`, { cwd: "/Users/b/ws/ink/bom" }),
    undefined,
    "only the agent's own folder",
  );
  assert.equal(findByPrompt(dir, now, `${header}Mission : pilote`, { claimed: new Set([pilote]) }), undefined, "never twice");
  assert.equal(turnEnd(fauve), null);
  assert.equal(turnEnd(pilote), "blocked");
  assert.equal(
    projectDirName("/Users/badis/orca-workspaces/ink-slayer/fauve-dragon"),
    "-Users-badis-orca-workspaces-ink-slayer-fauve-dragon",
  );
});

test("model limit: a per-model limit names the model, the account's own limits do not", () => {
  assert.equal(modelLimit("You've hit your Fable limit · resets 9pm (Europe/Paris). /model to switch models."), "Fable");
  assert.equal(modelLimit("You've hit your Fable limit · resets Dec 10 at 9pm (Europe/Paris). /model to switch models."), "Fable");
  assert.equal(modelLimit("You've hit your Opus limit · resets 3pm. /model to switch models."), "Opus");
  assert.equal(modelLimit("You've hit your 5-hour limit · resets 8am (Europe/Paris)"), undefined);
  assert.equal(modelLimit("You've hit your weekly limit · resets Dec 12. /model to switch models."), undefined);
  assert.equal(modelLimit("You've hit your usage limit · /model to switch models"), undefined);
  assert.equal(modelLimit("API Error: 529 overloaded"), undefined);

  const { file } = transcript();
  assert.equal(lastApiError(file), undefined);
  writeFileSync(
    file,
    line({
      ...asst([{ type: "text", text: "You've hit your Fable limit · resets 9pm. /model to switch models." }]),
      isApiErrorMessage: true,
      uuid: "u-9",
    }) + line({ type: "api-request-route" }),
    { flag: "a" },
  );
  assert.deepEqual(lastApiError(file), { text: "You've hit your Fable limit · resets 9pm. /model to switch models.", uuid: "u-9" });
  writeFileSync(file, line(user("Limite Fable atteinte : tu es passé en Opus, reprends où tu en étais.")), { flag: "a" });
  assert.equal(lastApiError(file), undefined, "an error followed by a new message is over");
});

test("apns: ES256 provider token verifies with the key", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const stored = pemToLine(pem);
  assert.match(stored, /^[A-Za-z0-9+/=]+$/);
  const jwt = apnsJwt({ keyId: "ABCDEFGHIJ", teamId: "7M288BM6Q3", topic: "com.BadisG.LeHub" }, lineToPem(stored), 1000);
  const [h, c, s] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "ES256", kid: "ABCDEFGHIJ" });
  assert.deepEqual(JSON.parse(Buffer.from(c, "base64url").toString()), { iss: "7M288BM6Q3", iat: 1000 });
  const ok = verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"));
  assert.equal(ok, true);
  assert.throws(() => pemToLine("not a key"));
});

test("turnEnd: a closed turn is done, an API error is blocked, a running turn is unknown", () => {
  const { file } = transcript();
  assert.equal(turnEnd(file), null); // last entry is a tool call: the turn is running
  writeFileSync(file, line({ type: "system", subtype: "turn_duration" }) + line({ type: "cost-state" }), { flag: "a" });
  assert.equal(turnEnd(file), "done");
  writeFileSync(file, line(user("Nouvelle mission")), { flag: "a" });
  assert.equal(turnEnd(file), null);
  writeFileSync(
    file,
    line({ ...asst([{ type: "text", text: "You've hit your 5-hour limit" }]), isApiErrorMessage: true, error: "rate_limit" }) +
      line({ type: "api-request-route" }),
    { flag: "a" },
  );
  assert.equal(turnEnd(file), "blocked");
});

// media-forge 20261210-6aa415: idle after its turn, Claude Code compacted the session ("Compacted
// while idle"); the summary is a user entry and the agent was shown working for an hour.
test("turnEnd: an idle compaction or a local command after a closed turn keeps it done", () => {
  const { file } = transcript();
  writeFileSync(
    file,
    line(asst([{ type: "text", text: "Livré." }], "2026-12-10T11:06:32.000Z")) +
      line({ type: "system", subtype: "turn_duration", uuid: "end-1", timestamp: "2026-12-10T11:06:32.890Z" }) +
      line({ type: "last-prompt" }) +
      line({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto" } }) +
      line(
        user("This session is being continued from a previous conversation…", undefined, {
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
        }),
      ) +
      line({ type: "attachment", attachment: { type: "task_status" } }) +
      line({ type: "system", subtype: "informational", content: "Compacted while idle" }),
    { flag: "a" },
  );
  assert.equal(turnEnd(file), "done");
  assert.deepEqual(lastTurnEnd(file), { end: "done", uuid: "end-1", at: Date.parse("2026-12-10T11:06:32.890Z") / 1000, turn: "end-1" });
  // /model typed into an idle session: the command and its output are user entries, not a new turn.
  writeFileSync(
    file,
    line(user("<command-name>/model</command-name>\n<command-args>opus</command-args>")) +
      line(user([{ type: "text", text: "<local-command-stdout>Set model to Opus</local-command-stdout>" }])) +
      line({ type: "system", subtype: "local_command" }),
    { flag: "a" },
  );
  assert.equal(turnEnd(file), "done");
  // A real message starts a turn.
  writeFileSync(file, line(user("Continue avec la pose suivante")), { flag: "a" });
  assert.equal(turnEnd(file), null);
  assert.equal(lastTurnEnd(file), null);
});

test("turnEnd: a compaction in the middle of a turn leaves it running", () => {
  const { file } = transcript(); // ends on a tool call
  writeFileSync(
    file,
    line({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto" } }) +
      line(user("This session is being continued…", undefined, { isCompactSummary: true })),
    { flag: "a" },
  );
  assert.equal(turnEnd(file), null);
});

test("turnRunningOnScreen: only a running turn offers esc to interrupt", () => {
  assert.equal(
    turnRunningOnScreen(["❯", "  Opus 5.5 · media-forge", "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt"]),
    true,
  );
  // Idle prompt, even with background shells listed.
  assert.equal(
    turnRunningOnScreen(["❯", "  Opus 5.5 · revery-silk (master)", "  ⏵⏵ bypass permissions on (shift+tab to cycle) · 1 shell"]),
    false,
  );
});

test("transcript: pictures sent with SendUserFile, images only, resolved against cwd", () => {
  const { file } = transcript();
  writeFileSync(
    file,
    line({
      ...asst([
        { type: "tool_use", name: "SendUserFile", input: { files: ["/a/board.png", "rel/cast.JPG", "/a/notes.md"], caption: "Planches" } },
      ]),
      cwd: "/proj",
    }),
    { flag: "a" },
  );
  const last = lastMessages(file).at(-1);
  assert.deepEqual(last, { role: "assistant", text: "Planches", at: 1796724001, images: ["/a/board.png", "/proj/rel/cast.JPG"] });
});

test("screen: only the last typed line confirms /model and the resume line", () => {
  const before = ["❯ /model opus", "  ⎿  Set model to Opus 5.5", "❯ Limite Fable atteinte : reprends", "⏺ REPRIS", "────", "❯ ", "────"];
  assert.equal(lastTypedShows(before, "/model opus", "Set model to"), false, "an older confirmation does not count");
  const typing = [...before.slice(0, 4), "❯ /model opus", "────", "❯ ", "────"];
  assert.equal(lastTypedShows(typing, "/model opus", "Set model to"), false, "typed, not applied yet");
  const applied = [...before.slice(0, 4), "❯ /model opus", "  ⎿  Set model to Opus 5.5 and saved", "────", "❯ ", "────"];
  assert.equal(lastTypedShows(applied, "/model opus", "Set model to"), true);
  assert.equal(
    lastTypedShows([...applied.slice(0, 6), "❯ Limite Fable atteinte : tu es passé", "✶ Whisking…"], "Limite Fable atteinte"),
    true,
  );
});

test("backgroundRunning: a turn closed on running background tasks is not finished", () => {
  const { file } = transcript();
  const now = Date.parse("2026-12-11T00:41:00.000Z") / 1000;
  const result = (id: string, text: string, ts = "2026-12-11T00:39:00.000Z") =>
    line(user([{ type: "tool_result", tool_use_id: id, content: text }], ts));
  writeFileSync(
    file,
    line(asst([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "node rel.js", run_in_background: true } }])) +
      result("t1", "Command running in background with ID: bnsvpf3nj. Output is being written to: /tmp/x/tasks/bnsvpf3nj.output") +
      result("t2", "Monitor started (task bta3rcjq2, expires in 30m unless the source ends first; you get one notice at expiry).") +
      result("t3", "Async agent launched successfully.\nagentId: a56990cbeadb8da26 (internal)") +
      result("t4", "Command running in background with ID: bs0q0fw8j. Output is being written to: /tmp/x/tasks/bs0q0fw8j.output") +
      // bs0q0fw8j finished; a monitor event (no status) does not end bta3rcjq2
      line(
        user(
          "<task-notification>\n<task-id>bs0q0fw8j</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>",
        ),
      ) +
      line(user("<task-notification>\n<task-id>bta3rcjq2</task-id>\n<summary>event: Sel 3/5/8</summary>\n</task-notification>")) +
      // Claude Code also stores copies of the request, without a time: they start nothing.
      line({
        type: "api-request-blob",
        message: { content: [{ type: "tool_result", content: "Command running in background with ID: bnsvpf3nj." }] },
      }) +
      line(asst([{ type: "text", text: "Mesures en cours, je reprends dès qu'elles finissent." }], "2026-12-11T00:40:00.000Z")) +
      line({ type: "system", subtype: "turn_duration", uuid: "end-bg", timestamp: "2026-12-11T00:40:01.000Z" }),
    { flag: "a" },
  );
  assert.equal(turnEnd(file), "done");
  assert.deepEqual(backgroundRunning(file, now).sort(), ["a56990cbeadb8da26", "bnsvpf3nj", "bta3rcjq2"]);
  // Orca still says working: the snapshot shows "background", not done.
  assert.equal(checkedState("working", file, now), "background");
  // Stopped, killed, completed: once all report, the closed turn is done.
  writeFileSync(
    file,
    line(asst([{ type: "tool_use", id: "t5", name: "TaskStop", input: { task_id: "bta3rcjq2" } }])) +
      line(
        user("<task-notification><task-id>bnsvpf3nj</task-id><tool-use-id>t1</tool-use-id><status>killed</status></task-notification>"),
      ) +
      line(user("<task-notification>\n<task-id>a56990cbeadb8da26</task-id>\n<status>failed</status>\n</task-notification>")) +
      line(asst([{ type: "text", text: "Mesures finies." }], "2026-12-11T00:50:00.000Z")) +
      line({ type: "system", subtype: "turn_duration", uuid: "end-2", timestamp: "2026-12-11T00:50:01.000Z" }),
    { flag: "a" },
  );
  assert.deepEqual(backgroundRunning(file, now), []);
  assert.equal(checkedState("working", file, now), "done");
  // A task with no news for 12 hours is taken as gone (session restarted).
  const { file: old } = transcript();
  writeFileSync(old, result("t9", "Command running in background with ID: b0ld", "2026-12-10T10:00:00.000Z"), { flag: "a" });
  assert.deepEqual(backgroundRunning(old, now), []);
  assert.deepEqual(backgroundRunning(old, Date.parse("2026-12-10T11:00:00.000Z") / 1000), ["b0ld"]);
});

test("backgroundOnScreen: Claude Code's footer while background work goes on", () => {
  assert.equal(backgroundOnScreen(["✻ Baked for 55s · done 12:40 AM · 1 shell still running", "❯"]), true);
  assert.equal(backgroundOnScreen(["✻ Worked for 2m · 2 shells, 1 monitor still running"]), true);
  assert.equal(backgroundOnScreen(["  ⏵⏵ bypass permissions on · 2 background tasks · ↓ to manage"]), true);
  assert.equal(backgroundOnScreen(["✻ Baked for 55s · done 12:40 AM", "❯", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"]), false);
});

test("lastTurnEnd: the turn key is the turn's last reply, whichever end marker is written yet", () => {
  const { file } = transcript();
  writeFileSync(
    file,
    line({ ...asst([{ type: "text", text: "Rapport final." }], "2026-12-12T03:12:00.000Z"), uuid: "reply-9" }) +
      line({ type: "system", subtype: "stop_hook_summary", uuid: "hooks-9", timestamp: "2026-12-12T03:12:01.000Z" }),
    { flag: "a" },
  );
  assert.equal(lastTurnEnd(file)?.turn, "reply-9"); // what Orca or the hook may read first
  writeFileSync(file, line({ type: "system", subtype: "turn_duration", uuid: "dur-9", timestamp: "2026-12-12T03:12:01.500Z" }), {
    flag: "a",
  });
  assert.equal(lastTurnEnd(file)?.turn, "reply-9"); // and later: the same key, told once
  assert.equal(lastTurnEnd(file)?.uuid, "dur-9");
});

test("backgroundRunning reads in chunks: lines longer than a chunk, accents, a line still being written", () => {
  const { file } = transcript();
  const now = Date.parse("2026-12-11T00:41:00.000Z") / 1000;
  const started = (id: string) =>
    line(
      user(
        [{ type: "tool_result", tool_use_id: id, content: `Command running in background with ID: ${id}. ${"é".repeat(300)}` }],
        "2026-12-11T00:39:00.000Z",
      ),
    );
  const last = started("ccc");
  const cut = Math.floor(last.length / 2);
  writeFileSync(file, started("aaa") + line({ type: "x" }) + started("bbb") + last.slice(0, cut), { flag: "a" });
  assert.deepEqual(backgroundRunning(file, now, 64), ["aaa", "bbb"]);
  writeFileSync(file, last.slice(cut), { flag: "a" });
  assert.deepEqual(backgroundRunning(file, now, 64), ["aaa", "bbb", "ccc"]);
});
