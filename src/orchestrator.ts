// Project orchestrators: one long-lived Claude Code session per active project, on the
// orchestrator (personal) account, reachable from the Claude iPhone app through Remote Control
// ("Jarvis · <project>"). It delegates work to worker accounts with acr, only inside its project.
//
// Registry: ~/.acr/orchestrators.json. `acr tick` (launchd, every 5 min) restarts any registered
// orchestrator whose terminal is gone, resuming the same conversation (fixed session id).

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AGENT_SETTINGS, ASK_RULE, effortFlag, JUDGEMENT_RULE, NO_ACCOUNT_DIALOG, orca, savePrompt, shq, TEST_RULE } from "./launch.ts";
import { DATA, HOME, writeAtomic } from "./store.ts";
import type { Account, Config, Orchestrator, Session } from "./types.ts";

const REGISTRY = join(DATA, "orchestrators.json");

export function loadOrchestrators(): Orchestrator[] {
  return existsSync(REGISTRY) ? (JSON.parse(readFileSync(REGISTRY, "utf8")) as Orchestrator[]) : [];
}

export function saveOrchestrators(list: Orchestrator[]): void {
  writeAtomic(REGISTRY, `${JSON.stringify(list, null, 2)}\n`);
}

export function orchestratorAccount(cfg: Config): Account {
  const a = cfg.accounts.find((x) => x.role === "orchestrator");
  if (!a) throw new Error("no account has role orchestrator in accounts.json");
  return a;
}

/** The standing brief of a project orchestrator (French: it talks to Badis). */
export function orchestratorPrompt(o: Orchestrator): string {
  const brain = join(HOME, "Brain/Projects", o.name, `${o.name}.md`);
  return [
    `Tu es l'orchestrateur du projet ${o.name} (${o.project}), sur le compte Claude principal de Badis.`,
    `Badis te parle depuis l'app Claude sur son téléphone (session « Jarvis · ${o.name} »).`,
    "",
    "Ton rôle :",
    `- Connaître le projet : lis ${existsSync(brain) ? brain : "la fiche du projet dans ~/Brain/Projects/ si elle existe"} et AGENTS.md.`,
    "- Rester léger : tu planifies, tu briefes, tu vérifies. Le gros du travail (code, recherches longues, tests) part sur les comptes agents avec le skill `delegate` (`acr launch` / `acr run`). Tu ne peux déléguer que dans ce projet.",
    "- Quand un agent termine ou attend une réponse, tu reçois un message « [acr] … » : lis son travail, vérifie-le (diff, tests), corrige ou relance si besoin, puis rends compte à Badis en quelques lignes.",
    "- Petites tâches : fais-les toi-même.",
    '- Une question pour Badis : pose-la avec `acr ask --badis "<question>"` (une commande par question, options possibles avec --options "a|b", et --image <fichier.png> pour chaque image dont la décision dépend, 4 au plus). Elle s’affiche dans Le Hub, dans « À toi », et sa réponse revient ici en « [acr] Réponse à q-… ». Une question écrite seulement dans un message passe inaperçue. Si Badis te répond autrement (ici, dans ce terminal) ou si la question n’a plus lieu d’être, retire-la avec `acr withdraw <q-…>` ; pour corriger une question, repose-la avec `--replaces <q-…>` : sinon elle reste posée dans Le Hub.',
    "- Réponds en français, de façon concise. Statut clair : fait, vérifié, reste à faire.",
    "",
    o.fresh
      ? `Session neuve (acr orchestrator restart --fresh) : lis d'abord l'état noté dans ${existsSync(brain) ? brain : "la fiche du projet dans ~/Brain/Projects/"} (section « État actuel ») et la fin de son Journal.md, regarde \`acr status\` pour les agents en cours, puis reprends le travail là où il en était, sans relancer ce qui tourne déjà. Dis en une ligne ce que tu reprends.`
      : `Pour l'instant, réponds seulement : « Orchestrateur ${o.name} prêt » et attends les instructions de Badis.`,
  ].join("\n");
}

/** Too many pictures in one session make Claude Code reprocess it all, again and again (Badis, 2026-12-24, q-3d9dc5). */
export const IMAGE_RULE =
  "Pictures: past a certain number in one session, Claude Code drops the oldest and reprocesses the whole conversation. Have a batch of pictures (many frames, variants or screenshots) checked by a fresh subagent on your own model, given the reference and what to look for, that returns the list of defects by file. Always open yourself the final picture or control sheet before showing it to Badis: his quality bar does not move. After a large batch you looked at yourself, save your state and restart fresh.";

/**
 * Token plan (Badis, 2026-12-14, q-2b0c17): save by practice, never by lowering models. Given to
 * every orchestrator but Friday with ASK_RULE.
 */
export function economyRule(o: Orchestrator): string {
  const brain = join(HOME, "Brain/Projects", o.name, `${o.name}.md`);
  return [
    "Save tokens by how you work, never by lowering the model.",
    "Code and design in Opus 5.6 at its default effort (Badis, 2026-12-24: design no longer goes to Fable); Fable only for a task explicitly marked very hard (acr gives it effort medium);",
    "builds, screenshots, TestFlight checks and other purely mechanical work with `acr launch|run --mechanical` (Sonnet); small searches in a Haiku subagent.",
    TEST_RULE,
    JUDGEMENT_RULE,
    IMAGE_RULE,
    `Keep your own session short: after each big step, write the state in ${brain} (État actuel), then run \`acr orchestrator restart ${o.project} --fresh\`: once your turn has ended, acr restarts you in a new session that starts by reading that state.`,
  ].join(" ");
}

/** Has Claude Code already saved this session (so it can be resumed)? */
function sessionExists(configDir: string, sessionId: string): boolean {
  const projects = join(configDir, "projects");
  if (!existsSync(projects)) return false;
  return readdirSync(projects).some((d) => existsSync(join(projects, d, `${sessionId}.jsonl`)));
}

/** Open the orchestrator's terminal. First start: new session with a fixed id; later: resume it. */
export function startTerminal(o: Orchestrator, account: Account): string {
  const command = orchestratorCommand(o, account, sessionExists(account.configDir, o.sessionId));
  const r = orca([
    "terminal",
    "create",
    "--worktree",
    `path:${o.project}`,
    "--title",
    `[orchestrateur${account.role === "worker" ? ` · ${account.id}` : ""}] ${o.name}`,
    "--command",
    command,
    "--keep-open",
  ]);
  return r?.terminal?.handle ?? "";
}

/** The shell command of an orchestrator's terminal (resume an existing session, or start it). */
export function orchestratorCommand(o: Orchestrator, account: Account, resume: boolean): string {
  const session = resume ? `--resume ${o.sessionId}` : `--session-id ${o.sessionId}`;
  const prompt = resume ? "" : ` "$(cat ${shq(savePrompt(`orch-${o.name}`, orchestratorPrompt(o)))})"`;
  // NO_ACCOUNT_DIALOG: a restart on another account (failover) resumes the same conversation without
  // stopping on Claude Code's "belongs to another account" screen.
  const env = `ACR_ROLE=orchestrator ACR_SCOPE=${shq(o.project)} CLAUDE_CONFIG_DIR=${shq(account.configDir)} ${NO_ACCOUNT_DIALOG}${envPrefix(o.env ?? {})}`;
  const extra = splitArgs(o.extraArgs ?? "")
    .map((a) => ` ${shq(a)}`)
    .join("");
  // Friday talks to Badis on Telegram: the acr ask and token rules are for the others.
  const rule = o.name === "friday" ? "" : ` --append-system-prompt ${shq(`${ASK_RULE} ${economyRule(o)}`)}`;
  // Jarvis is Badis's own conversation: it keeps his settings as they are.
  const settings = o.name === "jarvis" ? "" : ` --settings ${shq(JSON.stringify(AGENT_SETTINGS))}`;
  return `${env} claude --model ${shq(o.model)}${effortFlag(o.effort)}${settings}${rule} ${session} --remote-control ${shq(`Jarvis · ${o.name}`)}${extra}${prompt}`;
}

/**
 * Split extra CLI arguments into words like a shell would for plain text: spaces separate words,
 * '…' and "…" group them. Nothing is expanded: each word is passed to claude quoted (shq).
 */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  let has = false;
  for (const c of s) {
    if (quote) {
      if (c === quote) quote = "";
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else cur += c;
  }
  if (quote) throw new Error("extra args: unclosed quote");
  if (has || cur) out.push(cur);
  return out;
}

/**
 * Extra environment for an orchestrator, as shell assignments placed before `claude`.
 * A value `keychain:<service>` is read from the macOS keychain when the terminal starts
 * (`security find-generic-password -s <service> -w`), so the secret is never stored by acr,
 * typed into Orca's command line or written to a file: only the lookup is.
 */
export function envPrefix(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => {
      if (!ENV_NAME.test(k)) throw new Error(`env: invalid variable name ${k}`);
      const svc = v.startsWith("keychain:") ? v.slice("keychain:".length) : undefined;
      if (svc === "") throw new Error(`env: ${k}=keychain: needs a service name`);
      // Badis's rule: Claude Code's own credentials are never read, only checked for existence.
      if (svc?.startsWith("Claude Code-credentials")) throw new Error(`env: ${k} may not read Claude Code credentials`);
      return svc ? ` ${k}="$(security find-generic-password -s ${shq(svc)} -w)"` : ` ${k}=${shq(v)}`;
    })
    .join("");
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parse repeated `--env NAME=VALUE` options; an empty VALUE removes the variable. */
export function parseEnv(items: string[], current: Record<string, string> = {}): Record<string, string> {
  const out = { ...current };
  for (const item of items) {
    const i = item.indexOf("=");
    const k = i > 0 ? item.slice(0, i) : "";
    if (!ENV_NAME.test(k)) throw new Error(`env: expected NAME=VALUE, got ${item}`);
    const v = item.slice(i + 1);
    if (v) out[k] = v;
    else delete out[k];
  }
  envPrefix(out); // validate
  return out;
}

/** After an orchestrator's terminal changes, point roles (jarvis, friday) that named the old one at the new one. */
export function followRoles<R extends Record<string, string | undefined>>(
  roles: R,
  oldTerminal: string | undefined,
  newTerminal: string,
): R | undefined {
  if (!oldTerminal || !newTerminal || oldTerminal === newTerminal) return undefined;
  const hit = Object.keys(roles).filter((k) => roles[k] === oldTerminal);
  if (!hit.length) return undefined;
  const out: Record<string, string | undefined> = { ...roles };
  for (const k of hit) out[k] = newTerminal;
  return out as R;
}

export function newOrchestrator(project: string, model: string): Orchestrator {
  return { project, name: basename(project), model, sessionId: randomUUID(), startedAt: Math.floor(Date.now() / 1000) };
}

// Failover of orchestrators when the orchestrator account is full. Hysteresis: leave at 95 %
// (5 h) or 98 % (7 d), come back once the 5-hour window is under 80 % and the week under 95 %.
export const FAILOVER = { leave5h: 95, leave7d: 98, back5h: 80, back7d: 95 };

/**
 * Which account an orchestrator should run on now. Pure: `orchUsage` is the orchestrator
 * account's current usage (%), `current` the account it runs on, `fallback` the best worker.
 */
export function desiredAccount(
  orchId: string,
  current: string | undefined,
  orchUsage: { five: number; seven: number },
  fallback: string | undefined,
): string {
  const onOrch = !current || current === orchId;
  const full = orchUsage.five >= FAILOVER.leave5h || orchUsage.seven >= FAILOVER.leave7d;
  const recovered = orchUsage.five < FAILOVER.back5h && orchUsage.seven < FAILOVER.back7d;
  if (onOrch) return full && fallback ? fallback : orchId;
  return recovered || !fallback ? orchId : current;
}

/**
 * Model an agent moves to when its own model's usage limit is hit (the account is not full): Opus,
 * or Sonnet when Opus itself is the limited one. Same account, same session: only `/model` changes.
 */
export function fallbackModel(limited: string): "opus" | "sonnet" {
  return /opus/i.test(limited) ? "sonnet" : "opus";
}

const modelName = (m: string) => m.charAt(0).toUpperCase() + m.slice(1);

/** Typed into the agent right after `/model <to>`, so it carries on with its task. */
export function modelSwitchText(limited: string, to: string): string {
  return `Limite ${limited} atteinte : tu es passé en ${modelName(to)}, reprends où tu en étais.`;
}

/** Typed into the orchestrator's session when acr switched one of its agents to another model. */
export function modelSwitchNote(s: Session, limited: string, to: string): string {
  return (
    `[acr] L'agent « ${s.task} » (compte ${s.account}) a atteint sa limite ${limited} : ` +
    `acr l'a passé en ${modelName(to)} (même compte, même session) et il reprend son travail. Rien à faire.`
  );
}

/**
 * Does this Claude Code notification mean the agent waits for an answer (pure)? Not an idle reminder
 * or a login, nor the notice that a usage limit was reached or has reset: Claude Code resumes the task
 * by itself (2026-12-22 03:41, two orchestrator alerts for nothing). A permission prompt always
 * counts, whatever its text, and so does an unknown type: a missed question costs more.
 */
export function notificationWaits(type: string | undefined, message: string | undefined): boolean {
  if (type === "idle_prompt" || type === "auth_success") return false;
  if (type === "permission_prompt") return true;
  return !/\busage limit (has )?(reset|reached)\b|\busage is available again\b/i.test(message ?? "");
}

/** Several notifications for an idle orchestrator, typed as one message (one turn instead of several). */
export function groupedText(messages: string[]): string {
  if (messages.length === 1) return messages[0];
  const body = messages.map((m, i) => `(${i + 1}) ${m.replace(/^\[acr\]\s*/, "")}`).join(" ");
  return `[acr] ${messages.length} messages groupés (arrivés pendant que tu étais inactif) : ${body}`;
}

/** The last lines of an agent's report, on one line, at most `max` characters (the end is kept). */
export function reportTail(text: string | undefined, max = 1200): string {
  const lines = (text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-12);
  const joined = lines.join(" ⏎ ");
  return joined.length > max ? `…${joined.slice(joined.length - max + 1)}` : joined;
}

/**
 * Did an orchestrator end its turn on a question with no acr ask asked during that turn? Badis
 * would never be notified of it. `turnStart`: when the turn's user message came (epoch s).
 */
export function unaskedQuestion(
  lastReply: string | undefined,
  turnStart: number,
  asks: { id: string; at: number; pending: boolean; own: boolean }[],
): boolean {
  if (!endsOnQuestion(lastReply)) return false;
  const reply = lastReply ?? "";
  const covered = (a: (typeof asks)[number]) =>
    (a.own && a.at >= turnStart - 5) || // asked through acr during this turn (by it or its agents)
    (a.pending && reply.includes(a.id)) || // refers to a pending question (« q-… »), whoever asked it
    (a.own && a.pending && /\bLe Hub\b/i.test(reply)); // « ta réponse… dans Le Hub »: a pending question of its project
  return !asks.some(covered);
}

/** The line of a reply that asks: its last line with a « ? », else its last line. */
export function questionLine(reply: string | undefined): string {
  const lines = (reply ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.filter((l) => /\?/.test(l)).pop() ?? lines.at(-1) ?? "";
}

/** Typed into such an orchestrator: it asks again through acr, or ignores it when the question was not for Badis. */
export function askReminderText(lastReply: string | undefined): string {
  const q = questionLine(lastReply);
  const quoted = q.length > 200 ? `${q.slice(0, 199)}…` : q;
  return (
    `[acr] Ton tour se termine sur une question${quoted ? ` (« ${quoted} »)` : ""} sans acr ask : Badis ne sera pas notifié. ` +
    'Si elle attend sa décision ou sa réponse, pose-la avec acr ask --badis "…" ; sinon ignore ce message.'
  );
}

/**
 * Does the report end on a question to Badis (written in the terminal instead of acr ask)? One of
 * its last 4 lines has a sentence ending in « ? », or plainly asks for an answer (« Réponds oui… »,
 * « Si tu ne réponds pas, je pars sur le 1 », « Sans réponse, je la laisse à gauche », « tant que
 * tu ne me dis pas laquelle »: how the questions of the night of 2026-12-12 were written). Merely
 * naming an answer does not count (« Rien n'attend ta réponse »), nor quoted text or code.
 */
export function endsOnQuestion(text: string | undefined): boolean {
  const lines = (text ?? "")
    .split("\n")
    .map((l) => l.replace(/«[^»]*»|`[^`]*`|"[^"]*"/g, "").trim())
    .filter(Boolean)
    .slice(-4);
  return lines.some((l) => !NO_ANSWER_WANTED.test(l) && (ASKS.test(l) || ANSWER_WANTED.test(l)));
}
/**
 * The terminal to tell about an agent: its launching terminal while open, else the live orchestrator
 * of its project. An orchestrator restarted in the meantime (`restart --fresh`, failover, Orca
 * relaunch) runs in a new terminal, and its agents' ends of turn were lost (faire-connaissance,
 * 2026-12-16: two agents done, their orchestrator never told).
 */
export function notifyTarget(
  parent: string | undefined,
  project: string,
  live: Set<string>,
  orchestrators: { project: string; terminal?: string }[],
): string | undefined {
  if (parent && live.has(parent)) return parent;
  const strip = (p: string) => p.replace(/\/+$/, "");
  return orchestrators.find((o) => o.terminal && live.has(o.terminal) && strip(o.project) === strip(project))?.terminal;
}

/** A sentence ending in « ? » (end of line, or followed by the next sentence). */
const ASKS = /\?[*_)»"]*(\s*$|\s+[A-ZÀ-Ý«*])/;
const ANSWER_WANTED =
  /\b(réponds|si tu ne réponds pas|sans réponse,|sans réponse de ta part|dis-moi|tant que tu ne me dis pas|avant ta réponse|j'attends ta (réponse|décision|validation)|ton feu vert)/i;
/** « Rien n'attend ta réponse », « Aucune question n'attend ta décision », « pas de décision à prendre ». */
const NO_ANSWER_WANTED =
  /\b(rien|aucune?)\b[^.?]*\bn['’]attend|\bn['’]attend (rien|pas)|\bpas de (question|décision)|\brien à (décider|valider)/i;

/**
 * Message typed into the orchestrator's session when one of its agents changes state, with the
 * last lines of its report. A turn closed on background tasks is not « terminé »: the agent
 * resumes by itself when they answer.
 */
export function notificationText(s: Session, state: string, extra: { report?: string; background?: string[] } = {}): string {
  const bg = extra.background ?? [];
  const what =
    state !== "done"
      ? "attend une réponse"
      : bg.length
        ? `a fini son tour mais ${bg.length} tâche(s) de fond tournent encore (${bg.slice(0, 3).join(" ; ")}) : il reprendra seul quand elles répondront`
        : "a terminé son tour";
  const tail = reportTail(extra.report);
  const question = endsOnQuestion(extra.report)
    ? " Il pose une question dans son terminal (pas par acr ask) : réponds-lui ou relaie-la à Badis."
    : "";
  return (
    `[acr] L'agent « ${s.task} » (compte ${s.account}) ${what}.${tail ? ` Ses dernières lignes : « ${tail} ».` : ""}${question} ` +
    `Lis son écran : orca terminal read --terminal ${s.terminal} --screen --json | jq -r '.result.terminal.tail[]' ` +
    `(ou réponds-lui : orca terminal send --terminal ${s.terminal} --text "…" --enter). ` +
    "Vérifie le travail puis rends compte à Badis."
  );
}
