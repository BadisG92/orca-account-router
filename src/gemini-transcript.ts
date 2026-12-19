// Read-only access to Antigravity CLI (`agy`) local session transcripts:
//   ~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
//
// Produces the exact same message, activity, turn-end and pending-dialog shapes as `transcript.ts`
// (Claude Code), so Le Hub renders Gemini agents identically to Claude agents without leaking tool
// outputs or internal `thinking` traces.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA, HOME } from "./store.ts";
import { callDetail, type Pending, type TextMessage, type ToolCall, toolPhrase } from "./transcript.ts";

export const AGY_BRAIN_DIR = join(HOME, ".gemini", "antigravity-cli", "brain");

const MAX_TEXT = 4000;
const TAIL_BYTES = 2 * 1024 * 1024;
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;
const VAGUE = new Set(["Lance une commande", "Lit un fichier", "Modifie un fichier", "Cherche dans le code", "Prépare un outil"]);

function readRange(file: string, start: number, length: number): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseLines(lines: string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      // partial line being written, or cut by a tail read
    }
  }
  return out;
}

function tailLines(file: string, bytes = TAIL_BYTES): Record<string, unknown>[] {
  const size = statSync(file).size;
  const start = Math.max(0, size - bytes);
  const lines = readRange(file, start, size - start).split("\n");
  if (start > 0) lines.shift();
  return parseLines(lines);
}

function epoch(ts: unknown): number | null {
  const ms = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function firstLine(s: string): string {
  const line =
    s
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/**
 * Strip Antigravity's `<USER_REQUEST>...</USER_REQUEST>` wrapper (and any trailing
 * `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>` tags). Also handles truncated compact
 * entries where the closing `</USER_REQUEST>` was cut off.
 */
export function unwrapUserRequest(content: string): string {
  const trimmed = content.trim();
  const closed = /^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(trimmed);
  if (closed) return closed[1].trim();
  if (trimmed.startsWith("<USER_REQUEST>")) {
    return trimmed.slice("<USER_REQUEST>".length).trim();
  }
  return trimmed;
}

/**
 * Extract the readable user text from an Antigravity `USER_INPUT` entry.
 * For `acr` worker prompts (`# Worker rules (acr · Gemini)`), strips the injected CLAUDE.md/USER.md
 * preamble and shows only the `## Mission` section (reading line 0 of `transcript_full.jsonl` when
 * `transcript.jsonl` truncated `content` before `## Mission`).
 */
export function extractMissionDisplay(entry: Record<string, unknown>, transcriptFile?: string): string {
  const raw = typeof entry.content === "string" ? entry.content : "";
  if (!raw) return "";
  let unwrapped = unwrapUserRequest(raw);
  if (!unwrapped.startsWith("# Worker rules (acr · Gemini)")) return unwrapped;

  const marker = "\n## Mission\n\n";
  let idx = unwrapped.indexOf(marker);
  if (idx < 0 && transcriptFile && Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes("content")) {
    const fullFile = transcriptFile.replace(/transcript\.jsonl$/, "transcript_full.jsonl");
    if (fullFile !== transcriptFile && existsSync(fullFile)) {
      try {
        const firstRaw = readRange(fullFile, 0, 256 * 1024).split("\n")[0];
        if (firstRaw) {
          const fullEntry = JSON.parse(firstRaw) as Record<string, unknown>;
          if (typeof fullEntry.content === "string") {
            unwrapped = unwrapUserRequest(fullEntry.content);
            idx = unwrapped.indexOf(marker);
          }
        }
      } catch {
        // fall back to compact content
      }
    }
  }
  return idx >= 0 ? unwrapped.slice(idx + marker.length).trim() : unwrapped;
}

/** Decode a single Antigravity tool arg value (often stored as a JSON-encoded string like `"\"/foo\""`). */
function decodeArgValue(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const trimmed = v.trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    trimmed === "true" ||
    trimmed === "false"
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return v;
    }
  }
  return v;
}

/**
 * Convert an Antigravity `PLANNER_RESPONSE.tool_calls[]` entry into `transcript.ts`'s `ToolCall`
 * shape so `toolPhrase` and `callDetail` speak the same French for both providers.
 */
export function geminiToolCall(raw: unknown): { call: ToolCall; rawName: string; rawArgs: Record<string, unknown> } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as { name?: unknown; args?: unknown };
  if (typeof r.name !== "string" || !r.name) return undefined;
  const rawArgs: Record<string, unknown> = {};
  if (r.args && typeof r.args === "object") {
    for (const [k, v] of Object.entries(r.args as Record<string, unknown>)) {
      rawArgs[k] = decodeArgValue(v);
    }
  }
  const input: Record<string, unknown> = { ...rawArgs };
  if (typeof rawArgs.Path === "string" && input.file_path === undefined) input.file_path = rawArgs.Path;
  if (typeof rawArgs.CommandLine === "string" && input.command === undefined) input.command = rawArgs.CommandLine;
  if (typeof rawArgs.toolSummary === "string" && input.description === undefined) input.description = rawArgs.toolSummary;
  if (typeof rawArgs.Role === "string" && input.description === undefined) input.description = rawArgs.Role;
  if (typeof rawArgs.query === "string" && input.query === undefined) input.query = rawArgs.query;
  return { call: { name: r.name, input }, rawName: r.name, rawArgs };
}

/**
 * Locate the Antigravity `transcript.jsonl` belonging to an acr Gemini worker session.
 * Uses `gemini-usage.json`'s cached `convId` first (O(1)), then scans `brainDir` for the embedded
 * `Agent ID: <id>` header or exact saved prompt within +/- 15 minutes.
 */
export function findGeminiTranscript(
  session: { id: string; ts: number },
  opts: { brainDir?: string; promptsDir?: string; usageFile?: string; claimed?: Set<string> } = {},
): string | undefined {
  const brainDir = opts.brainDir ?? process.env.ACR_AGY_BRAIN ?? AGY_BRAIN_DIR;
  const usageFile = opts.usageFile ?? join(DATA, "gemini-usage.json");
  const promptsDir = opts.promptsDir ?? join(DATA, "prompts");

  // Fast path: reuse the conversation id already matched by syncGeminiUsage.
  if (existsSync(usageFile)) {
    try {
      const store = JSON.parse(readFileSync(usageFile, "utf8")) as { sources?: Record<string, { convId?: string }> };
      const convId = store.sources?.[`session:${session.id}`]?.convId;
      if (convId) {
        const cached = join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
        if (existsSync(cached) && !opts.claimed?.has(cached)) return cached;
      }
    } catch {
      // ignore corrupted cache and scan below
    }
  }

  if (!existsSync(brainDir)) return undefined;
  let dirs: string[];
  try {
    dirs = readdirSync(brainDir);
  } catch {
    return undefined;
  }

  const promptFile = join(promptsDir, `${session.id}.md`);
  const savedPrompt = existsSync(promptFile) ? readFileSync(promptFile, "utf8").trim() : undefined;

  const candidates: { file: string; mtime: number; size: number }[] = [];
  for (const convId of dirs) {
    const file = join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
    if (opts.claimed?.has(file) || !existsSync(file)) continue;
    try {
      const st = statSync(file);
      if (st.size === 0 || st.mtimeMs / 1000 < session.ts - 900) continue;
      candidates.push({ file, mtime: st.mtimeMs, size: st.size });
    } catch {
      // skip unreadable files
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);

  for (const { file, size } of candidates) {
    let head: string;
    try {
      head = readRange(file, 0, Math.min(size, HEAD_BYTES));
    } catch {
      continue;
    }
    const entries = parseLines(head.split("\n"));
    const firstUser = entries.find((e) => e.type === "USER_INPUT" && typeof e.content === "string");
    if (!firstUser) continue;
    const unwrapped = unwrapUserRequest(String(firstUser.content));
    const m = /^Agent ID:\s*([a-zA-Z0-9_-]+)\s*$/m.exec(unwrapped);
    if (m && m[1] === session.id) return file;
    const at = epoch(firstUser.created_at);
    if (savedPrompt && at !== null && Math.abs(session.ts - at) <= 900) {
      if (unwrapped === savedPrompt || (unwrapped.length >= 200 && savedPrompt.startsWith(unwrapped))) return file;
    }
  }
  return undefined;
}

/** Last `limit` visible conversation messages (oldest first, <= 4000 chars each), never tool outputs or thinking. */
export function geminiLastMessages(file: string, limit = 30): TextMessage[] {
  const size = statSync(file).size;
  for (let bytes = TAIL_BYTES; ; bytes *= 4) {
    const entries = tailLines(file, bytes);
    const out: TextMessage[] = [];
    for (const e of entries) {
      if (e.type === "USER_INPUT") {
        const text = extractMissionDisplay(e, file).trim();
        if (!text) continue;
        out.push({
          role: "user",
          text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text,
          at: epoch(e.created_at),
        });
      } else if (e.type === "PLANNER_RESPONSE") {
        const text = typeof e.content === "string" ? e.content.trim() : "";
        if (!text) continue;
        out.push({
          role: "assistant",
          text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text,
          at: epoch(e.created_at),
        });
      }
    }
    if (out.length >= limit || bytes >= size || bytes >= MAX_HISTORY_BYTES) return out.slice(-limit);
  }
}

/** One-line French summary of what the Gemini agent is doing right now. */
export function geminiActivityLine(file: string): string | null {
  const entries = tailLines(file, 256 * 1024);
  let vague: string | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type === "USER_INPUT") {
      const text = extractMissionDisplay(e, file).trim();
      return vague ?? (text ? `Message : ${firstLine(text)}` : null);
    }
    if (e.type !== "PLANNER_RESPONSE") continue;
    const text = typeof e.content === "string" ? e.content.trim() : "";
    if (text) return firstLine(text);
    const calls = Array.isArray(e.tool_calls) ? e.tool_calls : [];
    const last = calls.length ? geminiToolCall(calls[calls.length - 1]) : undefined;
    if (!last || vague) continue;
    const phrase = firstLine(toolPhrase(last.call));
    if (!VAGUE.has(phrase)) return phrase;
    vague = phrase;
  }
  return vague ?? null;
}

/**
 * The unanswered tool call at the tail of an Antigravity transcript, or null when every tool call
 * already has its `GENERIC` result or the turn ended with a text reply.
 */
export function geminiOpenCall(
  file: string,
): { call: ToolCall; rawName: string; rawArgs: Record<string, unknown>; id: string; at: number | null } | null {
  const entries = tailLines(file, 256 * 1024);
  let genericDone = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type === "SYSTEM_MESSAGE") continue;
    if (e.type === "USER_INPUT") return null;
    if (e.type === "GENERIC") {
      // A running tool is already executing, not waiting for permission.
      if (e.status === "RUNNING") return null;
      genericDone++;
      continue;
    }
    if (e.type !== "PLANNER_RESPONSE") continue;
    const calls = Array.isArray(e.tool_calls) ? e.tool_calls : [];
    if (!calls.length || genericDone >= calls.length) return null;
    const pendingIdx = genericDone; // next unanswered call in order
    const parsed = geminiToolCall(calls[pendingIdx] ?? calls[calls.length - 1]);
    if (!parsed) return null;
    const step = typeof e.step_index === "number" ? e.step_index : i;
    return { ...parsed, id: `step:${step}:${pendingIdx}`, at: epoch(e.created_at) };
  }
  return null;
}

/** Does an `agy` terminal screen currently show a live permission prompt? */
export function agyPermissionOnScreen(screen: string[]): boolean {
  const lines = screen.slice(-40);
  const hasAsk = lines.some((l) => /Requesting permission for:|Run this command\?|Allow (?:this |once)?.*\?/i.test(l));
  const hasYes = lines.some((l) => /^\s*[❯>]?\s*1\.\s+Yes\b/i.test(l));
  return hasAsk && hasYes;
}

/** Does an `agy` terminal screen show an active turn running? */
export function agyTurnRunningOnScreen(screen: string[]): boolean {
  return screen.slice(-20).some((l) => /\besc to cancel\b|Working\.\.\.|Running command\.\.\./.test(l));
}

/**
 * Pending dialog open in a Gemini agent's terminal, in the exact `Pending` shape Le Hub expects:
 * - `ask_question` always counts as a pending question (like Claude's `AskUserQuestion`);
 * - any other open tool call counts as a permission prompt when Orca reports `waiting` OR when the
 *   terminal screen shows `agy`'s live permission dialog (`Requesting permission for:` + `1. Yes`).
 */
export function geminiPendingDialog(file: string, state: string, screen?: string[]): Pending | null {
  const open = geminiOpenCall(file);
  if (!open) return null;
  const { call, rawName, rawArgs, id, at } = open;

  if (rawName === "ask_question") {
    const qs = Array.isArray(rawArgs.questions) ? (rawArgs.questions as Record<string, unknown>[]) : [];
    const q = qs[0];
    if (!q || typeof q !== "object") return null;
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options = rawOptions
      .map((o) => {
        if (typeof o === "string") return { label: o.trim(), description: "" };
        if (o && typeof o === "object") {
          const rec = o as Record<string, unknown>;
          return {
            label: typeof rec.label === "string" ? rec.label.trim() : "",
            description: typeof rec.description === "string" ? rec.description.trim() : "",
          };
        }
        return { label: "", description: "" };
      })
      .filter((o) => o.label);
    const question = typeof q.question === "string" ? q.question.trim().slice(0, 1000) : "";
    const multi = q.is_multi_select === true;
    return {
      kind: "question",
      id,
      at,
      header: "",
      question,
      options,
      answerable: qs.length === 1 && !multi && options.length > 0 && options.length <= 9,
    };
  }

  const waitingForPermission = state === "waiting" || (screen ? agyPermissionOnScreen(screen) : false);
  if (!waitingForPermission) return null;
  return {
    kind: "permission",
    id,
    at,
    what: toolPhrase(call),
    detail: callDetail(call),
  };
}

/**
 * How the last turn in an Antigravity transcript ended:
 * - "done" when the last meaningful entry is a DONE `PLANNER_RESPONSE` with no `tool_calls` (even if `content` is empty);
 * - "blocked" when the last `PLANNER_RESPONSE` ended with `status: "ERROR"`;
 * - null while a turn or tool execution is still running.
 */
export function geminiLastTurnEnd(file: string): { end: "done" | "blocked"; uuid: string; at: number; turn: string } | null {
  const entries = tailLines(file, 256 * 1024);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type === "SYSTEM_MESSAGE") continue;
    if (e.type === "USER_INPUT") return null;
    if (e.type === "GENERIC") return null; // tool ran or is running; model has not closed the turn yet
    if (e.type !== "PLANNER_RESPONSE") continue;
    const step = typeof e.step_index === "number" ? e.step_index : i;
    const id = `step:${step}`;
    const at = epoch(e.created_at) ?? 0;
    if (e.status === "ERROR") return { end: "blocked", uuid: id, at, turn: id };
    const calls = Array.isArray(e.tool_calls) ? e.tool_calls : [];
    if (e.status === "DONE" && !calls.length) {
      return { end: "done", uuid: id, at, turn: id };
    }
    return null;
  }
  return null;
}

const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms: number): void {
  if (ms > 0) Atomics.wait(WAIT_BUFFER, 0, 0, ms);
}

/**
 * Wait briefly for Antigravity to flush the closing `PLANNER_RESPONSE` to `transcript.jsonl` after
 * Orca emits `"done"` (mirrors Claude's `confirmedTurnEnd` 7 x 500 ms retry, since `agy` has no
 * Stop hook). Returns immediately once the turn is closed, or `{ end: null }` after `attempts`.
 */
export function waitForGeminiTurnEnd(
  file: string,
  opts: {
    attempts?: number;
    delayMs?: number;
    read?: (path: string) => ReturnType<typeof geminiLastTurnEnd>;
    sleep?: (ms: number) => void;
  } = {},
): { end: ReturnType<typeof geminiLastTurnEnd>; retried: boolean } {
  const attempts = Math.max(1, opts.attempts ?? 7);
  const delayMs = opts.delayMs ?? 500;
  const read = opts.read ?? geminiLastTurnEnd;
  const sleep = opts.sleep ?? sleepMs;
  for (let i = 0; i < attempts; i++) {
    const end = read(file);
    if (end) return { end, retried: i > 0 };
    if (i + 1 < attempts) sleep(delayMs);
  }
  return { end: null, retried: attempts > 1 };
}
