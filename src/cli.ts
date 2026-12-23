import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyAnswer, deliverAnswer, heldTerminals, holdTerminal, typeInto } from "./actions.ts";
import {
  admission,
  liveItems,
  loadQueue,
  nextToStart,
  pidAlive,
  QUEUE_PROMPTS,
  type Queued,
  readLoad,
  replayArgs,
  replayEnv,
  START_GAP,
  savePrompt,
  updateQueue,
} from "./admission.ts";
import { orchTranscript } from "./agent-state.ts";
import {
  type Answerer,
  type Approval,
  askerFolder,
  infoText,
  loadApprovals,
  loadRoles,
  newApproval,
  notAQuestion,
  parseOptions,
  pendingApprovals,
  projectOf,
  questionText,
  roleFor,
  saveRoles,
  staleCheckDay,
  staleQuestions,
  staleText,
  undeliveredAnswers,
  updateApprovals,
  withdrawApproval,
  withLock,
} from "./approvals.ts";
import { accountBurns, burnAlertText, mechanicalModel } from "./burn.ts";
import { writeDashboard } from "./dashboard.ts";
import { refreshFacts } from "./facts.ts";
import { forceAllowed, freezeBlocks, loadFreeze, lookApproved, saveFreeze } from "./freeze.ts";
import { EYE_MODEL, type Eye, freshEye } from "./fresh-eye.ts";
import {
  checkGeminiStartup,
  checkGeminiTerminalQuotaErrors,
  detectGeminiQuotaError,
  GEMINI_MODELS,
  geminiOff,
  geminiTokensTodayMap,
  launchGeminiTerminal,
  loadGeminiFull,
  loadRunningGemini,
  localDateKey,
  markGeminiAccountFull,
  parseGeminiJsonUsage,
  parseProvider,
  pickGemini,
  readGeminiAccounts,
  recordGeminiTokens,
  refreshGeminiProfiles,
  registerRunningGemini,
  resolveGeminiNotifyOutcome,
  resolveModel,
  resolveWorktreePath,
  runGeminiHeadless,
  selectGeminiAccount,
  syncGeminiUsage,
  unregisterRunningGemini,
  validateGeminiEffort,
  withGeminiLaunchLock,
} from "./gemini.ts";
import {
  AGY_BRAIN_DIR,
  agyTurnRunningOnScreen,
  findGeminiTranscript,
  geminiLastMessages,
  geminiLastTurnEnd,
  waitForGeminiTurnEnd,
} from "./gemini-transcript.ts";
import { backgroundOnScreen, lastTypedShows, turnRunningOnScreen } from "./hub.ts";
import { hubCommand } from "./hub-cli.ts";
import {
  answerStartupScreens,
  changesCode,
  defaultEffort,
  dialogShown,
  dialogText,
  discoverAccounts,
  isIdle,
  isTrusted,
  launchTerminal,
  liveTerminals,
  newSessionId,
  notWaiting,
  orca,
  parseEffort,
  readLiveTerminals,
  readStartupScreen,
  resumeCommand,
  runHeadless,
  type StartupOutcome,
  screenText,
  startScreenCovered,
  startupAlert,
  type TrustRule,
  terminalPlace,
  trustAllowed,
} from "./launch.ts";
import { hasModelLimit, limitsFor, modelLimitFull } from "./limits.ts";
import { addEye, condemned, eyePoints, LOOKS, type Look, lookNote, makeLook, refusal, sha256, signedLook, signLook } from "./look.ts";
import { refreshMediaBehind, refreshMediaOnce } from "./media-refresh.ts";
import { autoMoveAllowed, limitOnScreen, moveTargets, resumeModel, workerPid } from "./move.ts";
import { type MoveResult, type MoverDeps, moveAgent, type Running } from "./mover.ts";
import {
  askReminderText,
  desiredAccount,
  fallbackModel,
  followRoles,
  groupedText,
  loadOrchestrators,
  modelSwitchNote,
  modelSwitchText,
  newOrchestrator,
  notificationText,
  notificationWaits,
  notifyTarget,
  orchestratorAccount,
  parseEnv,
  questionLine,
  saveOrchestrators,
  splitArgs,
  startTerminal,
  unaskedQuestion,
} from "./orchestrator.ts";
import { withLoads } from "./pace.ts";
import { effectivePct, eligible, pick } from "./pick.ts";
import { brokenMedia, discardCopies, freezeMedia, sweepCopies } from "./question-media.ts";
import { launchAllowed } from "./roles.ts";
import { currentSnapshot, readAgentStates, recordSample, replaceAgentState, writeAgentState } from "./snapshot.ts";
import {
  claudeStatus,
  fridayDue,
  fridayText,
  knownDegraded,
  readFailures,
  recordFailure,
  STATUS_TTL,
  saveStatus,
  statusNote,
} from "./status.ts";
import {
  accountStates,
  CONFIG_FILE,
  DATA,
  ensureData,
  HOME,
  loadConfig,
  logSession,
  readSessionLog,
  readSessions,
  writeAtomic,
} from "./store.ts";
import {
  accountLimit,
  backgroundRunning,
  findByPrompt,
  findBySessionId,
  lastApiError,
  lastMessages,
  lastModel,
  lastTurnEnd,
  modelLimit,
} from "./transcript.ts";
import type { Account, AccountState, Effort, Orchestrator, PickRequest, Provider, Session, Size } from "./types.ts";
import { checkVideo, MAX_VIDEOS, probeVideo } from "./video.ts";

// A value that starts with a dash (--extra-args "--channels x") must be glued to its option for
// parseArgs: rewrite "--extra-args V" as "--extra-args=V".
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length - 1; i++) {
  if (argv[i] === "--extra-args") argv.splice(i, 2, `--extra-args=${argv[i + 1]}`);
}

const { positionals, values: v } = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    project: { type: "string" },
    task: { type: "string" },
    prompt: { type: "string" },
    "prompt-file": { type: "string" },
    provider: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    size: { type: "string", default: "m" },
    account: { type: "string" },
    worktree: { type: "string" },
    budget: { type: "string" },
    terminal: { type: "string" },
    pane: { type: "string" },
    slug: { type: "string" },
    force: { type: "boolean", default: false },
    state: { type: "string" },
    session: { type: "string" },
    json: { type: "boolean", default: false },
    options: { type: "string" },
    critical: { type: "boolean", default: false },
    badis: { type: "boolean", default: false },
    by: { type: "string" },
    pending: { type: "boolean", default: false },
    "extra-args": { type: "string" },
    env: { type: "string", multiple: true },
    image: { type: "string", multiple: true },
    video: { type: "string", multiple: true },
    ref: { type: "string", multiple: true },
    "no-ref": { type: "string" },
    codes: { type: "string" },
    compared: { type: "string" },
    defects: { type: "string" },
    answer: { type: "string", multiple: true },
    agent: { type: "string" },
    written: { type: "string" },
    reset: { type: "string" },
    run: { type: "boolean" },
    mechanical: { type: "boolean" },
    fresh: { type: "boolean" },
    "when-idle": { type: "boolean" },
    from: { type: "string" },
    host: { type: "string" },
    port: { type: "string" },
    "key-id": { type: "string" },
    team: { type: "string" },
    replaces: { type: "string" },
    until: { type: "string" },
    allow: { type: "string", multiple: true },
    off: { type: "boolean", default: false },
    approved: { type: "string" },
    reason: { type: "string" },
    detail: { type: "string" },
    "detail-file": { type: "string" },
    wait: { type: "boolean", default: false },
  },
});

const now = () => Math.floor(Date.now() / 1000);
const fail = (msg: string): never => {
  console.error(`acr: ${msg}`);
  process.exit(1);
};

function providerOption(): Provider {
  try {
    return parseProvider(v.provider as string | undefined);
  } catch (e) {
    return fail((e as Error).message);
  }
}

/** Stop here when Badis dropped Gemini agents (`gemini.off`), before anything is queued or picked. */
function refuseGeminiOff(): void {
  const off = geminiOff(loadConfig().gemini);
  if (off) fail(`refused: ${off}`);
}

function request(provider: Provider = "claude"): PickRequest {
  if (!v.project) fail("--project is required");
  const project = realpathSync(resolve(v.project as string));
  if (!["s", "m", "l"].includes(v.size as string)) fail("--size must be s, m or l");
  let model: string;
  try {
    model = resolveModel(provider, v.model as string | undefined);
  } catch (e) {
    return fail((e as Error).message);
  }
  return { project, model, size: v.size as Size, account: v.account };
}

/** The validated --effort, or undefined when it was not given (claude then runs at its default). */
function effortOption(): Effort | undefined {
  if (v.effort === undefined) return undefined;
  try {
    return parseEffort(v.effort);
  } catch (e) {
    return fail((e as Error).message);
  }
}

function promptText(): string {
  if (v.prompt) return v.prompt;
  if (v["prompt-file"]) return readFileSync(v["prompt-file"], "utf8");
  return fail("--prompt or --prompt-file is required");
}

function refresh(opts: { skipGemini?: boolean } = {}): void {
  try {
    const cfg = loadConfig();
    const sessions = readSessions();
    const t = now();
    // Finding 7: skip synchronous `orca account list` + brain scan during Orca's 1.5 s `acr route` hook.
    const geminiAccounts = opts.skipGemini ? [] : readGeminiAccounts(cfg.gemini);
    let usageToday: Record<string, number> | undefined;
    if (geminiAccounts.length) {
      try {
        usageToday = geminiTokensTodayMap(syncGeminiUsage(sessions, t).usage, t);
      } catch {
        // transcript sync is best-effort
      }
    }
    writeDashboard(accountStates(cfg, sessions), sessions, liveTerminals(), t, geminiAccounts, usageToday, loadGeminiFull(t));
  } catch {
    // the dashboard is a convenience; never let it break a launch
  }
}

/**
 * Choose the account. With `readModelLimits` (acr launch/run/pick, not Orca's launch hook), a model
 * with its own weekly limit (Fable) first gets each eligible account's reading (cached an hour), so
 * an account whose Fable is full is not chosen for it.
 */
function choose(req: PickRequest, readModelLimits = false) {
  const cfg = loadConfig();
  const sessions = readSessions();
  const states = withLoads(accountStates(cfg, sessions), sessions, now());
  if (readModelLimits && !req.account && hasModelLimit(req.model)) req = { ...req, ...modelLimitsFor(states, req) };
  const r = pick(cfg, states, req, now(), HOME);
  const skipped = Object.entries(req.modelFull ?? {}).map(([id, why]) => `${id} ${why}`);
  return r.ok && skipped.length ? { ...r, reason: `${r.reason}; skipped, ${req.model} limit full: ${skipped.join(", ")}` } : r;
}

/**
 * The requested model's own weekly limit on each eligible signed-in account: full ones with why
 * ("Fable 100 %"), and every reading, which counts instead of the account's week when fuller.
 */
function modelLimitsFor(states: AccountState[], req: PickRequest): Pick<PickRequest, "modelFull" | "modelWeek"> {
  const modelFull: Record<string, string> = {};
  const modelWeek: NonNullable<PickRequest["modelWeek"]> = {};
  for (const s of states) {
    if (!s.loggedIn || !eligible(s.account, req, HOME)) continue;
    const limits = limitsFor(s.account.id, s.account.configDir, now()).limits;
    const full = modelLimitFull(limits, req.model, now());
    if (full) modelFull[s.account.id] = `${full.name} ${Math.round(full.pct)} %`;
    const own = limits.find((l) => req.model.toLowerCase().includes(l.name.toLowerCase()));
    if (own) modelWeek[s.account.id] = { usedPct: own.pct, resetsAt: own.resetsAt };
  }
  return { modelFull, modelWeek };
}

function cmdInit(): void {
  ensureData();
  const existing = existsSync(CONFIG_FILE) ? loadConfig() : undefined;
  const cfg = discoverAccounts(existing);
  writeAtomic(CONFIG_FILE, `${JSON.stringify(cfg, null, 2)}\n`);
  console.log(`${CONFIG_FILE}: ${cfg.accounts.map((a) => `${a.id} (${a.role})`).join(", ")}`);
  const gemini = readGeminiAccounts(cfg.gemini);
  if (gemini.length) console.log(`Antigravity (from Orca): ${gemini.map((a) => `${a.id}${a.active ? " [active]" : ""}`).join(", ")}`);
  refresh();
}

function cmdStatus(): void {
  const cfg = loadConfig();
  const sessions = readSessions();
  const states = accountStates(cfg, sessions);
  const live = liveTerminals();
  const t = now();
  const geminiAccounts = readGeminiAccounts(cfg.gemini);
  let usageToday: Record<string, number> | undefined;
  if (geminiAccounts.length) {
    try {
      usageToday = geminiTokensTodayMap(syncGeminiUsage(sessions, t).usage, t);
    } catch {
      // best-effort sync
    }
  }
  writeDashboard(states, sessions, live, t, geminiAccounts, usageToday, loadGeminiFull(t));
  const queue = loadQueue();
  if (v.json) {
    const dash = JSON.parse(readFileSync(`${CONFIG_FILE.replace(/accounts\.json$/, "")}dashboard.json`, "utf8"));
    console.log(JSON.stringify({ ...dash, queue }, null, 2));
    return;
  }
  console.log(readFileSync(`${CONFIG_FILE.replace(/accounts\.json$/, "")}DASHBOARD.md`, "utf8"));
  if (queue.length) console.log(`## En file (${queue.length})\n${queue.map(queueLine).join("\n")}`);
}

const queueLine = (q: Queued) =>
  `- ${q.id} « ${q.task} » (${q.project.split("/").pop()}, ${q.mode}) depuis ${new Date(q.ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })} : ${q.reason}`;

function cmdPick(): void {
  const provider = providerOption();
  const req = request(provider);
  if (provider === "gemini") {
    try {
      validateGeminiEffort(v.effort as string | undefined, req.model);
    } catch (e) {
      fail((e as Error).message);
    }
    refuseGeminiOff();
    const cfg = loadConfig();
    const t = now();
    const r = pickGemini(
      readGeminiAccounts(cfg.gemini),
      readSessions(),
      readLiveTerminals(),
      { project: req.project, size: req.size, account: req.account, pins: cfg.gemini?.pins, fullAccounts: loadGeminiFull(t) },
      t,
      HOME,
      loadRunningGemini(),
    );
    if (v.json) {
      console.log(
        JSON.stringify(
          r.ok
            ? {
                ok: true,
                provider,
                account: r.account.id,
                orcaId: r.account.orcaId,
                model: req.model,
                switchAccount: r.switchAccount,
                reason: r.reason,
              }
            : r,
        ),
      );
    } else console.log(r.ok ? `${r.account.id}: ${r.reason} (model ${req.model})` : `refused: ${r.reason}`);
    if (!r.ok) process.exit(2);
    return;
  }
  const effort = effortOption() ?? defaultEffort(req.model);
  const r = choose(req, true);
  if (v.json) {
    console.log(JSON.stringify(r.ok ? { ok: true, account: r.account.id, configDir: r.account.configDir, reason: r.reason, effort } : r));
  } else console.log(r.ok ? `${r.account.id}: ${r.reason}${effort ? ` (effort ${effort})` : ""}` : `refused: ${r.reason}`);
  if (!r.ok) process.exit(2);
}

function cmdLaunch(headless: boolean): void {
  const provider = providerOption();
  const req = request(provider);
  if (provider === "gemini") {
    try {
      validateGeminiEffort(v.effort as string | undefined, req.model);
    } catch (e) {
      fail((e as Error).message);
    }
    if (v.mechanical) fail(`--mechanical uses Sonnet (Claude); Gemini agents only run ${GEMINI_MODELS.join(", ")}`);
  }
  const effort = provider === "claude" ? (effortOption() ?? defaultEffort(req.model)) : undefined;
  const allowed = launchAllowed(process.env, req.project);
  if (!allowed.ok) fail(allowed.reason);
  const frozen = freezeBlocks(
    loadFreeze(),
    req.project,
    v.approved as string | undefined,
    loadApprovals(),
    provider,
    v.account as string | undefined,
  );
  if (!frozen.ok) fail(`refused: ${frozen.reason}`);
  if (v.force) {
    const force = forceAllowed(process.env, v.approved as string | undefined, loadApprovals());
    if (!force.ok) fail(`refused: ${force.reason}`);
  }
  const task = (v.task as string) ?? fail("--task is required (a short title)");
  const prompt = promptText();
  if (provider === "gemini") refuseGeminiOff();
  // Admission: no new agent while the Mac is saturated (admission.ts). A replay from the queue was
  // already admitted by `acr queue drain`; --force (Badis) skips the check.
  const fromQueue = process.env.ACR_FROM_QUEUE;
  delete process.env.ACR_FROM_QUEUE; // never passed on to the agent
  if (!v.force && !fromQueue) {
    const wait = waitReason();
    if (wait && !headless) {
      queueLaunch(req, task, prompt, wait, provider);
      return;
    }
    if (wait) waitInQueue(req, task, prompt, wait, provider);
  }
  if (provider === "gemini") {
    launchGemini(headless, req, task, prompt);
    return;
  }
  let r = choose(req, true);
  if (!r.ok) fail(`refused: ${r.reason}`);
  if (!r.ok) return;
  // A task marked mechanical (builds, screenshots, TestFlight checks) runs in Sonnet; code stays
  // on the model asked for (burn.ts mechanicalModel).
  if (v.mechanical) {
    const slower = mechanicalModel(req.model);
    if (slower) {
      r = { ...r, reason: `${r.reason}; mechanical task in ${slower}` };
      req.model = slower;
    }
  }
  const id = newSessionId();
  const session: Session = {
    id,
    ts: now(),
    provider: "claude",
    account: r.account.id,
    project: req.project,
    task,
    model: req.model,
    effort,
    size: req.size,
    mode: headless ? "headless" : "terminal",
    reason: r.reason,
    // An orchestrator's own terminal: it is told when this agent finishes (acr notify).
    parent: process.env.ACR_ROLE === "orchestrator" ? process.env.ORCA_TERMINAL_HANDLE : undefined,
  };
  // Code tasks review their own diff before reporting (launch.ts changesCode, REVIEW_RULE).
  const review = changesCode(req.model, Boolean(v.mechanical));
  if (headless) {
    logSession(session);
    refresh();
    const budget = v.budget ? Number(v.budget) : undefined;
    const run = () =>
      runHeadless({ account: r.account, model: req.model, effort, prompt, project: req.project, budgetUsd: budget, review });
    let out = run();
    // Failed: if Claude itself is down (status.claude.com), wait for it on the same account and try once more.
    if (!out.ok && waitOutIncident(id, `sous-tâche « ${task} »`)) out = run();
    console.log(out.output);
    if (!out.ok) process.exit(1);
    return;
  }
  session.terminal = launchTerminal({
    account: r.account,
    model: req.model,
    effort,
    prompt,
    id,
    title: `[${r.account.id}] ${task}`.slice(0, 60),
    worktree: (v.worktree as string) ?? `path:${req.project}`,
    review,
  });
  if (session.terminal) Object.assign(session, terminalPlace(session.terminal));
  logSession(session);
  refresh();
  writeStartupRecord(session.id, `pending ${now()}`);
  const trust = session.terminal
    ? answerStartupScreens(session.terminal, rootsRule(loadConfig().trustedRoots, session.cwd ?? req.project))
    : "ready";
  recordStartupOutcome(session, trust);
  if (trust === "needs-owner")
    console.error(`acr: ${req.project} (or its repository) is outside trustedRoots; answer Claude Code's trust question in Orca`);
  if (trust === "blocked") console.error(`acr: terminal ${session.terminal} shows a start screen acr does not answer; check it in Orca`);
  if (trust === "timeout") console.error(`acr: could not confirm the agent started; check terminal ${session.terminal}`);
  if (v.json) console.log(JSON.stringify({ ...session, trust }));
  else console.log(`${id} on ${r.account.id} (${r.reason}); terminal ${session.terminal || "?"}`);
}

function launchGemini(headless: boolean, req: PickRequest, task: string, prompt: string): void {
  const cfg = loadConfig();
  const id = newSessionId();
  const trusted = isTrusted(req.project, cfg.trustedRoots);
  const worktree = (v.worktree as string) ?? `path:${req.project}`;
  // Resolve the worktree path outside the launch lock so `orca worktree show` does not extend lock hold time.
  const worktreePath = headless ? undefined : resolveWorktreePath(worktree);

  // Findings 3 & 4: serialize pick -> selectAccount -> start/register under a lock, and use
  // readLiveTerminals() (never silent empty Set on Orca timeout) so concurrent launches cannot
  // switch Antigravity accounts out from under a running session.
  const started = withGeminiLaunchLock(() => {
    const sessions = readSessions();
    const live = readLiveTerminals();
    const t = now();
    const r = pickGemini(
      readGeminiAccounts(cfg.gemini),
      sessions,
      live,
      { project: req.project, size: req.size, account: req.account, pins: cfg.gemini?.pins, fullAccounts: loadGeminiFull(t) },
      t,
      HOME,
      loadRunningGemini(),
    );
    if (!r.ok) return { ok: false as const, reason: r.reason };
    if (r.switchAccount) selectGeminiAccount(r.account);
    const session: Session = {
      id,
      ts: t,
      provider: "gemini",
      account: r.account.id,
      project: req.project,
      task,
      model: req.model,
      size: req.size,
      mode: headless ? "headless" : "terminal",
      reason: r.reason,
      ...(r.account.profile ? { geminiProfile: true } : {}),
      parent: process.env.ACR_ROLE === "orchestrator" ? process.env.ORCA_TERMINAL_HANDLE : undefined,
    };
    if (headless) {
      // Register PID in gemini-running.json BEFORE releasing the lock and before refresh() runs.
      registerRunningGemini(id, r.account.id, undefined, !!r.account.profile);
      logSession(session);
      return { ok: true as const, account: r.account, reason: r.reason, session };
    }
    session.terminal = launchGeminiTerminal({
      prompt,
      id,
      title: `[${r.account.id}] ${task}`.slice(0, 60),
      project: req.project,
      worktree,
      worktreePath,
      trusted,
      trustedRoots: cfg.trustedRoots,
      model: req.model,
      profile: r.account.profile ? r.account.id : undefined,
    });
    if (session.terminal) Object.assign(session, terminalPlace(session.terminal));
    logSession(session);
    return { ok: true as const, account: r.account, reason: r.reason, session };
  });

  if (!started.ok) {
    fail(`refused: ${started.reason}`);
    return;
  }

  const { account, reason, session } = started;
  if (headless) {
    let out: { ok: boolean; output: string; stderr: string };
    try {
      refresh();
      out = runGeminiHeadless({
        id,
        account,
        prompt,
        project: req.project,
        trusted,
        model: req.model,
        alreadyRegistered: true,
      });
    } finally {
      unregisterRunningGemini(id);
    }
    const finishedAt = now();
    const quotaErr = detectGeminiQuotaError(out.stderr) ?? (!out.ok ? detectGeminiQuotaError(out.output) : undefined);
    if (quotaErr) markGeminiAccountFull(account.id, finishedAt, quotaErr, id);
    const jsonCounts = parseGeminiJsonUsage(out.output);
    if (jsonCounts) recordGeminiTokens(account.id, `session:${id}`, { [localDateKey(finishedAt)]: jsonCounts }, finishedAt);
    try {
      syncGeminiUsage(readSessions(), finishedAt);
    } catch {
      // best-effort local transcript sync
    }
    refresh();
    console.log(out.output);
    if (!out.ok) process.exit(1);
    return;
  }
  refresh();
  const trust = session.terminal ? checkGeminiStartup(session.terminal) : "ready";
  if (trust === "needs-owner") console.error(`acr: ${req.project} is outside trustedRoots; answer Antigravity's trust prompt in Orca`);
  if (trust === "timeout") console.error(`acr: could not confirm the Gemini agent started; check terminal ${session.terminal}`);
  if (v.json) console.log(JSON.stringify({ ...session, trust }));
  else console.log(`${id} on ${account.id} (${reason}); terminal ${session.terminal || "?"}`);
}

// --- weekly pace (burn.ts) ---------------------------------------------------------------------

/**
 * Each tick: accounts that will run out of their week before its reset at the last 24 h's pace.
 * Friday tells Badis once per account and per weekly window, in one message for all new ones.
 */
function warnBurn(): void {
  const t = now();
  const states = accountStates(loadConfig());
  const pct = (x: string) => {
    const w = states.find((s) => s.account.id === x)?.usage?.sevenDay;
    return w ? effectivePct(w, t) : null;
  };
  const burns = accountBurns(states, pct, t);
  const seen = readNotified(NOTIFIED);
  const fresh = states.flatMap((s) => {
    const burn = burns[s.account.id];
    const resetAt = s.usage?.sevenDay?.resetsAt;
    if (!burn?.beforeReset || !resetAt || seen[`burn:${s.account.id}`] === String(resetAt)) return [];
    return [{ id: s.account.id, burn, current: pct(s.account.id), resetAt }];
  });
  if (!fresh.length) return;
  const typed = typeInto(loadRoles().friday, burnAlertText(fresh));
  logNotify({ source: "burn", accounts: fresh.map((f) => f.id), outcome: typed ? "told friday" : "friday not reachable" });
  if (typed) for (const f of fresh) markOnce(`burn:${f.id}`, String(f.resetAt));
}

// --- keep-warm experiment (token plan, 2026-12-14) ----------------------------------------------
// A session idle for over an hour pays a full cache write at its next turn. Experiment asked by
// Jarvis (q-2b0c17): for 48 h, two active orchestrators listed in ~/.acr/keepwarm.json
// {"names": [...], "until": <epoch>} get a minimal ping when they have been idle 50 to 58 min
// (one tick every 5 min hits that window once), only from 8:00 to 1:00, never while they wait on
// Badis for a question pending over 12 h. The others are left alone; usage is compared after.

const KEEPWARM = join(DATA, "keepwarm.json");
const PING = "[acr] Ping cache (expérience « garder chaud », 48 h) : réponds seulement « ok », sans rien faire d'autre.";

function keepWarm(): void {
  if (!existsSync(KEEPWARM)) return;
  const cfg = JSON.parse(readFileSync(KEEPWARM, "utf8")) as { names: string[]; until: number };
  const t = now();
  const list = loadOrchestrators();
  if (t > cfg.until) {
    // Over: tell this project's orchestrator once that the "after" reading is due.
    const me = list.find((o) => o.name === "orca-account-router");
    if (markOnce("keepwarm:over", String(cfg.until)))
      typeInto(
        me?.terminal,
        "[acr] L'expérience « garder chaud » (48 h) est terminée : fais le relevé « après » (token-audit.py 2, usage par compte) et rends le résultat à Jarvis.",
      );
    return;
  }
  const hour = new Date(t * 1000).getHours();
  if (hour < 8 && hour >= 1) return;
  const pending = loadApprovals().filter((a) => a.status === "pending" && a.at < t - 12 * 3600);
  for (const o of list.filter((x) => cfg.names.includes(x.name) && !x.paused && x.terminal)) {
    try {
      const file = orchTranscript(o);
      if (!file) continue;
      const idle = t - statSync(file).mtimeMs / 1000;
      if (idle < 50 * 60 || idle > 58 * 60) continue;
      if (pending.some((a) => a.terminal === o.terminal || a.project === o.name)) continue;
      const tail: string[] = orca(["terminal", "read", "--terminal", o.terminal as string, "--screen"]).terminal?.tail ?? [];
      if (!tail.length || turnRunningOnScreen(tail)) continue;
      const typed = typeInto(o.terminal, PING);
      appendFileSync(
        join(DATA, "keepwarm.log"),
        `${JSON.stringify({ at: new Date().toISOString(), name: o.name, idleMin: Math.round(idle / 60), typed })}\n`,
        { mode: 0o600 },
      );
    } catch {
      // unreadable transcript or screen: next tick
    }
  }
}

// --- Claude's own status (status.ts) -------------------------------------------------------

const INCIDENT_WAIT = 30 * 60; // a failed headless run waits at most this long for the incident to end

/**
 * After a failure: when status.claude.com says Claude Code or the API is not operational, record it
 * on the failure's line of the dashboard and wait (polling no faster than the 2-minute cache) for
 * it to be operational again. Returns true when it is, so the caller retries on the same account.
 * Returns false at once when Claude is fine (the failure is ours) or the page cannot be read.
 */
function waitOutIncident(id: string, what: string): boolean {
  let s = claudeStatus();
  if (s.ok !== false) {
    recordFailure(id, what, s.ok === null ? "échec (status.claude.com illisible)" : "échec (Claude opérationnel)");
    refresh();
    return false;
  }
  recordFailure(id, what, `échec : ${statusNote(s)}, acr attend au lieu de changer de compte`);
  refresh();
  console.error(`acr: ${statusNote(s)}; waiting for it to end, then trying again on the same account`);
  const until = now() + INCIDENT_WAIT;
  while (s.ok === false && now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, STATUS_TTL * 1000);
    s = claudeStatus();
  }
  if (s.ok !== true) return false;
  recordFailure(id, what, "échec pendant un incident Claude, relancée à la fin de l'incident");
  refresh();
  return true;
}

/**
 * Each tick: an orchestrator whose last turn stopped on an API error in the last 30 minutes has
 * stalled. Then (and while a known incident lasts) status.claude.com is read, at most every 2 min:
 * the stall goes on the dashboard with the incident, and Friday is told once it lasted 30 min.
 */
function watchClaudeStatus(): void {
  const t = now();
  const stalled = loadOrchestrators().filter((o) => {
    if (o.paused) return false;
    try {
      const file = orchTranscript(o);
      const end = file ? lastTurnEnd(file) : null;
      return end?.end === "blocked" && end.at > t - 1800;
    } catch {
      return false;
    }
  });
  if (!stalled.length && !knownDegraded(t)) return;
  const s = claudeStatus(t);
  if (s.ok === false)
    for (const o of stalled)
      recordFailure(`orch:${o.name}`, `orchestrateur ${o.name}`, `calé : ${statusNote(s)}, acr attend au lieu de changer de compte`, t);
  const failures = readFailures(t);
  if (fridayDue(s, failures, t)) {
    const friday = loadRoles().friday;
    const typed = typeInto(friday, fridayText(s, failures, t));
    logNotify({ source: "claude-status", outcome: typed ? "told friday" : "friday not reachable", note: statusNote(s) });
    if (typed) saveStatus({ ...s, told: s.since });
  }
  if (stalled.length) refresh();
}

// --- admission queue (admission.ts) ------------------------------------------------------

const CLI = import.meta.filename;
const DRAINER = join(DATA, "queue.drainer"); // pid of the running `acr queue drain --wait`
const sleepMs = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Why a new launch must wait now, or undefined: launches already queued go first, then the Mac's load. */
function waitReason(): string | undefined {
  const waiting = liveItems(loadQueue(), pidAlive).length;
  if (waiting) return `${waiting} lancement${waiting > 1 ? "s" : ""} déjà en file`;
  const a = admission(readLoad());
  return a.ok ? undefined : a.reason;
}

function newQueued(req: PickRequest, task: string, prompt: string, reason: string, provider: Provider, pid?: number): Queued {
  const id = newSessionId();
  return {
    id,
    ts: now(),
    provider,
    mode: pid === undefined ? "terminal" : "headless",
    project: req.project,
    task,
    model: req.model,
    parent: process.env.ACR_ROLE === "orchestrator" ? process.env.ORCA_TERMINAL_HANDLE : undefined,
    argv: replayArgs(argv, savePrompt(id, prompt)),
    env: replayEnv(process.env),
    reason,
    ...(pid === undefined ? {} : { pid }),
  };
}

/** Queues a terminal launch and makes sure a drainer will start it. */
function queueLaunch(req: PickRequest, task: string, prompt: string, reason: string, provider: Provider): void {
  const item = newQueued(req, task, prompt, reason, provider);
  updateQueue((q) => {
    q.items.push(item);
  });
  ensureDrainer();
  if (v.json) console.log(JSON.stringify({ queued: true, id: item.id, reason }));
  else console.log(`queued ${item.id} (${reason}): acr starts it when the Mac has room and tells you then (acr queue)`);
}

/** A headless run waits in place, first in first out, until the Mac has room. */
function waitInQueue(req: PickRequest, task: string, prompt: string, reason: string, provider: Provider): void {
  const item = newQueued(req, task, prompt, reason, provider, process.pid);
  updateQueue((q) => {
    q.items.push(item);
  });
  console.error(`acr: en file (${reason}), démarre quand le Mac a de la place`);
  try {
    for (;;) {
      const turn = updateQueue((q) => {
        q.items = liveItems(q.items, pidAlive);
        const at = q.items.findIndex((x) => x.id === item.id);
        if (at < 0) return "removed";
        return at === 0 && now() - q.lastStart >= START_GAP ? "check" : "wait";
      });
      if (turn === "removed") fail("removed from the queue");
      if (turn === "check" && admission(readLoad()).ok) {
        updateQueue((q) => {
          q.items = q.items.filter((x) => x.id !== item.id);
          q.lastStart = now();
        });
        return;
      }
      sleepMs(15_000);
    }
  } finally {
    dropPrompt(item.id);
  }
}

function dropPrompt(id: string): void {
  try {
    unlinkSync(join(QUEUE_PROMPTS, `${id}.md`)); // acr's own temporary copy
  } catch {
    // already gone
  }
}

function queueLog(entry: Record<string, unknown>): void {
  try {
    appendFileSync(join(DATA, "queue.log"), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  } catch {
    // logging must never break a launch
  }
}

/**
 * One pass: starts the head of the queue when it is a terminal launch, the gap since the last
 * start has passed and the Mac has room. The same `acr launch` runs again with the launcher's
 * environment; its parent is told that it started (or why it could not).
 */
function drainOnce(): void {
  const head = updateQueue((q) => {
    q.items = liveItems(q.items, pidAlive);
    return nextToStart(q, now());
  });
  if (!head || !admission(readLoad()).ok) return;
  const taken = updateQueue((q) => {
    if (q.items[0]?.id !== head.id || now() - q.lastStart < START_GAP) return false; // another drainer took it, or just started one
    q.items.shift();
    q.lastStart = now();
    return true;
  });
  if (!taken) return;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, val] of Object.entries(process.env)) if (!/^(ACR_|ORCA_)/.test(k)) env[k] = val;
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...head.argv], {
    env: { ...env, ...head.env, ACR_FROM_QUEUE: head.id },
    encoding: "utf8",
    timeout: 180_000,
  });
  dropPrompt(head.id);
  const out = (r.stdout ?? "").trim().split("\n").pop() ?? "";
  const err = (r.stderr ?? "").trim().split("\n").pop() ?? (r.error?.message || "");
  const ok = r.status === 0;
  queueLog({ id: head.id, task: head.task, ok, out, err });
  const parent = head.parent ? parentTerminal(head.parent, head.project, liveTerminals()) : undefined;
  if (parent) {
    const text = ok
      ? `[acr] L'agent « ${head.task} » attendait en file (${head.reason}) : il a démarré. ${out}`
      : `[acr] L'agent « ${head.task} » attendait en file et n'a pas pu démarrer : ${err || out}`;
    orca(["terminal", "send", "--terminal", parent, "--text", text, "--enter"]);
  }
}

/** Starts `acr queue drain --wait` in the background unless one is running. */
function ensureDrainer(): void {
  try {
    if (pidAlive(Number(readFileSync(DRAINER, "utf8")))) return;
  } catch {
    // no drainer yet
  }
  spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "queue", "drain", "--wait"], {
    detached: true,
    stdio: "ignore",
  }).unref();
}

function cmdQueue(): void {
  const sub = positionals[1] ?? "list";
  if (sub === "list") {
    const q = loadQueue();
    if (v.json) console.log(JSON.stringify(q));
    else console.log(q.length ? q.map(queueLine).join("\n") : "queue empty");
    return;
  }
  if (sub === "remove") {
    const id = positionals[2] ?? fail("usage: acr queue remove <id>");
    const gone = updateQueue((q) => {
      const before = q.items.length;
      q.items = q.items.filter((x) => x.id !== id);
      return before !== q.items.length;
    });
    if (!gone) fail(`${id} is not queued`);
    dropPrompt(id);
    console.log(`removed ${id}`);
    return;
  }
  if (sub !== "drain") fail("usage: acr queue [list|drain [--wait]|remove <id>]");
  if (!v.wait) {
    drainOnce();
    return;
  }
  // --wait: one drainer at a time, every 30 s while terminal launches are queued.
  try {
    if (pidAlive(Number(readFileSync(DRAINER, "utf8")))) return;
  } catch {
    // none running
  }
  writeFileSync(DRAINER, String(process.pid), { mode: 0o600 });
  try {
    while (liveItems(loadQueue(), pidAlive).some((x) => x.pid === undefined)) {
      drainOnce();
      sleepMs(30_000);
    }
  } finally {
    try {
      unlinkSync(DRAINER);
    } catch {
      // already gone
    }
  }
}

/** For agents started from Orca's UI: choose, record the launch, answer in JSON. Never throws. */
function cmdRoute(): void {
  try {
    const req = request();
    const r = choose(req);
    if (!r.ok) {
      console.log(JSON.stringify({ ok: false, reason: r.reason }));
      return;
    }
    logSession({
      id: newSessionId(),
      ts: now(),
      account: r.account.id,
      project: req.project,
      task: "lancé depuis Orca",
      model: req.model,
      size: req.size,
      mode: "orca",
      reason: r.reason,
    });
    console.log(JSON.stringify({ ok: true, account: r.account.id, configDir: r.account.configDir, reason: r.reason }));
    refresh({ skipGemini: true });
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: (e as Error).message }));
  }
}

function cmdOrchestrator(): void {
  const sub = positionals[1];
  const list = loadOrchestrators();
  if (sub === "list") {
    const live = liveTerminals();
    for (const o of list)
      console.log(
        `${o.name}\t${o.terminal && live.has(o.terminal) ? "running" : "stopped"}\t${o.model}${o.effort ? ` (effort ${o.effort})` : ""}\t${o.project}`,
      );
    if (!list.length) console.log("no orchestrator");
    return;
  }
  const target = positionals[2] ?? v.project;
  if (!target || !["start", "stop", "restart"].includes(sub ?? ""))
    fail("usage: acr orchestrator start|stop|restart <project> [--fresh] | list");
  const project = realpathSync(resolve(target as string));
  const existing = list.find((o) => o.project === project);
  if (sub === "restart") {
    restartOrchestrator(project, !!v.fresh, !!v["when-idle"], v.from as string | undefined);
    return;
  }
  if (sub === "stop") {
    if (!existing) fail(`no orchestrator for ${project}`);
    if (existing?.terminal) orca(["terminal", "close", "--terminal", existing.terminal]);
    saveOrchestrators(list.filter((o) => o !== existing));
    console.log(`stopped ${existing?.name}`);
    return;
  }
  const extra = v["extra-args"];
  if (extra !== undefined) splitArgs(extra); // refuse a malformed value before saving it
  // --effort "" clears a stored effort (back to Claude Code's default), like an empty --extra-args.
  const effort = v.effort === "" ? "" : effortOption();
  let env: Record<string, string> | undefined;
  try {
    env = v.env?.length ? parseEnv(v.env, existing?.env) : undefined;
  } catch (e) {
    fail((e as Error).message);
  }
  const live = liveTerminals();
  if (existing?.terminal && live.has(existing.terminal)) {
    const extraChanged = extra !== undefined && extra !== (existing.extraArgs ?? "");
    const effortChanged = effort !== undefined && effort !== (existing.effort ?? "");
    if (extraChanged || effortChanged || env) {
      if (extraChanged) existing.extraArgs = extra || undefined;
      if (effortChanged) existing.effort = effort || undefined;
      if (env) existing.env = Object.keys(env).length ? env : undefined;
      saveOrchestrators(list);
      console.log(`${existing.name} already running; options saved, applied at its next restart (acr orchestrator stop + start)`);
      return;
    }
    console.log(`${existing.name} already running (terminal ${existing.terminal})`);
    return;
  }
  const o = existing ?? newOrchestrator(project, (v.model as string | undefined) ?? "opus");
  o.paused = undefined;
  if (extra !== undefined) o.extraArgs = extra || undefined;
  if (effort !== undefined) o.effort = effort || undefined;
  if (env) o.env = Object.keys(env).length ? env : undefined;
  const account = orchestratorAccount(loadConfig());
  const previous = o.terminal;
  o.terminal = startTerminal(o, account);
  updateRoles(previous, o.terminal);
  o.account = account.id;
  // Restarting a registered orchestrator: its folder was accepted when it was registered.
  // A registered orchestrator resumes its session: it may stop on « Resume from summary ».
  if (o.terminal)
    answerStartupScreens(o.terminal, existing ? true : rootsRule(loadConfig().trustedRoots, project), {
      resume: "summary",
      report: (why, screen, outcome) => reportBlockedStart(o.name, o.project, o.terminal ?? "", why, screen, outcome),
    });
  saveOrchestrators([...list.filter((x) => x !== existing), o]);
  console.log(
    `${o.name} started: Remote Control session "Jarvis · ${o.name}", terminal ${o.terminal}${o.effort ? `, effort: ${o.effort}` : ""}${o.extraArgs ? `, extra args: ${o.extraArgs}` : ""}`,
  );
}

const RESTART_WAIT = 2 * 3600; // a deferred restart gives up when the turn never ends

/**
 * `acr orchestrator restart <project> [--fresh]`: close the orchestrator's terminal and start it
 * again on the account it runs on. --fresh starts a new Claude Code session (a new session id)
 * that first reads the state written in the Brain: sessions stay short instead of growing to
 * thousands of calls (token plan, 2026-12-14). Never during a turn: asked from its own terminal
 * (the usual case: the orchestrator restarts itself) or while it works, a detached process waits
 * for the turn to end.
 */
function restartOrchestrator(project: string, fresh: boolean, whenIdle: boolean, from?: string): void {
  const find = () => loadOrchestrators().find((o) => o.project === project);
  const o = find() ?? fail(`no orchestrator for ${project}`);
  // The orchestrator asking for its own restart: its terminal is the one to close, even when
  // orchestrators.json names another (ink-slayer, 2026-12-16: an old session kept running).
  const asker =
    from ??
    (process.env.ACR_ROLE === "orchestrator" && process.env.ACR_SCOPE && realpathOr(process.env.ACR_SCOPE) === project
      ? process.env.ORCA_TERMINAL_HANDLE
      : undefined);
  const live = readLiveTerminals() ?? fail("Orca did not list its terminals: restart not done, try again in a minute");
  const watched = asker && live.has(asker) ? asker : o.terminal;
  const running = !!watched && live.has(watched);
  const own = !!asker && process.env.ORCA_TERMINAL_HANDLE === asker;
  if (running && !whenIdle && (own || !isIdle(watched as string))) {
    spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        CLI,
        "orchestrator",
        "restart",
        project,
        ...(fresh ? ["--fresh"] : []),
        "--when-idle",
        ...(asker ? ["--from", asker] : []),
      ],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, ORCA_TERMINAL_HANDLE: "" },
      },
    ).unref();
    console.log(`${o.name} will restart${fresh ? " in a new session" : ""} once its turn has ended`);
    return;
  }
  if (running && whenIdle) {
    // Settled idle twice 20 s apart: the end of a turn, not a pause between two tool calls.
    const until = now() + RESTART_WAIT;
    let calm = 0;
    while (calm < 2) {
      if (now() > until) {
        logNotify({ source: "restart", orchestrator: o.name, outcome: "gave up: turn never ended" });
        return;
      }
      calm = isIdle(watched as string) ? calm + 1 : 0;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
    }
  }
  const list = loadOrchestrators();
  const cur = list.find((x) => x.project === project) ?? o;
  // Never start a second one while the old may still run: an unanswered list (Orca busy) used to
  // read as « gone », and the old terminal stayed open beside the new one.
  let still: Set<string> | undefined;
  for (let i = 0; i < 6 && !still; i++) {
    still = readLiveTerminals();
    if (!still) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
  }
  if (!still) logNotify({ source: "restart", orchestrator: cur.name, outcome: "gave up: Orca did not list its terminals" });
  const open = still ?? fail("Orca did not list its terminals: restart not done");
  const closed: string[] = [];
  for (const t of new Set([cur.terminal, asker])) {
    if (!t || !open.has(t)) continue;
    orca(["terminal", "close", "--terminal", t]);
    closed.push(t);
  }
  if (fresh) Object.assign(cur, { sessionId: newOrchestrator(project, cur.model).sessionId, fresh: true, startedAt: now() });
  const cfg = loadConfig();
  const account = cfg.accounts.find((a) => a.id === cur.account) ?? orchestratorAccount(cfg);
  const previous = cur.terminal;
  cur.paused = undefined;
  cur.terminal = startTerminal(cur, account);
  cur.account = account.id;
  updateRoles(previous, cur.terminal);
  if (asker && asker !== previous) updateRoles(asker, cur.terminal);
  cur.fresh = undefined; // later restarts resume this new session
  // Saved before answering the start screens: a failure there must not leave the new terminal unregistered.
  saveOrchestrators(list.includes(cur) ? list : [...list, cur]);
  // Only this process, which just created cur.terminal, answers its start screens: a resume may stop
  // on « Resume from summary » (ink-slayer, 2026-12-21), answered only when a resume was asked.
  const blocked: string[] = [];
  if (cur.terminal)
    answerStartupScreens(cur.terminal, true, {
      resume: fresh ? "fresh" : "summary",
      report: (why, screen, outcome) => {
        blocked.push(why);
        reportBlockedStart(cur.name, cur.project, cur.terminal ?? "", why, screen, outcome);
      },
    });
  logNotify({
    source: "restart",
    orchestrator: cur.name,
    fresh,
    closed,
    outcome: `started on ${account.id}, terminal ${cur.terminal}`,
    ...(blocked.length ? { startScreen: blocked } : {}),
  });
  console.log(`${cur.name} restarted${fresh ? " in a new session" : ""} on ${account.id}, terminal ${cur.terminal}`);
}

/** Trust rule of a launch in `opened`: Yes only inside trustedRoots (`trustAllowed`, launch.ts). */
function rootsRule(roots: string[], opened: string): TrustRule {
  // Paths compared as the file system sees them (symlinks, trailing slash), like Claude Code shows them.
  const real = (p: string | undefined) => (p ? realpathOr(p).replace(/(.)\/+$/, "$1") : p);
  return (s) => trustAllowed({ ...s, path: real(s.path), openedFrom: real(s.openedFrom) }, roots, mainRepoOf, real(opened));
}

/**
 * A restarted orchestrator's start screens did not end ready: nothing was pressed on what acr did
 * not recognise. Always logged; Badis is told (acr tell) only when a known screen blocks it
 * (`blocked`), since it then receives no messages. A mere timeout is only logged.
 */
function reportBlockedStart(name: string, project: string, terminal: string, why: string, screen: string, outcome: StartupOutcome): void {
  const tail = screen.split("\n").slice(-14).join("\n");
  logNotify({ source: "restart", orchestrator: name, terminal, startOutcome: outcome, blocked: why, screen: tail });
  console.error(`acr: ${name}: ${why} (terminal ${terminal})`);
  if (outcome !== "blocked") return;
  spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      CLI,
      "tell",
      "--badis",
      "--project",
      project,
      "--detail",
      `Raison : ${why}\n\nÉcran :\n\n\`\`\`\n${tail}\n\`\`\``,
      `Orchestrateur ${name} relancé mais arrêté sur un écran de démarrage : acr n'a rien pressé. Il ne reçoit pas de messages tant que l'écran reste affiché (Orca, terminal « ${name} »).`,
    ],
    { stdio: "ignore", timeout: 15_000, env: { ...process.env, ORCA_TERMINAL_HANDLE: "" } },
  );
}

/** realpath, or the path as given when it does not exist. */
function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Keep ~/.acr/roles.json (jarvis, friday) on an orchestrator whose terminal was just replaced. */
function updateRoles(previous: string | undefined, current: string): void {
  const next = followRoles(loadRoles(), previous, current);
  if (next) saveRoles(next);
}

/** Restart registered orchestrators whose terminal is gone (after a reboot or an Orca restart). */
/**
 * Keep orchestrators running, and on an account with room:
 * - restart any whose terminal is gone (reboot, Orca restart), resuming the same conversation;
 * - when the orchestrator account is full, move idle orchestrators to the best worker account
 *   (history is shared between account folders, so --resume finds the conversation), and move
 *   them back once it has room again. A busy orchestrator is never moved.
 */
function ensureOrchestrators(): void {
  const list = loadOrchestrators();
  if (!list.length) return;
  const live = liveTerminals();
  if (!live.size) return; // Orca not reachable (or nothing open yet): try again next tick
  const cfg = loadConfig();
  const states = accountStates(cfg);
  const orch = orchestratorAccount(cfg);
  const orchState = states.find((s) => s.account.id === orch.id);
  const t = now();
  const usage = { five: effectivePct(orchState?.usage?.fiveHour, t), seven: effectivePct(orchState?.usage?.sevenDay, t) };
  const incident = knownDegraded(t);
  let changed = false;
  for (const o of list) {
    if (o.paused) continue; // stopped from Le Hub: wait for a restart
    const best = pick(cfg, states, { project: o.project, model: "any", size: "s" }, t, HOME);
    const fallback = best.ok && best.account.id !== orch.id ? best.account.id : undefined;
    const want = desiredAccount(orch.id, o.account, usage, fallback);
    const running = !!o.terminal && live.has(o.terminal);
    if (running && (o.account ?? orch.id) === want) continue;
    // Claude itself is down (status.claude.com): another account would not help, wait it out.
    if (running && incident) continue;
    if (running && o.terminal) {
      if (!isIdle(o.terminal)) continue; // never interrupt a turn; try again next tick
      orca(["terminal", "close", "--terminal", o.terminal]);
    }
    const account = cfg.accounts.find((a) => a.id === want) ?? orch;
    const previous = o.terminal;
    o.terminal = startTerminal(o, account);
    updateRoles(previous, o.terminal);
    o.account = account.id;
    // A registered orchestrator's folder was accepted when it was registered. Claude Code asks again
    // at every start in the home folder (« Yes lasts for this session only »): Jarvis's restart on
    // another account waited on that screen, unanswered, on 2026-12-13.
    if (o.terminal)
      answerStartupScreens(o.terminal, true, {
        resume: "summary",
        report: (why, screen, outcome) => reportBlockedStart(o.name, o.project, o.terminal ?? "", why, screen, outcome),
      });
    changed = true;
  }
  if (changed) saveOrchestrators(list);
}

/** Called by the Orca plugin when an agent's status changes: tell the orchestrator that launched it. */
// Every status event and what acr made of it, to debug wrong notifications (kept small).
function logNotify(entry: Record<string, unknown>): void {
  try {
    const file = join(DATA, "notify.log");
    if (existsSync(file) && statSync(file).size > 2 << 20) renameSync(file, `${file}.1`);
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  } catch {
    // logging must never break a notification
  }
}

function cmdNotify(): void {
  const outcome = notifyAgentParent();
  if (outcome) logNotify({ state: v.state, pane: v.pane, terminal: v.terminal, claudeSession: v.session, ...outcome });
}

/** A list read from a transcript, empty when the file cannot be read. */
function safeList(read: () => string[]): string[] {
  try {
    return read();
  } catch {
    return [];
  }
}

/** The notify work itself; returns what to log about this event. */
function notifyAgentParent(): Record<string, unknown> {
  const state = v.state as string;
  const session = readSessions()
    .reverse()
    .find((s) => (v.terminal && s.terminal === v.terminal) || (v.pane && s.paneKey === v.pane));
  const event = { matched: session?.id };
  const written = session ? writeAgentState(session.id, state, now()) : undefined; // shown on the phone dashboard
  if (!session) recordOrchestratorState(state);
  if (state !== "done" && state !== "waiting" && state !== "blocked") return event;
  if (!session?.terminal) return event;
  // Orca's "waiting" is a guess from the screen, wrong within seconds of a launch (2026-12-21, three
  // times): dropped only when the screen shows the agent busy or on a start screen (notWaiting),
  // read twice 1 s apart so that a permission dialog Orca saw before it was drawn is not missed.
  // Whatever this check decides, the screen is checked once more 20 s later by a detached
  // `acr recheck-waiting`, started first: Orca sends no new event while it still thinks the agent
  // waits, and the plugin kills `acr notify` after 10 s. "working" is written back only over this
  // event's own write (not the worker's Notification hook marking a real prompt meanwhile).
  if (state === "waiting" && session.provider !== "gemini") {
    const resetToken = randomUUID();
    spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        CLI,
        "recheck-waiting",
        "--agent",
        session.id,
        "--written",
        written ?? "",
        "--reset",
        resetToken,
      ],
      { detached: true, stdio: "ignore" },
    ).unref();
    if (falseWaiting(session.terminal, startScreenCovered(readStartupOutcome(session.id), session.ts, now()))) {
      const reset = written !== undefined && replaceAgentState(session.id, written, "working", now(), resetToken);
      return {
        ...event,
        outcome: `skipped: screen shows no question (busy or start screen)${reset ? "" : ", state left as recorded since"}`,
      };
    }
  }
  // Orca reports "done" for a new agent as soon as Claude Code starts, before its first turn,
  // and can report it while a turn is still running: only a turn the transcript shows as closed
  // is reported as done (an API error such as a usage limit is reported as blocked).
  let told = state;
  let transcript: string | undefined;
  let turn: string | undefined;
  if (state === "done" && session.provider !== "gemini") {
    const end = confirmedTurnEnd(session, v.session as string | undefined);
    if (!end) {
      // Not closed yet: keep it working, so that the worker's Stop hook or acr tick reports the end.
      writeAgentState(session.id, "working", now());
      return { ...event, outcome: "skipped: turn not closed in the transcript" };
    }
    told = end.end;
    transcript = end.file;
    turn = end.turn;
  }
  if (told === "blocked" && session.provider !== "gemini") transcript ??= findTranscript(session, v.session as string | undefined);
  if (session.provider === "gemini") {
    const t = now();
    let quotaHitReason: string | undefined;
    try {
      const synced = syncGeminiUsage([session], t);
      const hits = checkGeminiTerminalQuotaErrors([session], new Set([session.terminal]), t);
      quotaHitReason = hits[0]?.reason ?? synced.markedFull[0]?.reason;
      transcript ??= findGeminiTranscript(session);
    } catch {
      // best-effort Gemini usage/quota check
    }
    let fullAccounts = loadGeminiFull(t);
    const hasQuotaMark = Boolean(quotaHitReason) || Object.values(fullAccounts).some((m) => m.sessionId === session.id);
    let end: ReturnType<typeof geminiLastTurnEnd> = null;
    if (transcript) {
      if (state === "done" && !hasQuotaMark) {
        const waited = waitForGeminiTurnEnd(transcript);
        end = waited.end;
        if (waited.retried && end) {
          try {
            const resynced = syncGeminiUsage([session], now());
            quotaHitReason ??= resynced.markedFull[0]?.reason;
            fullAccounts = loadGeminiFull(now());
          } catch {
            // best-effort resync after late transcript flush
          }
        }
      } else {
        end = geminiLastTurnEnd(transcript);
      }
    }
    const outcome = resolveGeminiNotifyOutcome({
      state,
      sessionId: session.id,
      quotaHitReason,
      fullAccounts,
      turnEnd: end,
    });
    if (outcome.action === "skip") {
      writeAgentState(session.id, "working", t);
      return { ...event, outcome: outcome.reason };
    }
    told = outcome.told;
    turn = outcome.turn;
    if (outcome.quotaReason) {
      writeAgentState(session.id, "blocked", t);
      logNotify({ source: "gemini-quota", account: session.account, matched: session.id, reason: outcome.quotaReason });
    }
  }
  return { ...event, ...reportTurnEnd(session, told, transcript, turn, transcriptReport(transcript, told, session.provider)) };
}

/** Where acr launch writes that it answers an agent's start screens, then how they ended (startScreenCovered). */
const startupFile = (id: string) => join(DATA, "startup", `${id}.txt`);

function readStartupOutcome(id: string): string | undefined {
  try {
    return readFileSync(startupFile(id), "utf8").trim() || undefined;
  } catch {
    return undefined; // not ended yet (or launched before this file existed)
  }
}

/**
 * Records how the agent's start screens ended and, when acr left one for Badis (needs-owner,
 * blocked), tells the orchestrator at once: Orca's « waiting » on that screen may come before it,
 * while the launch still answers, and is then dropped as a start screen.
 */
function writeStartupRecord(id: string, record: string): void {
  try {
    mkdirSync(join(DATA, "startup"), { recursive: true, mode: 0o700 });
    writeFileSync(startupFile(id), record, { mode: 0o600 });
  } catch {
    // best effort: without it, a start screen counts as pending for the session's first 60 s
  }
}

function recordStartupOutcome(session: Session, outcome: StartupOutcome): void {
  writeStartupRecord(session.id, outcome);
  const alert = startupAlert(outcome);
  if (!alert) return;
  writeAgentState(session.id, "waiting", now());
  // Its own mark, not the « waiting » one (reportTurnEnd/markTold): the agent's first real prompt,
  // once Badis answered the start screen, must still be told.
  if (!session.parent) return;
  const parent = parentTerminal(session.parent, session.project, liveTerminals());
  if (!parent) {
    logNotify({ source: "startup", matched: session.id, startup: outcome, outcome: "skipped: parent gone" });
    return;
  }
  if (!markOnce(`${session.id}:startup`, outcome)) return;
  logNotify({
    source: "startup",
    state: "waiting",
    matched: session.id,
    startup: outcome,
    outcome: `${tellParent(parent, notificationText(session, "waiting", { report: alert }))} waiting`,
  });
}

/**
 * `acr recheck-waiting --agent ID --written W --reset R` (internal, detached by acr notify for each
 * Claude « waiting »): 20 s later, reads the agent's screen once and tells the orchestrator if a
 * dialog waits there (dialogShown), with its lines. Once: no loop. Acts only if no event recorded a
 * state since: `R` (notify dropped the « waiting » and wrote "working") is told under its own mark,
 * so an older « waiting » mark cannot hide it; `W` (notify told it, or died before deciding) goes
 * through the usual « waiting » mark, so a dialog already told is not told twice.
 */
function cmdRecheckWaiting(): void {
  const id = v.agent as string;
  const session = readSessions().findLast((s) => s.id === id);
  if (!session?.terminal) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.ACR_RECHECK_MS ?? 20_000));
  const log = (outcome: string) => logNotify({ source: "recheck", matched: id, outcome });
  if (!liveTerminals().has(session.terminal)) {
    log("skipped: terminal gone");
    return;
  }
  let tail: string[] = [];
  try {
    tail = orca(["terminal", "read", "--terminal", session.terminal, "--screen"], 3000).terminal?.tail ?? [];
  } catch {
    // unreadable: nothing proven
  }
  const screen = tail.join("\n");
  if (!dialogShown(screen)) {
    log("no dialog on screen");
    return;
  }
  const w = readAgentStates()[id]?.w;
  const dropped = !!v.reset && w === v.reset;
  if (!dropped && (!v.written || w !== v.written)) {
    log("skipped: state changed since");
    return;
  }
  const report = dialogText(screen);
  if (!dropped) {
    writeAgentState(id, "waiting", now());
    logNotify({ source: "recheck", state: "waiting", matched: id, ...reportTurnEnd(session, "waiting", undefined, undefined, { report }) });
    return;
  }
  writeAgentState(id, "waiting", now());
  const parent = session.parent ? parentTerminal(session.parent, session.project, liveTerminals()) : undefined;
  if (!parent) {
    log("skipped: no parent");
    return;
  }
  if (!markOnce(`${id}:recheck`, v.reset as string)) {
    log("skipped: already told");
    return;
  }
  logNotify({
    source: "recheck",
    state: "waiting",
    matched: id,
    outcome: `${tellParent(parent, notificationText(session, "waiting", { report }))} waiting`,
  });
}

/**
 * notWaiting on two readings of the agent's screen 1 s apart; an unreadable or empty screen is not a
 * false alarm. Each reading is capped at 2 s: the plugin kills `acr notify` after 10 s.
 */
function falseWaiting(terminal: string, launching: boolean): boolean {
  for (let i = 0; i < 2; i++) {
    if (i) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    let tail: string[] = [];
    try {
      tail = orca(["terminal", "read", "--terminal", terminal, "--screen"], 2000).terminal?.tail ?? [];
    } catch {
      // unreadable or slow: keep Orca's word
    }
    if (!tail.length || !notWaiting(tail.join("\n"), launching)) return false;
  }
  return true;
}

/** What the orchestrator is told along with a turn end read from the transcript: last lines, background tasks. */
function transcriptReport(file: string | undefined, told: string, provider?: Provider): { report?: string; background?: string[] } {
  if (!file) return {};
  let report: string | undefined;
  try {
    const msgs = provider === "gemini" ? geminiLastMessages(file, 10) : lastMessages(file, 10);
    report = msgs.findLast((m) => m.role === "assistant")?.text;
  } catch {
    // unreadable: no lines
  }
  return { report, background: told === "done" && provider !== "gemini" ? safeList(() => backgroundRunning(file)) : [] };
}

/**
 * Tells the agent's parent that it stopped: done, blocked (an API error; a per-model limit is
 * handled by switching model instead) or waiting. `turn` is the id of the transcript entry that
 * closed the turn, when known: each turn end is told once, even when Orca repeats a status or
 * when `acr tick` sees the end before (or instead of) Orca.
 */
function reportTurnEnd(
  session: Session,
  told: string,
  transcript: string | undefined,
  turn?: string,
  extra: { report?: string; background?: string[] } = {},
): Record<string, unknown> {
  const event: Record<string, unknown> = {};
  // Stopped by its account's own limit: the mover resumes it elsewhere or says why not (one line
  // either way), so nothing is told here.
  if (told !== "done" && session.provider !== "gemini" && stoppedByAccountLimit(session, transcript)) {
    startMover();
    return { outcome: "account limit: left to acr move" };
  }
  if (told === "blocked") {
    if (!turn && transcript) turn = lastTurnEnd(transcript)?.turn || undefined;
    const switched = switchModelOnLimit(session, transcript);
    // Switched (or already handled): nothing more to tell. A failed switch is reported as blocked.
    if (switched && !String(switched.outcome).startsWith("failed")) return { ...event, ...switched };
    if (switched) Object.assign(event, { switch: switched });
  }
  if (!session.parent) return event; // launched by hand, outside an orchestrator: no one to tell
  const parent = parentTerminal(session.parent, session.project, liveTerminals());
  if (!parent) return { ...event, outcome: "skipped: parent gone" };
  // One message per agent and turn end. Under a lock: concurrent acr notify would each read,
  // change and write the marks, and lose one another's.
  const key = told === "done" ? "done" : "waiting";
  if (!markTold(session.id, key, turn)) return { ...event, outcome: "skipped: already told" };
  const how = tellParent(parent, notificationText(session, told, extra));
  const moved = parent === session.parent ? "" : ` (parent gone, told project orchestrator ${parent})`;
  return { ...event, outcome: `${how} ${told}${extra.background?.length ? " (background tasks running)" : ""}${moved}` };
}

/** Does the agent's conversation end on its account's own limit? Unreadable: no, so that it is reported as usual. */
function stoppedByAccountLimit(session: Session, transcript: string | undefined): boolean {
  try {
    const file = transcript ?? findTranscript(session, undefined);
    return !!file && !!accountLimit(file);
  } catch {
    return false;
  }
}

// --- moving blocked agents (rules: move.ts, sequence: mover.ts) ----------------------------------

const MOVER = join(DATA, "mover"); // its lock: one mover at a time, so that each choice counts the previous ones

/** Look at every agent for one blocked by its account's limit, in a process of its own (a move takes up to a minute). */
function startMover(): void {
  spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "move"], {
    detached: true,
    stdio: "ignore",
    // Not the caller's identity: started from a worker's hook, it acts for acr.
    env: { ...process.env, ACR_ROLE: "", ORCA_TERMINAL_HANDLE: "" },
  }).unref();
}

/**
 * `acr move` (from acr tick and the end-of-turn events): every blocked agent, one after the other.
 * `acr move <id> [account]`: that agent, by hand, with the same guards.
 */
function cmdMove(): void {
  const [, id, to] = positionals;
  if (id) {
    const s = readSessions().find((x) => x.id === id) ?? fail(`no agent ${id}`);
    const allowed = launchAllowed(process.env, s.project);
    if (!allowed.ok) fail(allowed.reason);
    if (to && !loadConfig().accounts.some((a) => a.id === to)) fail(`unknown account "${to}"`);
    const r = withLock(MOVER, () => moveOne(s, to), { timeoutMs: 180_000 });
    if (!r) return;
    console.log(r.outcome === "moved" ? `${id}: ${r.from} -> ${r.to} (${r.why})` : `${id}: ${r.outcome}: ${r.why}`);
    if (r.outcome !== "moved") process.exit(2);
    return;
  }
  withLock(
    MOVER,
    () => {
      const live = liveTerminals();
      releaseHeld(live);
      retellMoves();
      for (const s of readSessions()) {
        if (s.provider === "gemini" || s.mode !== "terminal" || !s.terminal || !live.has(s.terminal)) continue;
        try {
          moveOne(s);
        } catch (e) {
          const why = (e as Error).message.split("\n")[0].slice(0, 200);
          logNotify({ source: "move", matched: s.id, outcome: `error: ${why}` });
          // Its « bloqué » notice was left to the mover: an error must not keep it silent.
          if (stoppedByAccountLimit(s, undefined))
            moverDeps.tell(
              s,
              "error",
              `[acr] L'agent « ${s.task} » est arrêté par la limite du compte ${s.account}, et acr n'a pas pu le déplacer : ${why}.`,
            );
        }
      }
    },
    { wait: false },
  );
}

function moveOne(s: Session, to?: string): MoveResult {
  const r = moveAgent(s, moverDeps, to);
  // Every agent is looked at every 5 minutes: only what was decided on a blocked one is worth a line.
  if (r.outcome !== "left") {
    logNotify({ source: "move", matched: s.id, ...r });
    if (r.outcome === "moved") refresh();
  }
  return r;
}

/** Let messages through again to a terminal where Claude Code is back (or that is closed). */
function releaseHeld(live: Set<string>): void {
  if (!live.size) return; // Orca does not answer
  for (const t of heldTerminals()) {
    try {
      if (!live.has(t) || readStartupScreen(screenText(t)).kind === "ready") holdTerminal(t, false);
    } catch {
      // unreadable: held until the next look
    }
  }
}

// Lines about moves that reached no orchestrator (Orca busy, orchestrator restarting): told again at
// the next looks, for a day.
const UNTOLD = join(DATA, "move-untold.json");
type Untold = Record<string, { session: Session; event: string; text: string; at: number }>;

function changeUntold(fn: (all: Untold) => void): void {
  withLock(UNTOLD, () => {
    const all = readUntold();
    fn(all);
    writeAtomic(UNTOLD, JSON.stringify(all));
  });
}

function readUntold(): Untold {
  try {
    return JSON.parse(readFileSync(UNTOLD, "utf8"));
  } catch {
    return {}; // none yet
  }
}

function retellMoves(): void {
  for (const [id, x] of Object.entries(readUntold())) {
    if (x.at < now() - 86400 || tellMove(x.session, x.event, x.text)) changeUntold((all) => void delete all[id]);
  }
}

/** Tell the agent's orchestrator, once per event; false when it could not be told now. */
function tellMove(s: Session, event: string, text: string): boolean {
  // Marked only once there is someone to tell: Orca, when busy, lists no terminal for a while.
  const parent = s.parent && parentTerminal(s.parent, s.project, liveTerminals());
  if (!parent) return false;
  if (!markOnce(`${s.id}:move`, event)) return true;
  try {
    tellParent(parent, text);
    logNotify({ source: "move", matched: s.id, told: text });
    return true;
  } catch {
    markOnce(`${s.id}:move`, "");
    return false;
  }
}

const processes = () =>
  execFileSync("ps", ["-Axww", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 256 << 20, timeout: 10_000 }).split("\n");

/** The resume command of an agent stopped by the mover: `to` = the new conversation, none = the original. */
const resumeLine = (s: Session, account: Account, at: Running, to?: string) =>
  resumeCommand(account, {
    cwd: at.cwd,
    model: s.model,
    effort: s.effort,
    settingsFile: join(HOOKS_DIR, `${s.id}.json`),
    review: changesCode(s.model),
    from: at.conversation,
    to,
  });

const moverDeps: MoverDeps = {
  now,
  home: HOME,
  sleep: (ms) => void sleepMs(ms),
  config: () => loadConfig(),
  facts: (s, to) => {
    const file = findTranscript(s, undefined);
    let limit = file ? accountLimit(file) : undefined;
    const none = { session: s, screen: [], background: 0, log: [], states: [], request: {}, allowed: false };
    if (file && !limit) return none; // the usual case: not blocked, nothing else to read
    let screen: string[] = [];
    try {
      screen = screenText(s.terminal as string).split("\n");
    } catch {
      // unreadable: left alone
    }
    // Not for a moved agent: its new conversation may not be written yet, and the old notice still shows.
    if (!s.claudeSession) limit ??= limitOnScreen(screen, now());
    if (!limit) return none;
    const cfg = loadConfig();
    const sessions = readSessions();
    const states = withLoads(accountStates(cfg, sessions), sessions, now());
    const from = cfg.accounts.find((a) => a.id === s.account);
    const model = (file && lastModel(file)) || s.model;
    const req: PickRequest = { project: s.project, model: resumeModel(s.model, model), size: s.size };
    const allowed = autoMoveAllowed(cfg, loadApprovals());
    return {
      session: s,
      limit,
      screen,
      status: from && moverDeps.running(s, from)?.status,
      background: file ? backgroundRunning(file).length : 0,
      log: readSessionLog(),
      states,
      // Fable's own limit is asked of the other accounts only when a move can follow (at most hourly).
      request: allowed && from && hasModelLimit(model) ? modelLimitsFor(moveTargets(states, from), req) : {},
      allowed,
      to,
      failed: readNotified(NOTIFIED)[`${s.id}:move-failed`],
      lastModel: model,
    };
  },
  running: (s, account): Running | undefined => {
    try {
      const pid = workerPid(processes(), s.id);
      if (!pid) return undefined;
      const j = JSON.parse(readFileSync(join(account.configDir, "sessions", `${pid}.json`), "utf8"));
      if (typeof j.sessionId !== "string" || typeof j.cwd !== "string") return undefined;
      return { pid, conversation: j.sessionId, cwd: j.cwd, status: j.status };
    } catch {
      return undefined; // not on that account, or ps did not answer
    }
  },
  stop: (pid) => {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // just ended by itself
    }
    for (let i = 0; i < 60 && pidAlive(pid); i++) sleepMs(250);
    sleepMs(1000); // the shell takes its terminal back
    return !pidAlive(pid);
  },
  resume: (s, to, at, conversation) => {
    const terminal = s.terminal as string;
    orca(["terminal", "send", "--terminal", terminal, "--text", resumeLine(s, to, at, conversation), "--enter"]);
    let why: string | undefined;
    const outcome = answerStartupScreens(terminal, rootsRule(loadConfig().trustedRoots, at.cwd), {
      resume: "summary",
      report: (reason, screen) => {
        why = reason;
        logNotify({ source: "move", matched: s.id, blocked: reason, screen: screen.split("\n").slice(-14).join("\n") });
      },
    });
    return { outcome, why };
  },
  alive: (s) => workerPid(processes(), s.id) !== undefined,
  restore: (s, from, at) => {
    const terminal = s.terminal as string;
    orca(["terminal", "send", "--terminal", terminal, "--text", resumeLine(s, from, at), "--enter"]);
    answerStartupScreens(terminal, rootsRule(loadConfig().trustedRoots, at.cwd), { resume: "full" });
    return moverDeps.running(s, from) !== undefined;
  },
  hold: (s, on) => holdTerminal(s.terminal as string, on),
  say: (s, text) => {
    try {
      // « Resume from summary » compacts first: wait for the input box.
      orca(["terminal", "wait", "--terminal", s.terminal as string, "--for", "tui-idle", "--timeout-ms", "60000"]);
    } catch {
      // still busy: Claude Code queues the line
    }
    try {
      return typeAndConfirm(s.terminal as string, text);
    } catch {
      return false;
    }
  },
  log: logSession,
  failed: (s, limit) => void markOnce(`${s.id}:move-failed`, limit),
  state: (id, state) => void writeAgentState(id, state, now()),
  tell: (s, event, text) => {
    if (!s.parent || tellMove(s, event, text)) return;
    logNotify({ source: "move", matched: s.id, outcome: "not told yet: no orchestrator answers", text });
    changeUntold((all) => {
      all[s.id] = { session: s, event, text, at: now() };
    });
  },
};

/** The agent's launching terminal, or its project's orchestrator once that terminal is gone (notifyTarget). */
function parentTerminal(parent: string, project: string, live: Set<string>): string | undefined {
  return notifyTarget(parent, project, live, loadOrchestrators());
}

/**
 * Backup of the worker's Stop hook and of Orca's events (Orca sometimes sends no "done", or sends it
 * before the transcript closed the turn). Each tick, a live agent whose transcript closed a turn in
 * the last half hour (older ends predate this check) and whose screen shows no turn running (no
 * « esc to interrupt ») is reported; each turn end is told once whoever sees it first.
 */
function catchMissedTurnEnds(): void {
  const states = readAgentStates();
  const live = liveTerminals();
  const t = now();
  for (const s of readSessions()) {
    if (s.mode !== "terminal" || !s.terminal || !live.has(s.terminal) || s.ts < t - 48 * 3600) continue;
    if (!["working", "done"].includes(states[s.id]?.state ?? "working")) continue;
    const isGemini = s.provider === "gemini";
    const file = isGemini ? findGeminiTranscript(s) : findTranscript(s, undefined);
    const end = file ? (isGemini ? geminiLastTurnEnd(file) : lastTurnEnd(file)) : null;
    if (!end || end.at < t - 1800) continue;
    let tail: string[];
    try {
      tail = orca(["terminal", "read", "--terminal", s.terminal, "--screen"]).terminal?.tail ?? [];
    } catch {
      continue; // unreadable now: next tick
    }
    if (!tail.length || (isGemini ? agyTurnRunningOnScreen(tail) : turnRunningOnScreen(tail))) continue;
    const extra = transcriptReport(file, end.end, s.provider);
    // Its background tasks (shell, monitor) may only show on screen: the message says it is not finished.
    if (!isGemini && end.end === "done" && !extra.background?.length && backgroundOnScreen(tail)) extra.background = ["visibles à l'écran"];
    logNotify({
      source: "tick",
      state: "working",
      terminal: s.terminal,
      matched: s.id,
      missed: end.end,
      ...reportTurnEnd(s, end.end, file, end.turn, extra),
    });
  }
}

// --- worker hooks ------------------------------------------------------------------------------
// An acr worker runs with `claude --settings ~/.acr/hooks/<id>.json` (launch.ts workerSettings):
// Claude Code calls `acr worker-hook stop|notification --agent <id>` at each end of turn and each
// dialog waiting for an answer, with the event as JSON on stdin. The hook must return at once: it
// saves the event and leaves the telling to a detached `acr worker-hook <event> --agent <id> --run`.

const HOOKS_DIR = join(DATA, "hooks");
const STOP_SETTLE_MS = 10_000; // a worker that chains turns (a background task answering) is told once, at the last end

function cmdWorkerHook(): void {
  const event = positionals[1];
  const id = v.agent as string | undefined;
  if ((event !== "stop" && event !== "notification") || !id || !/^[\w-]+$/.test(id))
    fail("usage: acr worker-hook stop|notification --agent <id>");
  const saved = join(HOOKS_DIR, `${id}.${event}.json`);
  if (!v.run) {
    let input = "";
    try {
      input = readFileSync(0, "utf8");
    } catch {
      // no stdin: nothing to tell
    }
    mkdirSync(HOOKS_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(saved, input, { mode: 0o600 });
    spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", import.meta.filename, "worker-hook", event as string, "--agent", id as string, "--run"],
      {
        detached: true,
        stdio: "ignore",
      },
    ).unref();
    return;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, event === "stop" ? STOP_SETTLE_MS : 2000);
  const session = readSessions().findLast((s) => s.id === id);
  if (!session) return;
  let h: {
    transcript_path?: string;
    conversationId?: string;
    last_assistant_message?: string;
    background_tasks?: unknown[];
    notification_type?: string;
    message?: string;
  } = {};
  try {
    const raw = readFileSync(saved, "utf8").trim();
    if (raw) h = JSON.parse(raw);
  } catch {
    if (session.provider !== "gemini") return;
  }
  const isGemini = session.provider === "gemini";
  const agyConvFile =
    isGemini && typeof h.conversationId === "string" && /^[\w-]+$/.test(h.conversationId)
      ? join(process.env.ACR_AGY_BRAIN ?? AGY_BRAIN_DIR, h.conversationId, ".system_generated", "logs", "transcript.jsonl")
      : undefined;
  const file =
    typeof h.transcript_path === "string" && existsSync(h.transcript_path)
      ? h.transcript_path
      : agyConvFile && existsSync(agyConvFile)
        ? agyConvFile
        : isGemini
          ? findGeminiTranscript(session)
          : findTranscript(session, undefined);
  if (event === "notification") {
    // A permission or a question dialog waits in its terminal (an idle reminder or a quota reset is not news).
    if (!notificationWaits(h.notification_type, h.message)) return;
    writeAgentState(session.id, "waiting", now());
    logNotify({
      source: "hook",
      state: "waiting",
      matched: id,
      type: h.notification_type,
      ...reportTurnEnd(session, "waiting", file, undefined, { report: h.message }),
    });
    return;
  }
  // Stop: told once per end of turn, unless a new turn started meanwhile (its own Stop will tell).
  const end = file ? (isGemini ? geminiLastTurnEnd(file) : lastTurnEnd(file)) : null;
  if (!end) {
    logNotify({ source: "hook", state: "done", matched: id, outcome: "skipped: a new turn started" });
    return;
  }
  const background = !isGemini && end.end === "done" ? (h.background_tasks ?? []).map(taskLabel) : [];
  // With background tasks it is not finished: kept working (the snapshot shows it "background").
  writeAgentState(session.id, end.end === "blocked" ? "blocked" : background.length ? "working" : "done", now());
  const report =
    h.last_assistant_message ?? (isGemini && file ? geminiLastMessages(file, 5).findLast((m) => m.role === "assistant")?.text : undefined);
  logNotify({
    source: "hook",
    state: "done",
    matched: id,
    ...reportTurnEnd(session, end.end, file, end.turn, { report, background }),
  });
}

/** A background task as the Stop hook lists it, in a few words. */
function taskLabel(t: unknown): string {
  if (typeof t === "string") return t.slice(0, 60);
  const o = (t ?? {}) as Record<string, unknown>;
  const label = [o.description, o.command, o.type, o.id].find((x) => typeof x === "string" && x) as string | undefined;
  return (label ?? "tâche").replace(/\s+/g, " ").slice(0, 60);
}

// --- grouped notifications --------------------------------------------------------------------
// Each message typed into an idle orchestrator starts a turn that rereads its whole context (and
// rewrites the cache when it slept over an hour: a third of the cost, token audit 2026-12-13).
// Messages for an idle orchestrator wait OUTBOX_WINDOW in ~/.acr/outbox/<terminal>.json and are
// typed as one; a busy one gets them at once (Claude Code queues them into its next turn anyway).

const OUTBOX = join(DATA, "outbox");
const OUTBOX_WINDOW_MS = 90_000;

/** Type a notification into an orchestrator, grouped with others while it is idle. Returns "told" or "queued". */
function tellParent(terminal: string, text: string): string {
  let busy = true;
  try {
    const tail: string[] = orca(["terminal", "read", "--terminal", terminal, "--screen"]).terminal?.tail ?? [];
    busy = turnRunningOnScreen(tail);
  } catch {
    // unreadable screen: type at once, as before
  }
  if (busy || !/^term_[\w-]+$/.test(terminal)) {
    orca(["terminal", "send", "--terminal", terminal, "--text", text, "--enter"]);
    return "told";
  }
  mkdirSync(OUTBOX, { recursive: true, mode: 0o700 });
  const file = join(OUTBOX, `${terminal}.json`);
  const first = withLock(file, () => {
    const pending: string[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    pending.push(text);
    writeAtomic(file, JSON.stringify(pending));
    return pending.length === 1;
  });
  // The first message of a group starts the flusher; the others join it.
  if (first)
    spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "flush-outbox", "--terminal", terminal], {
      detached: true,
      stdio: "ignore",
    }).unref();
  return "queued";
}

/** `acr flush-outbox --terminal T` (internal): after the window, type the waiting messages as one. */
function cmdFlushOutbox(): void {
  const terminal = v.terminal as string;
  if (!terminal || !/^term_[\w-]+$/.test(terminal)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, OUTBOX_WINDOW_MS);
  const file = join(OUTBOX, `${terminal}.json`);
  const pending = withLock(file, () => {
    const list: string[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    if (existsSync(file)) unlinkSync(file);
    return list;
  });
  if (!pending?.length) return;
  const typed = typeInto(terminal, groupedText(pending));
  logNotify({ source: "outbox", terminal, messages: pending.length, outcome: typed ? "told grouped" : "parent gone" });
}

const NOTIFIED = join(DATA, "notified.json");

/**
 * Records in notified.json that the parent was told `key` for this agent; false when it already was
 * (the same turn end when `turn` is known, else the same state since the agent last started working)
 * or the lock timed out.
 */
function markTold(id: string, key: string, turn: string | undefined): boolean {
  const fresh = withLock(NOTIFIED, () => {
    const seen = readNotified(NOTIFIED);
    if (turn ? seen[`${id}:turn`] === turn : seen[id] === key) return false;
    seen[id] = key;
    if (turn) seen[`${id}:turn`] = turn;
    writeAtomic(NOTIFIED, JSON.stringify(seen));
    return true;
  });
  return fresh === true;
}

/** Records `value` under `key` in notified.json; false when it was already there (told before) or the lock timed out. */
function markOnce(key: string, value: string): boolean {
  const fresh = withLock(NOTIFIED, () => {
    const seen = readNotified(NOTIFIED);
    if (seen[key] === value) return false;
    seen[key] = value;
    writeAtomic(NOTIFIED, JSON.stringify(seen));
    return true;
  });
  return fresh === true;
}

/**
 * When the agent stopped on its own model's usage limit ("You've hit your Fable limit … /model to
 * switch models"), switch it to another model in place: `/model opus` typed into its session, then
 * a line telling it to carry on. Same account and same session, so no account is switched in an
 * active session. Once per error. The account's own 5-hour or weekly limit is left alone (the caller
 * notifies, as for any blocked agent). Returns the outcome, or undefined when it does not apply.
 */
function switchModelOnLimit(s: Session, transcript: string | undefined): Record<string, unknown> | undefined {
  if (s.provider === "gemini") return undefined;
  const err = transcript ? lastApiError(transcript) : undefined;
  const limited = err ? modelLimit(err.text) : undefined;
  if (!err || !limited || !s.terminal) return undefined;
  const to = fallbackModel(limited);
  const switchedFrom = { limit: limited, to };
  if (!markOnce(`${s.id}:model`, err.uuid || err.text))
    return { ...switchedFrom, outcome: "skipped: model already switched for this error" };
  const live = liveTerminals();
  if (!live.has(s.terminal)) return { ...switchedFrom, outcome: "skipped: agent terminal gone" };
  // Claude Code drops a line typed in the second or two after it handled a local command such as
  // /model: each line is checked on screen and typed again when it did not land.
  if (!typeAndConfirm(s.terminal, `/model ${to}`, "Set model to"))
    return { ...switchedFrom, outcome: "failed: /model not confirmed on screen" };
  const text = modelSwitchText(limited, to);
  if (!typeAndConfirm(s.terminal, text)) return { ...switchedFrom, outcome: `failed: now ${to}, but the resume line did not land` };
  const parent = s.parent ? parentTerminal(s.parent, s.project, live) : undefined;
  const parentTold = !!parent;
  if (parent) tellParent(parent, modelSwitchNote(s, limited, to));
  return { ...switchedFrom, outcome: `switched model: ${limited} limit, now ${to}`, parentTold };
}

/** Types `text` into the terminal, up to 3 times, until the screen shows it typed (and `reply` after it). */
function typeAndConfirm(terminal: string, text: string, reply?: string): boolean {
  for (let i = 0; i < 3; i++) {
    orca(["terminal", "send", "--terminal", terminal, "--text", text, "--enter"]);
    if (screenShows(terminal, text.slice(0, 40), 4000, reply)) return true;
  }
  return false;
}

/**
 * Waits (polling every 300 ms, at most `timeoutMs`) until the last line typed into Claude Code
 * ("❯ …" above the empty input box) starts with `typed` and, when given, a later line holds `reply`.
 * Looking at the last typed line only, an older confirmation still on screen is not taken for a new one.
 */
function screenShows(terminal: string, typed: string, timeoutMs: number, reply?: string): boolean {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const tail: string[] = orca(["terminal", "read", "--terminal", terminal, "--screen"]).terminal?.tail ?? [];
      if (lastTypedShows(tail, typed, reply)) return true;
    } catch {
      // terminal unreadable for a moment: try again until the deadline
    }
    if (Date.now() > deadline) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  }
}

function readNotified(file: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {}; // missing or unreadable: at worst one message is repeated
  }
}

/**
 * How the agent's last turn ended according to its transcript ("done" or "blocked"), or undefined
 * while no turn has closed. Claude Code may write the end of the turn just after Orca's event:
 * waits up to ~3 s for it. Without a transcript (not found), falls back to the terminal being idle
 * once the agent is over a minute old.
 */
function confirmedTurnEnd(
  s: Session,
  claudeSession: string | undefined,
): { end: "done" | "blocked"; file?: string; turn?: string } | undefined {
  for (let i = 0; i < 7; i++) {
    const f = findTranscript(s, claudeSession);
    if (!f) break;
    const end = lastTurnEnd(f);
    if (end) return { end: end.end, file: f, turn: end.turn || undefined };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  if (findTranscript(s, claudeSession)) return undefined;
  return now() - s.ts > 60 && s.terminal && isIdle(s.terminal) ? { end: "done" } : undefined;
}

/** The agent's transcript: by its Claude session id when Orca gave it, else by its launch prompt. */
function findTranscript(s: Session, claudeSession: string | undefined): string | undefined {
  const projects = join(loadConfig().accounts[0]?.configDir ?? join(HOME, ".claude"), "projects");
  const promptFile = join(DATA, "prompts", `${s.id}.md`);
  // A moved agent goes on in another conversation (move.ts), whose id is known.
  if (!claudeSession && s.claudeSession) return findBySessionId(projects, s.claudeSession);
  return (
    (claudeSession && findBySessionId(projects, claudeSession)) ||
    (existsSync(promptFile) ? findByPrompt(projects, s.ts, readFileSync(promptFile, "utf8"), { cwd: s.cwd }) : undefined)
  );
}

/** Status of an orchestrator's own terminal (not a delegated agent), for the phone dashboard. */
function recordOrchestratorState(state: string): void {
  const list = loadOrchestrators();
  if (!list.length) return;
  let handle = v.terminal as string | undefined;
  if (!handle && v.pane) {
    const t = (orca(["terminal", "list"]).terminals ?? []).find(
      (x: { tabId: string; leafId: string }) => `${x.tabId}:${x.leafId}` === v.pane,
    );
    handle = t?.handle;
  }
  const o = handle ? list.find((x) => x.terminal === handle) : undefined;
  if (o) writeAgentState(`orch:${o.name}`, state, now());
  if (o && state === "done") remindUnaskedQuestion(o);
}

/**
 * An orchestrator that ends its turn on a question to Badis without acr ask leaves it unseen: he is
 * only notified of acr questions. acr types a reminder into it, once per question (from Orca's "done"
 * and from acr tick, whichever sees it first).
 */
function remindUnaskedQuestion(o: Orchestrator, live?: Set<string>): void {
  // Friday asks on Telegram; Jarvis's terminal is where Badis talks to it directly.
  if (o.name === "friday" || o.name === "jarvis" || !o.terminal) return;
  try {
    const file = orchTranscript(o);
    const end = file ? lastTurnEnd(file) : null;
    if (!file || !end || end.end !== "done" || end.at < now() - 1800) return;
    const msgs = lastMessages(file, 20);
    const reply = msgs.findLast((m) => m.role === "assistant")?.text;
    const turnStart = msgs.findLast((m) => m.role === "user")?.at ?? end.at - 3600;
    // An information (acr tell) asks nothing: it covers no question.
    const asked = loadApprovals()
      .filter((a) => a.kind !== "info")
      .map((a) => ({
        id: a.id,
        at: a.at,
        pending: a.status === "pending",
        own: a.terminal === o.terminal || a.project === basename(o.project),
      }));
    if (!unaskedQuestion(reply, turnStart, asked)) return;
    // Once per question: an orchestrator repeating the same question each turn is reminded once.
    if (!markOnce(`orch:${o.name}:unasked`, questionLine(reply) || end.turn)) return;
    const typed = typeInto(o.terminal, askReminderText(reply), live);
    logNotify({ source: "ask-reminder", orchestrator: o.name, outcome: typed ? "reminded" : "not typed" });
  } catch {
    // unreadable transcript: next tick
  }
}

/** Reset the dedupe mark when an agent starts working again, so its next "done" is reported. */
function cmdNotifyWorking(): void {
  const file = join(DATA, "notified.json");
  if (!existsSync(file)) return;
  const session = readSessions()
    .reverse()
    .find((s) => (v.terminal && s.terminal === v.terminal) || (v.pane && s.paneKey === v.pane));
  if (!session) return;
  withLock(file, () => {
    const seen = readNotified(file);
    if (seen[session.id]) {
      delete seen[session.id];
      writeAtomic(file, JSON.stringify(seen));
    }
  });
}

// --- approvals ---------------------------------------------------------------------------

/**
 * Deliver a question to Jarvis (or Friday when critical). Returns false if that terminal is not up.
 * An information typed there has been read.
 */
function deliver(a: Approval, live = liveTerminals()): boolean {
  const role = roleFor(a);
  const info = a.kind === "info";
  if (!typeInto(loadRoles()[role], info ? infoText(a) : questionText(a), live)) return false;
  updateApprovals((list) => {
    const x = list.find((y) => y.id === a.id);
    if (x) x.delivered = true;
    if (x && info && x.status === "unread") Object.assign(x, { status: "read", readAt: now() });
  });
  return true;
}

/** The project the caller works for, and its acr launch if it is an agent. */
function askerPlace(terminal: string): { launch?: Session; cwd: string } {
  // An acr agent asks for the project it was launched for; its orchestrator gets the answer too.
  const launch = terminal
    ? readSessions()
        .reverse()
        .find((s) => s.mode === "terminal" && s.terminal === terminal)
    : undefined;
  // An orchestrator asks for its own project, whatever folder it is in (Jarvis works all over ~/Projects).
  const scope = process.env.ACR_ROLE === "orchestrator" ? process.env.ACR_SCOPE : undefined;
  // Same from a registered orchestrator's terminal started without acr's environment (Jarvis's
  // home terminal, opened by Orca): its folder never decides (2026-12-12, filed under revery-silk).
  const registered = terminal ? loadOrchestrators().find((o) => o.terminal === terminal) : undefined;
  const cwd = askerFolder({
    explicit: v.project ? realpathSync(resolve(v.project as string)) : undefined,
    launched: launch?.project,
    scope,
    orchestrator: registered?.project,
    gitRoot: mainRepoOf(process.cwd()),
    cwd: process.cwd(),
  });
  return { launch, cwd };
}

/** Ask the fresh eye, on an account allowed for this project: a short call, not an agent (no role or queue). */
function askEye(images: string[]): Eye {
  const r = choose({ project: askerPlace(process.env.ORCA_TERMINAL_HANDLE ?? "").cwd, model: EYE_MODEL, size: "s" });
  if (!r.ok) throw new Error(r.reason);
  return freshEye(r.account, images, LOOKS);
}

/** `acr look`: the control sheets of a picture or video, then their signature (look.ts). */
function cmdLook(): void {
  const args = positionals.slice(1);
  if (args[0] === "sign") {
    const by = process.env.ORCA_TERMINAL_HANDLE ?? "terminal";
    const { codes = "", compared = "", defects = "" } = v;
    const { approved, answer: answers } = v;
    if (approved && !lookApproved(args[1] ?? "", approved, loadApprovals()))
      fail(`--approved ${approved} : il faut un « oui » de Jarvis ou de Badis à une question qui cite ${args[1]}`);
    try {
      const look = signLook(args[1] ?? "", { codes, compared, defects, reason: v.reason, answers, approved, by }, now());
      console.log(`${look.id} signé : ${look.files.map((f) => basename(f.path)).join(", ")} peut partir (acr ask|tell --badis).`);
    } catch (e) {
      fail((e as Error).message);
    }
    return;
  }
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : fail(`no such file: ${p}`));
  const refs = (v.ref ?? []).map(real);
  const noRef = v["no-ref"]?.trim();
  if (!args.length)
    fail('usage: acr look <file>… --ref <image>… | --no-ref "<why>" ; acr look sign <id> --codes … --compared … --defects … --answer …');
  if (!refs.length && !noRef) fail('--ref <image de référence validée>, ou --no-ref "<pourquoi il n\'y en a pas>"');
  const files = args.map(real);
  if (refs.some((r) => files.some((f) => sha256(f) === sha256(r)))) fail("la référence est le fichier lui-même");
  try {
    const look = makeLook(files, refs, noRef, now());
    console.log(`${look.id} : ouvre chaque planche avec Read et note le code écrit en haut à gauche.`);
    for (const s of look.sheets) console.log(`  ${s.path}  (${s.shows})`);
    console.log(
      "Cherche : visage, yeux, mains, nombre de membres, arme et accessoires, proportions, éléments coupés ou disparus, texte, mouvement.",
    );
    const eye = addEye(look, askEye);
    if (eye.failed)
      console.log(`Relecteur neuf indisponible (${eye.failed}) : Badis le lira. Regarde comme si tu ne connaissais pas le projet.`);
    else
      console.log(`Un relecteur neuf, sans contexte, le juge « ${eye.level} ». Ce qui lui paraît bizarre :\n${eyePoints(eye) || "  rien"}`);
    console.log(
      `Puis : acr look sign ${look.id} --codes "<dans l'ordre>" --compared "<ce que tu as vérifié>" --defects "aucun" (s'il en reste : corrige, puis recommence)` +
        (eye.odd.length ? `, et pour chacun de ses ${eye.odd.length} points, dans l'ordre : --answer "voulu|faux|reste : <pourquoi>"` : ""),
    );
  } catch (e) {
    fail((e as Error).message);
  }
}

/** `acr ask`: a question that waits for a decision or an answer. */
function cmdAsk(): void {
  askOrTell(false);
}

/** `acr tell`: an information, notified and shown like a question but never pending. */
function cmdTell(): void {
  askOrTell(true);
}

/** Pending questions Badis can no longer see in full (asked before copies existed, or not copied). */
function warnBrokenMedia(): void {
  for (const b of brokenMedia(loadApprovals()))
    console.error(
      `acr: warning: ${b.id} (${b.project}) is pending but its media no longer opens on the phone: ${b.path} (${b.why}). ` +
        `If it is yours, ask it again with the file: acr ask --badis --replaces ${b.id} … --image|--video <file>`,
    );
}

function askOrTell(info: boolean): void {
  const question = positionals.slice(1).join(" ");
  if (info && v.options) fail("acr tell takes no --options: a choice is a question (acr ask)");
  if (!info) {
    const why = notAQuestion(question, parseOptions(v.options));
    if (why)
      fail(
        `ce n'est pas une question (${why}). Pour une simple information, utilise acr tell "<message>" (mêmes --badis, --image, --video, --detail).`,
      );
  }
  const terminal = (v.terminal as string) ?? process.env.ORCA_TERMINAL_HANDLE ?? "";
  const { launch, cwd } = askerPlace(terminal);
  const replaces = v.replaces as string | undefined;
  const detailFile = v["detail-file"] as string | undefined;
  if (detailFile && !existsSync(detailFile)) fail(`no such detail file: ${detailFile}`);
  const detail = detailFile ? readFileSync(detailFile, "utf8") : (v.detail as string | undefined);
  const images = (v.image ?? []).map((p) => {
    const abs = resolve(p);
    if (!existsSync(abs)) fail(`no such image: ${p}`);
    return realpathSync(abs);
  });
  const videoPaths = (v.video ?? []).map((p) => {
    const abs = resolve(p);
    if (!existsSync(abs)) fail(`no such video: ${p}`);
    const path = realpathSync(abs);
    checkVideo(path);
    return path;
  });
  if (videoPaths.length > MAX_VIDEOS) fail(`at most ${MAX_VIDEOS} videos`);
  // The agent may delete or render its files again before Badis looks: the phone opens these copies.
  const { copies, failed } = freezeMedia([...images, ...videoPaths]);
  for (const f of failed) console.error(`acr: no copy of ${f.path} (${f.error}): keep that file until the question is closed`);
  // Badis only gets a picture or video that was looked at: the copy is what is checked, it is what he opens.
  // Every question shows on his phone with its media, also one asked to Jarvis or Friday.
  const looks: Look[] = [];
  const unseen: string[] = [];
  for (const p of new Set([...images, ...videoPaths])) {
    const look = signedLook(sha256(copies[p] ?? p), now());
    if (look) looks.push(look);
    else unseen.push(p);
  }
  if (unseen.length) {
    discardCopies(copies);
    fail(refusal(unseen));
  }
  const shown = [...new Set([...images, ...videoPaths])];
  const weak = condemned(
    shown.map((p) => sha256(copies[p] ?? p)),
    now(),
  );
  if (weak?.eye) {
    discardCopies(copies);
    fail(
      `le relecteur neuf a jugé « amateur » (${weak.id}) : ${weak.files.map((f) => basename(f.path)).join(", ")}. À refaire :\n${eyePoints(weak.eye)}`,
    );
  }
  let a: Approval;
  try {
    // Videos are probed (duration, size, poster) before the lock: ffmpeg can take a second. The
    // copy is what is probed: its size is the one the phone will get.
    const videos = videoPaths.map((path) => ({ ...probeVideo(copies[path] ?? path), path }));
    a = updateApprovals((list) => {
      // A corrected question replaces the old one: Badis never answers both.
      if (replaces) {
        try {
          withdrawApproval(list, replaces, "remplacée par une nouvelle question", now());
        } catch (e) {
          console.error(`acr: --replaces: ${(e as Error).message}`);
        }
      }
      const x = newApproval(
        {
          question,
          options: parseOptions(v.options),
          critical: v.critical as boolean,
          forBadis: v.badis as boolean,
          images,
          videos,
          copies,
          detail,
          note: lookNote(looks),
          project: projectOf(cwd, loadOrchestrators()),
          terminal,
          parent: launch?.parent,
          info,
        },
        list,
        now(),
      );
      if (terminal && terminal === loadRoles().jarvis) x.askedByJarvis = true;
      list.push(x);
      return x;
    });
  } catch (e) {
    discardCopies(copies);
    throw e;
  }
  if (!info) warnBrokenMedia();
  if (info) {
    if (!a.forBadis && !deliver(a))
      console.error(
        `acr: ${roleFor(a) === "jarvis" ? "Jarvis" : "Friday"}'s terminal is not running: ${a.id} is delivered by acr tick once it is up`,
      );
    console.log(a.id);
    return;
  }
  if (a.forBadis) {
    if (!terminal) console.error("acr: no ORCA_TERMINAL_HANDLE: Badis's answer can only be read with acr approvals");
    console.error(`acr: if Badis answers you another way, or the question becomes moot: acr withdraw ${a.id}`);
    console.log(a.id);
    return;
  }
  const role = roleFor(a);
  if (!terminal) console.error("acr: no ORCA_TERMINAL_HANDLE: the answer can only be read with acr approvals");
  if (!deliver(a)) {
    console.error(
      `acr: ${role === "jarvis" ? "Jarvis" : "Friday"}'s terminal is not running (~/.acr/roles.json): ${a.id} stays pending, ` +
        "delivered by acr tick once it is up" +
        (a.critical ? "; it also shows on the phone HUD" : ""),
    );
  }
  console.log(a.id);
}

function cmdAnswer(): void {
  const id = positionals[1];
  const answer = positionals.slice(2).join(" ");
  if (!id || !answer) fail('usage: acr answer <id> "<answer>" [--by jarvis|badis]');
  const by = (v.by ?? "jarvis") as Answerer;
  const jarvis = loadRoles().jarvis;
  const note = applyAnswer(id, answer, by, jarvis && process.env.ORCA_TERMINAL_HANDLE === jarvis ? "jarvis" : undefined);
  console.log(`${id} answered by ${by}: ${note}`);
}

function cmdWithdraw(): void {
  const id = positionals[1];
  if (!id) fail('usage: acr withdraw <id> ["<why>"]');
  try {
    updateApprovals((list) => withdrawApproval(list, id, positionals.slice(2).join(" "), now()));
  } catch (e) {
    fail((e as Error).message);
  }
  console.log(`${id} withdrawn`);
}

function cmdApprovals(): void {
  const all = loadApprovals();
  const list = v.pending ? pendingApprovals(all) : all;
  if (v.json) return void console.log(JSON.stringify(list, null, 2));
  if (!list.length) return void console.log(v.pending ? "no pending question" : "no question");
  for (const a of list) {
    const head = `${a.id}\t${a.status}${a.critical ? " CRITICAL" : ""}${a.status === "pending" && !a.delivered ? " (not delivered)" : ""}\t${a.project}`;
    const lost = a.status === "answered" && a.answerDelivered === false ? " (answer not delivered yet)" : "";
    const tail =
      a.kind === "info"
        ? "\t(info)"
        : a.status !== "pending"
          ? `\t-> ${a.answer} (${a.by})${lost}`
          : a.options.length
            ? `\t[${a.options.join(" | ")}]`
            : "";
    console.log(`${head}\t${a.question}${tail}`);
  }
}

function cmdRoles(): void {
  const roles = loadRoles();
  if (positionals[1] === "set") {
    const role = positionals[2];
    if (role !== "jarvis" && role !== "friday") fail("usage: acr roles set jarvis|friday [terminal]");
    const terminal = positionals[3] ?? process.env.ORCA_TERMINAL_HANDLE;
    if (!terminal) fail("no terminal given and no ORCA_TERMINAL_HANDLE");
    roles[role as "jarvis" | "friday"] = terminal;
    saveRoles(roles);
  }
  const live = liveTerminals();
  for (const r of ["jarvis", "friday"] as const) {
    const t = roles[r];
    console.log(`${r}\t${t ?? "-"}\t${t ? (live.has(t) ? "running" : "not running") : "unset"}`);
  }
}

/**
 * Every morning (first tick from 08:00, once a day): each project's orchestrator gets the list of
 * its questions to Badis pending for more than 3 days, to withdraw them or ask them again up to
 * date. acr withdraws nothing itself. Jarvis's home terminal only gets Jarvis's own questions;
 * a project without a live orchestrator is skipped (it is told the next morning).
 */
function remindStaleQuestions(): void {
  const seen = readNotified(NOTIFIED);
  const day = staleCheckDay(new Date(), seen["stale-questions"]);
  if (!day) return;
  const stale = staleQuestions(loadApprovals(), now());
  if (!markOnce("stale-questions", day) || !stale.length) return;
  const live = liveTerminals();
  const orchestrators = loadOrchestrators();
  const byProject = new Map<string, Approval[]>();
  for (const a of stale) byProject.set(a.project, [...(byProject.get(a.project) ?? []), a]);
  for (const [project, items] of byProject) {
    const o =
      orchestrators.find((x) => x.name === project) ?? orchestrators.find((x) => x.name !== "jarvis" && basename(x.project) === project);
    if (!o?.terminal || !live.has(o.terminal) || o.paused) {
      logNotify({ source: "stale-questions", project, questions: items.length, outcome: "no orchestrator" });
      continue;
    }
    const outcome = tellParent(o.terminal, staleText(items, now()));
    logNotify({ source: "stale-questions", project, orchestrator: o.name, questions: items.length, outcome });
  }
}

/** Questions not yet delivered (Jarvis or Friday was down): try again. */
function redeliver(): void {
  const live = liveTerminals();
  if (!live.size) return;
  for (const a of pendingApprovals(loadApprovals())) if (!a.delivered) deliver(a, live);
  // Informations for Jarvis or Friday that could not be typed yet (never those for Badis: the phone shows them).
  for (const a of loadApprovals()) if (a.kind === "info" && a.status === "unread" && !a.delivered && !a.forBadis) deliver(a, live);
  // Answers that reached no terminal (the asker had closed): to its orchestrator once it is up.
  for (const a of undeliveredAnswers(loadApprovals(), now())) deliverAnswer(a, live);
}

/** The main repository of the git folder `dir` is in (a worktree's own repository), if any. */
function mainRepoOf(dir: string): string | undefined {
  try {
    const common = execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    return common.endsWith("/.git") ? dirname(common) : undefined;
  } catch {
    return undefined; // not in a git folder
  }
}

function cmdFreeze(): void {
  if (v.off) {
    saveFreeze(undefined);
    console.log("freeze off");
    return;
  }
  if (!v.until) {
    const f = loadFreeze();
    console.log(
      f
        ? `frozen until ${new Date(f.until * 1000).toISOString()}; allowed: ${f.allow.join(", ") || "none"}${f.reason ? `; ${f.reason}` : ""}`
        : "no freeze",
    );
    return;
  }
  const until = Date.parse(v.until as string) / 1000;
  if (!Number.isFinite(until) || until <= Date.now() / 1000) fail("--until must be a future date, e.g. 2026-12-21T02:00");
  saveFreeze({ until, allow: (v.allow as string[] | undefined) ?? [], reason: v.reason as string | undefined });
  console.log(`frozen until ${new Date(until * 1000).toISOString()}`);
}

const commands: Record<string, () => void> = {
  freeze: cmdFreeze,
  ask: cmdAsk,
  look: cmdLook,
  tell: cmdTell,
  answer: cmdAnswer,
  approvals: cmdApprovals,
  withdraw: cmdWithdraw,
  roles: cmdRoles,
  orchestrator: cmdOrchestrator,
  queue: cmdQueue,
  hub: () =>
    void hubCommand(positionals.slice(1), { host: v.host, port: v.port, keyId: v["key-id"], team: v.team }).catch((e) =>
      fail((e as Error).message),
    ),
  "worker-hook": cmdWorkerHook,
  // Check each Gemini account's own agy folder (~/.acr/agy/<id>): signed in → used beside other sessions.
  "gemini-profiles": () => {
    for (const r of refreshGeminiProfiles(readGeminiAccounts(loadConfig().gemini))) {
      console.log(`${r.id}: ${r.signedIn ? "dossier propre connecté" : "pas connecté"}`);
    }
  },
  "flush-outbox": cmdFlushOutbox,
  "recheck-waiting": cmdRecheckWaiting,
  move: cmdMove,
  notify: () => {
    if (v.state === "working") cmdNotifyWorking();
    cmdNotify();
  },
  snapshot: () =>
    void currentSnapshot()
      .then((s) => console.log(JSON.stringify(s)))
      .catch((e) => fail((e as Error).message)),
  // internal: reread the slow facts behind a snapshot (see facts.ts)
  "refresh-facts": () => void refreshFacts(),
  // the media index behind Le Hub « Media » (see media-refresh.ts)
  "refresh-media": () => void refreshMediaOnce().catch((e) => fail((e as Error).message)),
  tick: () => {
    try {
      ensureOrchestrators();
    } finally {
      refresh();
      // Each step on its own: one failing (no config, Orca busy) must not skip the others.
      const steps = [
        () => recordSample(accountStates(loadConfig()), now()),
        () => {
          // Local Gemini daily token usage & terminal/log quota error detection (no network calls).
          const t = now();
          const sessions = readSessions();
          const synced = syncGeminiUsage(sessions, t);
          const hits = checkGeminiTerminalQuotaErrors(sessions, liveTerminals(), t);
          for (const h of hits) logNotify({ source: "gemini-quota", account: h.account, matched: h.sessionId, reason: h.reason });
          if (hits.length || synced.markedFull.length) refresh();
        },
        redeliver, // questions Jarvis or Friday could not receive yet
        catchMissedTurnEnds, // agents whose end of turn Orca did not report
        startMover, // agents stopped by their account's limit: resumed on another one (detached)
        watchClaudeStatus, // stalled orchestrators: is Claude itself down?
        warnBurn, // accounts heading for their weekly wall before the reset: Friday tells Badis
        keepWarm, // token plan experiment: two orchestrators kept warm for 48 h
        refreshMediaBehind, // Le Hub « Media »: new pictures, videos, files and artifacts (detached)
        () => void sweepCopies(now()), // frozen media of questions closed for 30 days
        remindStaleQuestions, // every morning: questions to Badis unanswered for 3 days, to their orchestrator
        () => {
          // orchestrators that left a question to Badis in their terminal, without acr ask
          const live = liveTerminals();
          for (const o of loadOrchestrators()) if (o.terminal && live.has(o.terminal) && !o.paused) remindUnaskedQuestion(o, live);
        },
        () => {
          // launches waiting for the Mac to have room: one start now, and a drainer for the rest
          drainOnce();
          if (loadQueue().some((x) => x.pid === undefined)) ensureDrainer();
        },
      ];
      for (const step of steps) {
        try {
          step();
        } catch (e) {
          console.error(`acr tick: ${(e as Error).message}`);
        }
      }
    }
  },
  route: cmdRoute,
  init: cmdInit,
  status: cmdStatus,
  pick: cmdPick,
  launch: () => cmdLaunch(false),
  run: () => cmdLaunch(true),
  dashboard: refresh,
};

const cmd = commands[positionals[0] ?? ""];
if (!cmd) fail(`usage: acr ${Object.keys(commands).join("|")} [options] (see the top of src/cli.ts)`);
try {
  cmd?.();
} catch (e) {
  fail((e as Error).message);
}
