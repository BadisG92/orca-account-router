// Per-model weekly limits (Fable…), as the plan reports them. The status line only carries the
// 5-hour and 7-day windows; Claude Code's own `get_usage` control request also returns the scoped
// rows. acr asks each account's Claude Code (no model call, no hook, nothing saved), never its token.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DATA, HOME } from "./store.ts";

export interface ScopedLimit {
  name: string; // the server's label: "Fable", or a surface
  pct: number;
  resetsAt: number | null; // epoch seconds
}

/** The scoped weekly rows of a `get_usage` answer. */
export function scopedLimits(usage: unknown): ScopedLimit[] {
  const rows = (usage as { rate_limits?: { limits?: unknown[] } })?.rate_limits?.limits;
  if (!Array.isArray(rows)) return [];
  const out: ScopedLimit[] = [];
  for (const r of rows as {
    kind?: string;
    percent?: number;
    percent_precise?: number;
    resets_at?: string;
    scope?: {
      model?: { display_name?: string };
      surface?: { display_name?: string };
    };
  }[]) {
    if (r.kind !== "weekly_scoped") continue;
    const name = r.scope?.model?.display_name ?? r.scope?.surface?.display_name;
    const pct = r.percent_precise ?? r.percent;
    if (!name || typeof pct !== "number") continue;
    const reset = r.resets_at ? Date.parse(r.resets_at) / 1000 : Number.NaN;
    out.push({
      name,
      pct,
      resetsAt: Number.isFinite(reset) ? Math.round(reset) : null,
    });
  }
  return out;
}

const CLAUDE = existsSync(join(HOME, ".local/bin/claude")) ? join(HOME, ".local/bin/claude") : "claude";
const QUIET_DIR = join(DATA, "usage-probe"); // an empty folder: no project settings, no CLAUDE.md

/** Ask one account's Claude Code for its plan usage. */
export function fetchLimits(configDir: string, timeoutMs = 30_000): Promise<ScopedLimit[]> {
  mkdirSync(QUIET_DIR, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawn(
      CLAUDE,
      [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--setting-sources",
        "local",
        "--settings",
        '{"disableAllHooks":true}',
        "--strict-mcp-config",
        "--no-session-persistence",
        "--disable-slash-commands",
      ],
      {
        cwd: QUIET_DIR,
        env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    let buf = "";
    let settled = false;
    const finish = (err: Error | null, value: ScopedLimit[] = []) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("no usage answer")), timeoutMs);
    child.on("error", (e) => finish(e));
    child.on("exit", () => finish(new Error("claude exited without a usage answer")));
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        try {
          const m = JSON.parse(line);
          if (m.type === "control_response" && m.response?.request_id === "usage") {
            if (m.response.subtype !== "success") finish(new Error(String(m.response.error ?? "usage refused")));
            else finish(null, scopedLimits(m.response.response));
          }
        } catch {
          // not JSON: ignore
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "usage", request: { subtype: "get_usage" } })}\n`);
  });
}
