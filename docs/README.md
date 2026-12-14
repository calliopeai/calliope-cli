# Calliope CLI documentation

Calliope is a multi-model AI agent for the terminal: 13
provider backends, and a small, tested command surface.

## Contents

- [Getting started](./getting-started.md) — install, setup, first session
- [Commands](./commands.md) — slash commands and their subcommands
- [Configuration](./configuration.md) — config keys, defaults, environment variables
- [Provider conformance](./provider-conformance.md) — behavioral matrix, captures and release gate
- [Provider health](./provider-health.md) — doctor diagnostics, event schema, quarantine and recovery
- [Providers](./providers.md) — supported backends and how credentials resolve
- [Local models](./local-models.md) — how the harness adapts to self-hosted 7-70B models
- [Repository instructions](./instructions.md) — scoped AGENTS.md, trust, provenance and reload
- [Next-version roadmap](https://github.com/calliopeai/calliope-cli/issues/254) — priorities, milestones and release gates
- [Harness & benchmark roadmap](./harness-benchmark-roadmap.md) — Terminal-Bench / Harness-Bench baselines and Phase 1-3 plan
- [Features](./features.md) — the full v3 feature set (and what was removed)
- [Shared runtime](./runtime.md) — client adapters, cancellation, budgets and exit semantics
- [Goal planning](./goal-planning.md) — proposed graphs, human approval, shared limits and recovery
- [Permissions](./permissions.md) — one resolver, explicit client defaults and audited reasons
- [Governance](./governance.md) — audit run logs, replay, budget caps, policy hook
- [Typed judgments](./judgments.md) — noul/choice/score primitives over any backend or the native TypeSafe engine
- [Security](./security.md) — skill & plugin trust (trust-on-first-use integrity gate)
- [Agent Host Protocol](./agent-host.md) — attach, pending approvals, compatibility and bounded setup
- [Editors (ACP)](./acp.md) — run Calliope as an Agent Client Protocol agent in Zed, JetBrains, and more
- [Fleet mode](./fleet.md) — optional multi-agent coordination over IRC

## Quick reference

### Common commands

| Command | Description |
|---------|-------------|
| `/help` | List all commands |
| `/status` | Provider, model, token usage |
| `/doctor` | Local provider health; `--probe` checks live discovery |
| `/model [name]` | Browse or switch models |
| `/provider [name]` | Switch provider |
| `/mode [plan\|hybrid\|work\|auto-safe\|auto]` | Switch operating mode |
| `/loop "<prompt>"` | Run an autonomous agent loop |
| `/compact` | Compress conversation context |
| `/undo` | Revert the last change |
| `/cost` | Show spend this session |
| `/clear` | Clear the conversation |
| `/exit` | Quit (alias `/quit`) |
| `calliope replay <path\|id>` | Render an audit run-log trace (see [governance](./governance.md)) |
| `calliope judge --request <file>` | Typed judgments from a state and questions (see [judgments](./judgments.md)) |
| `calliope judge --policy <rules>` | Judgment-backed pre-tool policy engine (see [judgments](./judgments.md#policy-engine)) |

### Keyboard shortcuts

| Key | Action |
|-----|--------|
| `Tab` | Complete commands and paths |
| `Shift+Tab` | Cycle mode (plan -> hybrid -> work -> auto-safe -> auto) |
| `Up` / `Down` | Navigate input history |
| `Ctrl+C` | Cancel the current operation |
| `Esc` | Dismiss a picker or modal |

## Getting help

- Issues: https://github.com/calliopeai/calliope-cli/issues
- Discussions: https://github.com/calliopeai/calliope-cli/discussions

- [Mixed-model teams and workflow HUD](mixed-model-teams.md) — independent planner, reviewer and worker choices with bounded task attempts.
- [Isolated workers](isolated-workers.md) — retained worktrees, reviewed container checks and actual process/diff evidence.
