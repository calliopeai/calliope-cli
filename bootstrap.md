# bootstrap.md — Calliope CLI

> **The canonical conventions document for this codebase.** An agent given this
> file and a requirement should produce correct, idiomatic code without
> exploring first. When any other doc conflicts with this file, **this file
> wins**. Keep it updated as the codebase evolves.

`@calliopelabs/cli` (`calliope`) — a multi-model AI agent CLI. TypeScript +
React/Ink, ESM. Source version is recorded in `package.json`; published versions are recorded on npm and GitHub releases. Node ≥ 24.

---

## Stack

| Concern | Choice |
|---|---|
| Language | TypeScript, **ESM** (`"type": "module"`, `module: NodeNext`, `strict: true`) |
| UI | React 19 + Ink 7 (terminal UI) |
| Entry | `src/bin.ts` → `dist/bin.js` (the `calliope` bin) |
| Knowledge | Private versioned journal and lazy SQLite (`sql.js`) indexes |
| Config store | `conf` (schema-validated JSON under the OS config dir) |
| Providers | `@anthropic-ai/sdk`, `@google/genai`, `openai` (+ OpenAI-compatible endpoints) |
| Tests | Vitest — behavioral and transport tests under `tests/`; coverage floor 90% lines (enforced by `npm run test:coverage`) |
| Lint/format | Prettier + ESLint (community defaults; no custom bikeshedding) |

**Local commands**
- Type-check: `npx tsc --noEmit` — must be clean before any commit.
- Tests: `npx vitest run` (watch: `npx vitest --watch`). Must be green before any commit.
- Build: `npm run build` (`tsc && chmod +x dist/bin.js`).
- Run from source: `npm start` (after build) or `node dist/bin.js`.

---

## Hard rules

1. **ESM import paths use the `.js` extension** — even when importing a `.ts`
   file (`import { x } from './foo.js'`). TS resolves it; Node needs it at runtime.
2. **`npx tsc --noEmit` and `npx vitest run` must both pass** before a commit.
3. **No co-authorship / AI-attribution lines** in commits, PRs, or issues, ever.
4. **No hardcoded model lists.** Model IDs, context windows, max-output, and
   capabilities are pulled live from each provider's models API (see *Model
   discovery* below). The only permitted hardcoded model string is a clearly
   labelled emergency fallback.
5. **Surgical changes.** Touch only what the task needs. Don't refactor adjacent
   code, reformat, or add speculative abstractions. Match the surrounding style.

---

## Architecture

Modules live in subdirectories; import via each package's index.
`runtime.runTurn` owns model/tool execution for terminal, headless and ACP clients.
Its `assistant_message` journal events include `usageReported`: false means the provider omitted usage, even though the legacy numeric token counters remain zero. Consumers must distinguish missing usage from reported zero and preserve `costSource: subscription` separately from API dollar estimates. Older events lack the presence marker.
Headless callers can set `--reasoning-effort` or `CALLIOPE_REASONING_EFFORT`; the flag wins, invalid input exits 2, and the shared runtime enforces live or explicitly reviewed provider/model support through every request and continuation (see [reviewed metadata](docs/reviewed-provider-metadata.md)). Packaged Node and native smoke tests verify the SDK wire against a synthetic local transport.
OpenAI GPT generations 5 and newer use Responses for reasoning and function-tool turns. This protocol rule derives from the discovered model ID; it does not supply a model catalog or grant reasoning-effort support.
Clients adapt presentation and approval; new execution gates belong in the runtime.
OpenAI Responses tool batches are decoded after terminal status. Incomplete batches use bounded length continuation; headless malformed batches request correction under the same three-consecutive-continuation, iteration, cost and deadline limits, without executing arguments. Reported usage remains metered and missing usage stays unknown.
See [docs/runtime.md](docs/runtime.md) for cancellation, budgets and scope semantics,
and [docs/routing.md](docs/routing.md) for live metadata and routing decisions.
Provider/model controls and preference precedence are documented in
[docs/model-preferences.md](docs/model-preferences.md). Session switches do not
overwrite global defaults; project writes use the shared permission resolver.
[Session recovery](docs/session-recovery.md) pins each client to a unique session
and checkpoints the shared runtime at tool boundaries.
[Session history](docs/session-history.md) adds immutable event ancestry, safety
branches, recorded replay and private policy-checked transfers.
[Permission approvals](docs/permissions.md) bind reusable file approvals to exact
arguments, canonical project identity and current policy configuration; every
use still runs the shared gates. Terminal dialogs use a bounded FIFO queue.
[Streaming and tool output](docs/streaming.md) defines attempt replacement,
append-only client failures, parallel progress and bounded private inspection.
[Pinned migration inventory](docs/migration-inventory.md) captures committed source
and declared package dependencies without executing project code or granting work.
[Migration behavior verification](docs/migration-verification.md) compares pinned
JavaScript/TypeScript CLI fixtures through bounded native commands, with baseline
and known-regression gates before candidate execution. Its read-only evidence review
rechecks saved observations and exact plan bindings without granting execution.
Separate baseline plans establish original behavior and known-regression rejection
before a candidate exists; their reports and approvals cannot stand in for full
candidate verification.
[Generated source candidates](docs/source-candidates.md) stage exact native task
patches for independent verification through the existing durable Git writer.
They retain an explicitly unverified status and cannot replace verified
improvement proposals; interrupted publication recovers the original commit.
[Migration assessment](docs/migration-assessment.md) derives read-only feasibility,
rulebooks, declared work graphs and measured pilot ranges. Trusted host evidence
and coverage review is required for `go`; assessment never dispatches workers.
[Orchestration preparation](docs/orchestration.md) defines agent/task contracts,
validated dependency plans and an immutable local run journal.
[Coordinator execution](docs/coordinator-execution.md) runs reviewed graphs
with inherited authority, bounded scheduling, verified artifacts and explicit recovery.
Worker questions persist in the native execution journal; exact revision-bound
answers resume the same live task without refreshing its session, budget or clock.
Worker context binds an explicit versioned initial/retry phase to the current
task-start event and prior outcomes instead of asking models to infer attempt state.
[Native artifact hosts](docs/artifact-host.md) expose a bounded product draft tool
only with a reviewed tool grant and executor-owned task/attempt context.
Supervised worker feedback intersects controller evidence with those task-local
outcomes, preserving cross-task evidence in the journal without widening read scope.
[Child admission](docs/child-admission.md) adds hash-approved descendants to an active
graph without resetting its original scope, budget or clock. Reviewed external
allowances bind observed workspaces without adding locally scheduled tasks; the
external host retains execution and outcome ownership.
[Isolated workers](docs/isolated-workers.md) adds version 3 plans with retained Git
worktrees, reviewed Docker verification commands and immutable process/diff evidence.
Explicit `read-only-v1` isolated tasks return scoped structured reports without file
mutation or command execution; native checks and reviewed supervision still apply.
Uncertain cleanup gets one bounded exact-container absence check after confirmed
creation, with versioned diagnostics and unchanged failure/cancellation outcomes.
Supervision availability also reports retry capacity separately from child
admission capacity so reviewers can distinguish an existing-task retry from a new
agent or task.
Output cutoffs retain independently verified evidence; explicit legacy evidence
recovery reopens the original worktree without replenishing authority or budgets.
[Goal planning](docs/goal-planning.md) turns a goal into a read-only proposed graph,
then requires hash-bound human approval within one persistent allowance and clock.
Opt-in planning repair validates drafts before task outcomes and records bounded
corrections under the same allowance; legacy goal contracts keep their hashes.
[Mixed-model teams](docs/mixed-model-teams.md) bind independent planner/reviewer/worker
choices and bounded attempts, with a compact HUD driven by recorded execution state.
[Workflow accounting](docs/workflow-accounting.md) adds ledger-backed run and
subtree balances, reservation states and budget-only HUD refreshes.
[Request attribution](docs/request-attribution.md) binds provider charges to exact
attempts and reviews, preserving legacy journals and distinguishing missing costs.
[Goal accounting](docs/goal-accounting.md) combines planning and execution charges
and inspects final artifacts for cost-per-verified-task metrics without new authority.
[Smart routing](docs/smart-routing.md) is an opt-in goal mode with captured role
pools, verification-backed escalation and actual selections recorded before inference.
[Continuous supervision](docs/continuous-supervision.md) reviews isolated worker
evidence between batches and applies bounded retries, strategy changes and child
admissions under the original authority, with explicit interrupted-call recovery.
Each review is bound to a sanitized local provider-health snapshot so routing
failures can inform a hypothesis without expanding provider or execution authority.
`orchestrate --supervise` connects read-only goal planning to that isolated loop,
with captured controller/reviewer choices, local-image admission and exact-plan approval.
[Reviewer verdicts](docs/reviewer-verdicts.md) bind explicit approval, rejection
or revision to the current draft without changing execution authority or legacy decisions.
[Executor availability](docs/supervision-availability.md) gives both review roles
versioned state/deadline/capacity checks without granting execution authority.
[Draft effects](docs/supervision-draft-effects.md) bind descriptive retry/admission scope
to the exact reviewer draft, distinguishing future strategy prose from scheduled actions.
[Improvement cycles](docs/improvement-cycles.md) derives auditable nested experiments,
measured outcomes and persistent proposal approval/withdrawal controls from that history.
[Project brain and knowledge graph](docs/project-brain.md) adds private versioned knowledge,
portable SQLite indexes, provenance, human corrections, safe transfers and source-policy checks.
[Brain maintenance proposals](docs/brain-proposals.md) binds an adopted external Project
Brain's maintenance-report and maintained-summary primitives for independent review, with
identity only from explicit CLI arguments and no persist path.
[Agent knowledge retrieval](docs/agent-knowledge.md) adds opt-in read-only planner/worker
tools with inherited source scopes and recorded evidence.
[Agent runtime authority](docs/agent-runtime.md) supplies inherited file/tool
scopes, deadlines and persistent request reservations across agent ancestors
and the project. The coordinator supplies ownership and cancellation checks at admission.
[Delegation ledger](docs/delegation-ledger.md) carries that allowance into headless
and native ACP processes, preserving account restrictions and scoped project
context across session continuation.
[Counted admission](docs/counted-admission.md) describes opt-in native token counting,
expiring operator-reviewed billing evidence and auditable estimate headroom.
[Reviewed provider metadata](docs/reviewed-provider-metadata.md) supplies bounded
full-context admission when live discovery omits pricing, limits or capabilities.
[OpenRouter admission](docs/openrouter-admission.md) covers tier/cache estimates,
reservation-bound price filters, historical capture limits and upstream account checks.
[DeepSeek reasoning](docs/deepseek-reasoning.md) preserves bounded opaque thinking
state across tool turns, streaming, retries and private session recovery.

```
src/
├── bin.ts            # entry point
├── providers/        # 13 backends (anthropic, google, openai, bedrock, ollama, compat)
├── health/ / doctor.ts # local observations, quarantine and bounded provider diagnostics
├── hud/              # color api, 3 palettes, single skin
├── runtime/          # shared turn engine, permissions, repair and retry
├── approvals/        # local bounded grants, scope preview, queue and revocation CLI
├── ui/               # Ink components and terminal runtime adapter
├── tools.ts          # tool definitions, registry, execution (shell/file/web/etc.)
├── config.ts         # conf store, schema, pre-migration
├── types.ts          # core types, DEFAULT_MODELS, pricing
├── models/ / model-detection.ts / routing/ # live metadata + shared routing
├── sandbox.ts / sandbox-native.ts / risk.ts / trust.ts / scope.ts  # security boundary
├── storage.ts / sessions/ / memory.ts / checkpoint.ts    # persistence + session state
├── auto-compressor.ts / summarization.ts                    # context management
├── fleet.ts          # flag-gated IRC fleet bus (sole importer of scuttlebot/)
├── agents/           # dynamic/custom tool definitions
└── sandbox/          # docker + seatbelt backends behind one interface
```

**Adding to a module:** add the new code in the subdirectory and export it from that directory's index.

**Circular-dependency workarounds (keep these patterns):**
- `setStartLoop()` injection in `src/cli/commands.ts` breaks a cycle with the agent loop.
- `require()` (not `import`) is used for lazy loading in `styles.ts` and the
  `emoji()` helper in `styles.ts` to avoid import cycles.

---

## Model discovery (no hardcoded models)

The CLI is multi-provider (Anthropic / Google / OpenAI / OpenAI-compatible:
ollama, bedrock, mistral, openrouter, together, groq, …).

- **Discover, don't hardcode.** Pull the available models and their capabilities
  from each provider's models API at runtime — Anthropic `GET /v1/models`
  (`max_input_tokens`, `max_tokens`, capability tree), the OpenAI/OpenRouter/
  Together equivalents. `model-detection.ts` holds the live-fetch paths.
- **Capabilities drive limits.** Context window and max-output come from the
  models API per model — never a global constant. `calculateMaxTokens` and the
  summarization/compaction thresholds must read the discovered values.
- **Context pressure.** Large direct OpenAI text requests use a local
  o200k_base estimate with a framing allowance for compaction and output sizing.
  Quotes keep the conservative character estimate. Custom endpoints and image
  requests keep that estimate for context sizing too. Before summarizing a short
  history, try pruning earlier long tool results while retaining the latest
  assistant call and its results. Preserve a sole long user request across
  tool turns and roll progress forward as assistant context. If large reads
  still exceed 85% of the window, retain both ends and mark omissions.
- **Tier + pricing** (fast/balanced/smart, $/MTok) are not in the models API.
  Resolve them from capabilities + a small, documented fallback table; treat that
  table as the single place a stale value could live, and keep it minimal.
- **Route hosted OpenAI-compatible providers through the OpenAI-compatible
  client**, not the Ollama handler. Reserve the Ollama path for `ollama`.

---

## Security boundary

The CLI runs LLM-chosen shell commands and file ops, so the trust boundary is
load-bearing. The real containment is the **sandbox**, not string matching.

- **Sandbox first.** `sandbox.ts` (Docker: `--network none`, `--cap-drop ALL`,
  `no-new-privileges`, read-only mounts, argv via `execFileSync`) is the strong
  path. `sandbox-native.ts` (macOS Seatbelt) is a weaker mitigation — restrict
  reads to scope and disable network by default.
- **Blocklists are advisory, not a boundary.** `risk.ts` classification and the
  `tools.ts` command blocklist help the UX but cannot be relied on for safety
  (shell parsing is unwinnable). Default unknown/destructive commands to
  *requires confirmation*.
- **Validate at boundaries.** Resolve real paths (`fs.realpathSync`) before
  scope checks; reject `..`, validate names from remote sources (skills,
  plugins, MCP) against `..`/`/`. Never spawn or `import()` remote-sourced code
  without an explicit trust step.
- **Never log or echo secrets** (API keys, tokens) — including in error messages.

---

## Persistence

- **Atomic writes.** Write to `${file}.tmp` then `fs.renameSync` — a crash or a
  second concurrent CLI instance must never truncate `messages.json`,
  `config.json`, or branch/checkpoint state. Readers swallow parse errors and
  fall back to defaults, so a partial write silently destroys data.
- **Bound growth.** Append-only logs (`chat.log`) need rotation/retention.
- **Session dirs are named `{date}_{project}`**, not by session ID — resolve the
  directory via the id→dir lookup before any delete/read.

---

## Testing

- Vitest. Tests live in `tests/*.test.ts` (one area per file; mirror the source
  module name where practical).
- **Every fix gets a regression test; every feature gets a test** covering the
  happy path *and* the error/permission-denied path.
- Don't mock away the thing under test (e.g. the config store, the message
  validator). Assert on real returned/written state.
- Coverage does not decrease on a PR.

---

## Issue & PR workflow

- Plans live on **GitHub issues**, not local markdown. Comment a plan on the
  issue before writing code; reference the issue number in commits
  (`fix: dynamic model discovery #N`); close the loop with a summary.
- Branch per issue: `fix/N-short-desc` or `feat/N-short-desc` off `main`.
- One PR per issue. Green CI + review before merge. No rebases — new commits only.
