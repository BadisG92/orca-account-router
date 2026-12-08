// Mac health for the phone dashboard: memory (as Activity Monitor counts it), memory pressure,
// swap, CPU, disk, uptime, and which apps hold the memory. Read with stock macOS tools (vm_stat,
// sysctl, top, ps, df); nothing leaves the Mac except through the dashboard snapshot, and only
// app names are kept, never command lines (they can hold tokens or paths with secrets).

import { execFileSync } from "node:child_process";
import { homedir } from "node:os";

export interface SystemStats {
  mem: { total: number; used: number; pressure: "normal" | "warn" | "critical"; swap: number }; // bytes
  cpu: { pct: number; cores: number; load: number };
  disk: { total: number; free: number }; // bytes
  bootAt: number; // epoch s
  claudeProcs: number;
  apps: { name: string; bytes: number; procs: number }[]; // biggest first, then "Autres"
}

const run = (cmd: string, args: string[]): string => execFileSync(cmd, args, { encoding: "utf8", timeout: 10_000 });
const sysctl = (key: string): string => run("/usr/sbin/sysctl", ["-n", key]).trim();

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

// One reading per process run is enough (a tick records a sample, then may publish).
let cached: SystemStats | undefined;

export function systemStats(): SystemStats {
  cached ??= readStats();
  return cached;
}

function readStats(): SystemStats {
  const total = Number(sysctl("hw.memsize"));
  const level = Number(sysctl("kern.memorystatus_vm_pressure_level"));
  const swap = parseSize(/used = ([\d.]+M)/.exec(sysctl("vm.swapusage"))?.[1] ?? "0");
  const cores = Number(sysctl("hw.ncpu"));
  const load = Number(/\{ ([\d.]+)/.exec(sysctl("vm.loadavg"))?.[1] ?? 0);
  const bootAt = Number(/sec = (\d+)/.exec(sysctl("kern.boottime"))?.[1] ?? 0);
  const [, size, , avail] = run("/bin/df", ["-k", "/System/Volumes/Data"]).trim().split("\n").pop()?.split(/\s+/) ?? [];

  // Two top samples one second apart: the second gives a real CPU figure. MEM is the process's
  // footprint, which (unlike RSS) includes GPU memory, e.g. a local image model.
  const top = run("/usr/bin/top", ["-l", "2", "-s", "1", "-n", "2000", "-stats", "pid,mem"]);
  const last = top.slice(top.lastIndexOf("CPU usage:"));
  const idle = Number(/([\d.]+)% idle/.exec(last)?.[1] ?? 100);
  const footprint = new Map<number, number>();
  for (const line of last.slice(last.indexOf("PID")).split("\n").slice(1)) {
    const [pid, mem] = line.trim().split(/\s+/);
    if (pid && mem) footprint.set(Number(pid), parseSize(mem));
  }

  // pid -> executable path (comm only: no arguments).
  const groups = new Map<string, { bytes: number; procs: number }>();
  let claudeProcs = 0;
  for (const line of run("/bin/ps", ["-axo", "pid=,comm="]).split("\n")) {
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

  return {
    mem: {
      total,
      used: memUsed(run("/usr/bin/vm_stat", [])),
      pressure: level >= 4 ? "critical" : level >= 2 ? "warn" : "normal",
      swap: Math.round(swap),
    },
    cpu: { pct: Math.round(100 - idle), cores, load },
    disk: { total: Number(size) * 1024, free: Number(avail) * 1024 },
    bootAt,
    claudeProcs,
    apps: apps.map((a) => ({ ...a, bytes: Math.round(a.bytes) })),
  };
}
