// Mac health for the phone dashboard: memory (as Activity Monitor counts it), memory pressure,
// swap, CPU, disk, uptime, and which apps hold the memory. Nothing leaves the Mac except through
// the dashboard snapshot, and only app names are kept, never command lines (they can hold tokens
// or paths with secrets).
//
// Two speeds:
// - quickStats (~15 ms): memory, CPU, disk, uptime, from Node's os/fs calls plus vm_stat and
//   one sysctl. CPU is the share of busy time since the previous reading (kept in
//   ~/.acr/cpu.json), so no call ever waits a second for a sample as `top` does.
// - readAppMemory (~0.5 s): memory per app. Only `top` (setuid root) can read the footprint of
//   every process, and it takes that long; facts.ts keeps its last result for fast snapshots.

import { execFileSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { cpus, homedir, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { DATA, writeAtomic } from "./store.ts";

export interface SystemStats {
  mem: { total: number; used: number; pressure: "normal" | "warn" | "critical"; swap: number }; // bytes
  cpu: { pct: number; cores: number; load: number };
  disk: { total: number; free: number }; // bytes
  bootAt: number; // epoch s
  claudeProcs: number;
  apps: { name: string; bytes: number; procs: number }[]; // biggest first, then "Autres"
  simulators?: Simulators; // booted iOS simulators; absent when simctl never answered
}

export interface Simulators {
  booted: number;
  names: string[];
}

const run = (cmd: string, args: string[]): string => execFileSync(cmd, args, { encoding: "utf8", timeout: 10_000 });

/** "50G", "687M+", "433K-" -> bytes. */
export function parseSize(s: string): number {
  const m = /^([\d.]+)([BKMGT]?)/.exec(s.trim());
  if (!m) return 0;
  const mult: Record<string, number> = { "": 1, B: 1, K: 2 ** 10, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 };
  return Number(m[1]) * mult[m[2]];
}

/** A readable app name from an executable path, grouping helpers under their app. */
export function appName(comm: string, home = homedir()): string {
  if (comm === "claude" || comm.endsWith("/claude")) return "Claude Code";
  const app = /([^/]+)\.app\//.exec(comm);
  if (app) return app[1];
  if (/^\/(System|usr|sbin|bin|Library\/Apple)\//.test(comm)) return "macOS";
  const base = comm.split("/").pop() ?? comm;
  const proj = new RegExp(`^${home}/Projects/([^/]+)/`).exec(comm);
  return proj ? `${base} · ${proj[1]}` : base;
}

/** Memory used as Activity Monitor shows it: app memory + wired + compressed. */
function memUsed(vmStat: string): number {
  const page = Number(/page size of (\d+)/.exec(vmStat)?.[1] ?? 16384);
  const get = (label: string) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(vmStat)?.[1] ?? 0);
  return (get("Anonymous pages") - get("Pages purgeable") + get("Pages wired down") + get("Pages occupied by compressor")) * page;
}

// --- CPU --------------------------------------------------------------------------------------

/** Cumulated CPU time of all cores (ms) at a moment, and the percentage computed at that moment. */
export interface CpuReading {
  at: number; // epoch ms
  busy: number;
  total: number;
  pct: number;
}

const CPU_FILE = join(DATA, "cpu.json");
const CPU_MIN_WINDOW = 1000; // a younger reading is reused: too short a window is noise
const CPU_MAX_WINDOW = 10 * 60_000; // an older one says nothing about "now"

export function cpuTicks(): Omit<CpuReading, "pct"> {
  let busy = 0;
  let idle = 0;
  for (const { times } of cpus()) {
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }
  return { at: Date.now(), busy, total: busy + idle };
}

/** CPU % between two readings; undefined when they cannot be compared (reboot, no time passed). */
export function cpuBetween(prev: Pick<CpuReading, "busy" | "total">, cur: Pick<CpuReading, "busy" | "total">): number | undefined {
  const total = cur.total - prev.total;
  if (total <= 0 || cur.busy < prev.busy) return undefined;
  return Math.round((100 * (cur.busy - prev.busy)) / total);
}

/**
 * CPU % since the previous reading: the last 5 s while the phone is watching, the last 5 min
 * between two ticks. Without a usable previous reading, one 100 ms sample is taken instead.
 */
function cpuPct(): number {
  let prev: CpuReading | undefined;
  try {
    prev = JSON.parse(readFileSync(CPU_FILE, "utf8")) as CpuReading;
  } catch {
    // first reading, or the file is being rewritten
  }
  let cur = cpuTicks();
  const age = prev ? cur.at - prev.at : Number.POSITIVE_INFINITY;
  if (prev && age >= 0 && age < CPU_MIN_WINDOW) return prev.pct;
  let pct = prev && age >= 0 && age <= CPU_MAX_WINDOW ? cpuBetween(prev, cur) : undefined;
  if (pct === undefined) {
    const start = cur;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // sleep 100 ms
    cur = cpuTicks();
    pct = cpuBetween(start, cur) ?? 0;
  }
  try {
    writeAtomic(CPU_FILE, JSON.stringify({ ...cur, pct }));
  } catch {
    // another acr process wrote it at the same moment: its reading is as good
  }
  return pct;
}

/**
 * Share of CPU time left idle over the next `ms` (all cores), as `top`'s « idle » reads it: both
 * come from the kernel's per-core tick counters. Unlike the load average, booted simulators that
 * wait do not count. Blocks for `ms`.
 */
export function cpuIdleNow(ms = 1000): number {
  const start = cpuTicks();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const busy = cpuBetween(start, cpuTicks());
  return busy === undefined ? 100 : 100 - busy;
}

// --- memory pressure and swap -----------------------------------------------------------------

export type Pressure = SystemStats["mem"]["pressure"];

/** kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical. */
export function pressureOf(level: string): Pressure | undefined {
  const n = Number(level.trim());
  if (!Number.isInteger(n) || n < 1) return undefined;
  return n >= 4 ? "critical" : n >= 2 ? "warn" : "normal";
}

/** Swap used, in bytes, from vm.swapusage ("total = 5120.00M  used = 4256.38M  free = …"). */
export function swapOf(line: string): number | undefined {
  const m = /used = ([\d.]+[KMGT]?)/.exec(line);
  return m ? Math.round(parseSize(m[1])) : undefined;
}

/** Memory pressure and swap, each read on its own: one failing sysctl does not lose the other. */
export function memState(): { pressure: Pressure; swap: number } {
  const read = (key: string) => {
    try {
      return run("/usr/sbin/sysctl", ["-n", key]);
    } catch {
      return "";
    }
  };
  const pressure = pressureOf(read("kern.memorystatus_vm_pressure_level"));
  const swap = swapOf(read("vm.swapusage"));
  if (!pressure || swap === undefined) throw new Error("sysctl gave no memory pressure or swap");
  return { pressure, swap };
}

// --- quick stats ------------------------------------------------------------------------------

export type QuickStats = Pick<SystemStats, "mem" | "cpu" | "disk" | "bootAt">;

export function quickStats(): QuickStats {
  const disk = statfsSync("/System/Volumes/Data"); // what `df` prints: size, and space free for the user
  let bootAt = 0;
  try {
    bootAt = Number(/sec = (\d+)/.exec(run("/usr/sbin/sysctl", ["-n", "kern.boottime"]))?.[1] ?? 0);
  } catch {
    // shown as unknown
  }
  return {
    mem: { total: totalmem(), used: memUsed(run("/usr/bin/vm_stat", [])), ...memState() },
    cpu: { pct: cpuPct(), cores: cpus().length, load: Math.round(loadavg()[0] * 100) / 100 },
    disk: { total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize },
    bootAt,
  };
}

// --- memory per app ---------------------------------------------------------------------------

export type AppMemory = Pick<SystemStats, "claudeProcs" | "apps">;

// One top sample. MEM is the process's footprint, which (unlike RSS) includes GPU memory, e.g. a
// local image model. ps gives pid -> executable path (comm only: no arguments).
export const TOP: [string, string[]] = ["/usr/bin/top", ["-l", "1", "-n", "5000", "-stats", "pid,mem"]];
export const PS: [string, string[]] = ["/bin/ps", ["-axo", "pid=,comm="]];

export const readAppMemory = (): AppMemory => appMemory(run(...TOP), run(...PS));

/** Group the footprints `top` printed under app names, using the paths `ps` printed. */
export function appMemory(top: string, ps: string): AppMemory {
  const footprint = new Map<number, number>();
  for (const line of top.slice(top.lastIndexOf("\nPID")).split("\n").slice(2)) {
    const [pid, mem] = line.trim().split(/\s+/);
    if (pid && mem) footprint.set(Number(pid), parseSize(mem));
  }
  const groups = new Map<string, { bytes: number; procs: number }>();
  let claudeProcs = 0;
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    if (m[2] === "claude") claudeProcs++;
    const bytes = footprint.get(Number(m[1])) ?? 0;
    const name = appName(m[2]);
    const g = groups.get(name) ?? { bytes: 0, procs: 0 };
    g.bytes += bytes;
    g.procs++;
    groups.set(name, g);
  }
  const sorted = [...groups].map(([name, g]) => ({ name, ...g })).sort((a, b) => b.bytes - a.bytes);
  const apps = sorted.slice(0, 8);
  const rest = sorted.slice(8);
  if (rest.length)
    apps.push({ name: "Autres", bytes: rest.reduce((s, a) => s + a.bytes, 0), procs: rest.reduce((s, a) => s + a.procs, 0) });
  return { claudeProcs, apps: apps.map((a) => ({ ...a, bytes: Math.round(a.bytes) })) };
}

/**
 * Everything. Pass the app memory when it is already known (null: unknown, e.g. `top` timed out
 * under load: no app list, the rest is still read), or it is read now (~0.5 s).
 */
export function systemStats(apps: AppMemory | null = readAppMemory(), simulators: Simulators | null = readSimulators()): SystemStats {
  const known = apps ?? { claudeProcs: claudeCount(), apps: [] };
  return { ...quickStats(), claudeProcs: known.claudeProcs, apps: known.apps, ...(simulators ? { simulators } : {}) };
}

// --- iOS simulators ---------------------------------------------------------------------------

export const SIMCTL: [string, string[]] = ["/usr/bin/xcrun", ["simctl", "list", "devices", "booted", "-j"]];

/** `xcrun simctl list devices booted -j` -> how many are booted and their names. */
export function simulatorsOf(json: string): Simulators {
  const devices = (JSON.parse(json) as { devices?: Record<string, { name: string; state: string }[]> }).devices ?? {};
  const names = Object.values(devices)
    .flat()
    .filter((d) => d.state === "Booted")
    .map((d) => d.name);
  return { booted: names.length, names };
}

/** Booted simulators now (~0.1 s), null when simctl fails (no Xcode, timeout). */
export function readSimulators(): Simulators | null {
  try {
    return simulatorsOf(run(...SIMCTL));
  } catch {
    return null;
  }
}

/** Number of Claude Code processes, from `ps` alone (fast, unlike top). */
function claudeCount(): number {
  try {
    return appMemory("", run(...PS)).claudeProcs;
  } catch {
    return 0;
  }
}
