# orca-account-router

`acr`, a local CLI (plus a thin Orca plugin) that picks which Claude Code subscription account a new agent runs on: a fixed account per repo/mission, or the worker account with the most remaining quota among those allowed; the personal (orchestrator) account is only a backup when every worker is full.

Second brain: `~/Brain/Projects/orca-account-router/` (read `orca-account-router.md` first; record decisions in `Decisions.md`).

## Status
Phase 2 + 3 built and verified (2026-12-08): CLI, launch via Orca terminals, headless runs, dashboard, Orca plugin (launch hook + status bar), `delegate` skill in ~/dotfiles. Waiting for the 3 company accounts to be added in Orca.

## Non-negotiable constraints
- Official Claude Code, unmodified. The plugin only chooses the account (CLAUDE_CONFIG_DIR / Orca managed account) **before** launch.
- Never switch accounts in an active session; only at agent launch or on an idle session.
- No proxy, no relay, no token pooling behind one endpoint.
- Usage read from local files only (Claude Code status line `rate_limits` snapshots). Never call Anthropic servers with the user's tokens.
- Credentials only in the macOS Keychain; never in clear text in a file, log or message.
- No third-party network calls, no telemetry, minimal dependencies.
- Readable, commented code: the owner reviews everything.
- Shared across account profiles via symlinks: settings.json, global CLAUDE.md, skills, commands, MCP config. Never credentials.
- Account eligibility per repo/mission is explicit config: an account may only serve the work it is allowed to (e.g. a client's account for that client's missions).

## Commands
- `just setup` (dev tooling + link `acr`), `just test`, `just typecheck`, `just lint`, `just check` (all + `orca plugin validate`).
- After editing `plugin/`: `just plugin-install` and re-run the printed `--approve` command (the installed copy is pinned to its content hash).
- Runtime: `acr init|status|pick|launch|run|route|dashboard|orchestrator|notify|tick` (usage at the top of `src/cli.ts`).

## Layout
- `src/` — CLI, Node 26 running TypeScript directly (type stripping, no build, erasable syntax only, no runtime dependencies). `pick.ts` is pure (all rules, tested in `test/pick.test.ts`); `store.ts` local state; `launch.ts` Orca/claude processes; `dashboard.ts`.
- `src/roles.ts` — who may launch (`ACR_ROLE`/`ACR_SCOPE`); `src/orchestrator.ts` — project orchestrators (Remote Control, fixed session id, failover rule `desiredAccount`).
- `src/snapshot.ts` + `src/publish.ts` — phone dashboard: snapshot (no credentials) pushed into the database of the Claude artifact "Comptes Claude" (orchestrator account, slug in `~/.acr/publisher.json`) plus Mac health from `src/system.ts` (memory per app via `top` footprint, CPU, disk; app names only, never command lines), by a small interactive Haiku session ("publisher"), when it changed (≥10 min apart) or hourly. Page source: `dashboard/index.html` (republish with the artifacts tools).
- `plugin/` — Orca plugin `local.acr-router`: launch hook → `acr route`, `agent.status.changed` → `acr notify`, status bar; never put logic there.
- `bin/acr` — wrapper linked into `~/.local/bin`.
- Runtime data: `~/.acr/` (accounts.json, sessions.jsonl, prompts/, DASHBOARD.md, dashboard.json). Usage snapshots: `<account configDir>/.acr-usage.json`, written by `~/dotfiles/claude/statusline.sh`. launchd `com.user.acr-dashboard` refreshes the dashboard every 5 min.
- `docs/research.md` (phase 1 findings), `docs/architecture.md` (design).

## Gotchas
- An explicit `CLAUDE_CONFIG_DIR=` prefix on the command beats Orca's selected account; Orca's `env` from hooks does not (applied before Orca's own).
- `orca terminal read` without `--screen` can miss the last menu lines (trust dialog).
- Git worktrees inherit Claude Code's folder trust from their main repo.
- Session history (`projects/`) is shared between account folders (Orca symlinks it), so `claude --resume <id>` works from any account: this is what makes orchestrator failover possible.
- An `acr notify` message lands in the orchestrator's input; Claude Code queues it if a turn is running.
- The Artifacts tools load only in interactive sessions (not `claude -p`) and disappear with `--tools`; the publisher denies risky tools with `--disallowedTools` instead.
- Keychain service per account: `Claude Code-credentials-<sha256(configDir)[0:8]>`; only check existence, never `-w`.
