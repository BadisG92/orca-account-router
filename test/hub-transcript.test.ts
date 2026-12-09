// Transcripts (temporary files) and the APNs JWT (a throwaway key): no keychain, no network.
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { apnsJwt, lineToPem, pemToLine } from "../src/apns.ts";
import { dialogKeys, dialogOnScreen } from "../src/hub.ts";
import { activityLine, findByPrompt, findBySessionId, lastMessages, pendingDialog, toolPhrase, turnEnd } from "../src/transcript.ts";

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
