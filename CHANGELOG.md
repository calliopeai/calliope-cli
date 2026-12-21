# Changelog

## Unreleased

- Retain consumed turn and completion allowances in session checkpoints. Headless hosts can opt into versioned progress receipts that require durable acknowledgement before another effect; missing or refused acknowledgements stop the run. Retained state alone does not authorize replacement execution (#521).

- Paint the interface with the Calliope AI Workbench brand from the design system's terminal token mapping instead of hand-picked ANSI colours, at the terminal's colour depth (truecolor, 256 or 16). `NO_COLOR` and a piped stdout now turn colour off, `FORCE_COLOR` overrides the detection, and `CALLIOPE_THEME=dark|light|no-color` overrides the stored theme for a run.
- Headless runs no longer end as successful when a turn is cut off by the output limit or the model replies with nothing. They discard truncated tool calls, ask the model to continue (up to 3 times in a row, reported as `status` events with `continuing: true`), and exit 4 with an `error` if it still fails. Iteration, cost and time limits still apply (#470).

## 3.19.2: Phase 2.2 adaptive stream cap, image pruning, discovery freshness, and adversarial verification

- Raise default Anthropic streaming `max_tokens` from `16,384` to `32,768` for adaptive-thinking models (`src/providers/anthropic.ts`), recovering Opus 4.6 `reason: length` aborts where thinking and output share `max_tokens` (#633).
- Independently cap retained inline base64 images in tool history (`keepRecentImages = 2` in `src/runtime/tool-pruning.ts`) and compact inline base64 images out of recovery snapshots when they would exceed the 16 MiB snapshot cap (`src/sessions/snapshot.ts`), preventing multimodal snapshot crashes and slashing image replay cost (#633).
- Reduce live model-discovery cache TTL from 5m to 3m (`src/model-detection.ts`) and refresh live routes at 180s (`src/runtime/turn.ts`), guaranteeing a >=2m safety window before the 5m reviewed-transport authority limit (#633).
- Upgrade the one-shot pre-completion verification gate (`[Verification Check]`) to enforce line-by-line spec and edge-case/performance verification, and add a one-shot `[MID-RUN CHECKPOINT]` at 50% wall-clock with adaptive effort escalation for runs >=120s (#634).

## 3.19.1: Container cgroup build sizing, soft-deadline shell caps, and Phase 2 x86_64 benchmarks

- Detect Linux cgroup v2/v1 container CPU and memory quotas (`src/runtime/container-limits.ts`) and inject exact effective build parallelism guidance into `CALLIOPE_CONTAINER=1` sessions (replacing host `-j$(nproc)` in `BASE_PROMPT`), eliminating kernel `CONSTRAINT_MEMCG` OOM kills on parallel C++/OCaml/Coq builds inside resource-capped containers (#629).
- Cap per-call `shell` `timeout_ms` to the remaining `CALLIOPE_SOFT_DEADLINE_SEC` window (leaving a 15s wrap-up buffer) so long-running shell commands never blow past `[BUDGET WRAP-UP]` into hard runner kills, add explicit chunked-write feedback when `truncatedToolCalls` occur on output-limit continuations, and trigger `disableThinking` on repeated `length` continuations (`continuations >= 2`) even when preamble text was emitted (#630).
- Add EOL Debian (`bullseye`) `archive.debian.org` apt fallback to `bench/harbor/src/calliope_harbor/agent.py` and record full 89-task native x86_64 Terminal-Bench 2.0 results across 4 frontier models (356 trials, 0 infra/setup errors: Gemini 3.1 Pro 67.4%, GPT-5.4 61.8% at `$0.46`/task, Claude Opus 4.6 58.4%, Claude Sonnet 4.6 51.7%; 79.8% 3-flagship union / 80.9% 4-model union) (#630, #631).

## 3.19.0: Phase 1 multi-model harness upgrades, persistent shell sessions, and Google Gemini / OpenRouter parity

- Add batched-watermark stale tool-output pruning (`src/runtime/tool-pruning.ts`, disable with `CALLIOPE_TOOL_PRUNING=off`) to collapse older >1.5 KB tool outputs and base64 images while keeping the last 8 tool turns verbatim and preserving prompt-cache prefix stability (#621).
- Add an autonomous headless pre-completion self-verification gate (`autoVerifyOnMutate`, disable with `CALLIOPE_AUTO_VERIFY=off`), `LOOP GUARD` adaptive reasoning effort escalation against live discovered `reasoningEfforts`, and end-to-end Harbor deadline pacing (`CALLIOPE_SOFT_DEADLINE_SEC` inferred from `task.toml` / `config.json`) (#621).
- Add the zero-dependency persistent `shell_session` tool (`start`, `write`, `read`, `kill`, `list`) for interactive debuggers, REPLs, background daemons, and non-blocking build polling with a 256 KB rolling ring buffer, idle TTL, and POSIX/Windows process-group teardown (#622).
- Add opt-in multi-model escalation (`--escalate-model` / `CALLIOPE_ESCALATE_MODEL`) for stuck loop-guard turns and provider refusals plus 1-shot independent read-only verification (`--verify-model` / `CALLIOPE_VERIFY_MODEL`), strictly off by default so single-model benchmarks remain untouched (#623).
- Bring Google Gemini and OpenRouter (`compat.ts`) to full live Harbor parity: preserve multimodal tool-result images (`functionResponse.parts` on Gemini 3+, sibling `inlineData` on Gemini 2.x), recursively normalize nested tool schemas, support `thinkingLevel` / `thinkingBudget` / `disableThinking` and `--reasoning-effort` on Google and OpenRouter, add shared stream idle timeouts (`iterateWithIdleTimeout`), add Gemini 2.5/3.x and OpenRouter `vendor/` pricing plus `cached_tokens`, emit `cacheReadInputTokens` in headless JSONL, and resolve `google/<model>` + `context.n_cache_tokens` in the Harbor adapter (#626, #612, #627).

## 3.18.1: OpenAI Responses reasoning defaults, Anthropic eager tool streaming, and multi-model recovery

- Forward `options.disableThinking` into `AdapterLimits` in `src/providers/index.ts`, enable GA `eager_input_streaming: true` on non-bounded native Anthropic adaptive-thinking streams (preventing 70s-180s+ server-side `tool_use` JSON buffering stalls from tripping the stream idle watchdog), and install `onStreamReset` alongside headless internal streaming so mid-stream network drops retry cleanly (#608).
- Default OpenAI Responses API reasoning models (`gpt-5*`, `o3`, `o4-mini`) to `medium` effort when non-bounded (`CALLIOPE_OPENAI_DEFAULT_EFFORT` to override or disable), enable internal streaming for OpenAI Responses models in headless mode, add `gpt-5*`/`gpt-4.1*`/`o3`/`o4-mini` pricing with prefix-snapshot lookup, parse OpenAI `cached_tokens` into `cacheReadInputTokens`, fix user `input_image.image_url` string format in `toResponsesInput`, and separate multi-item Responses text outputs with blank lines (#608).
- Fix `LOOP GUARD` false positives during normal `edit_file`/`write_file` -> build/test cycles, recover once from HTTP 400 image-policy rejections by stripping rejected image blocks to a text fallback, append an autonomous headless execution directive when non-interactive, and emit cumulative JSON usage telemetry with Harbor fallback parsing (#608).

## 3.18.0: free-form /goal mode, Anthropic thinking continuity, harness upgrades, and Harbor benchmark adapter

- Add free-form `/goal` (REPL) and `calliope goal` (CLI) with unlimited rounds by default, self-auditing completion markers, optional `--verify` shell gates, and automatic multi-day waiting across quota resets, rate limits, and transient network/overload errors (#599).
- Upgrade Anthropic adaptive-thinking continuity and reliability: preserve signed `thinking` and `redacted_thinking` blocks across tool turns, cap default streaming `max_tokens` (`16384`) and default adaptive effort (`low`), add a 90s pure-thinking duration watchdog and stream idle watchdog, recover from empty-output thinking length exhaustion with one-shot `disableThinking`, and apply `0.1x` / `1.25x` prompt-cache cost accounting (#599, #600, #601, #602, #606).
- Upgrade core coding tools and headless execution: multimodal `read_file` (PNG/JPG/GIF/WEBP) with `start_line`/`end_line` slicing and 80KB unsliced truncation guard, atomic multi-hunk `edit_file` with literal `$` safety and line-number mismatch diagnostics, per-call `shell` `timeout_ms` (up to 600s) with head/tail truncation, partial output on timeout, closed stdin / `DEBIAN_FRONTEND=noninteractive`, parallel headless tool execution, `--resume`, container execution context (`CALLIOPE_SCOPE` + `CALLIOPE_CONTAINER`), and loopback IDE / HTTP MCP auto-connect (#598, #599, #600, #603, #604, #606).
- Add repeatable agent evaluation (`bench/agent-eval.mjs`) and the Harbor (`tbench.ai`) benchmark adapter (`bench/harbor/`) with unit tests and Terminal-Bench 2.0 baseline results (#604, #605).

## 3.17.0: Amazon Ergo 1.0 support, Bedrock caching, and streaming reasoning replay

- Add Amazon Ergo 1.0 support across AWS Bedrock (`global.amazon.ergo-1.0`, `us.amazon.ergo-1.0`) and OpenRouter (`amazon/ergo-1.0`) with 1M context, 128K output limits, text-only vision capability, Bedrock prompt caching and cache token accounting, streaming Bedrock `reasoningContent` assembly and multi-turn replay, and OpenRouter reasoning callbacks (#593).

## 3.16.0: high-concurrency fan-out, pod-native isolation, and tier auto-approval

- Lift `MAX_CONCURRENT` (`16 → 64`) and `fanout --workers` (`1..8 → 1..32`), add pod-native isolation (`--isolation-backend pod`, `pod:sandbox-v1`), and add deterministic `--auto-approve-tier routine|standard` (#588).

## 3.15.0: default auto mode, auto-safe tier, TUI/UX polish, OTel/Prometheus observability, and Windows containment

- Default interactive sessions to prompt-free `auto` mode with uncapped agent loops (`maxIterations: 0`, `circuitBreakersEnabled: false`) and `--confirm` / `--no-auto` opt-outs; harden shell risk classification across quote-aware compound commands and fix `/dev/null` false positives (#569, #570).
- Add the opt-in `auto-safe` critical-only confirmation tier (`--auto-safe`, `--confirm-critical`, `--allow-critical`, `/mode auto-safe`, `/auto safe`, `/permissions critical`, 5-mode `Shift+Tab` cycling, and `git filter-branch`/`git filter-repo` critical classification) plus `CALLIOPE_PERMISSION_MODE` and persistent `permissionMode` config (#571, #572, #573, #577).
- Add ergonomic REPL subagent fan-out shorthand (`/agents fanout` and `/orchestrate fanout --workers 1..8`) wired to the live subagent HUD (#575, #578).
- Add native Windows Job Object process containment (`windows-job`, `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, active-process limit, sanitized environment, isolated temp dir) and `taskkill /T /F` process-tree cancellation (#576, #579).
- Add zero-dependency OpenTelemetry (OTLP/HTTP) GenAI agent tracing, Prometheus metrics (OTLP push, local `/metrics` scrape server via `--metrics-port`, Pushgateway), W3C `TRACEPARENT` propagation, Astrolift `collector-resource-v1` compatibility, and `calliope replay --export-otlp` — all opt-in and off by default (#581, #583).
- Polish TUI information architecture and ergonomics: task-oriented `/help [topic]` drill-downs, fuzzy typo recovery, live `/` command palette with inline descriptions, live `/provider` and `/model` autocomplete + `Tab` completion (including Fireworks tail-segment matching), plain typographic tool/TUI output with zero color emojis, and fix stale `lastRoute` hijacking `/model` after switching providers (#580, #582, #584, #585, #586).

## 3.14.2: recoverable headless pauses

- Let SDK hosts wait for an acknowledged checkpoint without active effects before pausing an original turn (#521).

## 3.14.1: dependency updates

- Update the agent protocol and Anthropic SDKs, AWS credential providers, Calliope UI, JOSE, and SQLite dependencies ([#560](https://github.com/calliopeai/calliope-cli/pull/560)).

## 3.14.0: harness performance and runtime visibility

- Improve prompt caching, asynchronous tool execution, and Gemini support (#559).
- Update Work mode instructions, context compaction, and runtime state handling (#563, #564).
- Show live thinking and collapsible tool output, add an @file picker, and expand the account, quota, and credits diagnostics (#564).

## 3.13.1: inherited headless deadlines

- Let SDK hosts preserve the original Unix-millisecond deadline across headless runs (#555).

## 3.12.0: reviewed effort and original-turn recovery

- Support exact expiring operator evidence for native OpenAI Responses reasoning effort when live discovery omits it, preserving live rejections and rechecking evidence before each request (#550).
- Recover a retained quiescent turn through explicit host admission, preserving its original session, counters, deadline and ledger. Retained state does not independently grant replacement execution (#549).

## 3.8.0: subscription access and reviewed task authority

- Add experimental, opt-in ChatGPT-plan sign-in, account selection and streamed Responses inference with live model discovery. Keep API-key billing separate; subscription inference refuses output-token and USD enforcement it cannot provide (#467, #472).
- Add opt-in ChatGPT quota fallback to an API key, with persistent cooldowns, shared project spending limits and saved paid-session continuity (#476).
- Add experimental `calliope claude` delegation to an authenticated local Claude Code CLI. Claude owns permissions, tools, sessions and plan usage (#468, #471).
- Bind delegated headless/ACP execution to native task attempts, enforce reviewed Smart pools, and bind new inference reservations to the reviewed provider endpoint (#453, #458, #459).
- Record native-policy-reviewed feedback for an exact completed task attempt through version-2 host discovery. Feedback does not alter task acceptance or activate learned strategies (#455, #456).
- Complete streamed response capture handling for OpenAI SDK 7 and update runtime dependencies and container packaging. Remaining Mistral/Hugging Face live qualification is tracked in #457; xAI remains deferred (#438, #454, #465).

- `brain import` reads Mimwell's `mimwell-kg/v1` graphs alongside `calliope-kg/v1` and `conflict-kg/v1`; a graph re-imported under a different name stays unchanged.

## 3.7.0: ACP controls and native host discovery

- Add read-only improvement host discovery with independently versioned native interfaces, explicit contract negotiation and installed build identity. Source metadata remains self-reported until verified against release attestations; cross-run learning and feedback import remain unavailable (#413).

- Add persistent ACP Work/Plan modes and session model selection through stable configuration options. Models come from live discovery, delegated model choices remain parent-controlled, and stale or concurrent control updates refuse rather than overwrite another session state (#444).
- Enforce explicit reviewed provider and model choices at remote-ledger reservation admission, including newly admitted descendants. A different runtime preference cannot consume the account's allowance under another explicit inference choice (#415).

## 3.6.0: reviewed hosts and code migration

- Add a versioned code migration kit for pinned JavaScript-to-TypeScript CLI ports: source inventory, baseline and candidate verification, reviewed assessment, packaged playbook and example evidence. Native execution retains authority, budgets and scheduling (#414).

- Extend reviewed host authority to owner-bound workspaces and retained native ACP sessions; recheck live authority before inference and tool effects. Add real-process Node/standalone host qualification, and let project-budget readers wait for an initializing writer without treating its partial commit as lost history (#415).

## 3.5.4: retire LiteLLM

- Redact stored provider keys from brain output even when environment credentials override them or the provider is retired.

- Retire the LiteLLM provider: remove setup, discovery and request routing, ignore its environment variables, and refuse old explicit selections without choosing a replacement. Preserve stored settings and historical capture evidence.

## 3.5.3: patched protocol validation

- Replace the deprecated ACP SDK with the maintained stable-v1 SDK and pin Zod 4.6.6. Bound incoming message complexity before validation; oversized requests fail without starting a session or inference. ACP remains protocol version 1 ([release notes](docs/releases/3.5.3.md), #433).
- Update fast-uri to 3.1.9 and include the reviewed runtime/build dependency patches (#429, #432).

## 3.5.2: approval policies see the plan

- `orchestration_approve` passes the prepared `plan` (agents, tools, paths, limits) to `policy.command` and judgment, beside `runId`, `planHash` and `revision`, so a policy judges the exact plan it approves. Cancellation is unchanged ([release notes](docs/releases/3.5.2.md), #424).
- Fix: a `delegation-ledger/v1` token is accepted only in its canonical spelling. base64url decoders ignore the last character's padding bits, so a second spelling of the same signature was accepted. It carried no extra authority, but a token now has exactly one valid form.

## 3.5.1: delegated child runs

- Add `--ledger-url`, `--ledger-token-file` and `--ledger-agent` to headless mode: a child run is admitted by its parent's served ledger, with tools, paths, deadline and budget from its grant. A revoked grant or unreachable parent stops it before any turn ([release notes](docs/releases/3.5.1.md), #415).
- Fix: the child's local ledger cache is canonical, so macOS's aliased temporary directory no longer refuses every delegated child.

## 3.5.0: one parent allowance across hosts

- Add `delegation-ledger/v1`: a parent serves its run's reservation ledger and children on other processes or hosts reserve and settle against it with scoped, fenced tokens. Same-id retries replay the original admission, revocation fences a grant and its descendants permanently, and a child refuses any history that is not an append-only extension of what it saw. `ExecutionGuard` runs unchanged on the remote ledger. `calliope ledger serve` writes the parent token to a private file ([release notes](docs/releases/3.5.0.md), [protocol](docs/delegation-ledger.md), #415).
- Let the terminal input handler process Ctrl+C: the first press cancels the active turn and waits for cleanup, and a second press within two seconds exits. Ink's default exit previously bypassed that handler. Qualify Escape and Ctrl+C through a real PTY against pending policy with a late allow and running shell descendants; neither can produce delayed file effects after cancellation (#403).

## 3.4.1: renewable native Bedrock credentials

- Resolve native inference and model discovery through the official AWS SDK credential chain, including workload roles, SSO and selected profiles. Bound credential-helper lifetime and preserve caller identity in packaged binaries ([release notes](docs/releases/3.4.1.md), #416).

## 3.3.1: attach sees every pending approval

- Add `calliope brain-proposals maintenance-report|summary-plan`, binding an adopted external Project Brain's maintenance-report and maintained-summary primitives for independent review. Identity comes only from an explicit `--actor` argument or the target's own adopted authority, never a request/candidate field; a request or candidate carrying a model-selected actor, reviewer or grant is refused before either primitive runs, and neither action ever passes `--propose` — there is no persist path (project-brain#292).

- `calliope attach` asks about approvals that were already waiting when it joined. It reads the chat snapshot that `subscribe` returns and asks about each tool call pending confirmation, one prompt at a time. Actions the host sends right behind that snapshot are no longer lost before attach starts listening (a new approval, or the end of a `--once` turn), and a prompt closes without sending anything when another client answers the call, the turn ends or the connection drops. `calliope --help` lists `attach` (#391). Hosts report pending confirmations in the snapshot from calliope-vscode#823 on.
- `calliope attach` asks about approvals inside a Claude subagent. It reads `inputNeeded` from the session channel's `subscribe` snapshot and follows `session/inputNeededSet` and `session/inputNeededRemoved`: a tool confirmation waiting on another chat (a subagent's) is asked like one on the default chat and answered on that chat and turn, and its prompt closes when the session removes the request. The default chat's confirmations are still asked through that chat, so one listed in both places is asked once. Hosts put subagent approvals on the subagent chat from calliope-vscode#824 on; until then attach asks about them on the default chat, as before (#394).

## 3.3.0: Agent host attach, signed binaries, Windows

- Add `calliope attach`: follow a live session on an Agent Host Protocol host and approve or deny its tool calls from the terminal. `--hub <url> --user <name>` finds the user's agent host through the JupyterHub API with the hub token in `JUPYTERHUB_API_TOKEN` (or `--token-env`); `--url` connects directly; `--read-only` follows without being asked to approve. Approvals already pending when attach joins are not shown yet (#391) (#378).
- Fix Windows: eleven more stores fsynced their directory through a read-only handle after a rename. Each now skips that step on win32 and keeps POSIX durability unchanged (#388).
- Fix Windows: every session snapshot and every `brain init`/`ingest` mutation failed, because the durability fsync opened its directory with a read-only handle, and Windows denies `FlushFileBuffers` on that handle (POSIX allows it). The directory fsync is now POSIX-only; NTFS already journals directory metadata on commit (#384, #382).
- Accept `maxOutputTokens`, `bounded` and `attemptBudget` in the judgment `evaluate()` library entry, so an in-runtime caller that already reserves and settles `chat()` requests through its own ledger can admit a judgment the same way instead of spending outside that accounting. The native `typesafe` engine rejects the same controls before any network call, since it never calls `chat()`. `calliope judge` and `policy.judgment` set none of them, so their behavior is unchanged (#368).
- Publish per-platform standalone binaries for embedders: the release workflow adds `win-x64`, signs and notarises the macOS binaries with the hardened runtime, and writes an attested `calliope-binaries.json` (`{version, files: [{platform, url, sha256, size}]}`) next to `checksums.txt`. `calliope --version --json` prints `{"version","acp"}` without an update check, and every binary must complete an ACP `initialize` and `session/new` over stdio before it is checksummed (#379).
- Add ACP `session/load`, so an agent host restores Calliope sessions after a restart. It reads the verified recovery snapshot under the terminal `/resume` rules (exact ID, recorded project, unrecorded tool results closed as unknown, nothing executed) and replays the conversation as `session/update` notifications before responding. `session/new` now commits the initial snapshot so an unprompted session loads too (#377).
- Add `policy.judgment`, an opt-in built-in policy classifier: point it at a judgment rules file and the pre-tool hook decides in process, with `policy.judgmentProvider`/`policy.judgmentModel` naming the backend that answers. Off unless configured, setting it alongside `policy.command` denies rather than picking one, and its timeout defaults to 30000ms because a judged decision waits on a provider rather than a local script (#366).
- Add `calliope judge --policy <rules.json>`: a judgment-backed pre-tool policy engine for the documented `policy.command` hook. It reads the pending tool call on stdin, evaluates reviewed noul/choice/score questions against it, and exits 0 to allow or non-zero to deny with the reason on stderr. Rules are validated against their own questions when the file loads, and every failure denies (#366).
- Raise the supported Node.js floor to 24 (engines, CI, Dockerfile, runtime check, docs). Node 20 is end-of-life and current provider SDK majors require 22+.
- Add typed judgments: `calliope judge` and the `judge()` library entry evaluate a state against noul/choice/score questions in one request and return probabilities, confidence and probability-weighted scores under the caller's ids. Any chat backend serves the prompted engine; `--provider typesafe` calls the native TypeSafe endpoint with bounded 429/529 backoff (#362).
- Reword the `think` tool as a planning scratchpad; its "write out your reasoning" wording tripped the `reasoning_extraction` refusal classifier on Claude Fable 5.1, so every turn on that model was refused.
- Send `max_completion_tokens` on OpenAI Chat Completions; current models reject the deprecated `max_tokens` name (`gpt-6-astra` and friends returned 400).
- Read adaptive-thinking support from Anthropic model discovery (`capabilities.thinking.types.adaptive`) instead of a name regex; the offline fallback now covers the Claude 5 family.
- List models newest first: Anthropic by `created_at`, OpenAI by release family (alias before dated snapshot), Gemini by generation; hide OpenAI image/speech/video/search/research models and Gemini live/speech/image/robotics/embedding variants. A provider-only selection now defaults to the newest discovered model instead of the alphabetically first one (`chatgpt-image-latest`, `gpt-3.5-turbo`).
- Stop printing the routing trace on every turn; it appears only for auto/smart routing, fallbacks away from the request, unverified models, failures, or under `CALLIOPE_DEBUG=1`.

## 3.2.1 — README and release documentation

- Add a concise 3.2 feature overview to the npm-facing README, covering provider
  health, resumable sessions, supervised orchestration, and the local Brain/KG.
- Link the complete 3.2 release notes from the package README.

## 3.2.0 — Unreleased (xAI explicitly deferred)

- Add first-class interactive auto mode with `/mode auto`, `/auto on|off` and `/permissions off|on`; show it in the HUD and correctly pass `--auto`/`--god-mode` into the Ink REPL while retaining policy, scope, sandbox and orchestration authority checks (#359).

- Show the latest journaled supervision health evidence in compact workflow and agent HUD rows, including sampled providers, latency/error rate, quarantine, unavailable history, and legacy absence (#356).

- Bind a sanitized provider-health snapshot to every controller and reviewer request, retain the exact evidence in replayable execution events and improvement cycles, and represent unreadable local history explicitly (#354).

- Scope supervised retry feedback to the worker's authoritative task outcomes while retaining cross-task controller evidence in the run journal (#352).

- Bind every worker request to an executor-owned initial/retry descriptor with exact authoritative outcome ancestry, evidence-recovery handling and reviewed maximum attempts (#350).

- Separate existing-task retry capacity from agent/task child-admission capacity in supervision context, making full-graph retries explicit without changing authority (#348).

- Confirm exact container absence after an uncertain cleanup response with one bounded read-only check; retain cleanup diagnostics, failed tests, cancellation and unconfirmed creation (#346).

- Describe the exact effect of supervision drafts so reviewers distinguish existing-task retries from new child admissions and future strategy prose; retain independent rejection and all executor gates (#344).

- Add operator-reviewed full-context metadata for bounded calls to providers with incomplete live discovery; preserve live rejections, original budgets, revocation checks and replayable reservation evidence (#337).

- Preserve DeepSeek reasoning metadata across JSON/streaming tool conversations and session recovery; isolate it from other adapters and reject malformed or oversized protocol state without automatic retries (#338).

- Expose executor-derived retry and child-parent availability in controller/reviewer context, tied to the current execution revision and original bounds (#342).

- Bind supervision reviewer approve/reject/revise replies to the exact controller draft, accept one bounded JSON code block, and retain legacy decision meanings and role-specific errors (#336).

- Account for complete goals across planning, execution, retries, reviews and children; add policy-checked `orchestrate metrics` with verified task costs, recorded recovery/check observations and explicit unavailable evidence (#334).

- Bind provider reservations to immutable task-attempt and controller/reviewer start events; expose per-attempt accounted costs in run diagnostics, bounded improvement feedback, the HUD and explicit Brain ingestion while preserving legacy evidence and unavailable measurements (#332).

- Show persistent run and agent/subtree budget balances, pending/unknown reservations and unavailable-ledger diagnostics in the HUD and headless inspection, without changing admission or restoring capacity (#326).

- Add opt-in Smart orchestration routing with reviewed role pools, explicit pins, verification-backed escalation, original budget/deadline enforcement and actual route events in the HUD and replay (#324).

- Add opt-in bounded planner repair with precise inherited-authority diagnostics, immutable validation events, retained rejected drafts and unchanged budgets, deadlines and human approval (#321).

- Preserve actual isolated verification and patches after worker output cutoffs; add explicit legacy evidence recovery with unchanged budgets, deadlines and append-only history, and require fresh controller review (#320).

- Include OpenRouter context tiers and cache rates in admission estimates, bind request price filters to reservations, disable optional routing expansion, and correct the capture harness's price-field names while retaining historical evidence (#318).

- Connect CLI/REPL goal planning to opt-in isolated supervision, with independent controller/reviewer models, bounded optimization controls, local-image admission before inference, exact-plan approval and unchanged recovery/accounting (#312).

- Complete seven available-provider replay/usage evidence gaps with ten real captures; retain prior failures and enforce the unchanged release gate (#310).

- Use one exact certificate identity across installer and CI attestation verification; reject incompatible GitHub CLI identity flags (#308).

- Gate exact-tag npm/binary publication, attest and verify all standalone artifacts, require installer provenance, separate development image tags, and add independent anchored run-log verification. Bundle SQLite for standalone Brain/KG search (#223).
- Preserve complete piped JSON on headless command exit, including standalone macOS binaries, and run the independent verifier through linked package paths (#223).

- Capture and replay real cancellation, provider errors, system instructions and tool-result conversations under persistent budgets; enforce the extended product release gate. Fix cancelled streams reported as success, preserve modern OpenAI token-limit fields, and accept Bedrock's null terminal discovery cursor (#305).

- Add a private project/global brain with a versioned journal, SQLite search and graph indexes, source provenance, human review/reversal, freshness checks, safe transfers and verified run ingestion; expose matching CLI/REPL commands and stable local JSON (#302).

- Add auditable recursive improvement cycles, measured outcome feedback and HUD status; provide persistent proposal holds, exact-hash execution approval and strategy withdrawal while preserving isolated evidence, original budgets and deadlines (#301).

- Compact controller reviews without dropping acceptance or authority, validate executor receipt summaries, and support explicit per-role reasoning effort gated by live native Anthropic discovery and counted-request hashes (#299).

- Add opt-in native Anthropic counted-request admission with expiring local billing evidence, exact request hashes, conservative estimate headroom and retained reservation provenance; preserve discovery exclusions, inherited caps and overrun stops (#297).

- Add opt-in continuous controller/reviewer supervision for isolated version-4 plans: review immutable worker evidence, apply bounded retry/replan and child decisions, preserve original budgets and deadlines across recovery, and show controller phase/rounds in the live HUD (#293).

- Add reviewed isolated worker plans: retain per-attempt Git worktrees, run bounded verification commands in required Docker containment, and collect actual diffs and content-bound test evidence without changing the source checkout (#290).

- Add independent planner/controller, reviewer and worker model choices to goal planning, with persisted team settings and bounded task attempts. A second controller reviews recorded draft evidence within the original allowance; retries receive failed-check feedback. Add a compact live workflow/agent HUD and display modes without changing headless event envelopes (#288).

- Add bounded goal planning with `/orchestrate` and `calliope orchestrate`: read-only proposal generation, exact-hash approval, human revision, linked execution, persistent shared limits/deadlines and versioned JSON events. Cancellation and restart retain authority and unknown spend; planning prose never counts as verified work (#284).

- Execute reviewed task graphs through bounded agents, parallelize independent tasks, serialize conflicting scopes, and verify declared artifacts against versioned acceptance checks. Add auditable agent/task events, explicit escalation, cross-process cancellation, safe restart/retry and headless execution contracts; unverified criteria require human acceptance (#282).

- Add a library boundary for inherited agent authority, scoped atomic file operations, deadlines and persistent request reservations across agent ancestors and the project. Bound SDK output/retries and retain unknown spend across restart; ordinary project-capped turns share admission (#280).

- Add strict agent/task/workspace plans, bounded hierarchy and dependency checks, artifact provenance contracts, and a private immutable run journal. CLI/REPL dry-run, preparation, review, cancellation and graph/tree inspection record inactive runs without invoking child agents (#278). Thread cancellation into policy/hook subprocesses and wait for permission cleanup before returning.

- Reset failed streaming attempts before retry, stop append-only clients after partial failures, preserve assistant tool prefaces, and show independent tool progress. Add bounded private tool-output inspection with `/tools`, resize-aware expand/collapse pages, restart/transfer support, and `calliope session outputs ... --json` (#275).

- Wire terminal approvals with complete path/command previews and once/session/project/deny choices; bind reusable file grants to exact operations, recheck policy before execution, and add local `/permissions` inspection/revocation with versioned headless JSON. ACP session approvals now honor exact option IDs and bounded scope (#274).

- Add bounded immutable conversation history, manual and automatic safety branches, checkout/diff/replay, private import/export, and a versioned `calliope session ... --json` contract. Session switches restore the visible transcript; transfers preserve provider metadata and current tool state without replaying tools or importing policy grants (#272).

- Add private, versioned recovery snapshots across terminal, headless and ACP turns; pin session tools and saves to their runtime, reject stale writers, and add `/new` and `/sessions` with validated resume (#270).

- Add 33 reviewed live captures, including Fable 5/5.1 and Astra via OpenRouter and native Bedrock, bringing the corpus to 56/72 combinations; add persistent per-run probe caps beneath the cumulative budget and record bounded model-smoke results, provider failures and the xAI deferral (#262).
- Prepare the 3.2.0 package and release notes; the version bump does not publish or tag a release (#262).
- Require real-wire coverage for DeepSeek, xAI and Cerebras, and remove retired AI21 from the active release matrix. `providers:readiness` reports credential presence, historical evidence and missing product checks separately (#262).
- Bound live captures with a persistent dollar ledger, conservative input/output reservations and a single-request cancellation signal. Failed probes retain their reservation; concurrent writers fail closed (#262).
- Strict Anthropic and Google model discovery now exposes API failures and bypasses cached emergency fallbacks, so diagnostics cannot mistake fallback data for live evidence (#262).

- Share one turn runtime across terminal, headless and ACP: isolated scopes, paired tool results, cancellation cleanup, local repair, and budgeted compression/repair calls. Headless incomplete turns now exit 4; terminal checkpoints follow the session project.


### Added

- Shared routing from live model metadata, with explicit preference preservation, capability checks, health/cost/latency scoring, protocol-history pins, and versioned routing events across terminal, headless and ACP (#266).

- Local provider health records, `/doctor` and `calliope doctor --json`, cancellable discovery probes, diagnostic import/export, and repeated-failure quarantine with explicit-provider recovery (#264). See `docs/provider-health.md` for schemas and metric limits.
- Live REPL provider/model controls with health and discovered cost/capacity, session-only switches, `/once` overrides, `/defaults` project preferences, and invocation flags shared with headless/ACP preference resolution (#268). Queued messages retain separate choices and pause on failure or cancellation. See `docs/model-preferences.md`.

- Offline conformance contracts using real SDK parsers across all provider adapters, plus reviewed-wire capture/replay tooling and a required prepublish evidence gate (#222).
- 36 live provider captures across nine adapter paths, with recorded provenance, gateway versions and a spend audit; remaining provider gaps still block publication (#222).

- A canonical permission resolver across terminal, headless and ACP, with
  source-labelled decisions and tool-call IDs in the audit log (#221).

- Shared cancellation signals across all provider adapters, retry waits, terminal
  turns, ACP prompts and headless execution. Headless cancellation emits a
  `cancelled` completion event and exits 130, including while waiting for stdin.
- Trusted, directory-scoped `AGENTS.md` loading with source provenance,
  precedence, checkout boundaries and explicit size errors. `/memory sources`
  and `/memory reload` expose and refresh repository context.

### Fixed

- Preserve audit hash integrity when optional event fields are omitted by JSON serialization. Use discovered prices for turn accounting and adapt built-in prompts after routing without dropping project instructions (#266).

- Use Hugging Face's current router endpoint for discovery and inference; preserve provider quota errors in live capture tooling instead of masking them with rejected SDK retries (#222).

- Preserve all Anthropic/Gemini system instructions and Gemini tool-result associations. Retain streaming usage and incomplete/failed finish reasons. Buffer fragmented Ollama NDJSON and reject corrupted or incomplete streams.

- Headless now honors pre-tool hooks. The executor rechecks filesystem and
  sandbox boundaries after approval; dangling symlinks fail scope validation.

- Terminal direct-send waits for cancellation cleanup before replacing a turn;
  cancelled requests cannot dispatch later tools or retries. ACP cancellation
  interrupts pending permission waits and prevents late approvals from executing.
- POSIX shell/code cancellation terminates the process group, with escalation.
  Docker execution attempts named-container cleanup on cancellation and timeout.
- Explicit Docker shell/code mode fails closed instead of executing on the host
  when Docker is unavailable. Trust changes refresh the active system prompt.
- README now identifies binary installs and local-model repair as shipped, and
  links the next-version roadmap (#254).

## 3.1.0 — 2026-07-20

Restores a green build after the grouped dependency sweep in #240, which
landed six major bumps at once (openai 4 to 6, typescript 5 to 7, ink 6 to 7,
inquirer 7 to 8, conf 13 to 15, @types/node 22 to 26) and broke compilation
on `main`.

### Added

- **Fireworks AI in the setup wizard** — Fireworks was already a supported
  provider throughout the config, router, model detection, and compat layers,
  but it was missing from the setup menu and from environment detection, so
  `FIREWORKS_API_KEY` could not be selected during setup. Both are now wired.

### Fixed

- **OpenAI SDK 6 tool-call parsing** — `ChatCompletionMessageToolCall` became
  a union of function and custom tool calls, so `parseOpenAIToolCalls` no
  longer compiled. Tool calls are now narrowed on the `type` discriminator;
  custom tool calls, which the CLI never sends, are skipped.
- **Provider typing in the setup wizard** — the detected-provider list was
  typed as `string[]` where the prompt expects `LLMProvider`, masking the
  missing Fireworks entry above.
- **Dependabot no longer groups major updates** — majors now arrive as
  individual pull requests so each can be reviewed against its own changelog,
  rather than riding in with the weekly minor and patch sweep.

## 3.0.0 — 2026-07-09

v3 is a deliberate reduction. The goal: a fast, predictable, maintainable
agent CLI with a small core and no lock-in — the best harness for models you
run yourself. Roughly 70% of the v2 surface was removed; everything that
stayed is tested (93%+ line coverage, 90% floor enforced).

### Added

- **Single-binary distribution** — cross-compiled binaries for macOS
  (arm64/x64) and Linux (x64/arm64), built on every release with checksums;
  `packaging/install.sh` and a Homebrew formula. Cold start: 75ms median.
- **Performance budgets in CI** — every PR gates on cold start, keystroke
  latency (p95 2.5ms measured vs 16ms budget), and long-session memory
  flatness (`npm run bench`).
- **Local-model excellence** — schema simplification, a one-round
  repair loop with grammar-constrained retries, hash-anchored edits,
  a compact prompt profile, and capability probing for Ollama and
  OpenAI-compatible servers. Verified live against gemma4:31b.
- **Governance** — tamper-evident audit run logs (hash-chained JSONL, on by
  default, secrets redacted), `calliope replay` with chain verification
  (exit 4 on tampering), `calliope cost` spend/tool reporting, per-run and
  per-project budget caps (headless exit 3), and a fail-closed pre-tool
  policy hook for external engines.
- **ACP agent mode** — `calliope acp` speaks the Agent Client Protocol over
  stdio for Zed/JetBrains/Neovim, with editor-buffer file access.
- **Evidence-based agent behavior** — plan mode requires reading before
  proposing (unverified plans are marked in the transcript), and the
  plan-to-work transition binds terse approvals to execution.
- **Config that survives** — `/model` and `/provider` selections persist;
  credentials migrate automatically from v2; a global
  `~/.config/calliope/cli.env` joins the env-file load order.

### Removed

- **Theme packs and the cosmetic layer** — ~180 pop-culture themes
  (`@calliopelabs/cli-themes`, now archived), HUD skins, palettes, companions,
  moods, and personas. Three built-in appearances remain: `dark`, `light`,
  `no-color` (`/config set theme <name>`). One professional system prompt.
- **Multi-agent orchestration** — `/agents`, `/swarm`, `/council`,
  agent-config presets, and the `--agents` mode (preserved on branch
  `agents-orchestration-archive`; a redesigned successor will ride on fleet
  mode).
- **Niche subsystems** — embedded API server (`--serve`), terminal
  recordings, conversation branching, bookmarks, prompt templates, todos,
  profiles, background jobs, tmux integration, idle eviction, session
  timeout, and the legacy readline UI (`--legacy`).
- **Command surface** — 106 → 22 slash commands (+ flag-gated `/fleet`).
  Aliases and near-duplicates folded into subcommands: `/model list`,
  `/config set`, `/scope add|remove`, `/loop stop`, `/trust remove`.
- **Config surface** — 56 → 16 keys. Twenty flat credential keys became one
  `providers.<name>.{apiKey,baseUrl,model,region,profile}` map; smart-routing
  keys became `routing.{enabled,costSensitivity}`. v2 configs migrate
  automatically; environment-variable fallbacks are unchanged.
- **Flags** — `--batch`/`--pipe` (use `--headless`), `--configure` (use
  `--setup`), `--agents`/`--agterm`, `--serve`/`--api`, `--legacy`,
  and the never-implemented `--skip-setup`.

### Changed

- **Checkpoints unified on git.** File-snapshot checkpoints (silently broken
  under ESM since the module migration) are gone; `/restore` lists and
  restores from git-based checkpoint refs (`refs/calliope/checkpoints`).
  History is never rewritten. Non-git directories report cleanly.
- **Routers merged.** `smart-router` + `model-router` → one `router` module;
  behavior unchanged, configured via `routing.*`.
- **Sandboxes unified.** Docker and macOS Seatbelt backends behind one
  interface, routed by `sandboxMode`.
- **`/compact` compacts.** Compression is the default action; `/compact
  status` shows the summary (was inverted in v2's `/summarize`).
- **Plan approval.** `/approve` folded into the mode flow: switch to work
  mode (Shift+Tab) and reply to execute an approved plan.
- **Scuttlebot → fleet mode.** The IRC relay lives behind `fleet.enabled`
  (default off, zero cost when disabled) as `/fleet`, positioned as the
  fleet-coordination bus and audit trail. See `docs/fleet.md`.

### Fixed

- Full-coverage tests for the fleet relay internals (IRC state machine,
  SASL, reconnect), previously untested.
- Dead code removed throughout: unused file watcher, orphaned `/sandbox`
  command, unreferenced config keys, an 8-way layout switch whose branches
  rendered identically.

### Notes

The removals were shipped and validated across a three-day live-testing
cycle that itself produced six of the fixes above — including two cases
where the audit log caught an agent claiming work it had not done.

---

Earlier releases (2.x and before) were published without a changelog; see
the git history.
