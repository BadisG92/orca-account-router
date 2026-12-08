# Architecture — validated 2026-12-08, built

## Goal
The orchestrator (Jarvis, on Badis's personal account) delegates tasks to agents running on the most suitable Claude subscription account — fixed per project/mission, or chosen by remaining quota, model needed and task size — fully autonomously, without re-logins, without touching credentials.

## Principles
1. **Never touch credentials.** Each account is a config folder logged in once by Badis; Claude Code keeps its own tokens in the Keychain and refreshes them. Our code never reads, copies or logs a token. "Is this account logged in?" = the Keychain item *exists* (`security find-generic-password -s <service>` without `-w`: attributes only).
2. **Official Claude Code only**; the account is chosen by setting `CLAUDE_CONFIG_DIR` on the command line *before* launch. Sticky: a running session never changes account.
3. **Local data only.** Usage comes from status line snapshots written on this Mac. No network calls at all in our code.
4. **Explicit eligibility.** Config says which accounts may serve which projects. No silent fallback: if no eligible account is usable, the launch is refused with the reason.
5. **Zero dependencies, readable.** TypeScript run directly by Node 26 (native type stripping, no build), Node built-ins only, commented.

## Components
```
~/.config/acr/accounts.json   accounts + rules (no secrets)           ← edited by Badis or Jarvis
<profile>/.acr-usage.json     5h/7d usage snapshot per account          ← written by our status line
~/.config/acr/sessions.jsonl  which agent runs on which account, why    ← written by acr launch
```
1. **Accounts registry** (`accounts.json`): `id`, `label`, `email`, `configDir` (Orca managed profile folders, so Orca keeps sharing settings/skills/CLAUDE.md), `role` (`orchestrator` | `worker`), `models` allowed, `projects` it may serve (globs, or `*`), `pinned` repos, thresholds.
2. **Usage snapshots**: our existing `statusline.sh` (shared by all profiles) also writes `{five_hour:{used_pct,resets_at}, seven_day:{…}, ts}` into `$CLAUDE_CONFIG_DIR/.acr-usage.json`. Stale snapshot: after `resets_at` the window counts as 0 %.
3. **`acr` CLI**:
   - `acr status` — table of accounts: logged in?, 5h %, 7d %, resets, sessions running.
   - `acr pick --project <path> [--model opus|sonnet|haiku] [--effort low|medium|high|xhigh|max] [--size s|m|l]` — returns the account + a one-line explanation. Rules, in order: pinned account for the repo → eligible accounts for the project → model allowed → enough headroom (5h and 7d, weighted by task size and time to reset) → keep the orchestrator account for orchestration unless nothing else is free.
   - `acr launch --project <path> --prompt <text> [--model …] [--effort …] [--size …] [--account <id>] [--worktree <name>]` — runs `pick` (or honours `--account`), then starts the agent **visible in Orca**: `orca terminal create --worktree … --command 'CLAUDE_CONFIG_DIR="<dir>" claude --model … "<prompt>"'`; records the session. Interactive mode so the status line keeps usage fresh.
   - `acr run …` — same choice, headless `claude -p` for short subtasks; returns the result.
   - Follow-up: `orca terminal read/wait/send` (wrapped as `acr read|wait|send <session>`).
4. **Orchestrator skill `delegate`**: when to delegate (parallelisable, long, or quota-heavy work), how to size the task, how to brief the agent (project brain note, acceptance criteria), how to collect and verify results.
5. **Browser layer (all agents)**: `playwright-cli -s=<agent-session>` with `state-load` from a master "jarvis" browser profile where site logins live. Claude in Chrome stays on the orchestrator account only.
6. **Optional, phase 3 — thin Orca plugin** (our own code): at `agent.launch.before` it calls `acr pick` and prefixes the command (agents launched from Orca's UI get the right account too), plus a status bar item with each account's usage. ~100 lines; all logic stays in `acr`.

## Security
- No token ever read, stored, logged or sent by our code; no network calls; no `ps -E` scraping; no edits to global Claude settings beyond the status line we already own.
- Account folders are Orca's; credentials stay where Claude Code puts them (Keychain). Badis keeps full control: revoke a session from claude.ai or remove the account in Orca.
- `accounts.json` validated (ids whitelisted before being used in paths); every launch logged with its reason.
- Optional: turn off Orca's own usage polling (`claudeOAuthUsageEnabled`), which calls Anthropic with the active token.

## Compliance note
Assigning accounts per project/mission is the clean, explainable default. Balancing several personal seats purely to stretch usage limits may conflict with Anthropic's plan terms (Team seats are meant per person): worth checking on your side. The tool doesn't hide anything: one account per session, official client, no pooling.

## Phases
- **2a** — registry + snapshots + `acr status` (read-only).
- **2b** — `acr pick` with tests (fixtures for every rule).
- **2c** — `acr launch/run/read/wait/send`, `delegate` skill, browser sessions; end-to-end test on a sample project.
- **3** — optional Orca plugin.

## Badis's one-time actions
- Add the 3 company accounts in Orca (`orca account add`, I start it; you complete each sign-in in the browser).
- Answer the open questions below.

## Decisions (Badis, 2026-12-08)
1. Zero-dependency TypeScript on Node: yes.
2. Orca's managed account folders: yes.
3. Personal account reserved for orchestration; backup only when every worker is full.
4. Orca's usage polling off, since local status line data is enough (needs a click in Orca Settings → Accounts → Claude).
5. Orca plugin: yes, plus a phone view (Orca mobile: DASHBOARD.md in the `.acr` folder workspace, terminal titles `[account] task`).

## As built (differences from the proposal)
- Folder-trust question answered by acr through the terminal for `trustedRoots` (default `~/Projects`, `~/dotfiles`, `~/Brain`); elsewhere the launch waits for Badis.
- `acr route` for the plugin; launches from Orca's UI are logged with mode `orca`.
- Delegated agents run with `JARVIS_CHILD=1` (no prediction/journal hooks).
