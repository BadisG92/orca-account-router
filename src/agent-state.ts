// An agent's state as Badis should see it. Orca's status events (agent-states.json) are not enough
// on their own: Orca sometimes sends no "done" when a turn ends (idle after a final message, idle
// with background tasks left running, an idle compaction), and the agent would stay « working ».
// The transcript says when the turn closed. Shared by `acr snapshot` and Le Hub.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findGeminiTranscript, geminiLastTurnEnd } from "./gemini-transcript.ts";
import { DATA, HOME, loadConfig } from "./store.ts";
import { backgroundRunning, findByPrompt, findBySessionId, turnEnd } from "./transcript.ts";
import type { Provider } from "./types.ts";

/** Session history, shared by every account folder (Orca symlinks it). */
export function projectsDir(): string {
  const cfg = loadConfig();
  return join(cfg.accounts[0]?.configDir ?? join(HOME, ".claude"), "projects");
}

// Transcript of each acr agent, found once per process (a miss is retried after a minute). A
// transcript already attributed to one agent is never given to another. A moved agent goes on in
// another conversation (claudeSession): it is looked up again, or it would show as still blocked.
const transcriptOf = new Map<string, string>();
const missAt = new Map<string, number>();

export function agentTranscript(s: {
  id: string;
  ts: number;
  cwd?: string;
  provider?: Provider;
  claudeSession?: string;
}): string | undefined {
  const key = s.claudeSession ?? s.id;
  const hit = transcriptOf.get(key);
  if (hit) return hit;
  const t = Date.now() / 1000;
  if ((missAt.get(key) ?? 0) > t - 60) return undefined;
  const claimed = new Set(transcriptOf.values());
  let f: string | undefined;
  if (s.provider === "gemini") {
    f = findGeminiTranscript(s, { claimed });
  } else if (s.claudeSession) {
    f = findBySessionId(projectsDir(), s.claudeSession);
  } else {
    const promptFile = join(DATA, "prompts", `${s.id}.md`);
    const prompt = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
    f = prompt ? findByPrompt(projectsDir(), s.ts, prompt, { cwd: s.cwd, claimed }) : undefined;
  }
  if (f) transcriptOf.set(key, f);
  else missAt.set(key, t);
  return f;
}

/** An orchestrator's transcript, from its fixed session id. */
export function orchTranscript(o: { sessionId: string }): string | undefined {
  return findBySessionId(projectsDir(), o.sessionId);
}

/**
 * Orca's "working" is not trusted alone: the transcript says when the turn ended or hit an API
 * error. A turn closed while background tasks still run (a measurement, a monitor) is
 * "background": not done, Claude Code resumes by itself when they report (Le Hub counts it among
 * the working agents, with its own colour).
 */
export function checkedState(state: string, transcript: string | undefined, now = Date.now() / 1000, provider?: Provider): string {
  if (state !== "working" || !transcript) return state;
  try {
    if (provider === "gemini") {
      return geminiLastTurnEnd(transcript)?.end ?? state;
    }
    const end = turnEnd(transcript);
    if (end === "done" && backgroundRunning(transcript, now).length) return "background";
    return end ?? state;
  } catch {
    return state;
  }
}

/**
 * The snapshot's agents and orchestrators with their "working" checked against their transcripts.
 * Only those Orca shows working are looked up (a transcript lookup reads files).
 */
export function checkStates<
  S extends {
    agents: { id: string; state: string; provider?: Provider }[];
    orchestrators: { project: string; running: boolean; state: string }[];
  },
>(snap: S, agentFile: (id: string) => string | undefined, orchFile: (name: string) => string | undefined): S {
  const safe = (fn: () => string | undefined) => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  return {
    ...snap,
    agents: snap.agents.map((a) =>
      a.state === "working"
        ? {
            ...a,
            state: checkedState(
              a.state,
              safe(() => agentFile(a.id)),
              undefined,
              a.provider,
            ),
          }
        : a,
    ),
    orchestrators: snap.orchestrators.map((o) =>
      o.running && o.state === "working"
        ? {
            ...o,
            state: checkedState(
              o.state,
              safe(() => orchFile(o.project)),
            ),
          }
        : o,
    ),
  };
}
