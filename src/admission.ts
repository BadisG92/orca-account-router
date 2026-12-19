// Admission control: a new agent is only started when the Mac has room for it. On 2026-12-10 the
// load reached 900 (CPU 0 % idle) and Le Hub stopped answering for ~20 minutes. When the CPU has
// less than 20 % idle, or memory is critical, `acr launch` queues the launch instead (first in,
// first out) and acr starts it once resources come back. `--force` (Badis) skips the check.
//
// The queue is ~/.acr/queue.json. A terminal launch is started later by `acr queue drain` (a
// detached waiter started at queue time, and every `acr tick`), which runs the same `acr launch`
// again with the saved arguments and environment. A headless run (`acr run`) waits in place: its
// caller is waiting for its output.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "./approvals.ts";
import { DATA, writeAtomic } from "./store.ts";
import { cpuIdleNow, memState, type Pressure } from "./system.ts";
import type { Provider } from "./types.ts";

export const MIN_CPU_IDLE = 20; // %: below this the Mac is saturated
export const SWAP_LIMIT = 8 * 2 ** 30; // with pressure at "warn", this much swap means memory is short
export const START_GAP = 60; // s between two starts from the queue: the CPU reading must see the previous one

export interface Load {
  cpuIdle: number; // % of CPU time idle over the last second
  pressure: Pressure;
  swap: number; // bytes
}

/** Is there room for one more agent? The reason says why not, in French (shown in Le Hub). */
export function admission(load: Load): { ok: true } | { ok: false; reason: string } {
  if (load.cpuIdle < MIN_CPU_IDLE) return { ok: false, reason: `CPU libre ${Math.round(load.cpuIdle)} % (moins de ${MIN_CPU_IDLE} %)` };
  if (load.pressure === "critical") return { ok: false, reason: "mémoire critique" };
  if (load.pressure === "warn" && load.swap >= SWAP_LIMIT)
    return { ok: false, reason: `mémoire sous tension, swap ${Math.round(load.swap / 2 ** 30)} Go` };
  return { ok: true };
}

/** The Mac's load now (takes ~1 s: the CPU is sampled over one second). */
export function readLoad(): Load {
  return { cpuIdle: cpuIdleNow(1000), ...memState() };
}

// --- queue ------------------------------------------------------------------------------------

export interface Queued {
  id: string; // queue id, also the name of its saved prompt
  ts: number; // queued at (epoch s)
  provider?: Provider; // absent in older queue entries = "claude"
  mode: "terminal" | "headless";
  project: string;
  task: string;
  model: string;
  parent?: string; // orchestrator terminal to tell when it starts
  argv: string[]; // `acr launch` arguments, the prompt given as --prompt-file <saved copy>
  env: Record<string, string>; // the launcher's ACR_* / ORCA_* variables (roles, parent terminal)
  reason: string; // why it waits, at queue time
  pid?: number; // headless run waiting in place: its process
}

interface QueueFile {
  items: Queued[];
  lastStart: number; // epoch s of the last start from the queue
}

export const QUEUE_FILE = join(DATA, "queue.json");
export const QUEUE_PROMPTS = join(DATA, "queue");

function read(file: string): QueueFile {
  try {
    const q = JSON.parse(readFileSync(file, "utf8")) as QueueFile;
    return { items: q.items ?? [], lastStart: q.lastStart ?? 0 };
  } catch {
    return { items: [], lastStart: 0 };
  }
}

export function loadQueue(file = QUEUE_FILE): Queued[] {
  return read(file).items;
}

/** Load, change and save the queue under its lock; returns what `fn` returns. */
export function updateQueue<T>(fn: (q: QueueFile) => T, file = QUEUE_FILE): T {
  return withLock(file, () => {
    const q = read(file);
    const out = fn(q);
    writeAtomic(file, JSON.stringify(q));
    return out;
  }) as T;
}

/** Saves the prompt where the queue can find it later (the caller's file may be temporary). */
export function savePrompt(id: string, prompt: string): string {
  mkdirSync(QUEUE_PROMPTS, { recursive: true, mode: 0o700 });
  const file = join(QUEUE_PROMPTS, `${id}.md`);
  writeFileSync(file, prompt, { mode: 0o600 });
  return file;
}

/**
 * `acr launch` arguments to replay later: the prompt is replaced by the saved copy, --force and
 * --json are dropped (the replay decides).
 */
export function replayArgs(argv: string[], promptFile: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const name = a.split("=")[0];
    if (name === "--prompt" || name === "--prompt-file") {
      if (!a.includes("=")) i++; // its value is the next word
      continue;
    }
    if (a === "--force" || a === "--json") continue;
    out.push(a);
  }
  return [...out, "--prompt-file", promptFile];
}

/** The launcher's variables a replay needs: roles (ACR_ROLE, ACR_SCOPE) and its Orca terminal. */
export function replayEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(env)) if (val !== undefined && /^(ACR_|ORCA_)/.test(k)) out[k] = val;
  return out;
}

/** Headless runs whose process is gone are dropped from the queue (their caller gave up). */
export function liveItems(items: Queued[], alive: (pid: number) => boolean): Queued[] {
  return items.filter((q) => q.pid === undefined || alive(q.pid));
}

/**
 * What the queue may start now, first in first out: the head when it is a terminal launch and the
 * last start is at least START_GAP old. A headless head starts itself (`acr run` waits in place),
 * and nothing passes it.
 */
export function nextToStart(q: QueueFile, now: number): Queued | undefined {
  const head = q.items[0];
  if (!head || head.pid !== undefined || now - q.lastStart < START_GAP) return undefined;
  return head;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
