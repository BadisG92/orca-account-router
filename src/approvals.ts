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
import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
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
  detail?: string; // what the question is about, Markdown on several lines (read in full on the phone)
  status: "pending" | "answered" | "withdrawn"; // withdrawn: the asker closed it (answered elsewhere, moot)
  answer?: string;
  by?: Answerer;
  answeredAt?: number;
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
    detail?: string;
    project: string;
    terminal: string;
    parent?: string;
  },
  existing: Approval[],
  now: number,
): Approval {
  const question = oneLine(input.question);
  if (!question) throw new Error("the question is empty");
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
    ...(detail ? { detail } : {}),
    status: "pending",
    delivered: !!input.forBadis,
  };
}

/** Record an answer in `list` (mutated) and return the approval. Throws on any rule violation. */
export function answerApproval(list: Approval[], id: string, answer: string, by: Answerer, now: number): Approval {
  const a = list.find((x) => x.id === id);
  if (!a) throw new Error(`no question ${id}`);
  if (a.status === "answered") throw new Error(`${id} was already answered by ${a.by}: ${a.answer}`);
  if (a.status === "withdrawn") throw new Error(`${id} was withdrawn by its asker: ${a.answer ?? "no longer needed"}`);
  if (by !== "jarvis" && by !== "badis") throw new Error('--by must be "jarvis" or "badis"');
  if (a.critical && by !== "badis") throw new Error(`${id} is critical: only Badis may answer it (--by badis)`);
  if (a.forBadis && by !== "badis") throw new Error(`${id} was asked to Badis: only he may answer it (--by badis)`);
  const text = oneLine(answer);
  if (!text) throw new Error("the answer is empty");
  if (text.length > MAX_ANSWER) throw new Error(`the answer is longer than ${MAX_ANSWER} characters`);
  Object.assign(a, { status: "answered", answer: text, by, answeredAt: now });
  return a;
}

/** The asker closes a question nobody needs to answer any more (answered in its own terminal, superseded). */
export function withdrawApproval(list: Approval[], id: string, reason: string, now: number): Approval {
  const a = list.find((x) => x.id === id);
  if (!a) throw new Error(`no question ${id}`);
  if (a.status !== "pending") throw new Error(`${id} is already ${a.status}`);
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

/**
 * Run `fn` holding `<file>.lock`: several agents may ask at the same time, and a read-modify-write
 * without it would lose questions. A lock older than 30 s is a crashed process's: taken over.
 * With `wait: false`, returns undefined at once when the lock is held.
 */
export function withLock<T>(file: string, fn: () => T, opts: { wait?: boolean } = {}): T | undefined {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) unlinkSync(lock);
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
      unlinkSync(lock);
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
