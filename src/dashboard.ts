// A small status page, rewritten after each command and every few minutes by launchd.
// DASHBOARD.md is meant for the phone (Orca mobile → workspace "Comptes Claude" → Files);
// dashboard.json feeds the Orca status bar plugin. Both stay on this Mac.

import { join } from "node:path";
import { accountBurns, type Burn, burnLabel } from "./burn.ts";
import { GEMINI_MODELS, type GeminiFullMap, geminiTokensTodayMap, geminiUsageLabel, loadGeminiFull, loadGeminiUsage } from "./gemini.ts";
import { effectivePct } from "./pick.ts";
import { readAgentStates } from "./snapshot.ts";
import { type ClaudeStatus, type Failures, knownDegraded, readFailures, statusNote } from "./status.ts";
import { DATA, writeAtomic } from "./store.ts";
import type { AccountState, GeminiAccount, Session } from "./types.ts";

const hhmm = (epoch: number) => new Date(epoch * 1000).toTimeString().slice(0, 5);

function ago(epoch: number, now: number): string {
  const m = Math.round((now - epoch) / 60);
  return m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} j`;
}

export interface AccountView {
  id: string;
  label: string;
  role: string;
  loggedIn: boolean;
  fiveHour: number | null; // % used now, null when never seen
  fiveHourResetsAt: number | null;
  sevenDay: number | null;
  sevenDayResetsAt: number | null;
  snapshotAge: number | null; // seconds
  running: number;
  burn?: Burn | null; // weekly pace over 24 h (burn.ts)
}

export function accountViews(states: AccountState[], sessions: Session[], live: Set<string>, now: number): AccountView[] {
  return states.map((s) => {
    const u = s.usage;
    const five = u?.fiveHour;
    const seven = u?.sevenDay;
    return {
      id: s.account.id,
      label: s.account.label,
      role: s.account.role,
      loggedIn: s.loggedIn,
      fiveHour: five ? effectivePct(five, now) : null,
      fiveHourResetsAt: five && five.resetsAt > now ? five.resetsAt : null,
      sevenDay: seven ? effectivePct(seven, now) : null,
      sevenDayResetsAt: seven && seven.resetsAt > now ? seven.resetsAt : null,
      snapshotAge: u ? now - u.ts : null,
      running: sessions.filter((x) => x.account === s.account.id && x.terminal && live.has(x.terminal)).length,
    };
  });
}

export interface GeminiAccountView {
  id: string;
  label: string;
  provider: "gemini";
  role: "worker";
  active: boolean;
  loggedIn: boolean;
  running: number;
  recent24h: number;
  tokensToday: number; // local consumption recorded today for this account
  usageLabel: string; // "utilisé aujourd'hui : N tokens"
  fullUntil: number | null; // epoch seconds when the full hold expires, else null
}

export function geminiAccountViews(
  accounts: GeminiAccount[],
  sessions: Session[],
  live: Set<string>,
  now: number,
  usageToday: Record<string, number> = {},
  fullAccounts: GeminiFullMap = {},
): GeminiAccountView[] {
  return accounts.map((a) => {
    const tokensToday = usageToday[a.id] ?? 0;
    const mark = fullAccounts[a.id];
    const fullUntil = mark && mark.until > now ? mark.until : null;
    return {
      id: a.id,
      label: a.label,
      provider: "gemini",
      role: "worker",
      active: a.active,
      loggedIn: a.loggedIn,
      running: sessions.filter((x) => x.provider === "gemini" && x.account === a.id && x.terminal && live.has(x.terminal)).length,
      recent24h: sessions.filter((x) => x.provider === "gemini" && x.account === a.id && x.ts > now - 24 * 3600).length,
      tokensToday,
      usageLabel: geminiUsageLabel(tokensToday),
      fullUntil,
    };
  });
}

export function renderMarkdown(
  views: AccountView[],
  sessions: Session[],
  live: Set<string>,
  now: number,
  claude: {
    failures?: Failures;
    incident?: ClaudeStatus;
    agentStates?: Record<string, { state: string }>;
    gemini?: GeminiAccountView[];
  } = {},
): string {
  const failures = claude.failures ?? {};
  const pct = (v: number | null) => (v === null ? "?" : `${Math.round(v)} %`);
  const lines = [
    "# Comptes Claude",
    "",
    `Mis à jour à ${hhmm(now)}. Usage lu en local (barre de statut de Claude Code).`,
    "",
    ...(claude.incident ? [`**Incident Claude** : ${statusNote(claude.incident)}. acr attend au lieu de changer de compte.`, ""] : []),
    "| Compte | Rôle | Connecté | 5 h | Reset | 7 j | Reset | Agents actifs | Donnée | Rythme 7 j (24 h) |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const v of views) {
    lines.push(
      `| ${v.id} | ${v.role === "orchestrator" ? "orchestrateur" : "agent"} | ${v.loggedIn ? "oui" : "**non**"} | ${pct(v.fiveHour)} | ${
        v.fiveHourResetsAt ? hhmm(v.fiveHourResetsAt) : "–"
      } | ${pct(v.sevenDay)} | ${v.sevenDayResetsAt ? new Date(v.sevenDayResetsAt * 1000).toLocaleDateString("fr-FR", { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "–"} | ${v.running} | ${
        v.snapshotAge === null ? "aucune" : `il y a ${ago(now - v.snapshotAge, now)}`
      } | ${burnLabel(v.burn)} |`,
    );
  }
  const gemini = claude.gemini ?? [];
  if (gemini.length) {
    const models = GEMINI_MODELS.map((m, i) => `\`${m}\`${i === 0 ? " (défaut)" : ""}`).join(", ");
    lines.push(
      "",
      "## Comptes Gemini (Antigravity)",
      "",
      `Modèles autorisés : ${models}. Pas de quota restant en direct (consommation locale enregistrée par jour).`,
      "",
      "| Compte | Actif | Connecté | Agents actifs | Lancés (24 h) | Usage local |",
      "|---|---|---|---|---|---|",
    );
    for (const g of gemini) {
      const status = g.fullUntil ? `${g.usageLabel} (**plein jusqu'à ${hhmm(g.fullUntil)}**)` : g.usageLabel;
      lines.push(
        `| ${g.id} | ${g.active ? "**oui**" : "non"} | ${g.loggedIn ? "oui" : "**non**"} | ${g.running} | ${g.recent24h} | ${status} |`,
      );
    }
  }
  const recent = sessions.filter((s) => s.ts > now - 48 * 3600).reverse();
  lines.push("", "## Tâches (48 h)", "");
  if (!recent.length) lines.push("Aucune tâche déléguée.");
  else {
    lines.push("| Lancée | Compte | Projet | Tâche | Modèle | État | Pourquoi ce compte |", "|---|---|---|---|---|---|---|");
    for (const s of recent) {
      const failed = failures[s.id];
      const state = failed
        ? `**${failed.note.replace(/\|/g, "/")}**`
        : s.mode === "headless"
          ? "sous-tâche"
          : s.mode === "orca"
            ? "depuis Orca"
            : s.terminal && live.has(s.terminal)
              ? openTerminalState(claude.agentStates?.[s.id]?.state)
              : "terminée";
      const project = s.project.split("/").pop();
      lines.push(
        `| ${hhmm(s.ts)} | ${s.account} | ${project} | ${s.task.replace(/\|/g, "/")} | ${s.model} | ${state} | ${s.reason.replace(/\|/g, "/")} |`,
      );
    }
  }
  // Failures that are not tasks (stalled orchestrators).
  const others = Object.entries(failures).filter(([id]) => id.startsWith("orch:"));
  if (others.length) {
    lines.push("", "## Échecs (48 h)", "", "| Heure | Quoi | Échec |", "|---|---|---|");
    for (const [, f] of others.sort((a, b) => b[1].at - a[1].at))
      lines.push(`| ${hhmm(f.at)} | ${f.what} | ${f.note.replace(/\|/g, "/")} |`);
  }
  return `${lines.join("\n")}\n`;
}

/** An agent whose terminal is still open: its last known turn state, not just « en cours » (agent-states.json). */
function openTerminalState(state: string | undefined): string {
  if (state === "done") return "tour fini (terminal ouvert)";
  if (state === "waiting") return "**attend une réponse**";
  if (state === "blocked") return "**bloquée**";
  return "**en cours**";
}

export function writeDashboard(
  states: AccountState[],
  sessions: Session[],
  live: Set<string>,
  now = Math.floor(Date.now() / 1000),
  geminiAccounts: GeminiAccount[] = [],
  geminiUsageToday?: Record<string, number>,
  geminiFull?: GeminiFullMap,
): void {
  const base = accountViews(states, sessions, live, now);
  const burns = accountBurns(states, (id) => base.find((x) => x.id === id)?.sevenDay ?? null, now);
  const views = base.map((x) => ({ ...x, burn: burns[x.id] ?? null }));
  const usageToday = geminiUsageToday ?? (geminiAccounts.length ? geminiTokensTodayMap(loadGeminiUsage(), now) : {});
  const full = geminiFull ?? (geminiAccounts.length ? loadGeminiFull(now) : {});
  const gemini = geminiAccountViews(geminiAccounts, sessions, live, now, usageToday, full);
  writeAtomic(
    join(DATA, "DASHBOARD.md"),
    renderMarkdown(views, sessions, live, now, {
      failures: readFailures(now),
      incident: knownDegraded(now),
      agentStates: readAgentStates(),
      gemini,
    }),
  );
  writeAtomic(
    join(DATA, "dashboard.json"),
    `${JSON.stringify({ ts: now, accounts: views, ...(gemini.length ? { geminiAccounts: gemini } : {}) }, null, 2)}\n`,
  );
}
