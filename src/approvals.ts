// Approvals queue: questions agents ask while they keep working, answered later by Jarvis or by
// Badis (from Telegram through Friday, or from the phone HUD). Shared interface: see
// ~/Brain/Jarvis/Ecosysteme.md.
//
//   ~/.acr/approvals.json  array of Approval (below)
//   ~/.acr/roles.json      {jarvis: <terminal>, friday: <terminal>}: where questions are delivered
//
// A normal question goes to Jarvis's terminal; a critical one (production deploy or publish,
// payments, deleting data the agent did not create, force-push, rewriting main, sending something
// outward in Badis's name) goes to Friday, which relays it to Badis. Jarvis never answers a
// critical question itself. The pure functions here hold every rule (tested in
// test/approvals.test.ts); cli.ts does the terminal I/O.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { DATA, HOME, writeAtomic } from "./store.ts";
import { MAX_VIDEO_BYTES, MAX_VIDEOS, VIDEO_RE, type VideoInfo } from "./video.ts";

export const APPROVALS_FILE = join(DATA, "approvals.json");
export const ROLES_FILE = join(DATA, "roles.json");

export type Answerer = "jarvis" | "badis";
export type RoleName = "jarvis" | "friday";

export interface Approval {
  id: string;
  at: number; // epoch seconds
  project: string; // short project name of the asker
  terminal: string; // asker's Orca terminal (ORCA_TERMINAL_HANDLE): the answer is typed there
  question: string;
  options: string[];
  critical: boolean;
  forBadis?: boolean; // asked straight to Badis (on the phone), not delivered to Jarvis or Friday
  images?: string[]; // absolute paths of PNG/JPEG pictures the question is about (shown with it on the phone)
  videos?: VideoInfo[]; // short MP4/MOV videos the question is about (played on the phone)
  copies?: Record<string, string>; // original path → frozen copy the phone opens (question-media.ts)
  detail?: string; // what the question is about, Markdown on several lines (read in full on the phone)
  // An information (`acr tell`): nothing to answer. Never "pending": its status is "unread" until
  // Badis opens it on the phone (or it is typed into Jarvis's or Friday's terminal), then "read".
  kind?: "info";
  readAt?: number; // when an info was read
  status: "pending" | "answered" | "withdrawn" | "unread" | "read"; // withdrawn: the asker closed it (answered elsewhere, moot)
  answer?: string;
  by?: Answerer;
  answeredAt?: number;
  askedByJarvis?: boolean; // asked from Jarvis's own terminal: his « oui » to it is not someone else's (freeze.ts lookApproved)
  answeredFrom?: "jarvis"; // `acr answer` was run in Jarvis's terminal (--by alone is only a claim)
  delivered?: boolean; // the question reached Jarvis's or Friday's terminal (retried by `acr tick`)
  parent?: string; // terminal of the orchestrator that launched the asker (an acr agent): it gets the answer too
  answerDelivered?: boolean; // the answer was typed somewhere (false: retried by `acr tick`); absent before 2026-12-12
  answerTo?: string[]; // terminals the answer was typed into
}

export type Roles = Partial<Record<RoleName, string>>;

const MAX_TEXT = 2000; // a question
const MAX_ANSWER = 50_000; // an answer: Badis dictates; a long one reaches terminals as a file (hub.ts typedText)
export const MAX_DETAIL = 6000;

/** A question's detail: its lines kept, trailing spaces and runs of blank lines dropped; "" when there is none. */
export function cleanDetail(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Messages are typed into a terminal: one line, so Enter is pressed only once at the end. */
export function oneLine(s: string): string {
  return s.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/** "a|b|c" -> ["a", "b", "c"], empty parts dropped. */
export function parseOptions(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split("|")
    .map((o) => oneLine(o))
    .filter(Boolean);
}

/**
 * The folder a question belongs to, by what is known of the asker, best first: an explicit
 * --project, the project an acr agent was launched for, an orchestrator's scope, the main
 * repository of the git folder it works in (a worktree belongs to its repository), else its folder.
 * Never the bare folder when better is known: an ink-slayer agent working in a worktree under
 * ~/orca/workspaces was filed under « jarvis » (whose folder is the home) and its answer was lost.
 */
export function askerFolder(k: {
  explicit?: string;
  launched?: string;
  scope?: string;
  orchestrator?: string;
  gitRoot?: string;
  cwd: string;
}): string {
  return k.explicit ?? k.launched ?? k.scope ?? k.orchestrator ?? k.gitRoot ?? k.cwd;
}

/** Short name of the asker's project: its orchestrator's name, else the folder under ~/Projects. */
export function projectOf(cwd: string, orchestrators: { project: string; name: string }[], home = HOME): string {
  const root = join(home, "Projects");
  const inProjects = (p: string) => p.startsWith(`${root}/`);
  // The deepest orchestrator folder containing cwd (Jarvis's is the home folder, which contains all).
  const o = orchestrators
    .filter((x) => cwd === x.project || cwd.startsWith(`${x.project}/`))
    .sort((a, b) => b.project.length - a.project.length)[0];
  if (o && (inProjects(o.project) || !inProjects(cwd))) return o.name;
  if (inProjects(cwd)) return cwd.slice(root.length + 1).split("/")[0];
  return basename(cwd) || cwd;
}

export function newApproval(
  input: {
    question: string;
    options?: string[];
    critical?: boolean;
    forBadis?: boolean;
    images?: string[];
    videos?: VideoInfo[];
    copies?: Record<string, string>;
    detail?: string;
    note?: string; // added by acr after the detail, outside its limit (what was looked at)
    project: string;
    terminal: string;
    parent?: string;
    info?: boolean; // an information (acr tell), not a question
  },
  existing: Approval[],
  now: number,
): Approval {
  const question = oneLine(input.question);
  if (!question) throw new Error(input.info ? "the message is empty" : "the question is empty");
  if (input.info && input.options?.length) throw new Error("an information has no options");
  if (question.length > MAX_TEXT) throw new Error(`the question is longer than ${MAX_TEXT} characters`);
  const options = input.options ?? [];
  if (options.length > 10) throw new Error("at most 10 options");
  const images = input.images ?? [];
  if (images.length > 4) throw new Error("at most 4 images");
  for (const p of images) if (!/^\/.+\.(png|jpe?g)$/i.test(p)) throw new Error(`not an absolute PNG/JPEG path: ${p}`);
  const videos = input.videos ?? [];
  if (videos.length > MAX_VIDEOS) throw new Error(`at most ${MAX_VIDEOS} videos`);
  for (const v of videos) {
    if (!VIDEO_RE.test(v.path)) throw new Error(`not an absolute MP4/MOV path: ${v.path}`);
    if (v.size > MAX_VIDEO_BYTES) throw new Error(`${v.path}: at most ${MAX_VIDEO_BYTES / 1048576} MB per video`);
  }
  const detail = cleanDetail(input.detail);
  if (detail.length > MAX_DETAIL) throw new Error(`the detail is longer than ${MAX_DETAIL} characters`);
  let id: string;
  do id = `q-${randomBytes(3).toString("hex")}`;
  while (existing.some((a) => a.id === id));
  return {
    id,
    at: now,
    project: input.project,
    terminal: input.terminal,
    ...(input.parent && input.parent !== input.terminal ? { parent: input.parent } : {}),
    question,
    options,
    critical: !!input.critical,
    ...(input.forBadis ? { forBadis: true } : {}),
    ...(images.length ? { images } : {}),
    ...(videos.length ? { videos } : {}),
    ...(Object.keys(input.copies ?? {}).length ? { copies: input.copies } : {}),
    ...(detail || input.note ? { detail: [detail, input.note].filter(Boolean).join("\n\n") } : {}),
    ...(input.info ? { kind: "info" as const, status: "unread" as const } : { status: "pending" as const }),
    delivered: !!input.forBadis,
  };
}

// Words that only acknowledge: a « question » whose only choices are these asks nothing.
const ACK = new Set([
  "ok",
  "okay",
  "d'accord",
  "dac",
  "reçu",
  "recu",
  "bien reçu",
  "vu",
  "noté",
  "note",
  "compris",
  "merci",
  "pour info",
  "fyi",
  "info",
  "rien à répondre",
  "rien a repondre",
  "pas de réponse",
  "lu",
]);
const ACK_NORM = (o: string) =>
  o
    .trim()
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[\s.!…]+$/u, "");

/**
 * Why `acr ask` must refuse this as a question (it asks nothing: use `acr tell`), or undefined.
 * Refused: exactly one option; only acknowledging options (« Ok », « Reçu ») ; a text saying there
 * is nothing to answer; a « pour info / FYI » text with no « ? ». A question with a « ? », or a
 * free-text question (no options), stays allowed.
 */
export function notAQuestion(question: string, options: string[]): string | undefined {
  if (options.length === 1) return `une seule option (« ${options[0]} ») : ce n'est pas un choix`;
  if (options.length > 1 && options.every((o) => ACK.has(ACK_NORM(o))))
    return `les options (${options.join(" | ")}) ne font qu'accuser réception`;
  const q = question.trim().toLowerCase().replace(/[’`]/g, "'");
  if (
    /rien (à|a) r(é|e)pondre|aucune r(é|e)ponse (n'est )?(attendue|n(é|e)cessaire)|pas (besoin|la peine) de r(é|e)pondre|pas de r(é|e)ponse (attendue|n(é|e)cessaire)|no (reply|answer|response) (needed|required)/.test(
      q,
    )
  )
    return "le texte dit qu'il n'y a rien à répondre";
  if (/^(\[?(pour info|fyi|info)\]?\b)/.test(q) && !q.includes("?")) return "c'est une information (« pour info »), pas une question";
  return undefined;
}

/** An information is shown on the phone until 24 h after it was read, or 7 days when never read. */
export const INFO_READ_TTL = 24 * 3600;
export const INFO_UNREAD_TTL = 7 * 86400;

/** Informations still shown on the phone (acr tell), newest first. */
export function visibleInfos(list: Approval[], now: number): Approval[] {
  return list
    .filter(
      (a) =>
        a.kind === "info" &&
        ((a.status === "unread" && a.at > now - INFO_UNREAD_TTL) || (a.status === "read" && (a.readAt ?? a.at) > now - INFO_READ_TTL)),
    )
    .sort((a, b) => b.at - a.at);
}

/** Mark an information read (idempotent); throws on an unknown id or on a question. */
export function readInfo(list: Approval[], id: string, now: number): Approval {
  const a = list.find((x) => x.id === id);
  if (!a) throw new Error(`no message ${id}`);
  if (a.kind !== "info") throw new Error(`${id} is a question, not an information`);
  if (a.status === "unread") Object.assign(a, { status: "read", readAt: now });
  return a;
}

/** Record an answer in `list` (mutated) and return the approval. Throws on any rule violation. */
export function answerApproval(list: Approval[], id: string, answer: string, by: Answerer, now: number, from?: "jarvis"): Approval {
  const a = list.find((x) => x.id === id);
  if (!a) throw new Error(`no question ${id}`);
  if (a.kind === "info") throw new Error(`${id} is an information: there is nothing to answer`);
  if (a.status === "answered") throw new Error(`${id} was already answered by ${a.by}: ${a.answer}`);
  if (a.status === "withdrawn") throw new Error(`${id} was withdrawn by its asker: ${a.answer ?? "no longer needed"}`);
  if (by !== "jarvis" && by !== "badis") throw new Error('--by must be "jarvis" or "badis"');
  if (a.critical && by !== "badis") throw new Error(`${id} is critical: only Badis may answer it (--by badis)`);
  if (a.forBadis && by !== "badis") throw new Error(`${id} was asked to Badis: only he may answer it (--by badis)`);
  const text = oneLine(answer);
  if (!text) throw new Error("the answer is empty");
  if (text.length > MAX_ANSWER) throw new Error(`the answer is longer than ${MAX_ANSWER} characters`);
  Object.assign(a, { status: "answered", answer: text, by, answeredAt: now, ...(from && { answeredFrom: from }) });
  return a;
}

/** The asker closes a question nobody needs to answer any more (answered in its own terminal, superseded). */
export function withdrawApproval(list: Approval[], id: string, reason: string, now: number): Approval {
  const a = list.find((x) => x.id === id);
  if (!a) throw new Error(`no question ${id}`);
  // An information may be withdrawn too (wrong, superseded): it leaves the phone.
  if (a.status !== "pending" && !(a.kind === "info" && a.status !== "withdrawn")) throw new Error(`${id} is already ${a.status}`);
  const text = oneLine(reason).slice(0, MAX_TEXT);
  Object.assign(a, { status: "withdrawn", answeredAt: now, ...(text ? { answer: text } : {}) });
  return a;
}

export function pendingApprovals(list: Approval[]): Approval[] {
  return list.filter((a) => a.status === "pending");
}

/** Who receives a question: Friday for critical ones (relayed to Badis), else Jarvis. */
export function roleFor(a: Approval): RoleName {
  return a.critical ? "friday" : "jarvis";
}

/** Message typed into Jarvis's or Friday's terminal (French: their working language with Badis). */
export function questionText(a: Approval): string {
  const opts = a.options.length ? ` Options : ${a.options.join(" | ")}.` : "";
  if (a.critical) {
    return (
      `[acr] Question CRITIQUE ${a.id} de ${a.project} : ${a.question}${opts} ` +
      "Ne réponds pas toi-même : relaie-la à Badis sur Telegram, puis enregistre sa réponse avec " +
      `acr answer ${a.id} "<réponse>" --by badis`
    );
  }
  return (
    `[acr] Question ${a.id} de ${a.project} (terminal ${a.terminal || "?"}) : ${a.question}${opts} ` +
    `Réponds avec acr answer ${a.id} "<réponse>" --by jarvis (ou transmets à Badis si c'est à lui de décider).`
  );
}

/** An information typed into Jarvis's or Friday's terminal: nothing to answer. */
export function infoText(a: Approval): string {
  const relay = a.critical ? " Relaie-la à Badis sur Telegram." : "";
  return `[acr] Info ${a.id} de ${a.project} (rien à répondre) : ${a.question}${relay}`;
}

/** Pending questions older than `days`, oldest first: their asker should withdraw or re-ask them. */
export function staleQuestions(list: Approval[], now: number, days = 3): Approval[] {
  return list.filter((a) => a.status === "pending" && a.at < now - days * 86400).sort((a, b) => a.at - b.at);
}

/** The morning check runs at the first tick from 08:00 local, once a day: the day key when due, else undefined. */
export function staleCheckDay(date: Date, lastDay: string | undefined): string | undefined {
  if (date.getHours() < 8) return undefined;
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return day === lastDay ? undefined : day;
}

/** Message typed into an orchestrator about its project's stale questions. */
export function staleText(items: Approval[], now: number): string {
  const line = (a: Approval) =>
    `${a.id} (${Math.floor((now - a.at) / 86400)} j) : ${a.question.length > 160 ? `${a.question.slice(0, 159)}…` : a.question}`;
  return (
    `[acr] Questions à Badis sans réponse depuis plus de 3 jours : ${items.map(line).join(" ; ")}. ` +
    'Pour chacune : si elle n\'a plus lieu d\'être, acr withdraw <id> "<pourquoi>" ; si elle compte encore, repose-la à jour avec acr ask --badis --replaces <id> "…" ; une simple information passe par acr tell.'
  );
}

/** Message typed into the asker's terminal once answered. */
export function answerText(a: Approval): string {
  return `[acr] Réponse à ${a.id} : ${a.answer} (${a.by === "badis" ? "Badis" : "Jarvis"})`;
}

/** Message typed into the asker's orchestrator: it may have to pass the answer on, or act on it. */
export function answerTextForOrchestrator(a: Approval, askerLive: boolean): string {
  const who = a.by === "badis" ? "Badis" : "Jarvis";
  const asker = askerLive
    ? `elle a aussi été tapée dans son terminal ${a.terminal}`
    : `son terminal ${a.terminal || "?"} est fermé : reprends ou relance ce travail avec cette réponse`;
  return `[acr] Réponse de ${who} à ${a.id}, posée par un agent de ${a.project} (« ${a.question} ») : ${a.answer}. Pour info, ${asker}.`;
}

/**
 * Where an answer is typed: the asker's terminal while it is open; and the orchestrator in charge
 * (the one that launched the asker, else the project's) when the asker is an agent or is gone.
 */
export function answerTargets(
  a: Pick<Approval, "terminal" | "parent">,
  live: Set<string>,
  projectOrchestrator: string | undefined,
): { terminal: string; asker: boolean }[] {
  const askerLive = !!a.terminal && live.has(a.terminal);
  const orch = [a.parent, projectOrchestrator].find((t) => !!t && live.has(t) && t !== a.terminal);
  const out: { terminal: string; asker: boolean }[] = [];
  if (askerLive) out.push({ terminal: a.terminal, asker: true });
  if (orch && (!askerLive || a.parent)) out.push({ terminal: orch, asker: false });
  return out;
}

/** Answers that reached no terminal yet (retried by `acr tick`, shown on the phone). */
export function undeliveredAnswers(list: Approval[], now: number): Approval[] {
  return list.filter((a) => a.status === "answered" && a.answerDelivered === false && (a.answeredAt ?? 0) > now - 7 * 86400);
}

// --- files ---------------------------------------------------------------------------------

export function loadApprovals(file = APPROVALS_FILE): Approval[] {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Approval[]) : [];
}

export function loadRoles(file = ROLES_FILE): Roles {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Roles) : {};
}

export function saveRoles(r: Roles, file = ROLES_FILE): void {
  writeAtomic(file, `${JSON.stringify(r, null, 2)}\n`);
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function lockHolderState(lock: string): "alive" | "dead" | "unknown" {
  try {
    const m = /^(\d+)\n/.exec(readFileSync(lock, "utf8"));
    if (!m) return "unknown";
    const pid = Number(m[1]);
    if (!Number.isInteger(pid) || pid <= 0) return "unknown";
    try {
      process.kill(pid, 0);
      return "alive";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM" ? "alive" : "dead";
    }
  } catch {
    return "unknown";
  }
}

/**
 * Run `fn` holding `<file>.lock`: several agents may ask at the same time, and a read-modify-write
 * without it would lose questions. Records the holder's PID in the lock file so a live holder is
 * never evicted past `staleMs`, while a dead holder or a legacy lock older than `staleMs` (default
 * 30 s) is reclaimed. With `wait: false`, returns undefined at once when the lock is held.
 */
export function withLock<T>(file: string, fn: () => T, opts: { wait?: boolean; timeoutMs?: number; staleMs?: number } = {}): T | undefined {
  const lock = `${file}.lock`;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const staleMs = opts.staleMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  let myIno: number | undefined;
  for (;;) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
        myIno = fstatSync(fd).ino;
      } finally {
        closeSync(fd);
      }
      break;
    } catch {
      try {
        const st = statSync(lock);
        const holder = lockHolderState(lock);
        if (holder === "dead" || (holder === "unknown" && Date.now() - st.mtimeMs > staleMs)) {
          unlinkSync(lock);
        }
      } catch {
        // the holder just released it
      }
      if (opts.wait === false) return undefined;
      if (Date.now() > deadline) throw new Error(`${lock} is held by another acr process`);
      sleep(50);
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (myIno === undefined || statSync(lock).ino === myIno) unlinkSync(lock);
    } catch {
      // already gone
    }
  }
}

/** Load, change and save approvals.json under the lock; returns what `fn` returns. */
export function updateApprovals<T>(fn: (list: Approval[]) => T, file = APPROVALS_FILE): T {
  return withLock(file, () => {
    const list = loadApprovals(file);
    const out = fn(list);
    writeAtomic(file, `${JSON.stringify(list, null, 2)}\n`);
    return out;
  }) as T;
}
