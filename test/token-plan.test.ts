import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultEffort, shq, workerSettings } from "../src/launch.ts";
import { economyRule, groupedText, IMAGE_RULE, orchestratorCommand, orchestratorPrompt } from "../src/orchestrator.ts";

const account = { id: "perso", label: "p", configDir: "/c", role: "orchestrator" as const, models: ["*"], projects: ["*"] };
const o = { project: "/Users/me/Projects/ryze", name: "ryze", model: "opus", sessionId: "s1", startedAt: 0 };

test("Fable runs at medium effort unless one is asked for; other models keep Claude Code's default", () => {
  assert.equal(defaultEffort("fable"), "medium");
  assert.equal(defaultEffort("claude-fable-5-2"), "medium");
  assert.equal(defaultEffort("opus"), undefined);
  assert.equal(defaultEffort("sonnet"), undefined);
});

test("orchestrators (not Friday) get the token rules in their system prompt", () => {
  const rule = economyRule(o);
  assert.match(rule, /never by lowering the model/);
  assert.match(rule, /--mechanical/);
  assert.ok(rule.includes(IMAGE_RULE));
  assert.match(rule, /acr orchestrator restart \/Users\/me\/Projects\/ryze --fresh/);
  assert.ok(orchestratorCommand(o, account, true).includes(shq(rule).slice(1, -1)));
  assert.doesNotMatch(orchestratorCommand({ ...o, name: "friday" }, account, true), /append-system-prompt/);
});

test("a fresh session starts by reading the state in the Brain, not by greeting", () => {
  assert.match(orchestratorPrompt({ ...o, fresh: true }), /Session neuve .*État actuel.*acr status.*reprends le travail/);
  assert.match(orchestratorPrompt(o), /Orchestrateur ryze prêt/);
  assert.match(orchestratorCommand({ ...o, fresh: true }, account, false), /--session-id s1 /);
});

test("notifications that wait for an idle orchestrator are typed as one message", () => {
  assert.equal(groupedText(["[acr] A a terminé."]), "[acr] A a terminé.");
  assert.equal(
    groupedText(["[acr] A a terminé.", "[acr] B attend une réponse."]),
    "[acr] 2 messages groupés (arrivés pendant que tu étais inactif) : (1) A a terminé. (2) B attend une réponse.",
  );
});

test("workers and orchestrators run without prompt suggestions; Jarvis keeps Badis's settings", () => {
  assert.equal(JSON.parse(workerSettings("a1")).promptSuggestionEnabled, false);
  assert.match(orchestratorCommand(o, account, true), /--settings '\{"promptSuggestionEnabled":false\}'/);
  assert.match(orchestratorCommand({ ...o, name: "friday" }, account, true), /promptSuggestionEnabled/);
  assert.doesNotMatch(orchestratorCommand({ ...o, name: "jarvis" }, account, true), /--settings/);
});
