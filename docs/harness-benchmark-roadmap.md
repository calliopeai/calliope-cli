# Calliope CLI Harness & Benchmark Roadmap

This document tracks Calliope CLI's empirical benchmark baselines, competitive targets on Terminal-Bench (`tbench.ai`) and Harness-Bench (`harness-bench.ai`), and the phased engineering plan to make Calliope CLI the #1 model-agnostic open-source coding harness.

**Core positioning:** Claude Code owns single-model Anthropic and Codex CLI owns single-model OpenAI. Neither can win an all-models harness crown. Calliope's target is:
1. **Fair single-model leaderboard win:** Beat OpenCode, Claude Code, Codex CLI, and Terminus-2 on the *exact same model* across Anthropic, OpenAI, Google Gemini, and open-weights (OpenRouter / GLM / DeepSeek), at lower cost.
2. **Multi-model unfair advantage (opt-in mode):** Cross-model routing, verification, and stuck-turn escalation (`--council` / escalation tier) that single-vendor CLIs cannot match.

**Strict anti-overfitting rule:** Every harness change must be general-purpose, backed by failure trajectories across real tasks, and covered by unit tests. Never add task-specific rules, hardcoded filenames, or dataset-specific prompts.

---

## 1. Current Verified Baselines (`v3.18.0`, `v3.18.1`, `v3.19.0` + Phase 2 Native x86_64)

### Full 89-Task Native x86_64 Terminal-Bench 2.0 Matrix (`1bf1cba`, PRs `#629`-`#630`)

Executed on a native x86_64 Linux Docker runner (`e2-standard-16`, 16 vCPU, 62 GiB RAM, `-n 6`) with zero infrastructure or setup failures across all 356 trials (4 models x 89 tasks):

| Model | Effort / Build | Pass Rate (89 tasks) | Total Cost | Avg / Task | Cache Hit | Infra / Setup Errors | Exceptions (`passed despite exc`) |
|---|---|---:|---:|---:|---:|---:|---|
| **`google/gemini-3.1-pro-preview`** | default (`1bf1cba`) | **60 / 89 (67.4%)** (`60/88 = 68.2%` ex-env `/app`) | `$63.08` | `$0.71` | 75.0% | 0 (1 env `/app` error) | 8 `AgentTimeoutError` (4 passed), 1 `NonZeroAgentExitCodeError`, 1 `VerifierTimeoutError` |
| **`openai/gpt-5.4`** | default `medium` (`1bf1cba`) | **55 / 89 (61.8%)** | **`$40.83`** | **`$0.46`** | **82.8%** | **0** | 10 `AgentTimeoutError` (3 passed), 1 `VerifierTimeoutError` |
| **`anthropic/claude-opus-4-6`** | `medium` (`1bf1cba`) | **52 / 89 (58.4%)** | `$106.72` (`$89.28` ex-video outlier) | `$1.20` (`$1.01` ex-outlier) | 77.2% | **0** | 15 `AgentTimeoutError` (2 passed), 5 `NonZeroAgentExitCodeError`, 1 `VerifierTimeoutError` |
| **`anthropic/claude-sonnet-4-6`** | `low` (`14f4fb3` + `#630` retry15) | **46 / 89 (51.7%)** | `$66.89` | `$0.75` | 79.3% | **0** | 25 `AgentTimeoutError` (3 passed), 1 `NonZeroAgentExitCodeError`, 1 `VerifierTimeoutError` |

- **Cross-model union (89 tasks):** **71 / 89 (79.8%)** across the 3 flagships (`Gemini 3.1 Pro` + `GPT-5.4` + `Opus 4.6`), and **72 / 89 (80.9%)** across all 4 models.
- **Unique flagship wins:** `gemini-3.1-pro-preview` (5: `dna-assembly`, `extract-moves-from-video`, `gcode-to-text`, `rstan-to-pystan`, `train-fasttext`); `openai/gpt-5.4` (4: `build-pov-ray`, `chess-best-move`, `dna-insert`, `model-extraction-relu-logits`); `anthropic/claude-opus-4-6` (2: `break-filter-js-from-html`, `configure-git-webserver`).
- **Next general-purpose harness fixes surfaced by the 356 trajectories:**
  1. Raise `DEFAULT_ANTHROPIC_STREAM_MAX_TOKENS` (`16384`) for adaptive-thinking models (`4` Opus 4.6 `reason: "length"` aborts: `circuit-fibsqrt`, `dna-assembly`, `feal-linear-cryptanalysis`, `regex-chess`).
  2. Prune stale multimodal base64 image blocks in `src/runtime/tool-pruning.ts` and session recovery snapshots (`1` Opus 4.6 `16 MiB` snapshot crash on `video-processing`, plus `$17.44` / `6.94M` input-token blowup on `extract-moves-from-video`).
  3. Stabilize mid-session live-discovery transport-limit fingerprint checks (`1` Gemini abort on `qemu-alpine-ssh`).

### Earlier macOS ARM64 Rosetta Slices (`v3.18.0` to Phase 1)

All earlier Terminal-Bench 2.0 slices below were executed on macOS ARM64 running x86_64 Docker task containers under Rosetta emulation via [bench/harbor/](../bench/harbor/README.md).

### Terminal-Bench 2.0 (`anthropic/claude-sonnet-4-6`)

| Run | Commit / Release | Slice | Pass Rate | Timeouts / Excs | Reported Cost | Notes |
|---|---|---|---:|---:|---:|---|
| Calliope v1 | `eea1943` | `-l 10` (#1-#10) | **4 / 10 (40.0%)** | 4 timeouts | `$18.80` | Pre-caching, unbounded thinking |
| Calliope v4 | `a151c58` | `-l 10` (#1-#10) | **5 / 10 (50.0%)** | 2 timeouts | `$4.56` | Thinking replay, cache accounting, `max_tokens` cap |
| `terminus-2` (reference) | Harbor built-in | `-l 10` (#1-#10) | **5 / 10 (50.0%)** | 4 timeouts | `$5.79` | 2h 05m wall time |
| Calliope v6 | `8b13b8f` | `-l 10` (#1-#10) | **6 / 10 (60.0%)** | 2 timeouts | `$3.74` | 1h 22m wall time (35% cheaper & faster than `terminus-2`) |
| Calliope v6 (held-out) | `8b13b8f` | #11-#15 | **4 / 5 (80.0%)** | 0 | `$1.16` | Unseen generalization slice |
| Calliope v7 (targeted) | `934bb05` (PR #606) | 2 failed tasks | **2 / 2 (100.0%)** | 0 | - | Flipped `adaptive-rejection-sampler` (9/9) & `configure-git-webserver`; effective 7/10 (#1-#10) and 5/5 (#11-#15) |
| **Calliope `v3.18.0`** | `9f94ee2` (PR #607) | **`-l 20` (#1-#20)** | **12 / 20 (60.0%)** | 4 timeouts, 1 exit-4 | `$3.63` | 2h 22m wall time; **7 / 10 (70.0%)** on tasks #11-#20; exposed dropped `disableThinking` in `providers/index.ts` |
| **Calliope `v3.18.1`** | `2c16e13` (PR #608/#611) | 2 targeted (`circuit-fibsqrt`, `break-filter-js`) | **0 retries / 0 180s stalls** | 0 crashes | `$2.86` (`circuit-fibsqrt`) | `eager_input_streaming` + `disableThinking` + `onStreamReset` eliminated 70s-180s+ tool-buffering stalls & exit-4 aborts; `circuit-fibsqrt` passed 100% of `test_sqrt_fib` vectors |
| **Calliope Phase 1** | `6a49de6` (PRs #621-#626) | 2 targeted (`db-wal-recovery`, `adaptive-rejection-sampler`) | **2 / 2 (100.0%)** | **0** | `$0.46` (`$0.05` + `$0.41`) | Flipped `db-wal-recovery` (`0.0 -> 1.0`, 28.2s, 85.5% cache read); `adaptive-rejection-sampler` passed `1.0` (85.3% cache read); Harbor `n_cache_tokens` populated |

### Terminal-Bench 2.0 (`google/gemini-3.1-pro-preview`)

| Run | Commit / Release | Slice | Pass Rate | Exceptions | Reported Cost | Notes |
|---|---|---|---:|---:|---:|---|
| Calliope `v3.18.1` | `2c16e13` | `-l 10` (#1-#10) | **7 / 10 (70.0%)** | 1 timeout (`caffe-cifar-10`) | `$1.61`* (~`$4.07` true) | 1h 02m wall time, 0 provider crashes, 82% cache reads; exposed dropped multimodal tool images (`chess-best-move` took 21 turns / 31.5k out), missing Gemini 3 pricing, and `google/` Harbor prefix bug |
| **Calliope Phase 1** | `6a49de6` (PR #626) | 2 targeted (`chess-best-move`, `build-pmars`) | **1 / 2** | **0** | `$0.51` (exact) | `google/gemini-3.1-pro-preview` resolved cleanly; `chess-best-move` dropped from 248.6s / 21 iters / 295k in / 31.5k out to **94.6s (-62%) / 8 iters (-62%) / 88.9k in (-70%) / 11.2k out (-65%)** via multimodal `functionResponse.parts`; `n_cache_tokens` populated |

### Terminal-Bench 2.0 (`openai/gpt-5.4`)

| Run | Commit / Release | Slice | Pass Rate | Exceptions | Notes |
|---|---|---|---:|---:|---|
| Calliope `v3.18.0` | `9f94ee2` | `-l 10` (#1-#10) | **4 / 10 (40.0%)** | 1 timeout, 1 exit-1 | Ran with `reasoning_tokens: 0`; hit 4 false-positive `LOOP GUARD` notices, headless deferral on `circuit-fibsqrt`, and exit-1 on OpenAI 400 image policy error |
| **Calliope `v3.18.1`** | `2c16e13` (PR #608) | 5 non-timeout failures | **3 / 5 flipped to PASS** | **0** | Flipped `cancel-async-tasks` (6/6), `chess-best-move` (1/1), `circuit-fibsqrt` (3/3); **effective 7 / 10 (70.0%)**, 0 harness bugs, 0 false-positive loop guards, exact microdollar pricing + 90% cache-read discount |

### Repeatable Local Consistency Suite (`bench/agent-eval.mjs`)

- `v3.18.1` (`2c16e13`): **12 / 12 (100.0%)**, 6 / 6 tasks consistent, 0 silent stalls (>=45s), `$1.15` total (`$0.095` avg/trial), 65.6% native file tools vs 34.5% shell.
- **Phase 1 (`6a49de6`, PRs #621-#626):** **12 / 12 (100.0%)**, 6 / 6 tasks consistent, 0 zero-output timeouts, `$1.115` total (`$0.093` avg/trial), 62.1s avg latency, 61.8% native file tools vs 37.6% shell.

### Shipped Phase 1 & Phase 2 PRs (`v3.19.0` + `1bf1cba`)

- **#621 (closes `#613`, `#614`, `#616`):** Batched-watermark stale tool-output pruning (`src/runtime/tool-pruning.ts`), pre-completion auto-verification gate (`autoVerifyOnMutate`), adaptive reasoning effort escalation on `LOOP GUARD`, and end-to-end Harbor deadline pacing (`CALLIOPE_SOFT_DEADLINE_SEC` inferred from `task.toml` / `config.json`).
- **#622 (closes `#615`):** Zero-dependency persistent `shell_session` tool (`start`, `write`, `read`, `kill`, `list`) with 256 KB rolling ring buffer, idle TTL, and detached process-group teardown across POSIX/Windows.
- **#623 (closes `#618`):** Opt-in `--escalate-model` (`CALLIOPE_ESCALATE_MODEL`) for loop-guard/refusal escalation and `--verify-model` (`CALLIOPE_VERIFY_MODEL`) for 1-shot independent read-only pre-completion verification (strictly OFF by default).
- **#626 (closes `#617`):** Google GenAI multimodal tool-result images (`functionResponse.parts` on Gemini 3+, sibling `inlineData` on Gemini 2.x), recursive nested schema type normalization, `thinkingLevel`/`thinkingBudget`/`disableThinking` parity, shared stream idle timeout (`iterateWithIdleTimeout`), Gemini 2.5/3.x pricing and `vendor/` OpenRouter prefix pricing, OpenRouter `stream_options.include_usage` + `cached_tokens` + `reasoning`, headless cache-token telemetry, and Harbor `google/<model>` prefix + `n_cache_tokens` support.
- **#628 (`v3.19.0`, `a23a1aa`):** Released `@calliopelabs/cli@3.19.0` to npm and GitHub Releases with all Phase 1 upgrades.
- **#629 (`14f4fb3`):** Zero-dependency Linux cgroup v2/v1 CPU & memory limit detection (`src/runtime/container-limits.ts`) injected into `CALLIOPE_CONTAINER=1` prompt so agents size builds to container cgroups instead of host `-j$(nproc)`, eliminating kernel OOM kills.
- **#630 (`1bf1cba`):** Soft-deadline-aware `shell` `timeout_ms` cap (`src/runtime/turn.ts`), explicit chunking recovery + `disableThinking` on repeated `length` continuations, and EOL Debian (`bullseye`) `archive.debian.org` fallback in Harbor `agent.py:install()`.

### Shipped Harness PRs (`v3.18.0` and `v3.18.1`)

- **#598:** Automatic loopback IDE MCP bridge and user HTTP MCP server connection.
- **#599:** Free-form `/goal` and `calliope goal` (unlimited rounds, multi-day quota/rate-limit waiting, `--verify`), Anthropic headless streaming, operator-only `CALLIOPE_SCOPE`.
- **#600:** Multimodal `read_file` (PNG/JPEG/GIF/WEBP + line slicing), per-call `shell` `timeout_ms` (up to 600s) + head/tail truncation, Anthropic stream idle watchdog.
- **#601:** Anthropic signed `thinking`/`redacted_thinking` block preservation, default `16384` streaming cap + `effort: 'low'`, workspace-first `BASE_PROMPT`, `0.1x`/`1.25x` prompt-cache cost discounting.
- **#602:** One-shot `disableThinking` recovery on empty pure-thinking `length` exhaustion.
- **#603:** Literal `$` replacement safety and line-number/snippet diagnostics in `edit_file`, partial stdout/stderr + `SIGKILL` on `shell` timeout, 80KB unsliced `read_file` guard.
- **#604:** Atomic multi-hunk `edit_file`, parallel headless tool execution, closed stdin / `DEBIAN_FRONTEND=noninteractive`, `--resume`, and `bench/agent-eval.mjs`.
- **#605:** Reproducible Harbor adapter (`bench/harbor/`) + pytest suite.
- **#606:** Anthropic 90s pure-thinking duration watchdog (`CALLIOPE_THINKING_TIMEOUT_MS`) and container execution-context note (`CALLIOPE_CONTAINER=1`, `CALLIOPE_SCOPE=/`).
- **#608:** Forward `disableThinking` in `src/providers/index.ts`, GA Anthropic `eager_input_streaming: true`, headless `onStreamReset`, OpenAI Responses default `medium` reasoning effort + headless streaming, `LOOP GUARD` edit-cycle false-positive fix, HTTP 400 image-rejection fallback + `toResponsesInput` string `image_url`, autonomous headless directive, `gpt-5*`/`o3`/`o4-mini` pricing + `cached_tokens`, multi-item Responses `\n\n` separation, and incremental usage telemetry.

---

## 2. Competitive Targets (Dec 2026 Landscape)

- **Harness-Bench (`harness-bench.ai`):** Evaluates harnesses across 10 models under identical task inputs, budgets, and scoring.
  - Current #1 overall native harness: **OpenCode (66.3)**.
  - Top general configuration: **OpenClaw + GPT-5.6 Sol (73.1)**.
  - Top multimodal configuration: **OpenClaw + GLM-5.3-Flash (76.7)**.
  - **Calliope target:** Beat **66.3** overall across native multi-model setups to take #1 overall harness.
- **Terminal-Bench (`tbench.ai`):**
  - Terminal-Bench 2.0 top scores: **80-85%** (GPT-5.5 84.7%, GPT-5.4 ~81.8%, Opus 4.7 / Gemini 3.1 Pro ~80.2%).
  - Terminal-Bench 4.0 / 4.1 (active hardened frontier board, 66 task families): **61-72%** (Claude Code, Codex CLI, Mini-SWE-Agent).
  - **Calliope target:** Match or beat Claude Code / Codex CLI / Mini-SWE-Agent on the exact same frontier models across the full native x86_64 task suite at lower per-task cost.

---

## 3. Phase 1: Core Harness Architecture Upgrades (COMPLETE: PRs #621, #622, #623, #626)

All 6 Phase 1 upgrades (`#613`-`#618`) are merged on `main` (`6a49de6`) with 12/12 CI green and live Harbor + `agent-eval` validation complete.

### 1.1 Stale Tool-Output Pruning & Structural Compaction (#613)
- **Problem observed:** On 30-45 iteration tasks (`circuit-fibsqrt` 1.02M input tokens / `$2.86`, `db-wal-recovery` 776k tokens / `$0.68`, `break-filter-js-from-html` 847k tokens / `$1.09`), verbose old `shell` and `read_file` outputs remain verbatim in conversation history, inflating cost and degrading late-turn reasoning.
- **Target files:** `src/auto-compressor.ts`, `src/runtime/turn.ts`, `src/ui/tool-output-cache.ts`.
- **Design:**
  - Keep the most recent `K` turns (e.g., last 6-8 tool turns) verbatim.
  - For older tool results exceeding a size threshold (e.g., >1.5 KB), replace the inline body sent to the provider with a compact structural stub: tool name, target/command, exit status, line/byte count, first/last 3 lines, and the retained `tool-output-cache` ID so the agent can re-inspect full output on demand without losing information.
  - Preserve Anthropic prompt-cache prefix stability (avoid mutating the early prefix on every single turn; prune in batched watermarks so cache hit rate stays >80%).
- **Acceptance criteria:** >=40% reduction in cumulative input tokens on 30+ iteration runs with zero regression on `bench/agent-eval.mjs` (12/12) and improved late-turn accuracy on `db-wal-recovery` / `circuit-fibsqrt`.

### 1.2 Pre-Completion Self-Verification Gate (#614)
- **Problem observed:** Multiple failures were "almost passed" 8/9 or off-by-one bugs where the model edited code and exited without verifying against the exact requirements or test runner (`adaptive-rejection-sampler` 8/9 signature mismatch, `db-wal-recovery` 5/7 missed WAL row, `count-dataset-tokens` off by 20, `break-filter-js-from-html` running `python test_outputs.py` instead of `pytest`).
- **Target files:** `src/runtime/turn.ts`, `src/headless.ts`.
- **Design:**
  - Track `mutatedSinceLastShellCheck` across each turn.
  - In autonomous headless mode (when no custom `completionCheck` host is attached and budget/time remains), if the model emits a final stop response after mutating workspace files without running a verification command since its last edit (or if its last verification command returned exit != 0 or empty output on a test file), inject one lightweight ephemeral verification turn asking it to run the real build/test check and confirm requirements before finalizing.
  - Cap at 1 automatic verification pass per run so it never loops or wastes budget on clean runs.
- **Acceptance criteria:** Unit tests verify 0 extra turns when a passing check ran after the last edit, and exactly 1 verification turn when edits went unverified.

### 1.3 Persistent PTY / Background Shell Session Tool (#615)
- **Problem observed:** One-shot `shell` commands cannot easily run interactive debuggers (`gdb`, REPLs), manage long-lived background servers alongside live test clients, or poll long builds without blocking on a single timeout.
- **Target files:** `src/tools.ts`, new `src/tools/shell-session.ts` (or equivalent module), `src/permissions/`.
- **Design:**
  - Add a clean persistent shell / background process tool (`shell_session` or `start`/`read`/`write`/`kill` actions on a lightweight managed PTY/child session) respecting existing `CALLIOPE_SCOPE`, permission tiers, and process-tree cleanup on cancellation/exit.
  - Keep the default one-shot `shell` tool fast and unchanged for ordinary commands; expose persistent sessions when background daemons, interactive tools, or non-blocking build polling are needed.
- **Acceptance criteria:** Full unit tests for interactive stdin/stdout round-trips, clean process-tree teardown on cancel/exit, and zero orphan processes in containers.

### 1.4 Adaptive Reasoning Effort & End-to-End Deadline Pacing (#616)
- **Problem observed:**
  - On `caffe-cifar-10`, `gpt-5.4` launched an unnecessary `make test -j2` with only 10 seconds left before Harbor's 1200s hard timeout because Calliope did not know the task deadline.
  - Fixed reasoning effort either under-thinks hard synthesis turns or over-spends tokens on simple file reads.
- **Target files:** `bench/harbor/src/calliope_harbor/agent.py`, `src/runtime/turn.ts`, `src/providers/anthropic.ts`, `src/providers/openai.ts`.
- **Design:**
  - Wire Harbor's trial agent execution timeout (minus a 60s safety margin) into Calliope's soft deadline / `--max-time` so `[BUDGET WRAP-UP]` fires 2-3 minutes before hard container kill, letting the agent skip optional steps and finalize the required artifact.
  - Add optional adaptive effort escalation: when a model triggers a `LOOP GUARD` or fails 2+ attempts on a task, automatically step up reasoning effort (`low` -> `medium` -> `high`) for the next turn when supported by live model metadata, and step back down once progress resumes.
- **Acceptance criteria:** Unit tests for Harbor timeout forwarding and adaptive effort escalation/de-escalation without violating bounded/counted admission contracts.

### 1.5 Four-Provider Live Parity (Anthropic, OpenAI, Google Gemini, OpenRouter/Open-Weights) (#617)
- **Problem observed:** Live benchmarking on OpenAI immediately exposed 6 adapter bugs (`reasoning_tokens: 0`, `toResponsesInput` image format, `cached_tokens`, `MODEL_PRICING`, multi-item text joining, 400 image rejection) that unit tests alone missed. Google Gemini, OpenRouter (GLM / DeepSeek / Qwen), and AWS Bedrock have not yet been live-benchmarked on Harbor.
- **Target files:** `src/providers/google.ts`, `src/providers/openrouter.ts`, `src/providers/bedrock.ts`, `src/providers/index.ts`, `src/types.ts`.
- **Design:**
  - Run a 10-task Terminal-Bench 2.0 sweep on **Google Gemini** (`google/gemini-2.5-pro` or latest live Gemini 3.x) and an open-weights frontier model via **OpenRouter** (e.g., `GLM-5.3-Flash` / `DeepSeek`).
  - Fix every provider-level gap exposed (thinking/reasoning defaults, thought-signature/block replay across tool turns, multimodal tool results, `cached_tokens` & pricing, streaming idle/reset retries, and tool-argument error recovery).
- **Acceptance criteria:** All 4 provider families complete 10-task Terminal-Bench 2.0 runs with 0 provider/harness crashes, accurate token/cache cost accounting, and competitive pass rates.

### 1.6 Opt-In Multi-Model Escalation / Council Mode (Differentiator) (#618)
- **Strict leaderboard hygiene:** Official single-model leaderboard runs MUST keep this OFF so every single-model score is 100% fair and apples-to-apples.
- **Product differentiator:** Add an opt-in `--escalate-model` / `--council` mode for real users (and a clearly labeled multi-model benchmark track) where:
  - Routine exploration uses a fast/cheap model,
  - Stuck turns (3+ loop-guard failures or model refusal on benign local test tasks) escalate to a configured secondary provider/model, and
  - Pre-completion verification can optionally be reviewed by an independent second model family.

---

## 4. Phase 2: Native x86_64 Validation & Full-Suite Runs (#619, In Progress)

1. **Done (`1bf1cba`, PRs `#629`-`#630`):** Provisioned an ephemeral native x86_64 Linux Docker runner (`e2-standard-16`), eliminated cgroup OOM kills and EOL Debian setup 404s, and completed **full 89-task Terminal-Bench 2.0 sweeps across 4 frontier models (356 trials, 0 infra/setup errors):** `google/gemini-3.1-pro-preview` **60/89 (67.4%, `$0.71`/task)**, `openai/gpt-5.4` **55/89 (61.8%, `$0.46`/task, 82.8% cache hit)**, `anthropic/claude-opus-4-6` (`medium`) **52/89 (58.4%, `$1.20`/task)**, and `anthropic/claude-sonnet-4-6` (`low`) **46/89 (51.7%, `$0.75`/task)**; 3-flagship union **71/89 (79.8%)**, 4-model union **72/89 (80.9%)**.
2. **Next (Phase 2.2, pre-release fixes surfaced by the 356 trajectories):**
   - Raise Anthropic's `16,384` default stream cap for adaptive-thinking models (recovers 4 Opus 4.6 `reason: "length"` aborts).
   - Prune stale multimodal base64 image blocks in `src/runtime/tool-pruning.ts` and session recovery snapshots (fixes `16 MiB` snapshot crash on `video-processing` and `$17.44` image-replay outlier on `extract-moves-from-video`).
   - Stabilize mid-session live-discovery transport-limit fingerprint checks (fixes Gemini `qemu-alpine-ssh` abort).
   - Tighten verification on cheap early-exit failures and validate `openai/gpt-5.4` (`high`) + `anthropic/claude-opus-4-6` (raised output cap) + OpenRouter open-weights + Terminal-Bench 4.x / Harness-Bench.
3. **Add a scheduled CI eval gate** running `bench/agent-eval.mjs` on `main` (nightly or pre-release) so regressions are caught automatically before tagging.

---

## 5. Phase 3: Public Launch & Leaderboard Submissions (#619)

Stay quiet publicly until Phase 1 and Phase 2 produce undeniable, third-party-verifiable numbers, then ship everything together:

1. **Cut a clean milestone release** (e.g., `v3.19.0` or `v4.0.0`) with all Phase 1 upgrades verified green across all 4 provider families.
2. **Submit official verified runs** to:
   - **`tbench.ai`** (Terminal-Bench 2.0 and 4.x leaderboards) and upstream `CalliopeAgent` to Harbor so anyone can run `harbor run -a calliope-cli`.
   - **`harness-bench.ai`** (multi-model harness leaderboard).
3. **Publish reproducible verification instructions:** Exact `harbor run` commands, pinned `@calliopelabs/cli` version, raw job artifacts/trajectories, and head-to-head cost + pass-rate tables so any developer can reproduce the results in one command.

---

## 6. Reproducible Commands

```bash
# 1. Local repeatable consistency suite (6 coding tasks x 2 runs)
node bench/agent-eval.mjs --model claude-sonnet-4-6 --runs 2 --concurrency 2

# 2. Pack a local candidate tarball for Harbor without touching npm
npm run build && npm pack --pack-destination bench/harbor

# 3. Run Terminal-Bench 2.0 via Harbor against a local candidate tarball
cd bench/harbor
uv run harbor run \
  -d terminal-bench@2.0 \
  -a calliope_harbor.agent:CalliopeAgent \
  --ak local_tarball=/abs/path/to/calliope-candidate.tgz \
  -m anthropic/claude-sonnet-4-6 \
  -l 20 -n 2 \
  --agent-setup-timeout-multiplier 2 \
  --job-name bench20-calliope-sonnet46

# 4. Run the same slice on OpenAI GPT-5.4 or Google Gemini
uv run harbor run \
  -d terminal-bench@2.0 \
  -a calliope_harbor.agent:CalliopeAgent \
  -m openai/gpt-5.4 \
  -l 20 -n 2 \
  --job-name bench20-calliope-gpt54

# 5. Re-run specific failed tasks only
uv run harbor run \
  -d terminal-bench@2.0 \
  --include-task-name circuit-fibsqrt \
  --include-task-name chess-best-move \
  -a calliope_harbor.agent:CalliopeAgent \
  -m openai/gpt-5.4 \
  -n 2 \
  --job-name targeted-validation
```
