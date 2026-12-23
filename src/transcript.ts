// Read-only access to Claude Code session transcripts (<configDir>/projects/<folder>/<uuid>.jsonl),
// for Le Hub: the last text messages of an agent and a one-line summary of what it is doing.
// Only text is kept: tool inputs and results (which can hold file contents, commands, secrets
// printed by a command) are never returned; a tool call shows only as its tool name.

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export interface TextMessage {
  role: "user" | "assistant";
  text: string;
  at: number | null; // epoch seconds
  images?: string[]; // absolute paths of the pictures the agent sent to Badis (SendUserFile)
}

const IMAGE_FILE = /\.(png|jpe?g)$/i;

/** Pictures an assistant entry sent to Badis with SendUserFile (absolute paths), and its caption. */
function sentImages(e: Record<string, unknown>): { paths: string[]; caption: string } | undefined {
  if (e.type !== "assistant" || e.isSidechain) return undefined;
  const content = (e.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  const cwd = typeof e.cwd === "string" ? e.cwd : undefined;
  const paths: string[] = [];
  let caption = "";
  for (const p of content as {
    type?: string;
    name?: unknown;
    input?: { files?: unknown; caption?: unknown };
  }[]) {
    if (p?.type !== "tool_use" || p.name !== "SendUserFile" || !Array.isArray(p.input?.files)) continue;
    for (const f of p.input.files) {
      if (typeof f !== "string" || !IMAGE_FILE.test(f)) continue;
      if (isAbsolute(f)) paths.push(f);
      else if (cwd) paths.push(resolve(cwd, f));
    }
    if (typeof p.input.caption === "string") caption = p.input.caption;
  }
  return paths.length ? { paths, caption } : undefined;
}

const MAX_TEXT = 4000;
const TAIL_BYTES = 2 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;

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

/** Parsed JSON lines of the end of a transcript (the first, possibly cut, line is dropped). */
function tailLines(file: string, bytes = TAIL_BYTES): Record<string, unknown>[] {
  const size = statSync(file).size;
  const start = Math.max(0, size - bytes);
  const lines = readRange(file, start, size - start).split("\n");
  if (start > 0) lines.shift();
  return parseLines(lines);
}

function parseLines(lines: string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      // a line being written, or cut by the tail read
    }
  }
  return out;
}

/** Claude Code's own wrappers (slash commands, reminders, command output) are not conversation. */
const isNoise = (t: string) => t.startsWith("<") || t.startsWith("Caveat:") || t === "[Request interrupted by user]";

/** The text of one transcript entry, or undefined when it holds none (tool call, tool result, meta). */
export function entryText(e: Record<string, unknown>):
  | {
      role: "user" | "assistant";
      text: string;
      tools: string[];
      calls: ToolCall[];
    }
  | undefined {
  if ((e.type !== "user" && e.type !== "assistant") || e.isMeta || e.isSidechain) return undefined;
  const msg = e.message as { content?: unknown } | undefined;
  const content = msg?.content;
  const texts: string[] = [];
  const tools: string[] = [];
  const calls: ToolCall[] = [];
  if (typeof content === "string") texts.push(content);
  else if (Array.isArray(content)) {
    for (const p of content as {
      type?: string;
      text?: unknown;
      name?: unknown;
      input?: unknown;
    }[]) {
      if (p?.type === "text" && typeof p.text === "string") texts.push(p.text);
      if (p?.type === "tool_use" && typeof p.name === "string") {
        tools.push(p.name);
        calls.push({
          name: p.name,
          input: (p.input && typeof p.input === "object" ? p.input : {}) as Record<string, unknown>,
        });
      }
    }
  }
  const text = texts
    .map((t) => t.trim())
    .filter((t) => t && !isNoise(t))
    .join("\n\n");
  if (!text && !tools.length) return undefined;
  return { role: e.type as "user" | "assistant", text, tools, calls };
}

export type ToolCall = { name: string; input: Record<string, unknown> };

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const base = (v: unknown) => str(v).split("/").filter(Boolean).pop() ?? "";

/**
 * What a tool call does, in words Badis reads on his phone. Never the command or the file contents:
 * only the description the agent wrote, a file name, a search query.
 */
export function toolPhrase({ name, input }: ToolCall): string {
  const file = base(input.file_path ?? input.notebook_path);
  const desc = str(input.description);
  switch (name) {
    case "Bash":
    case "run_command":
      return bashPhrase(str(input.command), desc);
    case "Read":
    case "read_file":
      return file ? `Lit ${file}` : "Lit un fichier";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
    case "edit_file":
      return file ? `Modifie ${file}` : "Modifie un fichier";
    case "Write":
    case "write_file":
      return file ? `Écrit ${file}` : "Écrit un fichier";
    case "Grep":
    case "Glob":
      return "Cherche dans le code";
    case "WebSearch":
    case "search_web":
      return str(input.query) ? `Cherche sur le web : ${str(input.query)}` : "Cherche sur le web";
    case "WebFetch":
      return "Lit une page web";
    case "Agent":
    case "Task":
    case "invoke_subagent":
      return desc ? `Confie à un sous-agent : ${desc}` : "Confie une tâche à un sous-agent";
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
    case "update_steps":
      return "Met à jour sa liste de tâches";
    case "SendUserFile":
      return "T'envoie un fichier";
    case "AskUserQuestion":
    case "ask_question":
      return "Te pose une question";
    case "Skill":
      return str(input.skill) ? `Suit la méthode ${str(input.skill)}` : "Suit une méthode";
    case "ToolSearch":
      return "Prépare un outil";
    case "SendMessage":
    case "SendToProject":
    case "send_message": {
      const to = str(input.to).replace(/-[a-z0-9]{2,4}$/, "");
      return to ? `Écrit à ${to}` : "Écrit à une autre session";
    }
    case "ListAgents":
    case "manage_task":
      return "Regarde quelles sessions tournent";
    default: {
      const mcp = /^mcp__(.+?)__(.*)$/.exec(name);
      if (!mcp) return `Utilise ${name}`;
      const words = (t: string) => t.replace(/^claude_ai_/, "").replace(/[_-]/g, " ");
      return mcp[2] ? `Utilise ${words(mcp[1])} : ${words(mcp[2])}` : `Utilise ${words(mcp[1])}`;
    }
  }
}

/** Commands an orchestrator runs all day, said plainly; otherwise the agent's description when it is French. */
const KNOWN_COMMANDS: [RegExp, string][] = [
  [/\bacr (launch|run)\b/, "Lance un agent"],
  [/\borca terminal wait\b/, "Attend que son agent ait fini"],
  [/\borca terminal send\b/, "Écrit à son agent"],
  [/\borca terminal read\b/, "Regarde où en est son agent"],
  [/\bjust testflight\b/, "Envoie une build sur TestFlight"],
  [/\b(just (check|test)|pnpm (run )?test|xcodebuild test|pytest|vitest)\b/, "Lance les tests"],
  [/\bgit push\b/, "Envoie son travail sur GitHub"],
  [/\bgit (commit|merge)\b/, "Enregistre son travail"],
];

const FRENCH = /[àâçéèêëîïôûùœ]|\b(le|la|les|des|du|un|une|et|pour|dans|sur|avec|vérifie|lance)\b/i;

function bashPhrase(command: string, desc: string): string {
  for (const [re, phrase] of KNOWN_COMMANDS) if (re.test(command)) return phrase;
  return desc && FRENCH.test(desc) ? `Commande : ${desc}` : "Lance une commande";
}

function epoch(ts: unknown): number | null {
  const ms = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** Last `limit` text messages, oldest first, each at most 4000 characters. */
export function lastMessages(file: string, limit = 30): TextMessage[] {
  // Tool results (pictures, long outputs) can fill the last megabytes: read further back until there are enough.
  const size = statSync(file).size;
  for (let bytes = TAIL_BYTES; ; bytes *= 4) {
    const found = messagesIn(tailLines(file, bytes));
    if (found.length >= limit || bytes >= size || bytes >= MAX_HISTORY_BYTES) return found.slice(-limit);
  }
}

const MAX_HISTORY_BYTES = 128 * 1024 * 1024;

function messagesIn(entries: Record<string, unknown>[]): TextMessage[] {
  const out: TextMessage[] = [];
  for (const e of entries) {
    const sent = sentImages(e);
    if (sent)
      out.push({
        role: "assistant",
        text: sent.caption.slice(0, MAX_TEXT),
        at: epoch(e.timestamp),
        images: sent.paths,
      });
    const t = entryText(e) ?? queuedText(e);
    if (!t?.text) continue;
    out.push({
      role: t.role,
      text: t.text.length > MAX_TEXT ? `${t.text.slice(0, MAX_TEXT - 1)}…` : t.text,
      at: epoch(e.timestamp),
    });
  }
  return out;
}

/**
 * A message typed while the session was busy: Claude Code keeps it as a « queued_command » attachment
 * where it delivers it in the turn, not as a user entry. Only for the conversation (not for activity
 * or pending dialogs, where the turn is still the agent's).
 */
export function queuedText(e: Record<string, unknown>): { role: "user"; text: string } | undefined {
  if (e.type !== "attachment" || e.isSidechain) return undefined;
  const a = e.attachment as { type?: unknown; prompt?: unknown } | undefined;
  if (a?.type !== "queued_command") return undefined;
  const parts = typeof a.prompt === "string" ? [a.prompt] : Array.isArray(a.prompt) ? a.prompt : [];
  const text = parts
    .map((p) =>
      typeof p === "string"
        ? p
        : p && typeof p === "object" && (p as { type?: unknown }).type === "text"
          ? String((p as { text?: unknown }).text ?? "")
          : "",
    )
    .join("\n")
    .trim();
  return text && !isNoise(text) ? { role: "user", text } : undefined;
}

/** A dialog open in the session's terminal: a permission prompt, or a question asked with AskUserQuestion. */
export type Pending =
  | { kind: "permission"; id: string; at: number | null; what: string; detail: string }
  | {
      kind: "question";
      id: string;
      at: number | null;
      header: string;
      question: string;
      options: { label: string; description: string }[];
      answerable: boolean;
    };

/** The tool call the transcript ends on, still without its result, or null. */
export function openCall(file: string): { call: ToolCall; id: string; at: number | null } | null {
  const entries = tailLines(file, 256 * 1024);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.isSidechain || e.isMeta) continue;
    if (e.type === "user") return null; // a tool result or a message: nothing open
    if (e.type !== "assistant") continue; // system lines, attachments, progress
    const content = (e.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content) || !content.length) return null;
    const last = content[content.length - 1] as { type?: string; id?: unknown; name?: unknown; input?: unknown };
    if (last?.type !== "tool_use" || typeof last.name !== "string" || typeof last.id !== "string") return null;
    const input = (last.input && typeof last.input === "object" ? last.input : {}) as Record<string, unknown>;
    return { call: { name: last.name, input }, id: last.id, at: epoch(e.timestamp) };
  }
  return null;
}

export const callDetail = ({ input }: ToolCall) =>
  (
    str(input.command) ||
    str(input.file_path) ||
    str(input.notebook_path) ||
    str(input.url) ||
    str(input.pattern) ||
    str(input.query) ||
    str(input.artifact_title) ||
    str(input.title) ||
    str(input.slug)
  ).slice(0, 600);

/**
 * What the session waits for in its terminal. A question asked with AskUserQuestion always waits; any
 * other open call only counts while Orca says the session waits (otherwise the tool is simply running).
 */
export function pendingDialog(file: string, state: string): Pending | null {
  const open = openCall(file);
  if (!open) return null;
  const { call, id, at } = open;
  if (call.name === "AskUserQuestion") {
    const qs = Array.isArray(call.input.questions) ? (call.input.questions as Record<string, unknown>[]) : [];
    const q = qs[0];
    if (!q || typeof q !== "object") return null;
    const options = (Array.isArray(q.options) ? (q.options as Record<string, unknown>[]) : [])
      .map((o) => ({ label: str(o?.label), description: str(o?.description) }))
      .filter((o) => o.label);
    return {
      kind: "question",
      id,
      at,
      header: str(q.header),
      question: str(q.question).slice(0, 1000),
      options,
      answerable: qs.length === 1 && q.multiSelect !== true && options.length > 0 && options.length <= 9,
    };
  }
  if (state !== "waiting") return null;
  return { kind: "permission", id, at, what: toolPhrase(call), detail: callDetail(call) };
}

/** One line on what the session is doing: its last assistant text, or the tool it is running. */
export function activityLine(file: string): string | null {
  const entries = tailLines(file, 256 * 1024);
  // A bare « Lance une commande » says less than what the agent last wrote in the same turn.
  let vague: string | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const t = entryText(entries[i]);
    if (!t) continue;
    if (t.role === "user") return vague ?? (t.text ? `Message : ${firstLine(t.text)}` : null);
    if (t.text) return firstLine(t.text);
    const call = t.calls[t.calls.length - 1];
    if (!call || vague) continue;
    const phrase = firstLine(toolPhrase(call));
    if (!VAGUE.has(phrase)) return phrase;
    vague = phrase;
  }
  return vague ?? null;
}

const VAGUE = new Set(["Lance une commande", "Lit un fichier", "Modifie un fichier", "Cherche dans le code", "Prépare un outil"]);

function firstLine(s: string): string {
  const line =
    s
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/**
 * How the last turn ended, read from the transcript: "done" when Claude Code closed the turn,
 * "blocked" when it stopped on an API error (usage limit, overload…), null while a turn is running
 * or when the end is unclear. Orca's status can stay at "working" in both cases.
 */
export function turnEnd(file: string): "done" | "blocked" | null {
  return lastTurnEnd(file)?.end ?? null;
}

/**
 * The entry that closed the last turn (see turnEnd), with its id and time, or null while a turn is
 * running or when the end is unclear. Entries written after a closed turn without starting a new
 * one are looked past: an idle compaction (its summary comes as a user entry) and local commands
 * such as /model (the command and its output are user entries too).
 */
export function lastTurnEnd(file: string): { end: "done" | "blocked"; uuid: string; at: number; turn: string } | null {
  const entries = tailLines(file, 256 * 1024);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.isSidechain) continue;
    // `turn`: the turn's last assistant message, the same whichever end marker is read first (the
    // Stop hook, Orca and acr tick each see the turn end at another moment): the key to tell it once.
    const lastReply = () => entries.slice(0, i + 1).findLast((x) => x.type === "assistant" && !x.isSidechain);
    const found = (end: "done" | "blocked") => ({
      end,
      uuid: String(e.uuid ?? ""),
      at: Date.parse(String(e.timestamp ?? "")) / 1000 || 0,
      turn: String(lastReply()?.uuid ?? e.uuid ?? ""),
    });
    if (e.type === "system" && (e.subtype === "turn_duration" || e.subtype === "stop_hook_summary")) return found("done");
    if (e.type === "assistant") return e.isApiErrorMessage === true ? found("blocked") : null;
    if (e.type === "user" && !outsideTurn(e)) return null;
  }
  return null;
}

// --- background tasks ---------------------------------------------------------------------------

// A turn can close while the work goes on in the background: a shell started with
// run_in_background, a Monitor, a background subagent. Claude Code then waits idle (« 1 shell still
// running ») and starts a new turn by itself when one reports: the agent is not done. A task is
// running from the tool result that started it until a <task-notification> with a <status> for its
// id (monitor events come without one) or a TaskStop/KillShell naming it.
const STARTED = [
  /running in background with ID: ([\w-]+)/,
  /^Monitor started \(task ([\w-]+)/,
  /^Async agent launched[\s\S]*?agentId: ?([\w-]+)/,
];
const ENDED = /<task-id>([\w-]+)<\/task-id>(?:(?!<\/task-notification>)[\s\S]){0,4000}?<status>\w+<\/status>/g;
const BACKGROUND_MAX_AGE = 12 * 3600; // a task with no news for that long is taken as gone (session restarted)

interface BackgroundScan {
  offset: number; // bytes of the transcript already read (whole lines)
  started: Map<string, number>; // task id -> start time (epoch s)
  ended: Set<string>;
}
const SCAN_CHUNK = 4 * 1024 * 1024;
const backgroundScans = new Map<string, BackgroundScan>();

/**
 * Ids of the background tasks the transcript shows still running. Reads only what was appended
 * since the previous call (the scan is kept per file).
 */
export function backgroundRunning(file: string, now = Date.now() / 1000, chunk = SCAN_CHUNK): string[] {
  const size = statSync(file).size;
  let scan = backgroundScans.get(file);
  if (!scan || size < scan.offset) scan = { offset: 0, started: new Map(), ended: new Set() };
  backgroundScans.set(file, scan); // before reading: a read that fails halfway goes on from there
  if (size > scan.offset) scanAppended(file, size, scan, chunk);
  return [...scan.started].filter(([id, at]) => !scan.ended.has(id) && at > now - BACKGROUND_MAX_AGE).map(([id]) => id);
}

/**
 * Scan the whole lines between scan.offset and `size`, a chunk at a time: an orchestrator's transcript
 * can pass 600 MB, more than Node accepts in one string (and too much memory for the hub). A line being
 * written is left for the next call.
 */
function scanAppended(file: string, size: number, scan: BackgroundScan, chunk: number): void {
  let buf = Buffer.allocUnsafe(Math.min(chunk, size - scan.offset));
  const fd = openSync(file, "r");
  try {
    while (scan.offset < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - scan.offset), scan.offset);
      const end = buf.subarray(0, n).lastIndexOf(10) + 1; // 10 = newline, never inside a UTF-8 character
      if (end > 0) {
        for (const raw of buf.toString("utf8", 0, end).split("\n")) if (raw) scanBackground(raw, scan);
        scan.offset += end;
      } else if (n < buf.length || scan.offset + n >= size) {
        return; // the unfinished last line
      } else {
        buf = Buffer.allocUnsafe(buf.length * 2); // one line longer than the chunk
      }
    }
  } finally {
    closeSync(fd);
  }
}

function scanBackground(raw: string, scan: BackgroundScan): void {
  if (raw.includes("<task-id>")) for (const m of raw.matchAll(ENDED)) scan.ended.add(m[1]);
  if (!raw.includes("tool_")) return;
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(raw);
  } catch {
    return;
  }
  // Only the conversation itself: a subagent's own tasks (sidechain) and copies of past messages
  // (api-request-blob entries repeat them, without a time) are skipped.
  if (e.isSidechain || (e.type !== "user" && e.type !== "assistant")) return;
  const at = Date.parse(String(e.timestamp ?? "")) / 1000 || 0;
  const content = (e.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return;
  for (const b of content as Record<string, unknown>[]) {
    if (b.type === "tool_use" && (b.name === "TaskStop" || b.name === "KillShell")) {
      const input = (b.input ?? {}) as Record<string, unknown>;
      const id = input.task_id ?? input.shell_id;
      if (typeof id === "string") scan.ended.add(id);
    }
    if (b.type !== "tool_result") continue;
    const text = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x) => x?.text ?? "").join("\n") : "";
    for (const re of STARTED) {
      const m = re.exec(text);
      if (m && !scan.ended.has(m[1])) scan.started.set(m[1], at);
    }
  }
}

/** A user entry that is not a message to the model: compaction summary, meta, local command and its output. */
function outsideTurn(e: Record<string, unknown>): boolean {
  if (e.isCompactSummary === true || e.isMeta === true) return true;
  const content = (e.message as { content?: unknown } | undefined)?.content;
  const first = typeof content === "string" ? content : Array.isArray(content) ? (content[0] as { text?: unknown })?.text : undefined;
  return typeof first === "string" && /^\s*<(command-name|local-command-stdout|local-command-stderr|local-command-caveat)>/.test(first);
}

/** First user text of a transcript (to match it with the prompt acr launched it with). */
export function firstUserText(file: string): string | undefined {
  const lines = readRange(file, 0, HEAD_BYTES).split("\n");
  for (const e of parseLines(lines)) {
    const t = entryText(e);
    if (t?.role === "user" && t.text) return t.text;
  }
  return undefined;
}

/** Transcript of a known Claude Code session id (orchestrators have a fixed one). */
export function findBySessionId(projectsDir: string, sessionId: string): string | undefined {
  if (!/^[0-9a-f-]{36}$/.test(sessionId) || !existsSync(projectsDir)) return undefined;
  for (const d of readdirSync(projectsDir)) {
    const f = join(projectsDir, d, `${sessionId}.jsonl`);
    if (existsSync(f)) return f;
  }
  return undefined;
}

/**
 * The text of the last API error that ended a turn (usage limit, overload…), with its entry id,
 * or undefined when the last turn did not end on one.
 */
export function lastApiError(file: string): { text: string; uuid: string } | undefined {
  const entries = tailLines(file, 256 * 1024);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.isSidechain) continue;
    if (e.type === "user") return undefined;
    if (e.type !== "assistant") continue;
    if (e.isApiErrorMessage !== true) return undefined;
    return { text: entryText(e)?.text ?? "", uuid: String(e.uuid ?? "") };
  }
  return undefined;
}

/**
 * The model named by a per-model usage limit ("You've hit your Fable limit · resets 9pm. /model to
 * switch models."), or undefined for any other error, including the account's own 5-hour or weekly
 * limit, which no model switch gets around.
 */
export function modelLimit(errorText: string): string | undefined {
  if (!errorText.includes("/model")) return undefined;
  const m = /You've hit your ([A-Za-z][\w.]*(?: [\w.]+)?) limit/.exec(errorText);
  if (!m || /hour|week|daily|usage|session/i.test(m[1])) return undefined;
  return m[1];
}

/** The account's own limit that stopped an agent (not a per-model one, see modelLimit). */
export interface AccountLimit {
  kind: "5h" | "week";
  resetsAt?: number; // epoch seconds; unknown when neither the entry nor its text says it
  at: number; // when the agent hit it (epoch seconds)
  uuid: string; // the error entry: one id per event
}

/** « You've hit your 5-hour limit · resets 4:40am (Europe/Paris) », « … weekly limit · resets Dec 24 at 9pm … ». */
const ACCOUNT_LIMIT =
  /You've hit your (5-hour|session|weekly) limit(?: · resets (?:([A-Z][a-z]{2}) (\d{1,2}) at )?(\d{1,2})(?::(\d{2}))?(am|pm))?/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The account limit a text names, with its next reset after `from` in the Mac's own time zone (pure). */
export function parseAccountLimit(text: string, from: number): Pick<AccountLimit, "kind" | "resetsAt"> | undefined {
  const m = ACCOUNT_LIMIT.exec(text);
  if (!m) return undefined;
  const kind = m[1] === "weekly" ? "week" : "5h";
  if (!m[4]) return { kind };
  const d = new Date(from * 1000);
  if (m[2]) d.setMonth(MONTHS.indexOf(m[2]), Number(m[3]));
  d.setHours((Number(m[4]) % 12) + (m[6] === "pm" ? 12 : 0), Number(m[5] ?? 0), 0, 0);
  // No year (« Jan 2 » read in December), or no day (« 4:40am » read at 11 pm): the next one.
  if (d.getTime() / 1000 < from - 60) m[2] ? d.setFullYear(d.getFullYear() + 1) : d.setDate(d.getDate() + 1);
  return { kind, resetsAt: Math.floor(d.getTime() / 1000) };
}

/**
 * The account limit the conversation stopped on, or undefined when its last entry is anything else (a
 * running turn, a reply, another error, a per-model limit). Local commands typed since do not count.
 */
export function accountLimit(file: string): AccountLimit | undefined {
  const entries = tailLines(file, 256 * 1024);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.isSidechain || (e.type === "user" && outsideTurn(e))) continue;
    if (e.type === "user") return undefined;
    if (e.type !== "assistant") continue;
    if (e.isApiErrorMessage !== true) return undefined;
    const text = entryText(e)?.text ?? "";
    const at = epoch(e.timestamp) ?? 0;
    const said = modelLimit(text) ? undefined : parseAccountLimit(text, at);
    if (!said) return undefined;
    const exact = (e.quotaLimits as { resetsAt?: unknown } | null | undefined)?.resetsAt;
    return { ...said, ...(typeof exact === "number" ? { resetsAt: exact } : {}), at, uuid: String(e.uuid ?? "") };
  }
  return undefined;
}

/** The model that wrote the conversation's last reply (an agent can have been switched with /model). */
export function lastModel(file: string): string | undefined {
  const entries = tailLines(file, TAIL_BYTES);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const model = (e.message as { model?: unknown } | undefined)?.model;
    if (e.type === "assistant" && !e.isSidechain && typeof model === "string" && model.startsWith("claude-")) return model;
  }
  return undefined;
}

/** Folder name Claude Code keeps a working directory's transcripts in (every non-alphanumeric is "-"). */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * Transcript of an agent acr launched (its Claude session id is not known): a transcript created
 * after the launch (within 10 min) whose first user message is exactly the agent's prompt. Briefs
 * of one project often share a long header, so a prefix is not enough. When the agent's working
 * directory is known only its folder is searched. `claimed` holds transcripts already attributed to
 * other agents: one transcript never belongs to two of them.
 */
export function findByPrompt(
  projectsDir: string,
  launchedAt: number,
  prompt: string,
  opts: { cwd?: string; claimed?: Set<string> } = {},
): string | undefined {
  if (!existsSync(projectsDir)) return undefined;
  const want = prompt.trim();
  if (!want) return undefined;
  const own = opts.cwd ? projectDirName(opts.cwd) : undefined;
  // Very long paths are shortened by Claude Code: fall back to every folder when the guess is absent.
  const dirs = own && existsSync(join(projectsDir, own)) ? [own] : readdirSync(projectsDir);
  const candidates: { file: string; born: number }[] = [];
  for (const d of dirs) {
    const dir = join(projectsDir, d);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(".jsonl") || opts.claimed?.has(join(dir, n))) continue;
      const st = statSync(join(dir, n));
      const born = st.birthtimeMs / 1000;
      if (born >= launchedAt - 10 && born <= launchedAt + 600) candidates.push({ file: join(dir, n), born });
    }
  }
  candidates.sort((a, b) => a.born - b.born);
  return candidates.find((c) => firstUserText(c.file) === want)?.file;
}
