// The facts a snapshot needs that are slow to read: which Orca terminals are alive
// (`orca terminal list`, ~0.2 s), the memory per app (`top`, ~0.5 s) and the booted iOS
// simulators (`simctl`, ~0.1 s, reread at most every 30 s). Their last reading is
// kept in ~/.acr/facts.json so that a snapshot never waits for them while it is recent:
//
//   younger than 3 s    used as it is
//   3 s to 60 s         used, and a detached `acr refresh-facts` rereads it for the next snapshot
//   older               reread first, but waited for at most 4 s: past that the old reading is used
//   missing             reread first (the only case that waits for Orca, up to 30 s)
//
// When Orca does not answer (busy), a refresh keeps the previous list of terminals rather than
// reporting every session as closed.
//
// While the phone is watching, Le Hub asks for a snapshot every 5 s, so each one is fast and
// shows facts at most a few seconds old.

import { execFile, spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { readGeminiAccountsAsync, syncGeminiUsage } from "./gemini.ts";
import { readLiveTerminals } from "./launch.ts";
import { DATA, loadConfig, readSessions, writeAtomic } from "./store.ts";
import { type AppMemory, appMemory, PS, SIMCTL, type Simulators, simulatorsOf, TOP } from "./system.ts";
import type { GeminiAccount } from "./types.ts";

export interface Facts {
  at: number; // epoch ms
  terminals: string[]; // handles of the live Orca terminals (empty when Orca is not reachable)
  memory: AppMemory | null; // null when top or ps never answered (a failed reading keeps the previous one)
  simulators?: Simulators | null; // null when simctl never answered (a failed reading keeps the previous one)
  simAt?: number; // epoch ms of the last simctl attempt
  geminiAccounts?: GeminiAccount[]; // Orca-managed Antigravity accounts (read asynchronously; never credentials)
}

const FILE = join(DATA, "facts.json");
const MARK = join(DATA, "facts.refreshing"); // touched when a background refresh starts
const CLI = join(import.meta.dirname, "cli.ts");
const run = promisify(execFile);

const FRESH_MS = 3000;
const MAX_STALE_MS = 60_000;
const OLD_WAIT_MS = 4000;
const SIM_EVERY_MS = 30_000;

/** What to do with a reading of that age: use it, use it and refresh behind, or wait for a new one. */
export function factsAction(ageMs: number): "use" | "refresh" | "wait" {
  if (ageMs < 0 || ageMs >= MAX_STALE_MS) return "wait"; // negative: the clock was set back
  return ageMs < FRESH_MS ? "use" : "refresh";
}

/** The live terminals of the last reading, if any (no Orca call). */
export function knownTerminals(): string[] | undefined {
  return load()?.terminals;
}

function load(): Facts | undefined {
  try {
    return JSON.parse(readFileSync(FILE, "utf8")) as Facts;
  } catch {
    return undefined;
  }
}

/** Read both facts now (top runs while Orca answers) and store them. Runs as `acr refresh-facts`. */
export async function refreshFacts(): Promise<void> {
  const prev = load();
  const geminiCfg = (() => {
    try {
      return loadConfig().gemini;
    } catch {
      return undefined;
    }
  })();
  const gemini = readGeminiAccountsAsync(geminiCfg).catch(() => undefined);
  const simDue = !prev?.simAt || Date.now() - prev.simAt >= SIM_EVERY_MS || Date.now() < prev.simAt;
  const sims = simDue ? run(...SIMCTL, { maxBuffer: 8 << 20, timeout: 10_000 }).catch(() => undefined) : undefined;
  const top = run(...TOP, { maxBuffer: 8 << 20, timeout: 10_000 }).catch(() => undefined);
  const terminals = [...(readLiveTerminals() ?? prev?.terminals ?? [])];
  const ps = await run(...PS, { maxBuffer: 8 << 20, timeout: 10_000 }).catch(() => undefined);
  const topOut = await top;
  const geminiAccounts = (await gemini) ?? prev?.geminiAccounts;
  // Under heavy load top can time out: the last memory per app is kept rather than none.
  const memory = topOut && ps ? appMemory(topOut.stdout, ps.stdout) : (prev?.memory ?? null);
  const simOut = await sims;
  let simulators = prev?.simulators ?? null;
  try {
    if (simOut) simulators = simulatorsOf(simOut.stdout);
  } catch {
    // unreadable output: keep the previous reading
  }
  const simAt = simDue ? Date.now() : prev?.simAt;
  try {
    syncGeminiUsage(readSessions(), Math.floor(Date.now() / 1000));
  } catch {
    // local transcript sync must never break facts refresh
  }
  try {
    writeAtomic(
      FILE,
      JSON.stringify({
        at: Date.now(),
        terminals,
        memory,
        simulators,
        simAt,
        ...(geminiAccounts ? { geminiAccounts } : {}),
      } satisfies Facts),
    );
  } catch {
    // another refresh wrote the file at the same moment: its reading is as good
  }
}

const refreshArgs = ["--disable-warning=ExperimentalWarning", CLI, "refresh-facts"];

function refreshBehind(): void {
  // One at a time: skip when another process started one in the last 10 s.
  try {
    if (Date.now() - statSync(MARK).mtimeMs < 10_000) return;
  } catch {
    // no mark yet
  }
  writeFileSync(MARK, "", { mode: 0o600 });
  spawn(process.execPath, refreshArgs, { detached: true, stdio: "ignore" }).unref();
}

let waiting: Promise<unknown> | undefined; // callers of one process share one slow refresh

/** The facts, by the rule at the top of this file. Never blocks the event loop. */
export async function facts(): Promise<Facts> {
  const known = load();
  const action = known ? factsAction(Date.now() - known.at) : "wait";
  if (known && action === "use") return known;
  if (known && action === "refresh") {
    refreshBehind();
    return known;
  }
  waiting ??= run(process.execPath, refreshArgs, { timeout: 30_000 })
    .catch(() => undefined)
    .finally(() => {
      waiting = undefined;
    });
  if (known) {
    await Promise.race([waiting, new Promise((r) => setTimeout(r, OLD_WAIT_MS))]);
    return load() ?? known;
  }
  await waiting;
  const fresh = load();
  if (!fresh) throw new Error(`acr refresh-facts wrote no ${FILE}`);
  return fresh;
}
