import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdown } from "../src/dashboard.ts";
import { FRIDAY_AFTER, fridayDue, fridayText, nextStatus, parseComponents, statusNote } from "../src/status.ts";
import type { Session } from "../src/types.ts";

// Shape of status.claude.com/api/v2/components.json (read 2026-12-12), with an incident simulated.
const page = (code: string, api = "operational") => ({
  page: { id: "x", name: "Claude" },
  components: [
    { id: "rwppv331jlwc", name: "claude.ai", status: "major_outage", group_id: null },
    { id: "k8w3r06qmzrp", name: "Claude API (api.anthropic.com)", status: api, group_id: null },
    { id: "yyzkbfz2thpt", name: "Claude Code", status: code, group_id: null },
  ],
});

test("only Claude Code and the API count, and only when they are not operational", () => {
  assert.deepEqual(parseComponents(page("operational")), []); // claude.ai down does not stop agents
  assert.deepEqual(parseComponents(page("partial_outage", "degraded_performance")), [
    { name: "Claude API (api.anthropic.com)", status: "degraded_performance" },
    { name: "Claude Code", status: "partial_outage" },
  ]);
  assert.equal(parseComponents({ error: "rate limited" }), null);
  assert.equal(parseComponents({ components: [{ name: "Other", status: "operational" }] }), null);
});

test("an incident keeps its start until a reading says operational; an unreadable page changes nothing", () => {
  const down = parseComponents(page("partial_outage"));
  const a = nextStatus(undefined, down, 1000);
  assert.deepEqual(a, { at: 1000, ok: false, degraded: [{ name: "Claude Code", status: "partial_outage" }], since: 1000, told: undefined });
  const b = nextStatus(a, null, 1200);
  assert.equal(b.ok, null);
  assert.equal(nextStatus(b, down, 1400).since, 1000);
  assert.deepEqual(nextStatus(a, [], 1600), { at: 1600, ok: true, degraded: [] });
  assert.equal(nextStatus({ at: 1600, ok: true, degraded: [] }, down, 1800).since, 1800);
  assert.match(statusNote(a), /^Claude Code : panne partielle \(status\.claude\.com, depuis \d\d:\d\d\)$/);
});

test("Friday is told once, after 30 minutes, and only when work failed during the incident", () => {
  const s = { at: 0, ok: false, degraded: [{ name: "Claude Code", status: "major_outage" }], since: 1000 };
  const failures = { "20261212-aaaaaa": { at: 1100, what: "sous-tâche « Ronde »", note: "échec" } };
  assert.equal(fridayDue(s, failures, 1000 + FRIDAY_AFTER - 1), false);
  assert.equal(fridayDue(s, failures, 1000 + FRIDAY_AFTER), true);
  assert.equal(fridayDue({ ...s, told: 1000 }, failures, 1000 + FRIDAY_AFTER), false);
  assert.equal(fridayDue(s, {}, 1000 + FRIDAY_AFTER), false);
  assert.equal(fridayDue({ ...s, ok: true }, failures, 1000 + FRIDAY_AFTER), false);
  assert.match(
    fridayText(s, failures, 1000 + FRIDAY_AFTER),
    /^\[acr\] Incident Claude depuis 30 min : Claude Code : panne .* Touchés : sous-tâche « Ronde »\. .* Préviens Badis\.$/,
  );
});

test("the dashboard writes the incident on the failure's line", () => {
  const session = {
    id: "20261212-aaaaaa",
    ts: 1000,
    account: "support",
    project: "/p/x",
    task: "Ronde",
    model: "opus",
    mode: "headless",
    reason: "r",
  } as Session;
  const incident = { at: 1000, ok: false, degraded: [{ name: "Claude Code", status: "major_outage" }], since: 1000 };
  const md = renderMarkdown([], [session], new Set(), 1200, {
    failures: {
      "20261212-aaaaaa": {
        at: 1100,
        what: "sous-tâche « Ronde »",
        note: `échec : ${statusNote(incident)}, acr attend au lieu de changer de compte`,
      },
      "orch:ryze": { at: 1150, what: "orchestrateur ryze", note: "calé : Claude Code : panne" },
    },
    incident,
  });
  assert.match(md, /\*\*Incident Claude\*\* : Claude Code : panne/);
  assert.match(
    md,
    /\| Ronde \| opus \| \*\*échec : Claude Code : panne \(status\.claude\.com, depuis \d\d:\d\d\), acr attend au lieu de changer de compte\*\* \|/,
  );
  assert.match(md, /## Échecs \(48 h\)[\s\S]*\| orchestrateur ryze \| calé : Claude Code : panne \|/);
});

test("an agent whose turn ended shows « tour fini », not « en cours », while its terminal stays open", () => {
  const base = { ts: 1000, account: "badis", project: "/p/x", model: "opus", mode: "terminal", reason: "r" };
  const done = { ...base, id: "a1", task: "Paiement", terminal: "term_a" } as Session;
  const busy = { ...base, id: "a2", task: "Build", terminal: "term_b" } as Session;
  const md = renderMarkdown([], [done, busy], new Set(["term_a", "term_b"]), 1200, { agentStates: { a1: { state: "done" } } });
  assert.match(md, /\| Paiement \| opus \| tour fini \(terminal ouvert\) \|/);
  assert.match(md, /\| Build \| opus \| \*\*en cours\*\* \|/);
});
