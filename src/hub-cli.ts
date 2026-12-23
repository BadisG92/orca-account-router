// `acr hub …`: the Le Hub server with its real effects, pairing, APNs key, LaunchAgent.
//   acr hub serve [--host 127.0.0.1 --port N]   run the server (LaunchAgent: com.user.acr-hub)
//   acr hub pair                                 reopen pairing for 15 min
//   acr hub status                               LaunchAgent, pairing, devices, push on/off
//   acr hub install | uninstall                  LaunchAgent (starts at login, KeepAlive)
//   acr hub apns install <file.p8> --key-id X --team T
//   acr hub push-test                            send a test notification to every device
//
// State: ~/.acr/hub.json (pairing, APNs key id/team, approvals already pushed),
// ~/.acr/hub-devices.json (APNs device tokens), ~/.acr/hub-activities.json (Live Activity tokens and
// what was last sent to the activity), ~/.acr/hub.log (no secrets; tokens shortened to 8 characters).
// Secrets (bearer token, APNs key): macOS keychain only (keychain.ts).
// Loopback test mode (--host 127.0.0.1 only): ACR_HUB_TEST_TOKEN replaces the keychain token and
// ACR_HUB_TEST_PEER names the Tailscale node a local caller pretends to be, so the server can be
// exercised with temporary data without touching the keychain or Tailscale.

import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { answerDeliveries, missionTerminal, recordAnswerDelivery, terminalHeld } from "./actions.ts";
import { agentTranscript, orchTranscript, projectsDir } from "./agent-state.ts";
import { type ApnsConfig, apnsJwt, lineToPem, pemToLine, sendApns } from "./apns.ts";
import { answerApproval, loadApprovals, oneLine, readInfo, updateApprovals } from "./approvals.ts";
import { type FableWeek, fableReplies, readSeen, tallyFable } from "./fable.ts";
import { knownTerminals } from "./facts.ts";
import { geminiActivityLine, geminiLastMessages, geminiOpenCall, geminiPendingDialog } from "./gemini-transcript.ts";
import {
  type ActivityKind,
  type ActivityToken,
  APNS_TOPIC,
  apnsDisposition,
  checkAnswerable,
  checkReadable,
  contentState,
  DEFAULT_ALLOWED,
  type Device,
  dialogKeys,
  HUB_PORT,
  HubError,
  type HubSnapshot,
  infoPushPayload,
  LIVE_ACTIVITY_TOPIC,
  type LiveSend,
  type LiveState,
  type LiveTokens,
  liveAfter,
  liveDecision,
  liveOnToken,
  orchestratorGuard,
  PAIR_WINDOW,
  type PairState,
  type Peer,
  parseJournal,
  parseWhois,
  pushPayload,
  rememberPushed,
  resolveBind,
  toPush,
  UPLOAD_KEEP,
  upsertDevice,
} from "./hub.ts";
import { type AgentDetail, createHubServer, type Journal } from "./hub-server.ts";
import { logHud, missionText, readHudLog } from "./hud.ts";
import { APNS_SERVICE, keychainGet, keychainHas, keychainSet, TOKEN_SERVICE } from "./keychain.ts";
import { isIdle, liveTerminals, orca } from "./launch.ts";
import { readCache as readLimitsCache } from "./limits.ts";
import { mediaIndex } from "./media-refresh.ts";
import { loadOrchestrators, saveOrchestrators } from "./orchestrator.ts";
import { currentSnapshot } from "./snapshot.ts";
import { DATA, ensureData, HOME, loadConfig, readSessionLog, readSessions, writeAtomic } from "./store.ts";
import { activityLine, lastMessages, type Pending, pendingDialog } from "./transcript.ts";

const run = promisify(execFile);
const HUB_FILE = join(DATA, "hub.json");
const DEVICES_FILE = join(DATA, "hub-devices.json");
const ACTIVITIES_FILE = join(DATA, "hub-activities.json");
const LOG_FILE = join(DATA, "hub.log");
const UPLOADS = join(DATA, "hub-uploads");
const LOGS = join(DATA, "hub-logs");
/** How long the app's logs are kept on the Mac. */
const LOG_KEEP = 30 * 86400;
const LABEL = "com.user.acr-hub";
const PLIST = join(HOME, "Library/LaunchAgents", `${LABEL}.plist`);
const BRAIN = process.env.ACR_BRAIN ?? join(HOME, "Brain");
const CLI = join(import.meta.dirname, "cli.ts");
const now = () => Math.floor(Date.now() / 1000);
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

interface HubState extends PairState {
  apns?: { keyId: string; teamId: string };
  pushed: string[]; // critical approvals already notified
  privateProjects?: string[]; // their notifications carry the title only (CV, applications: nothing on a locked phone)
}

function loadState(): HubState {
  const s = existsSync(HUB_FILE) ? (JSON.parse(readFileSync(HUB_FILE, "utf8")) as Partial<HubState>) : {};
  return {
    claimed: !!s.claimed,
    openUntil: s.openUntil,
    allowed: s.allowed ?? DEFAULT_ALLOWED,
    apns: s.apns,
    pushed: s.pushed ?? [],
    ...(s.privateProjects ? { privateProjects: s.privateProjects } : {}),
  };
}

function saveState(s: HubState): void {
  ensureData();
  writeAtomic(HUB_FILE, `${JSON.stringify(s, null, 2)}\n`);
}

function loadDevices(): Device[] {
  return existsSync(DEVICES_FILE) ? (JSON.parse(readFileSync(DEVICES_FILE, "utf8")) as Device[]) : [];
}

function saveDevices(d: Device[]): void {
  writeAtomic(DEVICES_FILE, `${JSON.stringify(d, null, 2)}\n`);
}

// --- Tailscale -------------------------------------------------------------------------------

function tailscaleBin(): string {
  for (const p of ["/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]) {
    if (existsSync(p)) return p;
  }
  return "tailscale";
}

function tailscaleIp(): string | undefined {
  try {
    return execFileSync(tailscaleBin(), ["ip", "-4"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  } catch {
    return undefined;
  }
}

function tailscaleSelfUser(): number | undefined {
  try {
    const s = JSON.parse(execFileSync(tailscaleBin(), ["status", "--json"], { encoding: "utf8", timeout: 5000, maxBuffer: 8 << 20 }));
    return typeof s.Self?.UserID === "number" ? s.Self.UserID : undefined;
  } catch {
    return undefined;
  }
}

async function whois(ip: string): Promise<Peer | undefined> {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return undefined;
  try {
    const { stdout } = await run(tailscaleBin(), ["whois", "--json", ip], { timeout: 5000 });
    return parseWhois(stdout);
  } catch {
    return undefined;
  }
}

// --- reads -----------------------------------------------------------------------------------

function orchTranscriptByName(name: string): string | undefined {
  const o = loadOrchestrators().find((x) => x.name === name);
  return o ? orchTranscript(o) : undefined;
}

const safe = <T>(fn: () => T, fallback: T): T => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

const LIVE_STATES = ["working", "background", "waiting", "blocked", "done", "running"];

// Built in this process: the slow readings (top, Orca) come from facts.ts, the rest takes ~20 ms.
// The phone, the widgets and the event stream ask for it at once, and each build reads every
// orchestrator's transcript: one build serves the callers of the next 1.5 s, and an action starts a new one.
const SNAPSHOT_REUSE_MS = 1500;
let lastBuild: { at: number; snap: Promise<HubSnapshot> } | undefined;

function snapshot(): Promise<HubSnapshot> {
  if (lastBuild && Date.now() - lastBuild.at < SNAPSHOT_REUSE_MS) return lastBuild.snap;
  const snap = buildSnapshot();
  lastBuild = { at: Date.now(), snap };
  snap.catch(() => {
    if (lastBuild?.snap === snap) lastBuild = undefined;
  });
  return snap;
}

const changed = () => {
  lastBuild = undefined;
};

// Fable per account: rg over a week of transcripts (~1 s), recounted in the background every 5 minutes.
const FABLE_EVERY_MS = 5 * 60_000;
let fable: { at: number; weeks: Map<string, FableWeek> } | undefined;
let fableBusy = false;

function fableWeeks(accounts: { id: string; sevenReset: number | null }[]): Map<string, FableWeek> | undefined {
  if (!fableBusy && (!fable || Date.now() - fable.at > FABLE_EVERY_MS)) {
    fableBusy = true;
    countFable(accounts)
      .then((weeks) => {
        fable = { at: Date.now(), weeks };
        changed();
      })
      .catch((e) => log(`fable count failed: ${e instanceof Error ? e.message : e}`))
      .finally(() => {
        fableBusy = false;
      });
  }
  return fable?.weeks;
}

async function countFable(accounts: { id: string; sevenReset: number | null }[]): Promise<Map<string, FableWeek>> {
  const now = Date.now() / 1000;
  const week = 7 * 86400;
  const weekStart = new Map(accounts.map((a) => [a.id, a.sevenReset ? a.sevenReset - week : now - week]));
  const { seen } = readSeen(loadConfig().accounts); // orchestrators and acr agents below cover the time before the marks
  // Orchestrators record their session and account: their Fable counts from before the status line marks.
  for (const o of loadOrchestrators()) {
    if (o.account && o.sessionId)
      seen.set(o.sessionId, [...(seen.get(o.sessionId) ?? []), { account: o.account, first: o.startedAt, last: now }]);
  }
  const from = Math.min(...weekStart.values());
  // So do the agents acr launched: their transcript is found from their brief (written at launch).
  // A moved agent counts on each account from its move on, hence the whole log.
  const launchedAt = new Map(readSessions().map((x) => [x.id, x.ts]));
  for (const x of readSessionLog()) {
    if (x.ts < from || x.mode !== "terminal" || x.provider === "gemini") continue;
    const f = safe(() => agentTranscript({ ...x, ts: launchedAt.get(x.id) ?? x.ts }), undefined);
    if (!f) continue;
    const sid = basename(f, ".jsonl");
    const last = safe(() => statSync(f).mtimeMs / 1000, now);
    seen.set(sid, [...(seen.get(sid) ?? []), { account: x.account, first: x.ts, last }]);
  }
  return tallyFable(await fableReplies(projectsDir(), from), seen, weekStart, new Map());
}

// Non-blocking screen read for a live Gemini agent whose transcript ends on an unanswered tool
// call (to detect `agy`'s live permission prompt without blocking the hub's event loop).
const screenCache = new Map<string, { at: number; tail: string[] }>();
async function readScreenAsync(handle: string): Promise<string[] | undefined> {
  const hit = screenCache.get(handle);
  if (hit && Date.now() - hit.at < 2000) return hit.tail;
  try {
    const { stdout } = await run("orca", ["terminal", "read", "--terminal", handle, "--screen", "--json"], { timeout: 2000 });
    const parsed = JSON.parse(stdout) as { result?: { terminal?: { tail?: unknown } } };
    const tail = Array.isArray(parsed.result?.terminal?.tail) ? (parsed.result.terminal.tail as string[]) : [];
    screenCache.set(handle, { at: Date.now(), tail });
    return tail;
  } catch {
    return undefined;
  }
}

async function buildSnapshot(): Promise<HubSnapshot> {
  const s = await currentSnapshot();
  const sessions = new Map(readSessions().map((x) => [x.id, x]));
  const weeks = fableWeeks(s.accounts.filter((a) => a.provider !== "gemini"));
  const limits = readLimitsCache(); // read before Fable launches only (AGENTS.md): shown with their time
  const agents = await Promise.all(
    s.agents.map(async (a) => {
      const sess = sessions.get(a.id);
      const live = !!sess && LIVE_STATES.includes(a.state);
      const f = live ? safe(() => agentTranscript(sess), undefined) : undefined;
      if (sess?.provider === "gemini") {
        let screen: string[] | undefined;
        if (f && sess.terminal) {
          const open = safe(() => geminiOpenCall(f), null);
          if (open && open.rawName !== "ask_question") screen = await readScreenAsync(sess.terminal);
        }
        const pending = f ? safe(() => geminiPendingDialog(f, a.state, screen), null) : null;
        return {
          ...a,
          state: pending && a.state !== "waiting" ? "waiting" : a.state,
          activity: f ? safe(() => geminiActivityLine(f), null) : null,
          pending,
        };
      }
      return {
        ...a,
        activity: f ? safe(() => activityLine(f), null) : null,
        pending: f ? safe(() => pendingDialog(f, a.state), null) : null,
      };
    }),
  );
  return {
    ...s,
    accounts: s.accounts.map((a) =>
      a.provider === "gemini"
        ? { ...a, fable: null, limits: null, limitsAt: null }
        : {
            ...a,
            fable: weeks?.get(a.id) ?? null,
            limits: limits[a.id]?.limits ?? null,
            limitsAt: limits[a.id]?.at ?? null,
          },
    ),
    orchestrators: s.orchestrators.map((o) => {
      const f = o.running ? safe(() => orchTranscriptByName(o.project), undefined) : undefined;
      return {
        ...o,
        id: `orch:${o.project}`, // state: already checked against the transcript (currentSnapshot)
        activity: f ? safe(() => activityLine(f), null) : null,
        pending: f ? safe(() => pendingDialog(f, o.state), null) : null,
      };
    }),
    agents,
  };
}

async function agent(id: string): Promise<AgentDetail | undefined> {
  const snap = await snapshot();
  if (id.startsWith("orch:")) {
    const name = id.slice(5);
    const o = loadOrchestrators().find((x) => x.name === name);
    if (!o) return undefined;
    const s = snap.orchestrators.find((x) => x.project === name);
    const f = orchTranscriptByName(name);
    return {
      id,
      title: `Orchestrateur ${name}`,
      project: name,
      account: o.account ?? "?",
      model: o.model,
      state: s?.state ?? "stopped",
      messages: f ? lastMessages(f) : [],
      pending: s?.pending ?? null,
    };
  }
  const sess = readSessions().find((x) => x.id === id);
  if (!sess) return undefined;
  const f = safe(() => agentTranscript(sess), undefined);
  const messages = f ? (sess.provider === "gemini" ? safe(() => geminiLastMessages(f), []) : safe(() => lastMessages(f), [])) : [];
  const snapAgent = snap.agents.find((x) => x.id === id);
  return {
    id,
    title: sess.task,
    project: basename(sess.project),
    account: sess.account,
    model: sess.model,
    provider: sess.provider ?? "claude",
    state: snapAgent?.state ?? "ended",
    messages,
    pending: snapAgent?.pending ?? null,
  };
}

async function journal(): Promise<Journal> {
  const t = now();
  const actions = readHudLog()
    .filter((r) => r.at > t - 48 * 3600)
    .slice(-50)
    .reverse();
  const d = new Date(Date.now() - 6 * 86400_000);
  const since = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const projects = join(BRAIN, "Projects");
  const entries = (existsSync(projects) ? readdirSync(projects) : [])
    .flatMap((p) => {
      const f = join(projects, p, "Journal.md");
      return existsSync(f) ? parseJournal(p, readFileSync(f, "utf8"), since) : [];
    })
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 100);
  const propDir = join(BRAIN, "Jarvis/Propositions");
  const proposals = (existsSync(propDir) ? readdirSync(propDir) : [])
    .filter((f) => f.endsWith(".md"))
    .sort()
    .reverse()
    .slice(0, 7)
    .map((f) => ({ date: f.replace(/\.md$/, ""), markdown: readFileSync(join(propDir, f), "utf8").slice(0, 20_000) }));
  return { actions, entries, proposals };
}

// --- actions ---------------------------------------------------------------------------------

// Typing into a terminal goes through Orca, which can take 15 s when it is busy: the answer is
// recorded and the phone told at once, the text is typed behind (one queue per terminal, in order).
const typing = new Map<string, Promise<unknown>>();

// While Orca is down or restarting, nothing reaches a terminal: keep the text and try again, up to 30 minutes.
// Only on "runtime unavailable" (nothing was typed); a timeout may have typed it, so it is not retried.
const RETRY_DELAYS_S = [10, 20, 30, 60, 60, 120, 120, 300, 300, 300, 300, 300];

function orcaWasDown(e: unknown): boolean {
  const out = String((e as { stdout?: string }).stdout ?? "");
  return /"code"\s*:\s*"runtime_(unavailable|open_timeout)"/.test(out);
}

function typeBehind(terminal: string, text: string, what: string, done?: (typed: boolean) => void): void {
  const prev = typing.get(terminal) ?? Promise.resolve();
  const send = async () => {
    // Its agent is being moved to another account: a bare shell would run the text (mover.ts).
    for (let i = 0; terminalHeld(terminal); i++) {
      if (i >= 150) throw new Error("its agent is stopped (a move to another account failed)");
      await new Promise((r) => setTimeout(r, 2000));
    }
    return run("orca", ["terminal", "send", "--terminal", terminal, "--text", oneLine(text), "--enter", "--json"], { timeout: 60_000 });
  };
  const next = prev
    .then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await send();
          log(`${what}: typed${attempt ? ` after ${attempt} retries` : ""}`);
          done?.(true);
          return;
        } catch (e) {
          const delay = RETRY_DELAYS_S[attempt];
          if (!orcaWasDown(e) || delay === undefined) throw e;
          if (attempt === 0) log(`${what}: Orca unavailable, retrying for up to 30 min`);
          await new Promise((r) => setTimeout(r, delay * 1000));
        }
      }
    })
    .catch((e) => {
      log(`${what}: not typed: ${(e as Error).message.split("\n")[0]}`);
      done?.(false);
    });
  typing.set(terminal, next);
  void next.finally(() => {
    if (typing.get(terminal) === next) typing.delete(terminal);
  });
}

/** An information opened on the phone: marked read (it leaves the snapshot 24 h later). */
function markRead(id: string): string {
  checkReadable(loadApprovals(), id);
  const a = updateApprovals((list) => readInfo(list, id, Math.floor(Date.now() / 1000)));
  changed();
  return `${a.id} lu`;
}

function answer(id: string, text: string): string {
  checkAnswerable(loadApprovals(), id);
  let a: ReturnType<typeof answerApproval>;
  try {
    a = updateApprovals((list) => answerApproval(list, id, text, "badis", Math.floor(Date.now() / 1000)));
  } catch (e) {
    throw new HubError(409, (e as Error).message); // answered in the meantime, or invalid text
  }
  changed();
  // To the asker while it is open, and to its orchestrator when it is an agent or gone. Typed
  // behind; where it landed is recorded, and `acr tick` retries an answer that reached no one.
  const live = new Set(knownTerminals() ?? []);
  const deliveries = answerDeliveries(a, live);
  if (!deliveries.length) {
    recordAnswerDelivery(id, []);
    return `réponse enregistrée ; terminal de ${a.project} fermé, acr la retransmettra à son orchestrateur`;
  }
  const typed: string[] = [];
  let left = deliveries.length;
  for (const d of deliveries)
    typeBehind(d.terminal, d.text, `answer ${id}`, (ok) => {
      if (ok) typed.push(d.terminal);
      if (--left === 0) recordAnswerDelivery(id, typed);
    });
  return deliveries.some((d) => d.terminal === a.terminal)
    ? `réponse transmise à ${a.project}`
    : `réponse transmise à l'orchestrateur de ${a.project}`;
}

/** Store an image from the app (0600, in a 0700 folder) and drop those older than UPLOAD_KEEP. */
function saveUpload(id: string, ext: "jpg" | "png" | "md", data: Buffer): void {
  mkdirSync(UPLOADS, { recursive: true, mode: 0o700 });
  chmodSync(UPLOADS, 0o700);
  const cutoff = Date.now() - UPLOAD_KEEP * 1000;
  for (const f of readdirSync(UPLOADS)) {
    const p = join(UPLOADS, f);
    if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
  }
  const tmp = join(UPLOADS, `.${id}.${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, join(UPLOADS, `${id}.${ext}`));
}

/** Store a log from the app (0600, in a 0700 folder), named by its day, and drop those older than LOG_KEEP. */
function saveLog(id: string, data: Buffer): string {
  mkdirSync(LOGS, { recursive: true, mode: 0o700 });
  chmodSync(LOGS, 0o700);
  const cutoff = Date.now() - LOG_KEEP * 1000;
  for (const f of readdirSync(LOGS)) {
    const p = join(LOGS, f);
    if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
  }
  const path = join(LOGS, `${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}-${id}.json`);
  const tmp = join(LOGS, `.${id}.${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

/** Keep a long message from Badis whole, next to his images (same folder, same retention). */
function saveText(text: string): string {
  const id = randomUUID();
  saveUpload(id, "md", Buffer.from(text, "utf8"));
  return join(UPLOADS, `${id}.md`);
}

function uploadPath(id: string): string | undefined {
  return ["jpg", "png"].map((ext) => join(UPLOADS, `${id}.${ext}`)).find((p) => existsSync(p));
}

function mission(target: string, text: string): string {
  const { known, terminal, isAgent } = missionTerminal(target);
  if (!known)
    throw new HubError(404, isAgent || /^\d{8}-[0-9a-f]{6}$/.test(target) ? `agent ${target} inconnu` : `orchestrateur ${target} inconnu`);
  const live = knownTerminals();
  if (!terminal || (live?.length && !live.includes(terminal))) throw new HubError(409, `${target} n'est pas lancé : mission non transmise`);
  changed();
  typeBehind(terminal, missionText(text), `mission ${target}`);
  return `mission transmise à ${target}`;
}

/** The Orca terminal of an orchestrator (`orch:<name>`) or of a session. */
function terminalOf(id: string): string | undefined {
  if (id.startsWith("orch:")) return loadOrchestrators().find((x) => x.name === id.slice(5))?.terminal;
  return readSessions().find((x) => x.id === id)?.terminal;
}

/** Answer the dialog open in a session's terminal by pressing its key, once it is seen on screen. */
function choose(id: string, pending: Pending, choice: number): string {
  const h = terminalOf(id);
  if (!h || !liveTerminals().has(h)) throw new HubError(409, "le terminal de cette session est fermé");
  const screen = safe(() => (orca(["terminal", "read", "--terminal", h, "--screen"])?.terminal?.tail ?? []) as string[], []);
  const keys = dialogKeys(pending, screen, choice);
  if (!keys) throw new HubError(409, "la demande n'est plus affichée dans le terminal : relis la conversation");
  for (const k of keys) orca(["terminal", "send", "--terminal", h, "--text", k]);
  changed();
  if (pending.kind === "permission") return choice === 1 ? `autorisé : ${pending.what}` : `refusé : ${pending.what}`;
  return choice === 0 ? "question fermée" : `répondu : ${pending.options[choice - 1].label}`;
}

/** Stop or restart an orchestrator, only when its session is idle (or stopped, for restart). */
function orchestrator(name: string, action: "stop" | "restart"): string {
  const list = loadOrchestrators();
  const o = list.find((x) => x.name === name);
  if (!o) throw new HubError(404, `orchestrateur ${name} inconnu`);
  const running = !!o.terminal && liveTerminals().has(o.terminal);
  const refused = orchestratorGuard(action, { running, idle: running && !!o.terminal && isIdle(o.terminal) });
  if (refused) throw refused;
  if (running && o.terminal) orca(["terminal", "close", "--terminal", o.terminal]);
  if (action === "stop") {
    o.paused = true;
    saveOrchestrators(list);
    return `${name} arrêté (acr tick ne le relance pas avant un redémarrage)`;
  }
  // Same path as `acr orchestrator start`: resumes the conversation, answers startup screens
  // (up to a minute), keeps roles in step. Detached so the server answers at once. Unpaused
  // first, so that `acr tick` starts it anyway if this start fails.
  o.paused = undefined;
  saveOrchestrators(list);
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "orchestrator", "start", o.project], {
    detached: true,
    stdio: "ignore",
  });
  // The answer has already gone out: a failed start shows up in the app's journal instead.
  const failed = (why: string) => {
    log(`restart ${name} failed: ${why}`);
    const note = `redémarrage de ${name} en échec ; nouvel essai dans les 5 min`;
    logHud({ id: `hub-${randomBytes(4).toString("hex")}`, at: now(), kind: "restart", target: name, ok: false, note });
  };
  child.on("error", (e) => failed(e.message));
  child.on("exit", (code) => {
    if (code !== 0) failed(`exit ${code}`);
  });
  child.unref();
  return `redémarrage de ${name} lancé`;
}

// --- push ------------------------------------------------------------------------------------

let jwtCache: { jwt: string; at: number; keyId: string } | undefined;

// The APNs key, read from the keychain once per key id: `security` is a synchronous child process,
// and pushes are checked every 15 s; it must not hold the event loop each time on a saturated Mac.
// While no key is found, the keychain is asked again at most every 10 min.
let apnsKey: { keyId: string; line?: string; at: number } | undefined;

function apnsReady(s = loadState()): { cfg: ApnsConfig; pem: string } | undefined {
  if (!s.apns) return undefined;
  const fresh = apnsKey?.keyId === s.apns.keyId && (apnsKey.line || Date.now() - apnsKey.at < 10 * 60_000);
  if (!fresh) apnsKey = { keyId: s.apns.keyId, line: keychainGet(APNS_SERVICE), at: Date.now() };
  const line = apnsKey?.line;
  if (!line) return undefined;
  return { cfg: { keyId: s.apns.keyId, teamId: s.apns.teamId, topic: APNS_TOPIC }, pem: lineToPem(line) };
}

function jwtFor(cfg: ApnsConfig, pem: string): string {
  // Apple accepts a provider token for an hour and rejects refreshing it more than every 20 min.
  if (!jwtCache || jwtCache.keyId !== cfg.keyId || now() - jwtCache.at > 40 * 60) {
    jwtCache = { jwt: apnsJwt(cfg, pem, now()), at: now(), keyId: cfg.keyId };
  }
  return jwtCache.jwt;
}

/** Send `payload` to every device; drop the tokens APNs no longer knows. Returns how many got it. */
async function pushAll(payload: unknown): Promise<{ sent: number; results: string[] }> {
  const ready = apnsReady();
  if (!ready) return { sent: 0, results: ["push désactivé (pas de clé APNs)"] };
  const jwt = jwtFor(ready.cfg, ready.pem);
  let devices = loadDevices();
  const results: string[] = [];
  let sent = 0;
  for (const d of [...devices]) {
    const r = await sendApns(jwt, ready.cfg, d, payload);
    const disp = apnsDisposition(r.status, r.reason);
    results.push(`${d.token.slice(0, 8)}… (${d.environment}): ${r.status} ${r.reason ?? ""} -> ${disp}`);
    if (disp === "ok") sent++;
    if (disp === "drop") devices = devices.filter((x) => x.token !== d.token);
  }
  if (devices.length !== loadDevices().length) saveDevices(devices);
  return { sent, results };
}

let pushing = false;

/** One notification per new pending critical approval. */
async function pushNewApprovals(): Promise<void> {
  if (pushing) return;
  pushing = true;
  try {
    const s = loadState();
    if (!apnsReady(s) || !loadDevices().length) return;
    for (const a of toPush(loadApprovals(), s.pushed)) {
      const priv = { private: s.privateProjects?.includes(a.project) };
      const r = await pushAll(a.kind === "info" ? infoPushPayload(a, priv) : pushPayload(a, priv));
      for (const line of r.results) log(`push ${a.id}: ${line}`);
      // Mark it unless every attempt failed for a transient reason (network): retried next round.
      if (r.sent > 0 || !loadDevices().length || r.results.every((x) => !x.endsWith("-> error"))) {
        const st = loadState();
        st.pushed = rememberPushed(loadApprovals(), st.pushed, a.id);
        saveState(st);
      }
    }
  } catch (e) {
    log(`push: ${(e as Error).message}`);
  } finally {
    pushing = false;
  }
}

// --- Live Activity ---------------------------------------------------------------------------
// The Lock Screen activity « agents au travail », kept live by ActivityKit pushes
// (~/Projects/le-hub/docs/live-activity-push.md). The rules are pure in hub.ts (liveDecision);
// here: the tokens the app posts, one round every 15 s, the sends and their log.

interface Activities extends LiveTokens {
  ended: string[]; // sha256 prefixes of update tokens already ended: the app may post them again
  state: LiveState;
}

function loadActivities(): Activities {
  const a = existsSync(ACTIVITIES_FILE) ? (JSON.parse(readFileSync(ACTIVITIES_FILE, "utf8")) as Partial<Activities>) : {};
  return { start: a.start, update: a.update, ended: a.ended ?? [], state: a.state ?? { active: false, timestamp: 0 } };
}

function saveActivities(a: Activities): void {
  ensureData();
  writeAtomic(ACTIVITIES_FILE, `${JSON.stringify(a, null, 2)}\n`);
}

const short = (token: string) => `${token.slice(0, 8)}…`;
const tokenId = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);

/** `POST /v1/activities`: keep the newest token of that kind. */
function addActivityToken(kind: ActivityKind, t: ActivityToken): string {
  const a = loadActivities();
  if (kind === "update" && a.ended.includes(tokenId(t.token))) return "cette activité est terminée : jeton ignoré";
  const known = a[kind]?.token === t.token;
  a.state = liveOnToken(a.state, kind, !!a.update, t.at);
  a[kind] = t;
  saveActivities(a);
  if (!known) log(`live ${kind} token ${short(t.token)} (${t.environment}) registered`);
  return kind === "start" ? "jeton de démarrage enregistré" : "jeton de mise à jour enregistré";
}

let liveBusy = false;
let liveIdleAt = 0;
// Loopback test server (--host 127.0.0.1): sends are logged as « would send », never made.
let liveDryRun = false;

/**
 * One round: build the content-state from the snapshot (shared with the app's reads), ask liveDecision
 * what to send, send it in order, record what APNs accepted. A dead token (410, BadDeviceToken) is dropped.
 */
async function liveRound(): Promise<void> {
  if (liveBusy) return;
  liveBusy = true;
  try {
    const a = loadActivities();
    if (!a.start && !a.update) return;
    // No activity running: a start only needs noticing, every 30 s is enough (each round costs a snapshot).
    if (!a.update && Date.now() - liveIdleAt < 30_000) return;
    liveIdleAt = Date.now();
    const ready = liveDryRun ? undefined : apnsReady();
    if (!ready && !liveDryRun) return;
    const t = now();
    const c = contentState(await snapshot(), t, loadState().privateProjects);
    const sends = liveDecision(a.state, c, a, t);
    const sent: LiveSend[] = [];
    const dropped = new Set<ActivityKind>();
    let failed = false;
    for (const x of sends) {
      const to = a[x.to];
      if (!to) break;
      if (!ready) {
        log(`live dry-run: would send ${x.event} p${x.priority} to ${short(to.token)}: ${JSON.stringify(x.payload)}`);
        sent.push(x);
        continue;
      }
      const r = await sendApns(jwtFor(ready.cfg, ready.pem), { ...ready.cfg, topic: LIVE_ACTIVITY_TOPIC }, to, x.payload, {
        pushType: "liveactivity",
        priority: x.priority,
      });
      const disp = apnsDisposition(r.status, r.reason);
      log(
        `live ${x.event} p${x.priority} to ${short(to.token)} (${to.environment}): ${r.status} ${r.reason ?? ""} -> ${disp}` +
          ` [working ${c.workingCount}, decisions ${c.pendingDecisions}/${c.criticalDecisions}, waiting ${c.waitingCount}]`,
      );
      if (disp === "ok") sent.push(x);
      else {
        if (disp === "drop") dropped.add(x.to);
        else failed = true;
        break; // an end that did not go out must not be followed by a start
      }
    }
    // Saved over a fresh read: the app may have posted a token while the pushes were out.
    const b = loadActivities();
    b.state = liveAfter(b.state, c, sent, failed, t);
    const ended = sent.some((x) => x.event === "end") || dropped.has("update");
    if (ended && b.update && b.update.token === a.update?.token) {
      b.ended = [...b.ended, tokenId(b.update.token)].slice(-20);
      b.update = undefined;
    }
    if (dropped.has("update")) b.state = { ...b.state, active: false, startedAt: undefined, lastSentAt: undefined, lastCounts: undefined };
    if (dropped.has("start") && b.start?.token === a.start?.token) b.start = undefined;
    if (JSON.stringify(b) !== JSON.stringify(loadActivities())) saveActivities(b);
  } catch (e) {
    log(`live: ${(e as Error).message}`);
  } finally {
    liveBusy = false;
  }
}

// --- serve -----------------------------------------------------------------------------------

function ensureToken(): string {
  const t = keychainGet(TOKEN_SERVICE);
  if (t) return t;
  const fresh = randomBytes(32).toString("base64url");
  keychainSet(TOKEN_SERVICE, fresh);
  log("generated a new bearer token (stored in the keychain)");
  return fresh;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function serve(opts: { host?: string; port?: string }): Promise<void> {
  ensureData();
  if (opts.port && opts.host === undefined) throw new Error("--port is only accepted with --host 127.0.0.1");
  const port = opts.port ? Number(opts.port) : HUB_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("bad --port");
  // Rotate the LaunchAgent log at 5 MB.
  if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 5 << 20) renameSync(LOG_FILE, `${LOG_FILE}.1`);

  let host: string;
  for (;;) {
    const b = resolveBind({ override: opts.host, tailscaleIp: opts.host === undefined ? tailscaleIp() : undefined });
    if ("host" in b) {
      host = b.host;
      break;
    }
    if (opts.host !== undefined) throw new Error(b.error);
    log(`${b.error}; retrying in 10 s`);
    await wait(10_000);
  }

  const loopback = host === "127.0.0.1";
  const testPeer = loopback ? process.env.ACR_HUB_TEST_PEER : undefined;
  const token = (loopback && process.env.ACR_HUB_TEST_TOKEN) || ensureToken();
  let selfUser = testPeer ? 1 : tailscaleSelfUser();
  liveDryRun = loopback;

  const server = createHubServer({
    token,
    selfUser: () => selfUser,
    whois: async (ip) => {
      if (testPeer) return ip === "127.0.0.1" ? { name: testPeer.toLowerCase(), user: 1, tagged: false, shared: false } : undefined;
      selfUser = tailscaleSelfUser() ?? selfUser;
      return whois(ip);
    },
    loadPairing: loadState,
    savePairing: (p) => saveState({ ...loadState(), ...p }),
    snapshot,
    agent,
    journal,
    answer,
    markRead,
    mission,
    choose,
    orchestrator,
    addDevice: (d) => saveDevices(upsertDevice(loadDevices(), d)),
    addActivityToken,
    saveUpload,
    saveLog,
    uploadPath,
    saveText,
    readFile: (p) => safe(() => (statSync(p).size <= 20 * 1024 * 1024 ? readFileSync(p) : undefined), undefined),
    fileSize: (p) => safe(() => statSync(p).size, undefined),
    fileStream: (p, start, end) => createReadStream(p, { start, end }),
    media: mediaIndex,
    hudLog: () => readHudLog(),
    logHud,
    log,
    now,
  });
  server.on("error", (e) => {
    log(`server error: ${e.message}`);
    process.exit(1); // launchd restarts it (e.g. Tailscale address gone)
  });
  server.listen(port, host, () => {
    const addr = server.address();
    log(
      `acr hub listening on ${host}:${typeof addr === "object" && addr ? addr.port : port}; push ${apnsReady() ? "on" : "off (no APNs key)"}`,
    );
  });
  setInterval(() => void pushNewApprovals(), 15_000);
  setInterval(() => void liveRound(), 15_000);
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => server.close(() => process.exit(0)));
}

// --- LaunchAgent -----------------------------------------------------------------------------

export function plist(acrBin: string, logFile: string, path: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <!-- acr hub serve: Le Hub server, on the Tailscale address only. Logs hold no secrets. -->
  <key>ProgramArguments</key>
  <array><string>${acrBin}</string><string>hub</string><string>serve</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${path}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <!-- The phone waits on it: never throttled like a background job when the Mac is busy (simulators, renders). -->
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${logFile}</string>
  <key>StandardErrorPath</key><string>${logFile}</string>
</dict>
</plist>
`;
}

const uid = () => String(process.getuid?.() ?? 501);

function launchctl(args: string[]): boolean {
  try {
    execFileSync("/bin/launchctl", args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function install(): void {
  ensureData();
  const path = `${HOME}/.local/bin:${HOME}/.local/share/mise/shims:/opt/homebrew/bin:/usr/bin:/bin`;
  if (existsSync(PLIST)) renameSync(PLIST, `${PLIST}.bak`);
  writeAtomic(PLIST, plist(join(HOME, ".local/bin/acr"), LOG_FILE, path));
  launchctl(["bootout", `gui/${uid()}/${LABEL}`]);
  if (!launchctl(["bootstrap", `gui/${uid()}`, PLIST])) throw new Error(`launchctl bootstrap failed for ${PLIST}`);
  console.log(`installed and started ${LABEL} (${PLIST}); log ${LOG_FILE}`);
}

function uninstall(): void {
  launchctl(["bootout", `gui/${uid()}/${LABEL}`]);
  if (existsSync(PLIST)) {
    try {
      execFileSync("trash", [PLIST], { stdio: "ignore" });
    } catch {
      renameSync(PLIST, `${PLIST}.removed`);
    }
  }
  console.log(`${LABEL} stopped and removed`);
}

function status(): void {
  const s = loadState();
  const loaded = launchctl(["print", `gui/${uid()}/${LABEL}`]);
  const ip = tailscaleIp()?.trim();
  const devices = loadDevices();
  const t = now();
  console.log(`LaunchAgent\t${existsSync(PLIST) ? "installed" : "not installed"}${loaded ? ", running" : ""}`);
  console.log(`address\t${ip ? `${ip}:${HUB_PORT}` : "Tailscale down"}`);
  console.log(`token\t${keychainHas(TOKEN_SERVICE) ? "in keychain" : "not created yet (first serve)"}`);
  console.log(
    `pairing\t${!s.claimed ? "open (never claimed)" : s.openUntil && s.openUntil > t ? `open for ${Math.ceil((s.openUntil - t) / 60)} min` : "closed"} — allowed: ${s.allowed.join(", ")}`,
  );
  console.log(`devices\t${devices.map((d) => `${d.token.slice(0, 8)}… (${d.environment})`).join(", ") || "none"}`);
  const live = loadActivities();
  console.log(
    `activity\t${[live.start ? `start ${short(live.start.token)} (${live.start.environment})` : "", live.update ? `update ${short(live.update.token)} (${live.update.environment})` : ""].filter(Boolean).join(", ") || "no token yet"}`,
  );
  console.log(
    `push\t${s.apns && keychainHas(APNS_SERVICE) ? `on (key ${s.apns.keyId}, team ${s.apns.teamId})` : "off (no APNs key: acr hub apns install)"}`,
  );
}

function apnsInstall(file: string | undefined, keyId: string | undefined, team: string | undefined): void {
  if (!file || !keyId || !team) throw new Error("usage: acr hub apns install <file.p8> --key-id X --team T");
  if (!/^[A-Z0-9]{10}$/.test(keyId) || !/^[A-Z0-9]{10}$/.test(team)) throw new Error("--key-id and --team are 10 characters (A-Z, 0-9)");
  keychainSet(APNS_SERVICE, pemToLine(readFileSync(file, "utf8")));
  const s = loadState();
  s.apns = { keyId, teamId: team };
  saveState(s);
  jwtCache = undefined;
  console.log(`APNs key ${keyId} stored in the keychain (${APNS_SERVICE}); push is on. ${file} is no longer needed by acr.`);
}

export async function hubCommand(args: string[], opts: { host?: string; port?: string; keyId?: string; team?: string }): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "serve":
      return serve(opts);
    case "pair": {
      const s = loadState();
      s.openUntil = now() + PAIR_WINDOW;
      saveState(s);
      console.log(`pairing open for ${PAIR_WINDOW / 60} min (allowed: ${s.allowed.join(", ")}): open Le Hub on the iPhone`);
      return;
    }
    case "status":
      return status();
    case "install":
      return install();
    case "uninstall":
      return uninstall();
    case "apns":
      if (rest[0] !== "install") throw new Error("usage: acr hub apns install <file.p8> --key-id X --team T");
      return apnsInstall(rest[1], opts.keyId, opts.team);
    case "push-test": {
      if (!loadDevices().length) throw new Error("no device registered yet (the app registers on launch)");
      const r = await pushAll({ aps: { alert: { title: "Le Hub", body: "Notification de test" }, sound: "default" } });
      for (const line of r.results) console.log(line);
      if (!r.sent) process.exitCode = 1;
      return;
    }
    default:
      throw new Error("usage: acr hub serve|pair|status|install|uninstall|apns install|push-test");
  }
}
