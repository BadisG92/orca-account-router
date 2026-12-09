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
- No third-party network calls, no telemetry, minimal dependencies. Two exceptions, both requested by the owner: Tailscale (Le Hub's link to the iPhone; the server binds only the Mac's Tailscale IPv4), and outbound HTTPS/2 to Apple Push Notification service (`api.push.apple.com` / `api.sandbox.push.apple.com`) from `acr hub serve`, to notify the iPhone of critical approvals. Nothing else leaves the Mac.
- Readable, commented code: the owner reviews everything.
- Shared across account profiles via symlinks: settings.json, global CLAUDE.md, skills, commands, MCP config. Never credentials.
- Account eligibility per repo/mission is explicit config: an account may only serve the work it is allowed to (e.g. a client's account for that client's missions).

## Commands
- `just setup` (dev tooling + link `acr`), `just test`, `just typecheck`, `just lint`, `just check` (all + `orca plugin validate`).
- After editing `plugin/`: `just plugin-install` and re-run the printed `--approve` command (the installed copy is pinned to its content hash).
- Runtime: `acr init|status|pick|launch|run|route|dashboard|orchestrator|notify|tick|ask|answer|approvals|roles|apply-inbox|publish|hub` (usage at the top of `src/cli.ts`; `acr hub …` at the top of `src/hub-cli.ts`).

## Layout
- `src/` — CLI, Node 26 running TypeScript directly (type stripping, no build, erasable syntax only, no runtime dependencies). `pick.ts` is pure (all rules, tested in `test/pick.test.ts`); `store.ts` local state; `launch.ts` Orca/claude processes; `dashboard.ts`.
- `src/roles.ts` — who may launch (`ACR_ROLE`/`ACR_SCOPE`); `src/orchestrator.ts` — project orchestrators (Remote Control, fixed session id, failover rule `desiredAccount`).
- `src/snapshot.ts` + `src/publish.ts` — phone dashboard: snapshot (no credentials) pushed into the database of the Claude artifact "Comptes Claude" (orchestrator account, slug in `~/.acr/publisher.json`) plus Mac health from `src/system.ts` (`quickStats`, ~15 ms: memory, disk, CPU as busy time since the previous reading in `~/.acr/cpu.json`; `readAppMemory`, ~0.5 s: memory per app via `top` footprint; app names only, never command lines), by a small interactive Haiku session ("publisher"), when it changed (≥10 min apart) or hourly. Page source: `dashboard/index.html` (republish with the artifacts tools).
- `src/facts.ts` — the two slow readings behind a snapshot (live Orca terminals, memory per app) kept in `~/.acr/facts.json`: used as is under 3 s, used and reread by a detached `acr refresh-facts` under 60 s, reread first when older. `currentSnapshot()` (snapshot.ts) builds on it: `acr snapshot` and Le Hub answer in well under 200 ms while snapshots keep being asked for. `acr tick`/`publish` still read everything fresh.
- `src/approvals.ts` — approvals queue (`acr ask|answer|approvals|roles`, interface in `~/Brain/Jarvis/Ecosysteme.md`): `~/.acr/approvals.json` (file lock), `~/.acr/roles.json` `{jarvis, friday}`. Normal questions are typed into Jarvis's terminal, critical ones into Friday's; Jarvis may never answer a critical one (`--by badis` required). A question whose role terminal is down stays pending with `delivered: false` and `acr tick` retries. Answers are typed into the asker's terminal as `[acr] Réponse à <id> : …`.
- `src/hud.ts` — HUD write path. The page writes `inbox/<id>` docs (answer or mission) to its artifact db. On each push the publisher session also lists `inbox/*`, writes them with the Write tool to a new `~/.acr/hud-inbox/<push ts>.json`, then deletes those docs; acr waits for the file (≤150 s), validates every item and applies it (answer → same rules as `acr answer --by badis`; mission → `[HUD] Mission de Badis : …` typed into that orchestrator's terminal, or Jarvis's). Results go to `~/.acr/hud-log.jsonl` (dedupe + shown on the page).
- Publisher permissions: `--permission-mode default` + a PermissionRequest hook in its `--settings` (`bin/acr publisher-permission`, rule `publisherDecision` in publish.ts): allows only the three Artifacts db tools and Write of `<digits>.json` directly in `~/.acr/hud-inbox`; refuses everything else; Bash/Edit/Read/web/Agent also denied by `--disallowedTools`. No shell in that session, so page text can never become a command. `PUBLISHER_VERSION` or a different checkout path → the running publisher is replaced when idle.
- Effort: `acr launch|run|pick --effort low|medium|high|xhigh|max` is passed to `claude --effort` (omitted = nothing passed; `route` has none, Orca builds that command line). `acr orchestrator start --effort E` stores `effort` in orchestrators.json, reused at every restart; starting again with another value changes it (`--effort ""` clears it; on a running orchestrator it applies at its next restart). Rules in `launch.ts` (`parseEffort`, `effortFlag`, `headlessArgs`).
- Orchestrators accept `--extra-args "…"` (stored as `extraArgs`, split shell-like without expansion, each word quoted) so `acr tick` restarts them the same way (Friday: `--channels=plugin:telegram@claude-plugins-official`). `--env NAME=VALUE` (repeatable, stored as `env`) adds environment before `claude`; a value `keychain:<service>` becomes a `security find-generic-password` lookup at each start, so secrets are never stored by acr nor typed into Orca. A restart repoints `~/.acr/roles.json` entries that named the old terminal.
- Pushes: as before (change ≥10 min apart, hourly heartbeat), plus at once for a new pending question and every tick (5 min) while questions are pending, and one follow-up push after HUD actions were applied.
- Le Hub server (`acr hub serve`, contract `~/Projects/le-hub/docs/api.md`): `src/hub.ts` pure rules (bind, auth, pairing, validation, idle guard, push payload; tested in `test/hub*.test.ts`), `src/hub-server.ts` node:http routes over injected effects, `src/hub-cli.ts` real effects + `acr hub serve|pair|status|install|uninstall|apns install|push-test`, `src/transcript.ts` read-only transcript text (never tool payloads), `src/apns.ts` ES256 JWT + HTTP/2, `src/keychain.ts` (`acr-hub-token`, `acr-hub-apns-key`; written through `security -i` on stdin so secrets never appear in argv), `src/actions.ts` typing/answers/missions shared with the CLI. Binds only the Tailscale IPv4 on 8787 (retries while Tailscale is down); `--host 127.0.0.1 [--port N]` is the only override, and only there `ACR_HUB_TEST_TOKEN` / `ACR_HUB_TEST_PEER` replace the keychain token and `tailscale whois`. State: `~/.acr/hub.json` (pairing, APNs key id/team, pushed ids), `hub-devices.json`, log `hub.log`. LaunchAgent `com.user.acr-hub` (`acr hub install`). Hub "stop" sets `paused` on the orchestrator: `acr tick` leaves it stopped until a restart/start.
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
- `--permission-mode dontAsk` + `--allowedTools mcp__claude-artifacts__db_write` still refuses db_write (that tool always asks); only bypass mode or a PermissionRequest hook answers it. `--permission-mode` on the command line beats the owner's `defaultMode: bypassPermissions`.
- Allow rules for the Write tool are spelled `Edit(//abs/path/**)`, not `Write(...)`.
- Node's `parseArgs` rejects `--extra-args --channels …` (value starting with a dash): cli.ts rewrites it as `--extra-args=…`.
- Claude Code's `--channels` is variadic: written `--channels plugin:x` it swallows the first-start prompt that follows. Use `--channels=plugin:x`.
- Jarvis's home terminal is registered as orchestrator "jarvis" (project = home folder): `projectOf` picks the deepest orchestrator folder so it does not swallow every project.
- An acr agent's Claude session id is unknown (only orchestrators have a fixed one): Le Hub finds its transcript as the `.jsonl` created within 10 min of the launch whose first user message starts with the saved prompt (`~/.acr/prompts/<id>.md`).
- `acr hub serve` builds snapshots in its own process (`currentSnapshot`, ~50 ms); only the first one after more than 60 s without any waits (~0.8 s, not blocking) for `acr refresh-facts`.
- Only `top` (setuid root) can read every process's memory footprint; `proc_pid_rusage` is refused for other users' processes, so per-app memory cannot be made instant, only cached.
- Orca's `tui-idle` wait only succeeds on a Claude Code TUI: any other program in a terminal (e.g. `cat`) always counts as busy.
- Keychain service per account: `Claude Code-credentials-<sha256(configDir)[0:8]>`; only check existence, never `-w`.
