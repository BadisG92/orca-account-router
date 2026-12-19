import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { geminiAccountViews, renderMarkdown } from "../src/dashboard.ts";
import {
  buildGeminiPrompt,
  GEMINI_MODEL,
  geminiHeadlessArgs,
  geminiHeadlessEnv,
  geminiSettings,
  geminiTerminalCommand,
  loadRunningGemini,
  parseGeminiAccounts,
  parseProvider,
  pickGemini,
  resolveModel,
  validateGeminiEffort,
  withRunningGemini,
} from "../src/gemini.ts";
import { ASK_RULE } from "../src/launch.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import type { AccountState, GeminiAccount, Session } from "../src/types.ts";

const HOME = "/Users/dev";
const NOW = 1_770_000_000;

const acct = (id: string, over: Partial<GeminiAccount> = {}): GeminiAccount => ({
  id,
  orcaId: `uuid-${id}`,
  label: `${id}@example.com`,
  email: `${id}@example.com`,
  active: false,
  loggedIn: true,
  projects: ["*"],
  ...over,
});

const sess = (account: string, over: Partial<Session> = {}): Session => ({
  id: `20261219-${Math.random().toString(16).slice(2, 8)}`,
  ts: NOW - 600,
  provider: "gemini",
  account,
  project: `${HOME}/Projects/app`,
  task: "sample task",
  model: GEMINI_MODEL,
  size: "m",
  mode: "terminal",
  reason: "test",
  ...over,
});

test("provider & model enforcement: Gemini allows only gemini-4-neon-high", () => {
  assert.equal(parseProvider(undefined), "claude");
  assert.equal(parseProvider("claude"), "claude");
  assert.equal(parseProvider("gemini"), "gemini");
  assert.throws(() => parseProvider("codex"));

  assert.equal(resolveModel("claude", undefined), "opus");
  assert.equal(resolveModel("claude", "sonnet"), "sonnet");
  assert.equal(resolveModel("gemini", undefined), GEMINI_MODEL);
  assert.equal(resolveModel("gemini", GEMINI_MODEL), GEMINI_MODEL);
  for (const bad of ["opus", "sonnet", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon-low"]) {
    assert.throws(() => resolveModel("gemini", bad), /only allows model/);
  }

  assert.doesNotThrow(() => validateGeminiEffort(undefined));
  assert.doesNotThrow(() => validateGeminiEffort("high"));
  assert.throws(() => validateGeminiEffort("low"));
  assert.throws(() => validateGeminiEffort("medium"));
});

test("parseGeminiAccounts: discovers Orca Antigravity accounts with collision-safe ids", () => {
  const orcaResult = {
    antigravity: {
      activeAccountId: "u2",
      chatAgySignedOut: false,
      accounts: [
        { id: "u1", email: "alice@example.com" },
        { id: "u2", email: "bob@example.com" },
        { id: "u3", email: "alice@other.example" },
      ],
    },
  };
  const accounts = parseGeminiAccounts(orcaResult, { projects: { "gemini-bob": ["~/Projects/client-*"] } });
  assert.deepEqual(
    accounts.map((a) => ({ id: a.id, orcaId: a.orcaId, active: a.active, loggedIn: a.loggedIn, projects: a.projects })),
    [
      { id: "gemini-alice", orcaId: "u1", active: false, loggedIn: true, projects: ["*"] },
      { id: "gemini-bob", orcaId: "u2", active: true, loggedIn: true, projects: ["~/Projects/client-*"] },
      { id: "gemini-alice-2", orcaId: "u3", active: false, loggedIn: true, projects: ["*"] },
    ],
  );
  // Signed-out active account is reflected as loggedIn: false.
  const signedOut = parseGeminiAccounts({
    antigravity: { activeAccountId: "u1", chatAgySignedOut: true, accounts: [{ id: "u1", email: "alice@example.com" }] },
  });
  assert.equal(signedOut[0]?.loggedIn, false);
  assert.deepEqual(parseGeminiAccounts({}), []);
});

test("pickGemini: spreads load across accounts when idle and avoids unnecessary switches on tie", () => {
  const accounts = [acct("gemini-a"), acct("gemini-b", { active: true }), acct("gemini-c")];
  const req = { project: `${HOME}/Projects/app`, size: "m" as const };

  // All tied at 0 launches: prefer the currently active account (no switch needed).
  const first = pickGemini(accounts, [], new Set(), req, NOW, HOME);
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.account.id, "gemini-b");
    assert.equal(first.switchAccount, false);
  }

  // Once gemini-b ran a recent task, pick an unused account (gemini-a) and request switch.
  const sessions = [sess("gemini-b", { ts: NOW - 300, size: "m" })];
  const second = pickGemini(accounts, sessions, new Set(), req, NOW, HOME);
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal(second.account.id, "gemini-a");
    assert.equal(second.switchAccount, true);
  }

  // Weighted 5 h load beats launch count: 1 large (20) is heavier than 2 small (6).
  const weighted = [
    sess("gemini-a", { ts: NOW - 600, size: "l" }),
    sess("gemini-b", { ts: NOW - 500, size: "s" }),
    sess("gemini-b", { ts: NOW - 400, size: "s" }),
    sess("gemini-c", { ts: NOW - 300, size: "m" }),
  ];
  const third = pickGemini(accounts, weighted, new Set(), req, NOW, HOME);
  assert.equal(third.ok, true);
  if (third.ok) assert.equal(third.account.id, "gemini-b");
});

test("pickGemini: never switches account while a Gemini session is running (terminal or headless)", () => {
  const accounts = [acct("gemini-a"), acct("gemini-b", { active: true })];
  const req = { project: `${HOME}/Projects/app`, size: "m" as const };

  // Live terminal running on gemini-b: even though gemini-a has 0 load, keep gemini-b with no switch.
  const liveSess = [sess("gemini-b", { terminal: "term_live" })];
  const kept = pickGemini(accounts, liveSess, new Set(["term_live"]), req, NOW, HOME);
  assert.equal(kept.ok, true);
  if (kept.ok) {
    assert.equal(kept.account.id, "gemini-b");
    assert.equal(kept.switchAccount, false);
    assert.match(kept.reason, /keeping active account/);
  }

  // Forcing a different account while a Gemini session runs is refused.
  const forcedOther = pickGemini(accounts, liveSess, new Set(["term_live"]), { ...req, account: "gemini-a" }, NOW, HOME);
  assert.equal(forcedOther.ok, false);
  if (!forcedOther.ok) assert.match(forcedOther.reason, /cannot switch Antigravity account/);

  // Pin to another account while a Gemini session runs is refused.
  const pinnedOther = pickGemini(accounts, liveSess, new Set(["term_live"]), { ...req, pins: { "~/Projects/app": "gemini-a" } }, NOW, HOME);
  assert.equal(pinnedOther.ok, false);

  // Live headless Gemini run also blocks switching.
  const headless = [{ id: "h1", account: "gemini-b", pid: 99999, ts: NOW - 10 }];
  const blockedByHeadless = pickGemini(accounts, [], new Set(), { ...req, account: "gemini-a" }, NOW, HOME, headless);
  assert.equal(blockedByHeadless.ok, false);
});

test("pickGemini: honors forced account, pins, and project restrictions when idle", () => {
  const accounts = [
    acct("gemini-a", { projects: ["~/Projects/client-*"] }),
    acct("gemini-b", { active: true, projects: ["*"] }),
    acct("gemini-c", { loggedIn: false }),
  ];

  // Forced account outside its allowed project is refused.
  const wrongProj = pickGemini(accounts, [], new Set(), { project: `${HOME}/Projects/other`, size: "s", account: "gemini-a" }, NOW, HOME);
  assert.equal(wrongProj.ok, false);

  // Forced signed-out account is refused.
  const signedOut = pickGemini(accounts, [], new Set(), { project: `${HOME}/Projects/other`, size: "s", account: "gemini-c" }, NOW, HOME);
  assert.equal(signedOut.ok, false);

  // Pinned project picks the pinned account.
  const pinned = pickGemini(
    accounts,
    [],
    new Set(),
    { project: `${HOME}/Projects/client-x`, size: "s", pins: { "~/Projects/client-x": "gemini-a" } },
    NOW,
    HOME,
  );
  assert.equal(pinned.ok, true);
  if (pinned.ok) {
    assert.equal(pinned.account.id, "gemini-a");
    assert.equal(pinned.switchAccount, true);
  }
});

test("worker prompt, session settings and launch commands", () => {
  const prompt = buildGeminiPrompt("Check tests", {
    claudeMd: "Global rule 1",
    userMd: "Owner profile",
    project: `${HOME}/Projects/app`,
  });
  assert.ok(prompt.includes(ASK_RULE));
  assert.ok(prompt.includes("AGENTS.md"));
  assert.ok(prompt.includes("Global rule 1"));
  assert.ok(prompt.includes("Owner profile"));
  assert.ok(prompt.includes("## Mission\n\nCheck tests"));

  // Trusted project is added to session-only trustedWorkspaces without dropping existing ones.
  const trustedSettings = JSON.parse(
    geminiSettings({
      project: `${HOME}/Projects/app`,
      worktreePath: `${HOME}/Projects/app.worktrees/feat`,
      trusted: true,
      existingTrusted: [`${HOME}/Projects/other`],
    }),
  );
  assert.deepEqual(trustedSettings.trustedWorkspaces, [
    `${HOME}/Projects/other`,
    `${HOME}/Projects/app`,
    `${HOME}/Projects/app.worktrees/feat`,
  ]);

  // Untrusted project is NOT added to trustedWorkspaces.
  const untrustedSettings = JSON.parse(
    geminiSettings({
      project: "/tmp/foreign-repo",
      trusted: false,
      existingTrusted: [`${HOME}/Projects/other`],
    }),
  );
  assert.deepEqual(untrustedSettings.trustedWorkspaces, [`${HOME}/Projects/other`]);

  const cmd = geminiTerminalCommand("/tmp/p.md", "/tmp/s.json", "20261219-abcdef");
  assert.ok(cmd.includes("JARVIS_CHILD=1 ACR_ROLE=worker ACR_PROVIDER=gemini"));
  assert.ok(cmd.includes(`agy --model '${GEMINI_MODEL}' --mode auto --settings '/tmp/s.json'`));
  assert.ok(cmd.includes("-i \"$(cat '/tmp/p.md')\""));

  const hArgs = geminiHeadlessArgs("/tmp/s.json");
  assert.deepEqual(hArgs, ["-p", "--model", GEMINI_MODEL, "--mode", "auto", "--output-format", "text", "--settings", "/tmp/s.json"]);

  const env = geminiHeadlessEnv({ PATH: "/usr/bin", ORCA_TERMINAL_HANDLE: "term_1" }, "id-1");
  assert.equal("ORCA_TERMINAL_HANDLE" in env, false);
  assert.equal(env.ACR_ROLE, "worker");
  assert.equal(env.ACR_PROVIDER, "gemini");
  assert.equal(env.ACR_AGENT_ID, "id-1");
});

test("withRunningGemini tracks live headless PID and cleans up on completion", () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-gem-"));
  const file = join(dir, "running.json");
  try {
    let seenInside = 0;
    const out = withRunningGemini(
      "run-1",
      "gemini-a",
      () => {
        seenInside = loadRunningGemini(file).length;
        return 42;
      },
      file,
    );
    assert.equal(out, 42);
    assert.equal(seenInside, 1);
    assert.equal(loadRunningGemini(file).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dashboard and snapshot include Gemini accounts without emails or fake quotas", () => {
  const claudeStates: AccountState[] = [
    {
      account: {
        id: "perso",
        label: "perso@example.com",
        configDir: "/tmp/perso",
        role: "orchestrator",
        models: ["*"],
        projects: ["*"],
      },
      loggedIn: true,
      inFlight: [],
    },
  ];
  const geminiAccounts = [acct("gemini-a", { active: true }), acct("gemini-b")];
  const sessions = [sess("gemini-a", { terminal: "term_g1", task: "Audit docs" })];
  const live = new Set(["term_g1"]);

  // Dashboard Markdown
  const gViews = geminiAccountViews(geminiAccounts, sessions, live, NOW);
  const md = renderMarkdown([], sessions, live, NOW, { gemini: gViews });
  assert.ok(md.includes("## Comptes Gemini (Antigravity)"));
  assert.ok(md.includes(GEMINI_MODEL));
  assert.ok(md.includes("| gemini-a | **oui** | oui | 1 | 1 | non relevé en local |"));
  assert.ok(md.includes("| gemini-b | non | oui | 0 | 0 | non relevé en local |"));

  // Snapshot for Le Hub
  const snap = buildSnapshot(claudeStates, sessions, [], live, NOW, undefined, geminiAccounts);
  const snapClaude = snap.accounts.find((a) => a.id === "perso");
  const snapGemA = snap.accounts.find((a) => a.id === "gemini-a");
  const snapGemB = snap.accounts.find((a) => a.id === "gemini-b");
  assert.equal(snapClaude?.provider, "claude");
  assert.equal(snapGemA?.provider, "gemini");
  assert.equal(snapGemA?.active, true);
  assert.equal(snapGemA?.agents, 1);
  assert.equal(snapGemA?.five, null);
  assert.equal(snapGemA?.seven, null);
  assert.equal(snapGemB?.provider, "gemini");
  assert.equal(snapGemB?.active, false);
  assert.equal(JSON.stringify(snap).includes("@example.com"), false, "snapshot must never expose emails");

  const snapAgent = snap.agents.find((a) => a.task === "Audit docs");
  assert.equal(snapAgent?.provider, "gemini");
  assert.equal(snapAgent?.model, GEMINI_MODEL);
});

test("gemini provider obeys local-only and no-credential rules", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "src", "gemini.ts"), "utf8");
  assert.doesNotMatch(src, /agy["']?\s*,?\s*\[?["']usage/, "must never invoke agy usage over the network");
  assert.doesNotMatch(src, /antigravity-accounts\/vault/, "must never read Orca's Antigravity credential vault");
});
