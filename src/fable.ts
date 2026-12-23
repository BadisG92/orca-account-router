// Fable used by each account during its current week, counted from the transcripts.
// Claude Code reports no per-model meter in the status line, so acr adds up the tokens itself.
// Transcripts are shared by every account folder; the status line marks which account ran which
// session (<configDir>/.acr-seen/<session id>: created when first seen there, touched on every render).

import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

export interface FableWeek {
  tokens: number; // input + cache writes + output
  cacheRead: number; // cache reads, far cheaper, kept apart
  replies: number;
  since: number; // start of what was counted: the week's start, or when tracking began if later
}

/** When one account ran a session: from its first to its last status line render. */
export interface Seen {
  account: string;
  first: number;
  last: number;
}

export interface FableReply {
  id: string;
  session: string;
  at: number;
  tokens: number;
  cacheRead: number;
}

/** One transcript line holding a Fable reply, or undefined. */
export function fableReply(line: string): FableReply | undefined {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line);
  } catch {
    return undefined;
  }
  const m = e.message as { id?: string; model?: string; usage?: Record<string, number> } | undefined;
  if (e.type !== "assistant" || !m?.model?.startsWith("claude-fable") || !m.usage) return undefined;
  const at = Date.parse(String(e.timestamp)) / 1000;
  if (!Number.isFinite(at)) return undefined;
  const u = m.usage;
  return {
    id: `${m.id ?? ""}:${e.requestId ?? ""}`,
    session: String(e.sessionId ?? ""),
    at,
    tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0),
    cacheRead: u.cache_read_input_tokens ?? 0,
  };
}

const SLACK = 600; // a reply may land a little before the first render or after the last

/** The account that ran a session at that time: the one whose seen span holds it, else the latest started before. */
export function accountAt(spans: Seen[] | undefined, at: number): string | undefined {
  if (!spans?.length) return undefined;
  const inside = spans.filter((s) => s.first - SLACK <= at && at <= s.last + SLACK);
  const pool = inside.length ? inside : spans.filter((s) => s.first - SLACK <= at);
  if (!pool.length) return undefined;
  return pool.reduce((a, b) => (b.first > a.first ? b : a)).account;
}

/** Sum each account's Fable replies since its week started. One reply is written once per content block: counted once. */
export function tallyFable(
  replies: FableReply[],
  seen: Map<string, Seen[]>,
  weekStart: Map<string, number>,
  trackingSince: Map<string, number>,
): Map<string, FableWeek> {
  const out = new Map<string, FableWeek>();
  for (const [account, start] of weekStart) {
    out.set(account, {
      tokens: 0,
      cacheRead: 0,
      replies: 0,
      since: Math.max(start, trackingSince.get(account) ?? start),
    });
  }
  const done = new Set<string>();
  for (const r of replies) {
    if (done.has(r.id)) continue;
    const account = accountAt(seen.get(r.session), r.at);
    // A moved agent's new conversation repeats the replies of the first: counted where they were written.
    if (account) done.add(r.id);
    const w = account ? out.get(account) : undefined;
    if (!w || r.at < (weekStart.get(account as string) ?? 0)) continue;
    w.tokens += r.tokens;
    w.cacheRead += r.cacheRead;
    w.replies += 1;
  }
  return out;
}

/** The sessions each account ran, from the status line's marks in its folder. */
export function readSeen(accounts: { id: string; configDir: string }[]): {
  seen: Map<string, Seen[]>;
  since: Map<string, number>;
} {
  const seen = new Map<string, Seen[]>();
  const since = new Map<string, number>();
  for (const a of accounts) {
    const dir = join(a.configDir, ".acr-seen");
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      try {
        const st = statSync(join(dir, f));
        const first = (st.birthtimeMs || st.mtimeMs) / 1000;
        const span = { account: a.id, first, last: st.mtimeMs / 1000 };
        seen.set(f, [...(seen.get(f) ?? []), span]);
        since.set(a.id, Math.min(since.get(a.id) ?? first, first));
      } catch {
        // removed meanwhile
      }
    }
  }
  return { seen, since };
}

const run = promisify(execFile);

/** Fable lines of the transcripts written since `from` (rg reads gigabytes in under a second). */
export async function fableReplies(projectsDir: string, from: number): Promise<FableReply[]> {
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, d.name);
      if (d.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (d.name.endsWith(".jsonl") && statSync(p).mtimeMs / 1000 >= from) files.push(p);
    }
  };
  walk(projectsDir, 0);
  if (!files.length) return [];
  const out: FableReply[] = [];
  for (let i = 0; i < files.length; i += 200) {
    const { stdout } = await run("rg", ["-N", "--no-filename", '"model":"claude-fable', ...files.slice(i, i + 200)], {
      maxBuffer: 512 * 1024 * 1024,
    }).catch((e: { code?: number; stdout?: string }) => ({
      stdout: e.code === 1 ? "" : (e.stdout ?? ""),
    })); // 1 = nothing found
    for (const line of stdout.split("\n")) {
      const r = line && fableReply(line);
      if (r) out.push(r);
    }
  }
  return out;
}
