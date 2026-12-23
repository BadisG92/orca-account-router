// Start screens of Claude Code answered by acr (answerStartupScreens): which screen it is, and
// which key (if any) to press. Screens below are copied from real terminals (see readStartupScreen).
import assert from "node:assert/strict";
import { test } from "node:test";
import { notWaiting, readStartupScreen, type StartupState, startupStep, trustAllowed } from "../src/launch.ts";

// ink-slayer's orchestrator after its resume, 2026-12-21 01:05 UTC (captured by Friday; the screen's
// tail was cut after option 1). Option 2's wording is from Claude Code 2.1.353.
const RESUME = `  /remote-control is active · Continue here, on your phone, or at https://claude.ai/code/session_x
──
  This session is 4h 50m old and 333.1k tokens.

  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.

  ❯ 1. Resume from summary (instant, recommended)
    2. Resume full session as-is`;
const RESUME_ON_2 = RESUME.replace("❯ 1.", "  1.").replace("    2. Resume full", "  ❯ 2. Resume full");

// This worktree's own launch, 2026-12-21 08:40 UTC.
const REPO_TRUST = `p2-night-restart on  feat/p2-night-restart [$] via  v26.14.0
❯ . '/var/folders/6m/x/T/orca-launch-2d536224c525ec45.sh'
─────────────────────────────────────────
 Trust this repository?
 /Users/badis/Projects/orca-account-router
 Opened from /Users/badis/orca/workspaces/orca-account-router/p2-night-restart
 Files here can run code without asking. Learn more
 ❯ No, exit
   Yes, I trust this repository
 enter to confirm · esc to cancel`;
const REPO_TRUST_YES = REPO_TRUST.replace(" ❯ No, exit\n   Yes", "   No, exit\n ❯ Yes");

const FOLDER_TRUST = ` Trust this folder?
 /Users/badis/Brain
 Files here can run code without asking.
 ❯ No, exit
   Yes, I trust this folder
 enter to confirm · esc to cancel`;

// Real idle orchestrator (le-hub, 2026-12-21 10:05, read-only capture): no /effort, no "esc to interrupt".
const READY = `⏺ Fait : le build 37 est envoyé.
──────────────────────────────────────────
❯
──────────────────────────────────────────
  Opus 5.5 · le-hub (pass-37-return-hangs) · ctx 28% · $1.36
  ⏵⏵ bypass permissions on (shift+tab to cycle)`;
// Real: idle with a background shell (media-forge support agent).
const IDLE_BACKGROUND = `──────────────────────────────────────────
❯
──────────────────────────────────────────
Opus 5.5 · cast-v5 (bench/phase0) · ctx 37% · $18.89
⏵⏵ bypass permissions on · 1 shell · ↓ to manage
`;
// Real: busy (jarvis, 2026-12-21 10:05).
const BUSY = `──────────────────────────────────────────
❯
──────────────────────────────────────────
  Opus 5.5 · ink-slayer (claude/lol-ai-coach-app-hErE0) · ctx 48% · $18.11
  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt`;
// Real: fresh start with the welcome box (orca-account-router, Claude Code 2.1.339), turn starting.
const FRESH_START = ` ▐▛███▛█   Claude Code v2.1.339
▝▜██████▀  Haiku 5.5 · Claude Max
 ▝▝   ▝▝   ~/Projects/orca-account-router
❯ Use ToolSearch with query "artifact db" and list the matching tool names, one per line. Nothing else.
✢ Tomfoolering… (running SessionStart hook · 0s)
──────────────────────────────────────────
❯
──────────────────────────────────────────
  Haiku 5.5 · orca-account-router (main) · $0.00                                    ◐ medium · /effort
  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents`;
// The same welcome box, idle (status line and footer of the real idle screens above).
const FRESH_IDLE = `${FRESH_START.split("\n").slice(0, 3).join("\n")}
──────────────────────────────────────────
❯
──────────────────────────────────────────
  Opus 5.5 · orca-account-router (main) · ctx 24% · $12.77
  ⏵⏵ bypass permissions on (shift+tab to cycle)

`;

const ROOTS = ["/Users/badis/Projects", "/Users/badis/Brain"];
const fresh = (): StartupState => ({ downs: 0, waits: 0, trusted: false, resumed: false });

test("resume screen: a resume confirms « Resume from summary » when it is selected", () => {
  const s = readStartupScreen(RESUME);
  assert.deepEqual(s, { kind: "resume", summarySelected: true, fullSelected: false, readyBelow: false });
  const st = fresh();
  assert.deepEqual(startupStep(s, true, "summary", st), { key: "enter" });
  // The same screen read again while our Enter is handled: never a second Enter.
  assert.deepEqual(startupStep(s, true, "summary", st), { wait: true });
  assert.deepEqual(startupStep(readStartupScreen(READY), true, "summary", st), { done: "ready" });
});

test("an answered trust question left above the resume choice: the resume choice is the live one", () => {
  const trustAnswered = REPO_TRUST.replace(" ❯ No, exit\n   Yes", "   No, exit\n ❯ Yes");
  const s = readStartupScreen(`${trustAnswered}\n${RESUME}`);
  assert.equal(s.kind, "resume");
  const st = fresh();
  st.trusted = true;
  assert.deepEqual(startupStep(s, true, "summary", st), { key: "enter" });
});

test("resume screen: --fresh presses nothing (no new-session option on it)", () => {
  const step = startupStep(readStartupScreen(RESUME), true, "fresh", fresh());
  assert.equal("done" in step && step.done, "blocked");
  assert.ok("report" in step && /--fresh/.test(step.report ?? ""));
});

test("resume screen: wanted option not selected presses nothing", () => {
  const s = readStartupScreen(RESUME_ON_2);
  assert.deepEqual(s, { kind: "resume", summarySelected: false, fullSelected: true, readyBelow: false });
  const step = startupStep(s, true, "summary", fresh());
  assert.equal("done" in step && step.done, "blocked");
});

test("resume screen: a start that asked for no resume presses nothing", () => {
  const step = startupStep(readStartupScreen(RESUME), true, undefined, fresh());
  assert.equal("done" in step && step.done, "blocked");
});

test("unknown screen: wait, never a key", () => {
  const s = readStartupScreen("Something new\n ❯ 1. Do it\n   2. Don't");
  assert.deepEqual(s, { kind: "unknown" });
  assert.deepEqual(startupStep(s, true, "summary", fresh()), { wait: true });
});

test("ready: a resumed start keeps looking for the resume screen 10 s after the footer", () => {
  const st = fresh();
  const s = readStartupScreen(READY);
  assert.deepEqual(startupStep(s, true, "summary", st, 1_000), { wait: true });
  assert.deepEqual(startupStep(s, true, "summary", st, 9_000), { wait: true });
  // The resume screen shows up late: answered.
  assert.deepEqual(startupStep(readStartupScreen(RESUME), true, "summary", st, 9_500), { key: "enter" });
  const st2 = fresh();
  assert.deepEqual(startupStep(s, true, "summary", st2, 1_000), { wait: true });
  assert.deepEqual(startupStep(s, true, "summary", st2, 11_000), { done: "ready" });
  assert.deepEqual(startupStep(s, true, undefined, fresh()), { done: "ready" });
});

test("repository trust screen: paths and selection are read from the screen", () => {
  assert.deepEqual(readStartupScreen(REPO_TRUST), {
    kind: "trust",
    scope: "repository",
    path: "/Users/badis/Projects/orca-account-router",
    openedFrom: "/Users/badis/orca/workspaces/orca-account-router/p2-night-restart",
    home: false,
    yesSelected: false,
    noSelected: true,
    readyBelow: false,
  });
  const yes = readStartupScreen(REPO_TRUST_YES);
  assert.ok(yes.kind === "trust" && yes.yesSelected && !yes.noSelected);
});

test("repository trust: allowed only for a repository inside trustedRoots, opened from one of its worktrees", () => {
  const s = readStartupScreen(REPO_TRUST);
  assert.equal(s.kind, "trust");
  if (s.kind !== "trust") return;
  const repoOf = (d: string) => (d.includes("orca-account-router") ? "/Users/badis/Projects/orca-account-router" : undefined);
  assert.equal(trustAllowed(s, ROOTS, repoOf), true);
  // Opened from a folder that is not a worktree of that repository, outside trustedRoots.
  assert.equal(
    trustAllowed(s, ROOTS, () => "/elsewhere"),
    false,
  );
  // Repository outside trustedRoots, even when opened from a trusted folder.
  assert.equal(trustAllowed({ ...s, path: "/tmp/repo", openedFrom: "/Users/badis/Projects/x" }, ROOTS, repoOf), false);
  assert.equal(trustAllowed({ ...s, home: true }, ROOTS, repoOf), false);
  assert.equal(trustAllowed({ ...s, path: undefined }, ROOTS, repoOf), false);
});

test("trust: arrow down from « No, exit », then Enter only once Yes is shown selected", () => {
  const rule = (x: Parameters<typeof trustAllowed>[0]) => trustAllowed(x, ROOTS, () => "/Users/badis/Projects/orca-account-router");
  const st = fresh();
  assert.deepEqual(startupStep(readStartupScreen(REPO_TRUST), rule, undefined, st), { key: "down" });
  // Not redrawn yet: wait, no second arrow and no Enter.
  assert.deepEqual(startupStep(readStartupScreen(REPO_TRUST), rule, undefined, st), { wait: true });
  assert.deepEqual(startupStep(readStartupScreen(REPO_TRUST_YES), rule, undefined, st), { key: "enter" });
  assert.deepEqual(startupStep(readStartupScreen(READY), rule, undefined, st), { done: "trusted" });
});

test("trust: Yes never shown selected after the arrow ends blocked", () => {
  const st = fresh();
  const s = readStartupScreen(FOLDER_TRUST);
  assert.deepEqual(startupStep(s, true, undefined, st), { key: "down" });
  assert.deepEqual(startupStep(s, true, undefined, st), { wait: true });
  assert.deepEqual(startupStep(s, true, undefined, st), { wait: true });
  const last = startupStep(s, true, undefined, st);
  assert.equal("done" in last && last.done, "blocked");
});

test("folder trust: both wordings, inside or outside trustedRoots", () => {
  const s = readStartupScreen(FOLDER_TRUST);
  assert.ok(s.kind === "trust" && s.scope === "folder" && s.path === "/Users/badis/Brain" && s.noSelected);
  if (s.kind !== "trust") return;
  assert.equal(
    trustAllowed(s, ROOTS, () => undefined),
    true,
  );
  assert.equal(
    trustAllowed({ ...s, path: "/tmp/x" }, ROOTS, () => undefined),
    false,
  );
  assert.deepEqual(
    startupStep({ ...s, path: "/tmp/x" }, (x) => trustAllowed(x, ROOTS, () => undefined), undefined, fresh()),
    {
      done: "needs-owner",
    },
  );
  assert.deepEqual(startupStep(s, false, undefined, fresh()), { done: "needs-owner" });
});

test("trust: a half-drawn screen (no option yet) waits before anything", () => {
  const half = readStartupScreen(" Trust this repository?\n /Users/badis/Projects/orca-account-router");
  const st = fresh();
  assert.deepEqual(startupStep(half, true, undefined, st), { wait: true });
  assert.deepEqual(startupStep(readStartupScreen(REPO_TRUST), true, undefined, st), { key: "down" });
});

test("trust: a path not read on screen falls back to the folder acr opened", () => {
  const s = readStartupScreen(REPO_TRUST);
  if (s.kind !== "trust") return assert.fail();
  const repoOf = (d: string) =>
    d.startsWith("/Users/badis/orca/workspaces/orca-account-router/") ? "/Users/badis/Projects/orca-account-router" : undefined;
  // "Opened from" wrapped and cut short: the launch's own folder proves the worktree.
  const cut = { ...s, openedFrom: "/Users/badis/orca/workspaces/orca-acc" };
  assert.equal(trustAllowed(cut, ROOTS, repoOf), false);
  assert.equal(trustAllowed(cut, ROOTS, repoOf, "/Users/badis/orca/workspaces/orca-account-router/p2-night-restart"), true);
  const folder = { ...s, scope: "folder" as const, path: undefined, openedFrom: undefined };
  assert.equal(trustAllowed(folder, ROOTS, repoOf, "/Users/badis/Projects/x"), true);
  assert.equal(trustAllowed(folder, ROOTS, repoOf, "/tmp/x"), false);
});

test("trust: the screen must be about the folder acr opened (a wrapped path cut short never matches)", () => {
  const s = readStartupScreen(FOLDER_TRUST);
  if (s.kind !== "trust") return assert.fail();
  const none = () => undefined;
  assert.equal(trustAllowed(s, ROOTS, none, "/Users/badis/Brain"), true);
  assert.equal(trustAllowed(s, ROOTS, none, "/Users/badis/Projects/other"), false);
  // "/Users/badis/Projects" + "-evil/x" wrapped on the next line.
  const cut = { ...s, path: "/Users/badis/Projects" };
  assert.equal(trustAllowed(cut, ROOTS, none, "/Users/badis/Projects-evil/x"), false);
  const repo = readStartupScreen(REPO_TRUST);
  if (repo.kind !== "trust") return assert.fail();
  const wt = "/Users/badis/orca/workspaces/orca-account-router/p2-night-restart";
  const repoOf = (d: string) => (d === wt ? "/Users/badis/Projects/orca-account-router" : undefined);
  assert.equal(trustAllowed(repo, ROOTS, repoOf, wt), true);
  assert.equal(trustAllowed({ ...repo, path: "/Users/badis/Projects" }, ROOTS, repoOf, wt), false);
});

test("after our answer, a dialog left on screen above the started agent counts as ready", () => {
  const st = fresh();
  st.trusted = true;
  const after = `${FOLDER_TRUST.replace(" ❯ No, exit\n   Yes", "   No, exit\n ❯ Yes")}\n${READY}`;
  const s = readStartupScreen(after);
  assert.ok(s.kind === "trust" && s.readyBelow);
  assert.deepEqual(startupStep(s, true, undefined, st), { done: "trusted" });
  // Not answered by us: the dialog is not ready, whatever is drawn below it.
  assert.equal(Object.hasOwn(startupStep(s, false, undefined, fresh()), "done"), true);
  const r = readStartupScreen(`${RESUME}\n${READY}`);
  assert.ok(r.kind === "resume" && r.readyBelow);
  const rs = fresh();
  assert.deepEqual(startupStep(r, true, "summary", rs), { key: "enter" });
  assert.deepEqual(startupStep(r, true, "summary", rs), { done: "ready" });
  assert.equal(r.kind === "resume" && r.readyBelow, true);
});

test("ready: real footers at the bottom of the screen (idle, background task, busy, fresh start)", () => {
  for (const screen of [READY, IDLE_BACKGROUND, BUSY, FRESH_START, FRESH_IDLE])
    assert.deepEqual(readStartupScreen(screen), { kind: "ready" });
});

test("ready: footer words in the transcript above the bottom lines do not count", () => {
  const quoted = `⏺ The footer said "esc to interrupt" and "(shift+tab to cycle)" earlier.
  ⏵⏵ bypass permissions on (shift+tab to cycle)
Something else is drawn now
 ❯ 1. Do it
   2. Don't`;
  assert.deepEqual(readStartupScreen(quoted), { kind: "unknown" });
});

test("after a trust answer, the real idle footer below the old dialog is ready", () => {
  const after = `${FOLDER_TRUST.replace(" ❯ No, exit\n   Yes", "   No, exit\n ❯ Yes")}\n${READY}`;
  const s = readStartupScreen(after);
  assert.ok(s.kind === "trust" && s.readyBelow);
});

// Orca reported « waiting » seconds after these launches (2026-12-21) while the agents worked: the
// orchestrator was told « attend une réponse » for nothing. What their screens can show then.
test("notWaiting: a start screen during the launch or a running turn is a false alarm", () => {
  assert.equal(notWaiting(REPO_TRUST, true), true, "trust screen: acr answers it at launch");
  assert.equal(notWaiting(FOLDER_TRUST, true), true);
  assert.equal(notWaiting(RESUME, true), true);
  assert.equal(notWaiting(BUSY, true), true);
  assert.equal(notWaiting(BUSY, false), true);
  assert.equal(notWaiting(`${REPO_TRUST_YES}\n${BUSY}`, true), true, "answered trust screen left above a running turn");
  // The agent's own words quoting a dialog sit above the spinner.
  assert.equal(notWaiting(`⏺ Do you want to keep the old API? I'll assume yes.\n${BUSY}`, false), true);
  const defaultMode = "⏺ Allow writes there? Yes.\n✻ Thinking… (12s · esc to interrupt)\n╭────╮\n│ >  │\n╰────╯";
  assert.equal(notWaiting(defaultMode, false), true, "default mode: spinner above the input box");
});

test("notWaiting: a start screen left for Badis after the launch, or already answered, keeps the alert", () => {
  assert.equal(notWaiting(FOLDER_TRUST, false), false, "outside trustedRoots: still there after acr gave up");
  assert.equal(notWaiting(RESUME, false), false);
  assert.equal(notWaiting(`${REPO_TRUST_YES}\n${READY}`, true), false, "answered, the agent is up below it");
});

// 2026-12-21 10:40 UTC: a code-review sub-agent's Bash command waited for permission (true alert).
const BASH_PERMISSION = `⏺ Task(Review the diff)
  ⎿  Bash(git diff main...HEAD --stat)
──────────────────────────────────────────
 Bash command

   git diff main...HEAD --stat
   Show the branch's changes

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for git diff commands in /Users/badis/dotfiles
   3. No, and tell Claude what to do differently (esc)
 Esc to cancel · Tab to amend`;

test("notWaiting: a dialog on screen, or a screen not understood, keeps the alert", () => {
  const no = (screen: string) => assert.equal(notWaiting(screen, true), false, screen);
  no(BASH_PERMISSION);
  no(`${REPO_TRUST_YES}\n${BUSY}\n${BASH_PERMISSION}`);
  const mcp =
    " Tool use\n Claude Artifacts — Delete this artifact Tool: (MCP)\n Do you want to proceed?\n ❯ No\n   Yes\n Tab to amend · ctrl+x r to report unwanted prompt · Esc to cancel";
  no(mcp);
  const plan =
    " Ready to code?\n Would you like to proceed?\n ❯ 1. Yes, and auto-accept edits\n   2. Yes, and manually approve edits\n   3. No, keep planning";
  no(plan);
  const question =
    "  Ask · Couleur\n  Quelle couleur préfères-tu ?\n  ❯ 1. Rouge\n    2. Bleu\n  ↑/↓ to navigate · Enter to select · Esc to cancel";
  no(question);
  no(READY);
  no("");
  no(" Enter the code shown in your browser\n > ");
  // An old spinner line far above a dialog acr does not know is not the live footer.
  no(`✻ Working… (esc to interrupt)\n${"⏺ ligne\n".repeat(8)} Claude needs your permission to open a URL\n ❯ 1. Open\n   2. Cancel`);
});

test("an agent put back on its full account resumes the whole session: down, then Enter once it is selected", () => {
  const st: StartupState = { downs: 0, waits: 0, trusted: false, resumed: false };
  assert.deepEqual(startupStep(readStartupScreen(RESUME), true, "full", st), { key: "down" });
  assert.deepEqual(startupStep(readStartupScreen(RESUME), true, "full", st), { wait: true }, "not drawn yet: no second arrow");
  assert.deepEqual(startupStep(readStartupScreen(RESUME_ON_2), true, "full", st), { key: "enter" });
});
