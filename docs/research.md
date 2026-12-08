# Phase 1 — Research (2026-12-08)

Read-only research. Nothing installed or executed from third-party code.

## 1. How Claude Code and Orca handle multiple accounts
- **One account = one config folder** (`CLAUDE_CONFIG_DIR`). Claude Code stores each folder's OAuth credentials in its own macOS Keychain item:
  - default `~/.claude` → service `Claude Code-credentials`
  - any other folder → `Claude Code-credentials-<first 8 hex of sha256(path)>` (verified locally: `cb62861f` for the Orca profile)
  - Keychain account = `$USER` (a headless run without `USER` in its env reports "Not logged in": verified).
- Claude Code refreshes its own tokens: once a folder is logged in (subscription OAuth), no re-login is needed until the refresh token is revoked/expired.
- **Orca managed accounts** = one folder per account: `~/Library/Application Support/orca/claude-profiles/<id>/home` (+ `profile.json`, `settings-sync.json`). Orca never falls back to the default login for a managed folder. (`src/main/claude-accounts/runtime-auth/keychain.ts` in stablyai/orca)
- **What Orca shares between account folders**: symlinks every folder of `~/.claude` (plugins, skills, projects, todos, …) and `history.jsonl`; copies top-level files (`CLAUDE.md` becomes `@~/.claude/CLAUDE.md`); **merges** `settings.json` (keys changed in `~/.claude/settings.json` are applied, per-account keys like `/model` kept). Credentials, `sessions/`, caches stay private. Our `~/dotfiles/install.sh` additionally links CLAUDE.md, USER.md, hooks, statusline and skills into every profile.
- **Selection today is global**: `orca account select` writes the chosen path to `claude-profiles/selected-host`; every Orca terminal's `claude` shell function re-reads it at each launch. A terminal with its own explicit `CLAUDE_CONFIG_DIR` (other than Orca's injected one) wins.
- `orca agent launch` / `orca worktree create --agent` have **no `--account`/`--env` flag**. Workaround (from source, to test): `orca terminal create --worktree <sel> --command 'CLAUDE_CONFIG_DIR="<home>" claude …'`.
- ⚠️ **Orca itself polls `api.anthropic.com/api/oauth/usage` with the active account's token** (setting `claudeOAuthUsageEnabled`) to show usage. That's Orca's behaviour, not ours; it can be turned off if we want zero calls with our tokens.

## 2. Reading usage locally
- Claude Code passes `rate_limits` (5-hour and 7-day used %, reset times) to the **status line command** on every refresh. That's the only local, token-free source. Nothing else persists it on disk (searched `.claude.json`, caches, binaries).
- Limitation: a snapshot is only refreshed while an interactive session runs on that account; between sessions we extrapolate (after `resets_at`, the window is back to 0 %).

## 3. Orca plugin platform (if we add a thin plugin later)
- Manifest v2: `execution: "trusted-worker"`, `main`, `contributes.hooks: [{event: "agent.launch.before", onError: "pass"|"deny"}]`, optional `contributes.statusBarItems`.
- Hook payload `{agent, workspaceId, workspaceKind, terminalId?, command, env}`; return `next({...event, command, env})`, `{deny: reason}` or nothing. Awaited, **2 s deadline**; not fired for resumes.
- ⚠️ Orca applies its own account env **after** the hook (`spawn-preflight.ts:121`), so setting `CLAUDE_CONFIG_DIR` via `env` is overwritten when a managed account is selected → the hook must **prefix the command** (`CLAUDE_CONFIG_DIR='<home>' claude …`), as Agent Accounts does.
- Workers are **not sandboxed** (full fs, child_process, network, run as the user). Approval is by content fingerprint (`orca plugin inspect`, `--approve`); `orca plugin dev load` for a local folder.

## 4. Audit of community plugins (code read, not run)
**Agent Accounts 0.2.1** (anhvangiang) — small, readable, no dependencies, no network.
- Picks the account per workspace/repo at `agent.launch.before` by prefixing `CLAUDE_CONFIG_DIR='<orca profile home>'` to the command; **denies** the launch if the account is missing/signed out instead of silently falling back. Never touches credentials.
- Risks: polls `ps -E` every 20 s (dumps env of claude processes, which may contain tokens; nothing logged); writes `hasTrustDialogAccepted` into account `.claude.json`; can SIGTERM a Claude process to "move" a tab.
- Reuse: command prefix, deny-on-missing, in-memory caches for the 2 s hook deadline, whitelist account ids before using them as paths. Avoid: `ps -E` scraping.

**Grazr 0.11.6** (senadaruc) — large (~6k lines + vendored Python engine), invasive.
- Rotates by **swapping the credentials in place** in the default Keychain item and rewriting `~/.claude.json`; installs its own statusLine/hooks into global settings.
- Reads usage from status line `rate_limits` (good) but also calls **undocumented Anthropic endpoints with the user's tokens** (`/api/oauth/usage`, `/api/oauth/profile`), refreshes parked tokens with Claude Code's OAuth client id, scrapes claude.ai usage with session cookies through Orca's browser, auto-clicks OAuth consent and "Reset for free" buttons, exports credential blobs across SSH hosts.
- Reuse: status line `rate_limits` parsing; Keychain writes over stdin. Avoid: everything that touches tokens, undocumented endpoints, consent automation, global settings edits.

## 5. Browser for agents
- Claude in Chrome connects to whichever Chrome profile's native host answers first; no way to target a profile ([anthropics/claude-code#15125](https://github.com/anthropics/claude-code/issues/15125)). → One extension, one Chrome profile: reserve it for the orchestrator account.
- `playwright-cli` is independent of the Claude account: named sessions (`-s=<name>`) for parallel agents, `--persistent --profile <dir>`, `state-save` / `state-load` to hand site logins to each agent. Already installed and tested.
- Automating chatgpt.com is against OpenAI's terms → use Codex CLI (ChatGPT subscription) or the OpenAI API instead.
