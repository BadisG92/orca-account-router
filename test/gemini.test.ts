import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AccountState, GeminiAccount, Session } from "../src/types.ts";

// Finding 11: isolate ACR_HOME before importing store/snapshot modules so tests never read ~/.acr.
const TEST_ACR_HOME = mkdtempSync(join(tmpdir(), "acr-gemini-test-"));
process.env.ACR_HOME = TEST_ACR_HOME;
after(() => rmSync(TEST_ACR_HOME, { recursive: true, force: true }));

const { geminiAccountViews, renderMarkdown } = await import("../src/dashboard.ts");
const {
  buildGeminiPrompt,
  checkGeminiTerminalQuotaErrors,
  detectGeminiQuotaError,
  GEMINI_FULL_HOLD_SEC,
  GEMINI_LAUNCH_LOCK_STALE_MS,
  GEMINI_LAUNCH_LOCK_TIMEOUT_MS,
  GEMINI_MODEL,
  GEMINI_MODELS,
  geminiHeadlessArgs,
  geminiOff,
  readGeminiAccounts,
  readGeminiAccountsAsync,
  geminiProfileDir,
  geminiProfileEnv,
  linkGeminiProfile,
  withGeminiProfiles,
  geminiHeadlessEnv,
  geminiSettings,
  geminiTerminalCommand,
  geminiTokensTodayMap,
  geminiUsageLabel,
  gitWorktreeCommonDir,
  loadGeminiFull,
  loadGeminiUsage,
  loadRunningGemini,
  localDateKey,
  markGeminiAccountFull,
  nextLocalMidnight,
  parseGeminiAccounts,
  parseGeminiJsonUsage,
  parseGeminiTranscript,
  parseProvider,
  pickGemini,
  recordGeminiTokens,
  registerRunningGemini,
  resolveGeminiNotifyOutcome,
  resolveModel,
  resolveWorktreePath,
  syncGeminiUsage,
  unregisterRunningGemini,
  validateGeminiEffort,
  withGeminiLaunchLock,
  withRunningGemini,
} = await import("../src/gemini.ts");
const { ASK_RULE } = await import("../src/launch.ts");
const { buildSnapshot } = await import("../src/snapshot.ts");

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

test("provider & model enforcement: Gemini allows only neon-high (default), neon-xhigh, carbon-high", () => {
  assert.equal(parseProvider(undefined), "claude");
  assert.equal(parseProvider("claude"), "claude");
  assert.equal(parseProvider("gemini"), "gemini");
  assert.throws(() => parseProvider("codex"));

  assert.equal(resolveModel("claude", undefined), "opus");
  assert.equal(resolveModel("claude", "sonnet"), "sonnet");

  assert.deepEqual(GEMINI_MODELS, ["gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-carbon-high"]);
  assert.equal(resolveModel("gemini", undefined), "gemini-4-neon-high");
  for (const ok of GEMINI_MODELS) {
    assert.equal(resolveModel("gemini", ok), ok);
  }
  for (const bad of [
    "opus",
    "sonnet",
    "gemini-4-neon-medium",
    "gemini-4-neon-low",
    "gemini-4-carbon-medium",
    "gemini-4-carbon-low",
    "gemini-4-carbon",
    "gemini-4-helium",
    "gemini-4-helium-high",
    "gemini-4-hydrogen",
  ]) {
    assert.throws(
      () => resolveModel("gemini", bad),
      /only allows models gemini-4-neon-high, gemini-4-neon-xhigh, gemini-4-carbon-high/,
      `should refuse ${bad}`,
    );
  }

  assert.doesNotThrow(() => validateGeminiEffort(undefined, "gemini-4-neon-high"));
  assert.doesNotThrow(() => validateGeminiEffort("high", "gemini-4-neon-high"));
  assert.doesNotThrow(() => validateGeminiEffort("high", "gemini-4-carbon-high"));
  assert.doesNotThrow(() => validateGeminiEffort("xhigh", "gemini-4-neon-xhigh"));
  assert.throws(() => validateGeminiEffort("low", "gemini-4-neon-high"));
  assert.throws(() => validateGeminiEffort("medium", "gemini-4-neon-high"));
  assert.throws(() => validateGeminiEffort("xhigh", "gemini-4-neon-high"));
  assert.throws(() => validateGeminiEffort("high", "gemini-4-neon-xhigh"));
  assert.throws(() => validateGeminiEffort("medium", "gemini-4-carbon-high"));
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

test("own agy folders: an account signed in its own folder runs beside any other session (Badis, 2026-12-20)", () => {
  const req = { project: `${HOME}/Projects/app`, size: "m" as const };
  const support = acct("gemini-support", { active: true, profile: true });
  const test_ = acct("gemini-test", { profile: true });
  const legacy = acct("gemini-old");
  const full = { "gemini-support": { until: NOW + 3600, reason: "quota", markedAt: NOW } };

  // A shared-login session runs on support (full): an own-folder account is still picked, no Orca switch.
  const busy = [sess("gemini-support", { terminal: "term_live" })];
  const r = pickGemini([support, test_, legacy], busy, new Set(["term_live"]), { ...req, fullAccounts: full }, NOW, HOME);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.account.id, "gemini-test");
    assert.equal(r.switchAccount, false);
  }

  // Forcing an own-folder account works while another session runs.
  const forced = pickGemini([support, test_, legacy], busy, new Set(["term_live"]), { ...req, account: "gemini-test" }, NOW, HOME);
  assert.equal(forced.ok && forced.account.id, "gemini-test");

  // An account without its own folder keeps the old rule: no switch while the shared login is in use.
  const sharedA = acct("gemini-a", { active: true });
  const old = pickGemini(
    [sharedA, legacy, test_],
    [sess("gemini-a", { terminal: "t" })],
    new Set(["t"]),
    { ...req, account: "gemini-old" },
    NOW,
    HOME,
  );
  assert.equal(old.ok, false);

  // Sessions started in their own folder never lock the shared login.
  const ownBusy = [sess("gemini-test", { terminal: "t2", geminiProfile: true })];
  const free = pickGemini([sharedA, legacy], ownBusy, new Set(["t2"]), { ...req, account: "gemini-old" }, NOW, HOME, [
    { id: "h", account: "gemini-test", pid: 1, ts: NOW, profile: true },
  ]);
  assert.equal(free.ok && free.account.id, "gemini-old");

  // Every own-folder account full and nothing else eligible: refused with the reason.
  const allFull = pickGemini([support], [], new Set(), { ...req, fullAccounts: full }, NOW, HOME);
  assert.equal(allFull.ok, false);
});

test("own agy homes: environment, mark and shared-data links", () => {
  const root = mkdtempSync(join(tmpdir(), "acr-agy-"));
  const real = join(root, "real");
  mkdirSync(join(real, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
  mkdirSync(join(real, ".gemini", "antigravity-cli", "daemon"));
  mkdirSync(join(real, ".gemini", "config"));
  mkdirSync(join(real, "Projects"));
  writeFileSync(join(real, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"), "shared-login");
  const home = join(geminiProfileDir("gemini-test", join(root, "p")), "home");
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"), "own-login");
  assert.deepEqual(linkGeminiProfile(home, real).sort(), ["Projects", "config", "conversations"]);
  assert.equal(readFileSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"), "utf8"), "own-login");
  assert.equal(existsSync(join(home, ".gemini", "antigravity-cli", "daemon")), false);
  assert.deepEqual(linkGeminiProfile(home, real), []);
  assert.deepEqual(geminiProfileEnv("gemini-test", join(root, "p")), { HOME: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" });
  assert.throws(() => geminiProfileDir("../x"));
  const dir = geminiProfileDir("gemini-test", join(root, "p"));
  assert.equal(withGeminiProfiles([acct("gemini-test")], join(root, "p"))[0].profile, undefined);
  writeFileSync(join(dir, ".acr-signed-in"), "x");
  assert.equal(withGeminiProfiles([acct("gemini-test")], join(root, "p"))[0].profile, true);
  const cmd = geminiTerminalCommand("/p.md", "/s.json", "id1", GEMINI_MODEL, [], "gemini-test");
  assert.match(cmd, /HOME=.*AGY_CLI_FORCE_FILE_TOKEN_STORAGE='?1'? .*agy --no-server/);
  rmSync(root, { recursive: true, force: true });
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

  // Finding 10: pin to an account not allowed on the project is refused even when idle.
  const pinnedDisallowed = pickGemini(
    accounts,
    [],
    new Set(),
    { project: `${HOME}/Projects/other`, size: "s", pins: { "~/Projects/other": "gemini-a" } },
    NOW,
    HOME,
  );
  assert.equal(pinnedDisallowed.ok, false);
  if (!pinnedDisallowed.ok) assert.match(pinnedDisallowed.reason, /may not serve/);

  // Finding 10: pin specified by email or orcaId matches the locked account while a session runs.
  const activeRun = [sess("gemini-b", { terminal: "term_pin" })];
  const pinnedByEmail = pickGemini(
    accounts,
    activeRun,
    new Set(["term_pin"]),
    { project: `${HOME}/Projects/other`, size: "s", pins: { "~/Projects/other": "gemini-b@example.com" } },
    NOW,
    HOME,
  );
  assert.equal(pinnedByEmail.ok, true);
  if (pinnedByEmail.ok) {
    assert.equal(pinnedByEmail.account.id, "gemini-b");
    assert.equal(pinnedByEmail.switchAccount, false);
  }
  const pinnedByOrcaId = pickGemini(
    accounts,
    activeRun,
    new Set(["term_pin"]),
    { project: `${HOME}/Projects/other`, size: "s", pins: { "~/Projects/other": "uuid-gemini-b" } },
    NOW,
    HOME,
  );
  assert.equal(pinnedByOrcaId.ok, true);
});

test("pickGemini refuses account switching when Orca live terminals cannot be verified (Finding 3) & launch lock/headless registration (Finding 4)", () => {
  const accounts = [acct("gemini-a", { active: true }), acct("gemini-b", { active: false })];
  // gemini-a has heavy 5h load, gemini-b has 0 load, but liveTerminals is undefined (Orca timeout/truncated).
  const heavy = [sess("gemini-a", { ts: NOW - 60, size: "l" })];

  // Must keep active account without switching rather than switching to gemini-b.
  const kept = pickGemini(accounts, heavy, undefined, { project: `${HOME}/Projects/app`, size: "m" }, NOW, HOME);
  assert.equal(kept.ok, true);
  if (kept.ok) {
    assert.equal(kept.account.id, "gemini-a");
    assert.equal(kept.switchAccount, false);
  }

  // Requesting a non-active account while live terminals are unknown must be refused.
  const refusedSwitch = pickGemini(
    accounts,
    heavy,
    undefined,
    { project: `${HOME}/Projects/app`, size: "m", account: "gemini-b" },
    NOW,
    HOME,
  );
  assert.equal(refusedSwitch.ok, false);
  if (!refusedSwitch.ok) assert.match(refusedSwitch.reason, /cannot verify live Orca terminals/);

  // Finding 4: registerRunningGemini inside launch lock immediately locks concurrent picks to the active account.
  const dir = mkdtempSync(join(tmpdir(), "acr-gem-lock-"));
  try {
    const runFile = join(dir, "running.json");
    const lockFile = join(dir, "launch.lock");
    withGeminiLaunchLock(() => {
      registerRunningGemini("head-1", "gemini-a", runFile);
      const concurrent = pickGemini(
        accounts,
        [...heavy, sess("gemini-a", { id: "head-1", mode: "headless", ts: NOW })],
        new Set(),
        { project: `${HOME}/Projects/app`, size: "s" },
        NOW,
        HOME,
        loadRunningGemini(runFile),
      );
      assert.equal(concurrent.ok, true);
      if (concurrent.ok) {
        assert.equal(concurrent.account.id, "gemini-a");
        assert.equal(concurrent.switchAccount, false);
      }
    }, lockFile);
    unregisterRunningGemini("head-1", runFile);
    assert.equal(loadRunningGemini(runFile).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

  // Untrusted worktree is NOT auto-trusted even when the main project is trusted (Finding 9).
  const untrustedWt = JSON.parse(
    geminiSettings({
      project: `${HOME}/Projects/app`,
      worktreePath: "/tmp/foreign-wt",
      trusted: true,
      worktreeTrusted: false,
      existingTrusted: [`${HOME}/Projects/other`],
    }),
  );
  assert.deepEqual(untrustedWt.trustedWorkspaces, [`${HOME}/Projects/other`, `${HOME}/Projects/app`]);

  // Untrusted project is NOT added to trustedWorkspaces.
  const untrustedSettings = JSON.parse(
    geminiSettings({
      project: "/tmp/foreign-repo",
      trusted: false,
      existingTrusted: [`${HOME}/Projects/other`],
    }),
  );
  assert.deepEqual(untrustedSettings.trustedWorkspaces, [`${HOME}/Projects/other`]);

  // Finding 5: --no-server isolates the language server so ACR_ROLE=worker and ORCA_TERMINAL_HANDLE hold.
  const cmd = geminiTerminalCommand("/tmp/p.md", "/tmp/s.json", "20261219-abcdef");
  assert.ok(cmd.includes("JARVIS_CHILD=1 ACR_ROLE=worker ACR_PROVIDER=gemini"));
  assert.ok(cmd.includes(`agy --no-server --dangerously-skip-permissions --model '${GEMINI_MODEL}' --mode auto --settings '/tmp/s.json'`));
  assert.ok(cmd.includes("-i=\"$(cat '/tmp/p.md')\""));

  const cmdXhigh = geminiTerminalCommand("/tmp/p.md", "/tmp/s.json", "20261219-abcdef", "gemini-4-neon-xhigh", ["/repo/.git"]);
  assert.ok(
    cmdXhigh.includes(
      "agy --no-server --dangerously-skip-permissions --model 'gemini-4-neon-xhigh' --mode auto --settings '/tmp/s.json' --add-dir '/repo/.git'",
    ),
  );

  // Finding 1 & 5: -p=<prompt> passes prompt without swallowing --model, and --no-server isolates headless runs.
  const hArgs = geminiHeadlessArgs("/tmp/s.json", GEMINI_MODEL, "Audit docs");
  assert.deepEqual(hArgs, [
    "--no-server",
    "--dangerously-skip-permissions",
    "--model",
    GEMINI_MODEL,
    "--mode",
    "auto",
    "--output-format",
    "text",
    "--settings",
    "/tmp/s.json",
    "-p=Audit docs",
  ]);
  assert.deepEqual(geminiHeadlessArgs("/tmp/s.json", "gemini-4-carbon-high", "-leading-dash", ["/repo/.git"]), [
    "--no-server",
    "--dangerously-skip-permissions",
    "--model",
    "gemini-4-carbon-high",
    "--mode",
    "auto",
    "--output-format",
    "text",
    "--settings",
    "/tmp/s.json",
    "--add-dir",
    "/repo/.git",
    "-p=-leading-dash",
  ]);

  // Finding 1: ordinary business JSON with generic keys (`total`, `input`, `output`) must not count as tokens.
  assert.equal(parseGeminiJsonUsage(JSON.stringify({ total: 42, input: 10, output: 32 })), null);

  // Finding 9 + New 3: resolveWorktreePath extracts `path:` and `id:<repo>::<path>` directly without
  // invoking Orca, and resolves `identity:`, `name:`, `branch:`, `active` via `orca worktree show`.
  const showCalls: string[] = [];
  const fakeShow = (sel: string) => {
    showCalls.push(sel);
    if (sel === "identity:wt2:local:c6ed7538-2126-46d7-bd14-9cc7b717920a") {
      return { worktree: { path: "/Users/dev/orca-account-router" } };
    }
    if (sel === "name:hud") return { worktree: { path: "/Users/dev/hud" } };
    if (sel === "branch:mac/socle") return { worktree: { path: "/Users/dev/ryze" } };
    if (sel === "active") return { worktree: { git: { path: "/Users/dev/active-wt" } } };
    if (sel === "branch:boom") throw new Error("orca error");
    return undefined;
  };
  assert.equal(resolveWorktreePath("path:/Users/dev/p", fakeShow), "/Users/dev/p");
  assert.equal(resolveWorktreePath("id:r1::/Users/dev/wt-id", fakeShow), "/Users/dev/wt-id");
  assert.equal(resolveWorktreePath("path:", fakeShow), undefined);
  assert.equal(resolveWorktreePath("", fakeShow), undefined);
  assert.deepEqual(showCalls, [], "path: and id:<repo>::<path> must not spawn orca worktree show");
  assert.equal(resolveWorktreePath("identity:wt2:local:c6ed7538-2126-46d7-bd14-9cc7b717920a", fakeShow), "/Users/dev/orca-account-router");
  assert.equal(resolveWorktreePath("name:hud", fakeShow), "/Users/dev/hud");
  assert.equal(resolveWorktreePath("branch:mac/socle", fakeShow), "/Users/dev/ryze");
  assert.equal(resolveWorktreePath("active", fakeShow), "/Users/dev/active-wt");
  assert.equal(resolveWorktreePath("branch:boom", fakeShow), undefined);
  assert.equal(resolveWorktreePath("name:missing", fakeShow), undefined);
  assert.deepEqual(showCalls, [
    "identity:wt2:local:c6ed7538-2126-46d7-bd14-9cc7b717920a",
    "name:hud",
    "branch:mac/socle",
    "active",
    "branch:boom",
    "name:missing",
  ]);
  const wtTmp = mkdtempSync(join(tmpdir(), "acr-wt-"));
  try {
    const mainGit = join(wtTmp, "main", ".git");
    const wtGit = join(mainGit, "worktrees", "gem");
    const wtDir = join(wtTmp, "wt-gem");
    mkdirSync(wtGit, { recursive: true });
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtGit, "commondir"), "../..\n");
    writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGit}\n`);
    assert.equal(gitWorktreeCommonDir(wtDir), mainGit);
    assert.equal(gitWorktreeCommonDir(join(wtTmp, "main")), undefined);
  } finally {
    rmSync(wtTmp, { recursive: true, force: true });
  }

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

test("local daily token usage: parses agy transcripts & JSON output, syncs idempotently per account and day", () => {
  const todayIso = new Date(NOW * 1000).toISOString();
  const yesterdayIso = new Date((NOW - 86400) * 1000).toISOString();
  const todayKey = localDateKey(NOW);
  const yesterdayKey = localDateKey(NOW - 86400);

  // 1. Parse agy transcript.jsonl: deduplicates step_index and buckets per local calendar day.
  const promptText = buildGeminiPrompt("Audit tests", { project: `${HOME}/Projects/app`, agentId: "20261219-aaa111" });
  const transcriptLines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: todayIso,
      content: `<USER_REQUEST>\n${promptText}\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: yesterdayIso,
      model: "gemini-4-neon-high",
      input_tokens: 1000,
      cache_read_tokens: 2000,
      output_tokens: 500,
    }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: todayIso,
      model: "gemini-4-neon-high",
      input_tokens: 8000,
      cache_read_tokens: 12000,
      output_tokens: 580,
    }),
    // Duplicate step_index 2 should overwrite (not double count).
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: todayIso,
      model: "gemini-4-neon-high",
      input_tokens: 8000,
      cache_read_tokens: 12000,
      output_tokens: 580,
    }),
  ].join("\n");

  const parsed = parseGeminiTranscript(transcriptLines, NOW);
  assert.equal(parsed.agentId, "20261219-aaa111");
  assert.equal(parsed.byDay[yesterdayKey]?.tokens, 3500);
  assert.equal(parsed.byDay[todayKey]?.tokens, 20580);
  assert.equal(parsed.quotaError, undefined);

  // 2. Parse agy JSON & stream-json outputs.
  const jsonUsage = parseGeminiJsonUsage(
    JSON.stringify({ result: "ok", usage: { input_tokens: 1200, cache_read_tokens: 300, output_tokens: 400 } }),
  );
  assert.deepEqual(jsonUsage, { tokens: 1900, input: 1200, cacheRead: 300, output: 400 });

  const ndjsonUsage = parseGeminiJsonUsage(
    [
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 500, cache_read_tokens: 100, output_tokens: 50 }),
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 700, cache_read_tokens: 200, output_tokens: 80 }),
    ].join("\n"),
  );
  assert.deepEqual(ndjsonUsage, { tokens: 1630, input: 1200, cacheRead: 300, output: 130 });
  assert.equal(parseGeminiJsonUsage("plain text response"), null);

  // 3. Sync from local brain directory into gemini-usage.json without double counting.
  const dir = mkdtempSync(join(tmpdir(), "acr-gem-usage-"));
  try {
    const brainDir = join(dir, "brain");
    const convLogs = join(brainDir, "conv-1", ".system_generated", "logs");
    mkdirSync(convLogs, { recursive: true });
    writeFileSync(join(convLogs, "transcript.jsonl"), `${transcriptLines}\n`);

    const usageFile = join(dir, "gemini-usage.json");
    const limitsFile = join(dir, "gemini-limits.json");
    const sessions = [sess("gemini-a", { id: "20261219-aaa111", ts: NOW - 60 })];

    const first = syncGeminiUsage(sessions, NOW, { brainDir, usageFile, limitsFile });
    assert.equal(geminiTokensTodayMap(first.usage, NOW)["gemini-a"], 20580);

    // Syncing again with unchanged transcript is idempotent (still 20580, never 41160).
    const second = syncGeminiUsage(sessions, NOW + 10, { brainDir, usageFile, limitsFile });
    assert.equal(geminiTokensTodayMap(second.usage, NOW)["gemini-a"], 20580);

    // Recording a headless run on gemini-b adds to gemini-b without affecting gemini-a.
    recordGeminiTokens(
      "gemini-b",
      "session:20261219-bbb222",
      { [todayKey]: { tokens: 1900, input: 1200, cacheRead: 300, output: 400 } },
      NOW,
      {
        file: usageFile,
      },
    );
    const todayTotals = geminiTokensTodayMap(loadGeminiUsage(usageFile), NOW);
    assert.equal(todayTotals["gemini-a"], 20580);
    assert.equal(todayTotals["gemini-b"], 1900);
    assert.equal(geminiUsageLabel(todayTotals["gemini-a"]), "utilisé aujourd'hui : 20580 tokens");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("quota / rate-limit error detection marks account full for 1 hour and picker skips it", () => {
  // 1. Detection patterns: matches genuine Gemini/Antigravity rate-limit/quota errors and ignores normal text.
  assert.ok(detectGeminiQuotaError("\u001b[31mError: 429 Too Many Requests: RESOURCE_EXHAUSTED\u001b[0m"));
  assert.ok(detectGeminiQuotaError("API error (429): Quota exceeded for quota metric 'GenerateContent'"));
  assert.ok(detectGeminiQuotaError("You have exceeded your current quota, please check your plan."));
  assert.ok(detectGeminiQuotaError("Rate limit exceeded. Please try again tomorrow."));
  assert.ok(detectGeminiQuotaError("You've hit your daily usage limit for Gemini."));
  assert.equal(detectGeminiQuotaError("Quota non relevé en local (aucun appel réseau)."), undefined);
  assert.equal(detectGeminiQuotaError("detect a quota / rate-limit error in a Gemini worker's terminal"), undefined);
  assert.equal(detectGeminiQuotaError("const status = 429; // all 207 tests passed"), undefined);

  // 2. Local midnight calculation (kept for daily token-usage day keys) & 1-hour hold constant.
  assert.equal(GEMINI_FULL_HOLD_SEC, 3600);
  const midnight = nextLocalMidnight(NOW);
  const midnightDate = new Date(midnight * 1000);
  assert.ok(midnight > NOW);
  assert.ok(midnight - NOW <= 86400);
  assert.equal(midnightDate.getHours(), 0);
  assert.equal(midnightDate.getMinutes(), 0);
  assert.equal(midnightDate.getSeconds(), 0);

  const expectedUntil = NOW + GEMINI_FULL_HOLD_SEC;
  const untilHhmm = new Date(expectedUntil * 1000).toTimeString().slice(0, 5);

  // 3. Terminal & transcript detection mark the account full for 1 hour.
  const dir = mkdtempSync(join(tmpdir(), "acr-gem-limit-"));
  try {
    const limitsFile = join(dir, "gemini-limits.json");
    const brainDir = join(dir, "brain");
    const usageFile = join(dir, "gemini-usage.json");

    // (a) Terminal detection marks gemini-a full for 1 hour.
    const termSess = sess("gemini-a", { id: "20261219-term1", terminal: "term_q1", ts: NOW - 120 });
    const termHits = checkGeminiTerminalQuotaErrors(
      [termSess],
      new Set(["term_q1"]),
      NOW,
      () => ["Working...", "Error: 429 Too Many Requests: RESOURCE_EXHAUSTED"],
      limitsFile,
    );
    assert.equal(termHits.length, 1);
    assert.equal(termHits[0].account, "gemini-a");
    assert.equal(termHits[0].until, expectedUntil);

    // (b) Transcript error entry marks gemini-b full for 1 hour.
    const convLogs = join(brainDir, "conv-err", ".system_generated", "logs");
    mkdirSync(convLogs, { recursive: true });
    const promptB = buildGeminiPrompt("Run audit", { agentId: "20261219-log1" });
    const errTranscript = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(NOW * 1000).toISOString(),
        content: promptB,
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        created_at: new Date(NOW * 1000).toISOString(),
        error: "Quota exceeded for quota metric 'GenerateContent'",
      }),
    ].join("\n");
    writeFileSync(join(convLogs, "transcript.jsonl"), `${errTranscript}\n`);
    const logSess = sess("gemini-b", { id: "20261219-log1", ts: NOW - 60 });
    const synced = syncGeminiUsage([logSess], NOW, { brainDir, usageFile, limitsFile });
    assert.equal(synced.markedFull.length, 1);
    assert.equal(synced.markedFull[0].account, "gemini-b");
    assert.equal(synced.markedFull[0].until, expectedUntil);

    // 4. Picker skips full accounts during the 1-hour hold and re-enables them after 1 hour.
    const accounts = [acct("gemini-a", { active: true }), acct("gemini-b"), acct("gemini-c")];
    const fullNow = loadGeminiFull(NOW, limitsFile);
    assert.ok(fullNow["gemini-a"]);
    assert.ok(fullNow["gemini-b"]);

    // Finding 2: TUI screen false positives (commit logs, code, diffs, prose) must NEVER trip quota detection,
    // and --keep-open terminals from yesterday must NEVER re-block a freshly reset account after midnight.
    assert.equal(
      detectGeminiQuotaError(
        [
          "4bec66f feat(gemini): mark rate-limited accounts full until midnight",
          "  // when rate-limited, skip account",
          "> Check RESOURCE_EXHAUSTED handling in src/gemini.ts",
          '+  const msg = "Error: 429 Too Many Requests: RESOURCE_EXHAUSTED";',
        ].join("\n"),
        { screen: true },
      ),
      undefined,
    );
    const postMidnight = midnight + 300;
    const yesterdaySess = sess("gemini-a", { id: "20261218-old1", terminal: "term_old", ts: NOW - 120 });
    const postMidnightHits = checkGeminiTerminalQuotaErrors(
      [yesterdaySess],
      new Set(["term_old"]),
      postMidnight,
      () => ["Error: 429 Too Many Requests: RESOURCE_EXHAUSTED"],
      limitsFile,
    );
    assert.equal(postMidnightHits.length, 0, "yesterday's --keep-open terminal must not re-block today's fresh quota");
    // Repeated check on an account already full today returns no duplicate hit.
    const repeatHits = checkGeminiTerminalQuotaErrors(
      [termSess],
      new Set(["term_q1"]),
      NOW + 300,
      () => ["Error: 429 Too Many Requests: RESOURCE_EXHAUSTED"],
      limitsFile,
    );
    assert.equal(repeatHits.length, 0);

    // Finding 6: prompt fallback matches real agy transcripts carrying trailing <ADDITIONAL_METADATA> without Agent ID.
    const promptsDir = join(dir, "prompts");
    mkdirSync(promptsDir, { recursive: true });
    const legacyPrompt = "Analyse le module de facturation sans modifier aucun fichier.";
    const legacySess = sess("gemini-c", { id: "20261219-leg1", ts: NOW - 30 });
    writeFileSync(join(promptsDir, `${legacySess.id}.md`), `${legacyPrompt}\n`);
    const legacyLogs = join(brainDir, "conv-legacy", ".system_generated", "logs");
    mkdirSync(legacyLogs, { recursive: true });
    writeFileSync(
      join(legacyLogs, "transcript.jsonl"),
      `${[
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date((NOW - 25) * 1000).toISOString(),
          content: `<USER_REQUEST>\n${legacyPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-19.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel\n</USER_SETTINGS_CHANGE>`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: new Date((NOW - 20) * 1000).toISOString(),
          input_tokens: 1200,
          cache_read_tokens: 800,
          output_tokens: 150,
          content: "OK",
        }),
      ].join("\n")}\n`,
    );

    // Finding 7: unmatched non-acr conversations are recorded in `ignored` and skipped on subsequent syncs.
    const manualLogs = join(brainDir, "conv-manual", ".system_generated", "logs");
    mkdirSync(manualLogs, { recursive: true });
    writeFileSync(
      join(manualLogs, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(NOW * 1000).toISOString(),
        content: "<USER_REQUEST>\nStandalone manual chat\n</USER_REQUEST>",
      })}\n`,
    );
    const synced2 = syncGeminiUsage([logSess, legacySess], NOW, { brainDir, promptsDir, usageFile, limitsFile });
    assert.equal(geminiTokensTodayMap(synced2.usage, NOW)["gemini-c"], 2150);
    assert.ok(synced2.usage.ignored?.["conv-manual"], "unmatched non-acr conversation must be cached in ignored");
    assert.equal(synced2.usage.ignored?.["conv-legacy"], undefined);

    // Finding 8: resolveGeminiNotifyOutcome skips premature "done" when turn is still open, and preserves "blocked"
    // when refresh-facts already marked the account full for this session.
    assert.deepEqual(
      resolveGeminiNotifyOutcome({
        state: "done",
        sessionId: "20261219-open1",
        fullAccounts: {},
        turnEnd: null,
      }),
      { action: "skip", reason: "skipped: turn not closed in the transcript" },
    );
    assert.deepEqual(
      resolveGeminiNotifyOutcome({
        state: "done",
        sessionId: "20261219-log1",
        fullAccounts: fullNow,
        turnEnd: { end: "done", turn: "step:4" },
      }),
      {
        action: "notify",
        told: "blocked",
        turn: "step:4",
        quotaReason: "Quota exceeded for quota metric 'GenerateContent'",
      },
    );

    const picked = pickGemini(accounts, [], new Set(), { project: `${HOME}/Projects/app`, size: "m", fullAccounts: fullNow }, NOW, HOME);
    assert.equal(picked.ok, true);
    if (picked.ok) {
      assert.equal(picked.account.id, "gemini-c");
      assert.equal(
        picked.reason,
        `least recent Gemini load (0 launches in 24h); skipped: gemini-a full until ${untilHhmm}, gemini-b full until ${untilHhmm}`,
      );
    }

    // Forcing or pinning a full account is refused with the real expiry time.
    const forcedFull = pickGemini(
      accounts,
      [],
      new Set(),
      { project: `${HOME}/Projects/app`, size: "m", account: "gemini-a", fullAccounts: fullNow },
      NOW,
      HOME,
    );
    assert.equal(forcedFull.ok, false);
    if (!forcedFull.ok) assert.ok(forcedFull.reason.includes(`full until ${untilHhmm}`), forcedFull.reason);

    const pinnedFull = pickGemini(
      accounts,
      [],
      new Set(),
      { project: `${HOME}/Projects/app`, size: "m", pins: { "~/Projects/app": "gemini-b" }, fullAccounts: fullNow },
      NOW,
      HOME,
    );
    assert.equal(pinnedFull.ok, false);
    if (!pinnedFull.ok) assert.ok(pinnedFull.reason.includes(`pinned Gemini account "gemini-b" is marked full until ${untilHhmm}`));

    // Locked active account marked full while another session runs reports the real expiry time.
    const lockedSess = sess("gemini-a", { terminal: "term_live" });
    const lockedFull = pickGemini(
      accounts,
      [lockedSess],
      new Set(["term_live"]),
      { project: `${HOME}/Projects/app`, size: "m", fullAccounts: fullNow },
      NOW,
      HOME,
    );
    assert.equal(lockedFull.ok, false);
    if (!lockedFull.ok) assert.ok(lockedFull.reason.includes(`active Gemini account "gemini-a" is marked full until ${untilHhmm}`));

    // When every eligible account is marked full, picker refuses with the soonest expiry time.
    markGeminiAccountFull("gemini-c", NOW, "Rate limit exceeded", "20261219-c", limitsFile);
    const allFull = pickGemini(
      accounts,
      [],
      new Set(),
      { project: `${HOME}/Projects/app`, size: "m", fullAccounts: loadGeminiFull(NOW, limitsFile) },
      NOW,
      HOME,
    );
    assert.equal(allFull.ok, false);
    if (!allFull.ok) assert.ok(allFull.reason.includes(`every eligible Gemini account is full until ${untilHhmm}`), allFull.reason);

    // Still full 1 second before the 1-hour mark, then expired once 1 hour has elapsed.
    assert.equal(Object.keys(loadGeminiFull(expectedUntil - 1, limitsFile)).length, 3);
    assert.deepEqual(loadGeminiFull(expectedUntil, limitsFile), {});
    const afterOneHour = expectedUntil + 1;
    assert.deepEqual(loadGeminiFull(afterOneHour, limitsFile), {});
    const pickedAfter1h = pickGemini(
      accounts,
      [],
      new Set(),
      { project: `${HOME}/Projects/app`, size: "m", fullAccounts: loadGeminiFull(afterOneHour, limitsFile) },
      afterOneHour,
      HOME,
    );
    assert.equal(pickedAfter1h.ok, true);
    if (pickedAfter1h.ok) assert.equal(pickedAfter1h.account.id, "gemini-a");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gemini full mark expires after 1 hour and transcript sync ignores quota errors older than 1 hour", () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-gem-1h-"));
  try {
    const limitsFile = join(dir, "gemini-limits.json");
    const brainDir = join(dir, "brain");
    const usageFile = join(dir, "gemini-usage.json");
    const accounts = [acct("gemini-a", { active: true }), acct("gemini-b")];

    // 1. Direct mark expires after GEMINI_FULL_HOLD_SEC (3600 s).
    const mark = markGeminiAccountFull("gemini-a", NOW, "Quota limit reached (Gemini Teams Premium)", "20261220-1h", limitsFile);
    assert.equal(mark.until, NOW + GEMINI_FULL_HOLD_SEC);

    const beforeExpiry = NOW + GEMINI_FULL_HOLD_SEC - 1;
    assert.ok(loadGeminiFull(beforeExpiry, limitsFile)["gemini-a"]);
    const pickedBefore = pickGemini(
      accounts,
      [],
      new Set(),
      { project: `${HOME}/Projects/app`, size: "m", fullAccounts: loadGeminiFull(beforeExpiry, limitsFile) },
      beforeExpiry,
      HOME,
    );
    assert.equal(pickedBefore.ok, true);
    if (pickedBefore.ok) assert.equal(pickedBefore.account.id, "gemini-b");

    const afterExpiry = NOW + GEMINI_FULL_HOLD_SEC;
    assert.deepEqual(loadGeminiFull(afterExpiry, limitsFile), {});
    const pickedAfter = pickGemini(
      accounts,
      [],
      new Set(),
      { project: `${HOME}/Projects/app`, size: "m", fullAccounts: loadGeminiFull(afterExpiry, limitsFile) },
      afterExpiry,
      HOME,
    );
    assert.equal(pickedAfter.ok, true);
    if (pickedAfter.ok) assert.equal(pickedAfter.account.id, "gemini-a");

    // 2. Transcript sync ignores quota errors older than 1 hour (even on the same calendar day)
    //    and only marks errors whose hold is still active (at + GEMINI_FULL_HOLD_SEC > nowSec).
    const oldAt = NOW - GEMINI_FULL_HOLD_SEC - 30;
    const oldLogs = join(brainDir, "conv-old-err", ".system_generated", "logs");
    mkdirSync(oldLogs, { recursive: true });
    writeFileSync(
      join(oldLogs, "transcript.jsonl"),
      `${[
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(oldAt * 1000).toISOString(),
          content: buildGeminiPrompt("Old run", { agentId: "20261220-old" }),
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "ERROR",
          created_at: new Date(oldAt * 1000).toISOString(),
          error: "Quota limit reached (Gemini Teams Premium)",
        }),
      ].join("\n")}\n`,
    );
    const oldSess = sess("gemini-b", { id: "20261220-old", ts: oldAt - 10 });
    const syncedOld = syncGeminiUsage([oldSess], NOW, { brainDir, usageFile, limitsFile });
    assert.equal(syncedOld.markedFull.length, 0);
    assert.deepEqual(loadGeminiFull(NOW, limitsFile)["gemini-b"], undefined);

    const freshAt = NOW - 600;
    const freshLogs = join(brainDir, "conv-fresh-err", ".system_generated", "logs");
    mkdirSync(freshLogs, { recursive: true });
    writeFileSync(
      join(freshLogs, "transcript.jsonl"),
      `${[
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(freshAt * 1000).toISOString(),
          content: buildGeminiPrompt("Fresh run", { agentId: "20261220-fresh" }),
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "ERROR",
          created_at: new Date(freshAt * 1000).toISOString(),
          error: "Quota limit reached (Gemini Teams Premium)",
        }),
      ].join("\n")}\n`,
    );
    const freshSess = sess("gemini-b", { id: "20261220-fresh", ts: freshAt - 10 });
    const syncedFresh = syncGeminiUsage([oldSess, freshSess], NOW, { brainDir, usageFile, limitsFile });
    assert.equal(syncedFresh.markedFull.length, 1);
    assert.equal(syncedFresh.markedFull[0].account, "gemini-b");
    assert.equal(syncedFresh.markedFull[0].until, freshAt + GEMINI_FULL_HOLD_SEC);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkGeminiTerminalQuotaErrors does not re-mark from an unchanged screen after 1h, only on a new screen", () => {
  const dir = mkdtempSync(join(tmpdir(), "acr-gem-screen-dedup-"));
  try {
    const limitsFile = join(dir, "gemini-limits.json");
    // Pin T to local midday so T and T + 3601 are always on the same local calendar day.
    const midday = new Date(NOW * 1000);
    midday.setHours(12, 0, 0, 0);
    const T = Math.floor(midday.getTime() / 1000);

    const s = sess("gemini-a", { id: "20261220-idle1", terminal: "term_idle1", ts: T - 60 });
    const live = new Set(["term_idle1"]);
    const firstScreen = ["Working on task...", "Error: Quota limit reached (Gemini Teams Premium)"];

    // 1. Mark at T.
    const hitsT = checkGeminiTerminalQuotaErrors([s], live, T, () => firstScreen, limitsFile);
    assert.equal(hitsT.length, 1);
    assert.equal(hitsT[0].account, "gemini-a");
    assert.equal(hitsT[0].until, T + GEMINI_FULL_HOLD_SEC);

    // 2. At T + 3601 (hold expired), same unchanged screen must NOT re-mark the account.
    const tAfter = T + GEMINI_FULL_HOLD_SEC + 1;
    assert.deepEqual(loadGeminiFull(tAfter, limitsFile), {});
    const hitsUnchanged = checkGeminiTerminalQuotaErrors([s], live, tAfter, () => firstScreen, limitsFile);
    assert.equal(hitsUnchanged.length, 0);
    assert.deepEqual(loadGeminiFull(tAfter, limitsFile), {});

    // 3. Screen changes with a new quota error -> triggers a new 1-hour mark.
    const secondScreen = ["Working on task...", "Resumed after cooldown...", "Error: 429 Too Many Requests: RESOURCE_EXHAUSTED"];
    const hitsChanged = checkGeminiTerminalQuotaErrors([s], live, tAfter + 10, () => secondScreen, limitsFile);
    assert.equal(hitsChanged.length, 1);
    assert.equal(hitsChanged[0].account, "gemini-a");
    assert.equal(hitsChanged[0].until, tAfter + 10 + GEMINI_FULL_HOLD_SEC);
    assert.equal(loadGeminiFull(tAfter + 10, limitsFile)["gemini-a"]?.until, tAfter + 10 + GEMINI_FULL_HOLD_SEC);

    // 4. Transcript-first mark on another session: recording screen while hold is active prevents re-mark at T + 3601.
    const s2 = sess("gemini-b", { id: "20261220-idle2", terminal: "term_idle2", ts: T - 30 });
    const live2 = new Set(["term_idle2"]);
    markGeminiAccountFull("gemini-b", T, "Quota limit reached (Gemini Teams Premium)", s2.id, limitsFile);
    const hitsDuringHold = checkGeminiTerminalQuotaErrors([s2], live2, T + 5, () => firstScreen, limitsFile);
    assert.equal(hitsDuringHold.length, 0);
    const hitsAfterTranscriptHold = checkGeminiTerminalQuotaErrors([s2], live2, tAfter, () => firstScreen, limitsFile);
    assert.equal(hitsAfterTranscriptHold.length, 0);
    assert.equal(loadGeminiFull(tAfter, limitsFile)["gemini-b"], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dashboard and snapshot show local daily Gemini token consumption without fake remaining quotas", () => {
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
  const usageToday = { "gemini-a": 20580, "gemini-b": 0 };
  const fullUntil = NOW + GEMINI_FULL_HOLD_SEC;
  const fullHhmm = new Date(fullUntil * 1000).toTimeString().slice(0, 5);
  const fullMap = { "gemini-b": { until: fullUntil, markedAt: NOW - 30, reason: "429 RESOURCE_EXHAUSTED" } };

  // Dashboard Markdown (`acr status` & DASHBOARD.md)
  const gViews = geminiAccountViews(geminiAccounts, sessions, live, NOW, usageToday, fullMap);
  const md = renderMarkdown([], sessions, live, NOW, { gemini: gViews });
  assert.ok(md.includes("## Comptes Gemini (Antigravity)"));
  for (const m of GEMINI_MODELS) assert.ok(md.includes(m));
  assert.ok(md.includes("| gemini-a | **oui** | oui | 1 | 1 | utilisé aujourd'hui : 20580 tokens |"));
  assert.ok(md.includes(`| gemini-b | non | oui | 0 | 0 | utilisé aujourd'hui : 0 tokens (**plein jusqu'à ${fullHhmm}**) |`));

  // Snapshot for Le Hub
  const snap = buildSnapshot(claudeStates, sessions, [], live, NOW, undefined, geminiAccounts, usageToday, fullMap);
  const snapClaude = snap.accounts.find((a) => a.id === "perso");
  const snapGemA = snap.accounts.find((a) => a.id === "gemini-a");
  const snapGemB = snap.accounts.find((a) => a.id === "gemini-b");
  assert.equal(snapClaude?.provider, "claude");
  assert.equal(snapGemA?.provider, "gemini");
  assert.equal(snapGemA?.active, true);
  assert.equal(snapGemA?.agents, 1);
  assert.equal(snapGemA?.five, null);
  assert.equal(snapGemA?.seven, null);
  assert.equal(snapGemA?.tokensToday, 20580);
  assert.equal(snapGemA?.usageLabel, "utilisé aujourd'hui : 20580 tokens");
  assert.equal(snapGemA?.fullUntil, null);

  assert.equal(snapGemB?.provider, "gemini");
  assert.equal(snapGemB?.active, false);
  assert.equal(snapGemB?.tokensToday, 0);
  assert.equal(snapGemB?.usageLabel, "utilisé aujourd'hui : 0 tokens");
  assert.equal(snapGemB?.fullUntil, fullUntil);
  assert.equal(JSON.stringify(snap).includes("@example.com"), false, "snapshot must never expose emails");

  const snapAgent = snap.agents.find((a) => a.task === "Audit docs");
  assert.equal(snapAgent?.provider, "gemini");
  assert.equal(snapAgent?.model, GEMINI_MODEL);
});

test("parseGeminiTranscript ignores failed tool outputs (GENERIC), user/system entries, and null error fields (New 1)", () => {
  const todayIso = new Date(NOW * 1000).toISOString();
  const prompt = buildGeminiPrompt("Edit test file", { agentId: "20261219-new1" });

  // Failed GENERIC tool outputs, follow-up USER_INPUT, SYSTEM_MESSAGE, and DONE PLANNER_RESPONSE with error: null
  // must never trip quota detection even when their content/error mentions 429 / RESOURCE_EXHAUSTED.
  const falsePositiveTranscript = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: todayIso,
      content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 1,
      type: "GENERIC",
      status: "ERROR",
      created_at: todayIso,
      error: "Target not found: Error: 429 Too Many Requests: RESOURCE_EXHAUSTED",
      content: "edit_file failed on fixture containing Quota exceeded for quota metric 'GenerateContent'",
    }),
    JSON.stringify({
      step_index: 2,
      type: "USER_INPUT",
      status: "ERROR",
      created_at: todayIso,
      error: "429 Too Many Requests: RESOURCE_EXHAUSTED",
      content: "<USER_REQUEST>\nError: 429 Too Many Requests: RESOURCE_EXHAUSTED\n</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 3,
      type: "SYSTEM_MESSAGE",
      status: "ERROR",
      created_at: todayIso,
      error: "Rate limit exceeded",
      content: "Error: 429 Too Many Requests: RESOURCE_EXHAUSTED",
    }),
    JSON.stringify({
      step_index: 4,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: todayIso,
      error: null,
      content: "Fixed the test for Error: 429 Too Many Requests: RESOURCE_EXHAUSTED",
      input_tokens: 500,
      output_tokens: 100,
    }),
  ].join("\n");

  const parsedFalse = parseGeminiTranscript(falsePositiveTranscript, NOW);
  assert.equal(parsedFalse.quotaError, undefined);

  // syncGeminiUsage must not mark the account full for that transcript.
  const dir = mkdtempSync(join(tmpdir(), "acr-gem-new1-"));
  try {
    const brainDir = join(dir, "brain");
    const convLogs = join(brainDir, "conv-tool-err", ".system_generated", "logs");
    mkdirSync(convLogs, { recursive: true });
    writeFileSync(join(convLogs, "transcript.jsonl"), `${falsePositiveTranscript}\n`);
    const usageFile = join(dir, "gemini-usage.json");
    const limitsFile = join(dir, "gemini-limits.json");
    const s = sess("gemini-a", { id: "20261219-new1", ts: NOW - 30 });
    const synced = syncGeminiUsage([s], NOW, { brainDir, usageFile, limitsFile });
    assert.equal(synced.markedFull.length, 0);
    assert.deepEqual(loadGeminiFull(NOW, limitsFile), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Genuine PLANNER_RESPONSE ERROR and standalone ERROR_MESSAGE entries still trigger quota detection.
  const plannerErr = parseGeminiTranscript(
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "ERROR",
      created_at: todayIso,
      error: "429 Too Many Requests: RESOURCE_EXHAUSTED",
    }),
    NOW,
  );
  assert.ok(plannerErr.quotaError);

  const errorMsgEntry = parseGeminiTranscript(
    JSON.stringify({
      step_index: 2,
      type: "ERROR_MESSAGE",
      status: "DONE",
      created_at: todayIso,
      content: "You have exceeded your current quota, please check your plan.",
    }),
    NOW,
  );
  assert.ok(errorMsgEntry.quotaError);
});

test("gemini provider obeys local-only and no-credential rules", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "src", "gemini.ts"), "utf8");
  assert.doesNotMatch(src, /agy["']?\s*,?\s*\[?["']usage/, "must never invoke agy usage over the network");
  assert.doesNotMatch(src, /antigravity-accounts\/vault/, "must never read Orca's Antigravity credential vault");
});

test("withGeminiLaunchLock: longer budget, live-PID protection past staleMs, dead-PID reclaim, and cross-process serialization (New 4)", async () => {
  assert.ok(GEMINI_LAUNCH_LOCK_TIMEOUT_MS >= 30_000, "launch lock timeout must cover multiple slow orca calls");
  assert.ok(GEMINI_LAUNCH_LOCK_STALE_MS >= 60_000, "launch lock stale window must exceed worst-case hold time");
  assert.ok(GEMINI_LAUNCH_LOCK_STALE_MS > GEMINI_LAUNCH_LOCK_TIMEOUT_MS);

  const dir = mkdtempSync(join(tmpdir(), "acr-gem-lock-new4-"));
  const lockBase = join(dir, "gemini-launch");
  const lockPath = `${lockBase}.lock`;
  try {
    // 1. Records holder PID in <file>.lock while held and removes it on exit.
    let insideContent = "";
    withGeminiLaunchLock(() => {
      insideContent = readFileSync(lockPath, "utf8");
    }, lockBase);
    assert.equal(insideContent, `${process.pid}\n`);
    assert.equal(existsSync(lockPath), false);

    // 2. Live holder is NEVER evicted even when lock mtime is older than staleMs.
    writeFileSync(lockPath, `${process.pid}\n`);
    const oldTime = new Date(Date.now() - 300_000);
    utimesSync(lockPath, oldTime, oldTime);
    assert.throws(
      () => withGeminiLaunchLock(() => "must not run", lockBase, { timeoutMs: 120, staleMs: 50 }),
      /is held by another acr process/,
    );
    assert.equal(readFileSync(lockPath, "utf8"), `${process.pid}\n`, "live holder's lock must stay intact");
    rmSync(lockPath);

    // 3. Dead holder PID is reclaimed immediately even when mtime is brand new (< staleMs).
    const exited = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(exited.pid && exited.pid > 0);
    writeFileSync(lockPath, `${exited.pid}\n`);
    const reclaimed = withGeminiLaunchLock(() => "reclaimed", lockBase, { timeoutMs: 500, staleMs: 90_000 });
    assert.equal(reclaimed, "reclaimed");
    assert.equal(existsSync(lockPath), false);

    // 4. Legacy empty lock file is only reclaimed once older than staleMs.
    writeFileSync(lockPath, "");
    assert.throws(
      () => withGeminiLaunchLock(() => "must not run", lockBase, { timeoutMs: 100, staleMs: 60_000 }),
      /is held by another acr process/,
    );
    utimesSync(lockPath, oldTime, oldTime);
    assert.equal(
      withGeminiLaunchLock(() => "reclaimed-legacy", lockBase, { timeoutMs: 500, staleMs: 50 }),
      "reclaimed-legacy",
    );

    // 5. Real cross-process mutual exclusion: parent waits for child holder rather than overlapping or timing out.
    const geminiMod = join(import.meta.dirname, "..", "src", "gemini.ts");
    const traceFile = join(dir, "trace.log");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `import { appendFileSync } from "node:fs";
         const { withGeminiLaunchLock } = await import(${JSON.stringify(geminiMod)});
         withGeminiLaunchLock(() => {
           appendFileSync(${JSON.stringify(traceFile)}, "child-enter\\n");
           Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
           appendFileSync(${JSON.stringify(traceFile)}, "child-exit\\n");
         }, ${JSON.stringify(lockBase)}, { timeoutMs: 5000, staleMs: 100 });`,
      ],
      { env: { ...process.env, ACR_HOME: TEST_ACR_HOME }, stdio: "ignore" },
    );
    // Wait until the child has entered the critical section.
    const waitDeadline = Date.now() + 3000;
    while (!existsSync(traceFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(existsSync(traceFile), "child process must enter the launch lock");
    // Parent uses staleMs: 100 (< child's 250 ms hold) to prove live-PID protection across processes.
    const parentResult = withGeminiLaunchLock(
      () => {
        const seen = readFileSync(traceFile, "utf8").trim().split("\n");
        return seen;
      },
      lockBase,
      { timeoutMs: 5000, staleMs: 100 },
    );
    await new Promise<void>((resolve) => child.on("exit", () => resolve()));
    assert.deepEqual(parentResult, ["child-enter", "child-exit"], "parent must wait for child to finish without stealing its lock");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gemini dropped by Badis (gemini.off): no account is listed and a launch is refused with the reason", async () => {
  assert.equal(geminiOff(undefined), undefined);
  assert.equal(geminiOff({ pins: {} }), undefined);
  assert.match(geminiOff({ off: "q-4983b2" }) ?? "", /q-4983b2/);
  assert.deepEqual(readGeminiAccounts({ off: "q-4983b2" }), []);
  assert.deepEqual(await readGeminiAccountsAsync({ off: "q-4983b2" }), []);

  const home = mkdtempSync(join(tmpdir(), "acr-gemini-off-"));
  try {
    writeFileSync(join(home, "accounts.json"), JSON.stringify({ version: 1, accounts: [], gemini: { off: "q-4983b2" } }));
    for (const cmd of ["pick", "launch"]) {
      const r = spawnSync(process.execPath, ["src/cli.ts", cmd, "--provider", "gemini", "--project", ".", "--task", "x", "--prompt", "x"], {
        env: { ...process.env, ACR_HOME: home },
        encoding: "utf8",
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /refused: Gemini agents were dropped by Badis \(q-4983b2\)/);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
