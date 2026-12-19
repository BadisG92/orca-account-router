# orca-account-router (`acr`)

A local CLI that decides **which Claude Code subscription account a new coding agent runs on**, then starts it — so one person can run many agents in parallel across several accounts without re-logging in, juggling quotas by hand, or touching credentials.

It sits on top of Orca terminals and the official, unmodified `claude` CLI. An orchestrator agent delegates work with `acr launch`; `acr` picks the account, launches the agent in a visible terminal, follows it, and relays questions and results back.

## What it does
- **Account routing** — `acr pick` chooses an account per task: a pinned account for a given repo, otherwise the eligible worker account with the most headroom (5-hour and weekly windows, model, task size, time to reset). It prefers the account whose weekly quota resets soonest, so quota is not wasted. The orchestrator's own account is only a last-resort backup.
- **Launching agents** — `acr launch` starts an interactive agent in an Orca terminal (`CLAUDE_CONFIG_DIR=<profile> claude …`); `acr run` runs a short headless task and prints the result.
- **Admission control** — launches wait in a FIFO queue when the machine is saturated (CPU, memory) instead of overloading it.
- **Project orchestrators** — `acr orchestrator start|stop|restart` keeps one long-lived orchestrator session per project, restarted after reboot and moved to another account when its own is full.
- **Questions to the human** — agents ask with `acr ask`; answers come back to the asking session (`acr answer`, `acr withdraw`).
- **Status** — `acr status` prints accounts (Claude and Antigravity/Gemini), usage, resets and running/recent tasks; `acr hub` serves a small read-only dashboard for a phone over Tailscale.
- **Gemini workers (`--provider gemini`)** — launches Antigravity CLI (`agy`) workers on Orca-managed Antigravity accounts, allowing only `gemini-4-neon-high` (default), `gemini-4-neon-xhigh`, or `gemini-4-carbon-high` (never lower). Accounts are discovered from Orca (no credential reads), load is spread across accounts without ever switching under a running session, and no fake remaining quota is shown: local daily token usage is tallied from each worker's local `agy` transcripts/JSON (`utilisé aujourd'hui : N tokens`), and any quota/rate-limit error in a worker's terminal or logs marks that account full until the next local midnight. Note: Claude Code's `PreToolUse` / `Stop` / `Notification` hooks do not run in `agy`; worker rules (`AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.claude/USER.md`, `acr ask` rule) are injected via Antigravity's workspace rules and the worker prompt (closest hook equivalent: `~/.gemini/config/hooks.json`).

## Principles
- **Never touches credentials.** Each account is a Claude Code config folder logged in once by its owner; tokens stay in the macOS Keychain. `acr` only checks that a Keychain item exists.
- **Official Claude Code only**, unmodified. The account is chosen before launch; a running session never switches account.
- **Local data only.** Usage comes from Claude Code's own status line snapshots on disk. No telemetry, no proxy, no token pooling.
- **Zero runtime dependencies.** TypeScript run directly by Node (type stripping, no build step).

See [docs/architecture.md](docs/architecture.md) for the design.

## Requirements
- macOS, Node.js 26+, Orca, the `claude` CLI, `pnpm` and `just` for development.
- One Claude Code config folder per subscription account, each logged in once.

## Install
```bash
git clone https://github.com/BadisG92/orca-account-router.git
cd orca-account-router
just setup          # dev tooling + links bin/acr into ~/.local/bin
acr init            # discovers your logged-in account profiles, writes ~/.acr/accounts.json
just plugin-install # optional: Orca plugin (status bar + launch hook)
```

Edit `~/.acr/accounts.json` to set each account's `role` (`orchestrator` or `worker`), allowed `models` and `projects` (globs), and optional `pins` (repo → account).

## Usage
```bash
acr status                                            # accounts, usage, running agents
acr pick --project ~/code/app --model opus --size m   # dry run: which account and why
acr launch --project ~/code/app --task "Add login" --size m --model opus --prompt-file brief.md
acr launch --provider gemini --project ~/code/app --task "Add tests" --size m --prompt-file brief.md
acr run --project ~/code/app --task "Summarize logs" --size s --model haiku --prompt "…"
acr run --provider gemini --project ~/code/app --task "Audit" --size s --prompt "…"
acr orchestrator start ~/code/app                     # long-lived orchestrator for a project
acr ask --badis "Ship it?" --options "yes|no"         # ask the human; the answer comes back to the session
```
The full command list is at the top of `src/cli.ts`.

## Development
```bash
just check   # lint (biome), typecheck, tests, plugin validation
just test    # node --test test/
```

## Status
Built for one person's setup and used daily; expect rough edges (macOS only, Orca required, some UI text in French). Issues and PRs welcome.

## License
[MIT](LICENSE)
