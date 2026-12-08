# orca-account-router

Private Orca plugin (macOS, personal use) that picks which managed Claude Code account a new agent launch uses: a fixed account per repo/mission, or by remaining quota among the accounts allowed for that work.

Second brain: `~/Brain/Projects/orca-account-router/` (read `orca-account-router.md` first; record decisions in `Decisions.md`).

## Status
Phase 1 — research only. No plugin code until the owner validates the architecture in `docs/architecture.md`.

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
To be defined in phase 2 (`just setup`, `just test`, `just check`, `orca plugin check`).

## Layout
- `docs/research.md` — phase 1 findings (Orca plugin API, audit of Agent Accounts and Grazr).
- `docs/architecture.md` — proposed design, awaiting validation.
