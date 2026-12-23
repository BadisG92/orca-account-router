import assert from "node:assert/strict";
import { test } from "node:test";
import { ASK_RULE, CHILD_LANGUAGE, JUDGEMENT_RULE, shq, TEST_RULE, terminalCommand, workerSettings } from "../src/launch.ts";
import {
  askReminderText,
  economyRule,
  endsOnQuestion,
  notificationText,
  notificationWaits,
  notifyTarget,
  orchestratorCommand,
  questionLine,
  reportTail,
  unaskedQuestion,
} from "../src/orchestrator.ts";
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

test("a quota notice is not a question; a permission or an unknown notification is", () => {
  assert.equal(notificationWaits("idle_prompt", "Claude is waiting for your input"), false);
  assert.equal(notificationWaits("auth_success", undefined), false);
  assert.equal(notificationWaits("other", "Your usage limit has reset"), false);
  assert.equal(notificationWaits("other", "Usage limit reset — Claude is continuing your task"), false); // as received on 2026-12-22
  assert.equal(notificationWaits(undefined, "Usage limit reached · set to continue automatically at 3:40am"), false);
  assert.equal(notificationWaits("permission_prompt", "Claude needs your permission to run: echo usage limit reached"), true);
  assert.equal(notificationWaits("elicitation_dialog", "Input needed"), true);
  assert.equal(notificationWaits(undefined, undefined), true);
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

test("an orchestrator's turn ending on a question with no acr ask in that turn gets a reminder", () => {
  const reply = "Les deux pistes sont prêtes.\nBadis, on part sur la piste A ou la B ?";
  assert.equal(unaskedQuestion(reply, 1000, []), true);
  const ask = (id: string, at: number, pending: boolean, own = true) => ({ id, at, pending, own });
  assert.equal(unaskedQuestion(reply, 1000, [ask("q-1", 900, false)]), true); // an older, answered question does not cover it
  assert.equal(unaskedQuestion(reply, 1000, [ask("q-2", 1010, false)]), false); // asked through acr during the turn
  assert.equal(unaskedQuestion(reply, 1000, [ask("q-2", 1010, false, false)]), true); // by another terminal: not this one's
  assert.equal(unaskedQuestion(reply, 1000, [ask("q-3", 500, true)]), true); // another pending question does not cover it
  assert.equal(unaskedQuestion("J'attends ta réponse sur le nom (q-3).", 1000, [ask("q-3", 500, true, false)]), false); // a reminder of it does
  assert.equal(unaskedQuestion("J'attends :\n- ta réponse sur le dragon, dans Le Hub ;", 1000, [ask("q-4", 500, true)]), false);
  assert.equal(unaskedQuestion("Fait et commité.", 1000, []), false);
  // How ryze and nuagi wrote them in the night of 2026-12-12.
  for (const night of [
    "Tu préfères laquelle ? Sans réponse, je la laisse à gauche.",
    "Je l'active ce soir à 3 h 30 ? Réponds « oui » pour la sauvegarde chaque nuit sur ce Mac.",
    "1. Le pastel.\n2. Le vinyle.\n3. Les deux.\nSi tu ne réponds pas, je pars sur le 1.",
  ])
    assert.equal(unaskedQuestion(night, 1000, []), true, night);
  assert.equal(
    questionLine("A.\nTu préfères laquelle ? Sans réponse, je la laisse.\nJarvis est prévenu."),
    "Tu préfères laquelle ? Sans réponse, je la laisse.",
  );
  assert.equal(unaskedQuestion("Je ne relance rien tant que tu ne me dis pas laquelle.", 1000, []), true);
  // Naming an answer is not asking for one (le-hub, 2026-12-12).
  for (const no of [
    "La passe 25 démarre dès que la passe 24 libère le simulateur. Rien n'attend ta réponse.",
    "Aucune question n'attend ta réponse pour l'instant, donc je n'envoie rien.",
    "J'ai noté la règle : tout ce qui attend ta réponse ou ta décision passe par acr ask. Rien n'attend ta décision en dehors du test (q-c18ba8).",
    "Je t'envoie le bilan quand il a fini, avec une question acr ask s'il y a une décision à prendre.",
    "- la question qui remonte quand tu écris ;\n- le grand texte.\nJe t'enverrai un seul test.",
  ])
    assert.equal(endsOnQuestion(no), false, no);
  // A question quoted in a report is not asked.
  assert.equal(endsOnQuestion("Elle reprend la réponse à « ça va prendre beaucoup d'espace ? » et propose oui ou non."), false);
  assert.match(
    askReminderText(reply),
    /^\[acr\] Ton tour se termine sur une question \(« Badis, on part sur la piste A ou la B \? »\) sans acr ask : Badis ne sera pas notifié\./,
  );
});

test("workers and orchestrators are told that only acr ask --badis notifies Badis (not Friday)", () => {
  assert.match(CHILD_LANGUAGE, /acr ask --badis/);
  assert.ok(CHILD_LANGUAGE.includes(TEST_RULE)); // workers, Claude and Gemini
  assert.ok(CHILD_LANGUAGE.includes(JUDGEMENT_RULE));
  const a = { id: "perso", label: "p", configDir: "/c", role: "orchestrator" as const, models: ["*"], projects: ["*"] };
  const o = { project: "/p/ryze", name: "ryze", model: "opus", sessionId: "s1", startedAt: 0 };
  assert.ok(economyRule(o).includes(TEST_RULE)); // orchestrators but Friday
  assert.ok(economyRule(o).includes(JUDGEMENT_RULE));
  assert.ok(orchestratorCommand(o, a, true).includes(`--append-system-prompt ${shq(`${ASK_RULE} ${economyRule(o)}`)} --resume s1`));
  assert.doesNotMatch(orchestratorCommand({ ...o, name: "friday" }, a, true), /append-system-prompt/);
});

test("an agent's end of turn goes to its project's orchestrator when its launching terminal is gone", () => {
  const orchs = [
    { project: "/Users/b/Projects/other", terminal: "term_other" },
    { project: "/Users/b/Projects/faire-connaissance", terminal: "term_new" },
  ];
  const live = new Set(["term_old", "term_new", "term_other"]);
  // Parent still open: it is told.
  assert.equal(notifyTarget("term_old", "/Users/b/Projects/faire-connaissance", live, orchs), "term_old");
  // Orchestrator restarted in a new terminal (2026-12-16): the project's live orchestrator is told.
  live.delete("term_old");
  assert.equal(notifyTarget("term_old", "/Users/b/Projects/faire-connaissance/", live, orchs), "term_new");
  // No live orchestrator for the project: no one.
  live.delete("term_new");
  assert.equal(notifyTarget("term_old", "/Users/b/Projects/faire-connaissance", live, orchs), undefined);
});
