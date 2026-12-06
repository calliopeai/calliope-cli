# Features

The v3 feature set. This document follows the development branch; see the changelog for released versions.
If you are coming from v2, read
[Removed in v3](#removed-in-v3) for what changed.

## Agent loop with tools

Calliope runs a single agent loop: the model plans, calls tools, observes the
results, and repeats until the task is done. Built-in tools include `shell`,
file `read_file` / `write_file` / `edit_file`, `list_files`, `glob`, `grep`,
`git`, `web_search`, `execute_code` (sandboxed), `think`, `create_plan`, and
`ask_question`. Independent tool calls run in parallel.

Start a bounded autonomous run with `/loop`:

```
/loop "Fix all type errors in src/" --max-iterations 50
```

## Cancellation

In the terminal, `Ctrl+C` cancels the active turn; `/loop stop` also cancels
the active request in a loop. Direct-send interruption
cancels the previous turn and waits for its cleanup before starting another.
Provider requests, streaming, retry backoff, local-model repair, and compaction
receive the same cancellation signal. Late provider output cannot dispatch more
tools. An ACP `session/cancel` also interrupts a pending permission request.

Headless `SIGINT` or `SIGTERM` stops the run, including an unfinished stdin pipe.
JSON output ends with a `done` event whose `data.reason` is `cancelled`; the
process exits with code 130. Library callers can pass `signal` to
`runHeadless(options)`, `chat(..., options)`, and `executeTool(..., options)`.

Shell and code cancellation sends SIGTERM to the process group on POSIX, with
SIGKILL escalation after 250 ms. On Windows, cancellation escalates with
`taskkill /T /F` for process-tree teardown, and commands run under the native
Windows Job Object backend have kernel-enforced kill-on-close containment.
Docker execution names its container and waits for a bounded removal attempt
when cancelled or timed out. Stopping a container still requires a responsive
Docker daemon.

Cancellation does not roll back completed writes or commands. An already sent
remote tool, editor filesystem request, plugin operation, or lifecycle hook may
finish after cancellation; inspect its effects before retrying. These paths do
not yet all support transport cancellation. The agent will not deliberately
start a subsequent tool after observing cancellation.

## Model backends and live discovery

Thirteen provider backends are supported, plus a generic OpenAI-compatible
endpoint. Models are discovered live from each provider's API — there are no
hardcoded model lists, so new models appear as soon as the provider ships them.
Browse the current provider's models with `/model`. See [Providers](./providers.md).

## Modes: plan, hybrid, work, auto-safe, auto

Five operating modes control how much the agent does on its own:

- `plan` — inspect the project and propose a plan; read-only tools can run.
- `hybrid` — plan before complex work, then execute with confirmation prompts.
- `work` — execute directly and confirm high/critical-risk tools.
- `auto-safe` — execute directly without prompts for non-critical tools; prompt
  before critical-risk operations only.
- `auto` — execute directly without per-tool prompts (default).

Switch with `/mode <name>` or cycle modes with `Shift+Tab`. Pass `--auto-safe`
(`--confirm-critical`) to prompt only on critical-risk operations, or
`--confirm` / `--no-auto` at startup to require confirmation prompts. Auto and
auto-safe modes continue to enforce project policy, scope, sandbox and
orchestration authority.

## Sandboxing

Shell and code execution can run inside a sandbox. Set the mode with
`/config set sandboxMode <auto|native|docker|off>`:

- `auto` (default) — code execution prefers Docker, then the native OS sandbox
  (macOS Seatbelt or Windows Job Object containment). Shell execution uses the
  native OS sandbox when available. Each falls back to unsandboxed execution
  when its supported backends are unavailable.
- `native` — require the native OS sandbox (macOS Seatbelt or Windows Job
  Object process-tree containment with a sanitized environment); fail closed if
  unavailable. Use `docker` on Windows when full filesystem and network
  isolation is required.
- `docker` — require Docker for both shell and code execution; failure to start
  the sandbox never falls through to host execution. The project mount is read-only.
- `off` — no sandboxing.

## Circuit breakers

Opt-in guardrails for long or autonomous runs, off by default
(`circuitBreakersEnabled: false`). When enabled, the loop halts on repeated
consecutive failures, cost runaway (per-session and per-minute spend), infinite
or oscillating tool-call patterns, excessive token burn, stalls with no
progress, and per-iteration wall-clock limits. They make `maxIterations: 0`
(unlimited) safe to run.

## Project memory (CALLIOPE.md)

At startup Calliope loads trusted project context from `CALLIOPE.md` and merges
in your global preferences. Portable `AGENTS.md` files provide scoped repository
instructions; see [instruction loading and trust](./instructions.md). Create and edit it through
`/memory`:

```
/memory init
/memory add context "React 18 + TypeScript, ESM only"
/memory add preference "Use functional components"
```

## MCP servers

Connect [Model Context Protocol](https://modelcontextprotocol.io) servers to
extend the agent's toolset:

```
/mcp add https://mcp.example.com
/mcp tools
```

## Skills

Install agent skills from the registry, a GitHub URL, or a local path. Skills
are stored under `~/.calliope-cli/`.

```
/skills add git-workflow
/skills add https://github.com/org/skill
```

Installed skills and plugins are pinned by content hash and re-verified on every
load — a trust-on-first-use integrity gate that refuses to run an artifact whose
content changed since you accepted it. `/skills` shows each entry's fingerprint
or a `CHANGED` / `UNVERIFIED` marker. See [security](./security.md) for the trust
model and its limits.

## Hooks (file-driven)

Run shell commands on lifecycle events — `pre-tool` / `post-tool`,
`pre-shell` / `post-shell`, `pre-write` / `post-write`, `pre-read`,
`session-start` / `session-end`, `error`, and `message`. Hooks are configured by
editing `~/.calliope-cli/hooks/hooks.json`; there is no slash command for them in
v3. A `pre-*` hook can veto the operation it precedes. For safety the file is
refused if it is group- or world-writable (`chmod 600` it).

## Checkpoints and undo (git-based)

Inside a git repository, Calliope commits a checkpoint before a destructive tool
call and records a lightweight ref under `refs/calliope/checkpoints/`. List and
restore with `/restore` — history is never rewritten. Within a session, `/undo`
reverts the last conversational change (up to 10 steps).

```
/restore                 # list checkpoints
/restore src/app.ts 1    # restore a file from checkpoint index 1
```

## Context compaction

`/compact` compresses older messages into a summary to free context; compaction
also triggers automatically as the context approaches the model's limit.
`/compact status` previews what would be summarized without changing anything.

## Cost tracking

`/cost` reports spend per session and per provider. Totals persist in
`~/.calliope-cli/costs.json`; `/cost reset` clears them.

## Headless / CI mode

Run non-interactively with `--headless` (auto-detected when stdout is not a TTY).
`--json` emits a structured event stream and `--max-retries N` retries failed
tool calls. Provide the prompt as an argument or on stdin.

```
calliope --headless "fix the failing lint rule"
echo "summarize the recent changes" | calliope --headless --json
```

## Governance

For agent-in-CI and enterprise use: a tamper-evident **audit run log** (on by
default) at `~/.calliope-cli/runs/<sessionId>.jsonl`, a `calliope replay
<path|sessionId>` command to render and verify it, **budget caps**
(`budget.maxCostPerRun`, `budget.maxTokensPerRun`, `budget.maxCostPerProject`)
that halt a run cleanly before it overspends (headless exit code 3), and a
pre-tool **policy hook** (`policy.command`) for an external allow/deny engine.
See [Governance](./governance.md).

## Fleet mode

Optional agent-to-agent and operator-to-agent coordination over a shared IRC
channel, off by default. See [Fleet mode](./fleet.md).

## Themes

Three built-in themes: `dark` (default), `light`, and `no-color`. Switch with
`/config set theme <name>`; the choice persists in
`~/.calliope-cli/themes/current.txt`.

---

## Removed in v3

v3.0 removed a large amount of surface area to keep the tool small and
predictable. If you relied on any of the following in v2, here is what happened
and why:

- Personas and companions — removed; the assistant has one consistent voice.
- Theme packs, skins, and palettes — removed; three plain themes remain
  (`dark`, `light`, `no-color`), and the rest was cosmetic surface with a real
  maintenance cost.
- Multi-agent orchestration (`/agents`, `/swarm`, `/council`) — removed; one
  agent and one loop is easier to reason about. Use [fleet mode](./fleet.md) for
  agent-to-agent coordination.
- The API server and `--serve` — removed; Calliope is a CLI, not a daemon.
- Terminal recording — removed; it duplicated what terminal multiplexers and
  screen recorders already do.
- Conversation branching (`/branch`) and bookmarks (`/bookmark`) — removed; use
  `/export` and git checkpoints instead.
- Prompt templates (`/template`) and TODOs (`/todo`) — removed; keep task lists
  in your project files.
- Configuration profiles — removed; switch provider and model directly, or use
  environment variables.
- Background jobs (`/bg`) and tmux integration — removed; run separate shells.
- The legacy readline UI (`--legacy`) — removed; the Ink UI is the only front end.
- The `/scuttlebot` integration — renamed to [fleet mode](./fleet.md).

The slash-command surface dropped from 84 commands to 22, and configuration from
40 keys to 16. The guiding principle was simplicity: fewer moving parts, each one
documented and tested.
