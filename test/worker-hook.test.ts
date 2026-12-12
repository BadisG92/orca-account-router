import assert from "node:assert/strict";
import { test } from "node:test";
import { shq, terminalCommand, workerSettings } from "../src/launch.ts";
import { endsOnQuestion, notificationText, reportTail } from "../src/orchestrator.ts";
import type { Session } from "../src/types.ts";

const session = { id: "20261212-8418c5", task: "Images des cartes : bom", account: "support", terminal: "term_abc" } as Session;

test("a worker runs with its own Stop and Notification hooks, the owner's settings untouched", () => {
  const settings = JSON.parse(workerSettings("20261212-8418c5", "/repo/bin/acr"));
  assert.equal(settings.hooks.Stop[0].hooks[0].command, "'/repo/bin/acr' worker-hook stop --agent '20261212-8418c5'");
  assert.equal(settings.hooks.Notification[0].hooks[0].command, "'/repo/bin/acr' worker-hook notification --agent '20261212-8418c5'");
  const account = { id: "a", label: "a", configDir: "/c", role: "worker" as const, models: ["*"], projects: ["*"] };
  assert.ok(
    terminalCommand(account, "opus", "/p.md", undefined, "/h/x.json").includes(
      `claude --model 'opus' --settings ${shq("/h/x.json")} --append`,
    ),
  );
});

test("the orchestrator gets the end of turn with the last lines of the report", () => {
  const report = "J'ai fini les 6 cartes Bom.\n\n- 4 validées\n- 2 à revoir\n\nCommit abc123 sur cartes-bom.";
  const t = notificationText(session, "done", { report });
  assert.match(
    t,
    /^\[acr\] L'agent « Images des cartes : bom » \(compte support\) a terminé son tour\. Ses dernières lignes : « J'ai fini les 6 cartes Bom\. ⏎ - 4 validées ⏎ - 2 à revoir ⏎ Commit abc123 sur cartes-bom\. »\./,
  );
  assert.doesNotMatch(t, /pose une question/);
  // Background tasks: not finished.
  assert.match(
    notificationText(session, "done", { report, background: ["node rel.js"] }),
    /a fini son tour mais 1 tâche\(s\) de fond tournent encore \(node rel\.js\) : il reprendra seul/,
  );
  // A question to Badis written in the terminal instead of acr ask.
  const asked = notificationText(session, "done", { report: "Deux variantes prêtes.\nBadis, tu préfères la A ou la B ?" });
  assert.match(asked, /Il pose une question dans son terminal \(pas par acr ask\)/);
});

test("reportTail keeps the end of a long report; endsOnQuestion reads its last lines", () => {
  const long = Array.from({ length: 40 }, (_, i) => `ligne ${i} ${"x".repeat(150)}`).join("\n");
  const tail = reportTail(long);
  assert.ok(tail.length <= 1200);
  assert.ok(tail.startsWith("…"));
  assert.ok(tail.endsWith(`ligne 39 ${"x".repeat(150)}`));
  assert.equal(endsOnQuestion("Fait.\nOn passe à la suite ?"), true);
  assert.equal(endsOnQuestion("Tu veux A ou B ?**"), true);
  assert.equal(endsOnQuestion("Fait, tout est commité."), false);
  assert.equal(endsOnQuestion(undefined), false);
});
