# Calliope CLI Harbor Benchmark Adapter

Harbor (`tbench.ai`) adapter for evaluating `@calliopelabs/cli` on Terminal-Bench 2.0, SWE-bench Verified, and other Harbor registry datasets.

## Setup

```bash
cd bench/harbor
uv sync
```

## Run a Terminal-Bench 2.0 smoke test

```bash
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY / GOOGLE_API_KEY / OPENROUTER_API_KEY

# Run 3 Terminal-Bench 2.0 tasks with Calliope CLI (published npm release)
uv run harbor run \
  -d terminal-bench@2.0 \
  -a calliope_harbor.agent:CalliopeAgent \
  -m anthropic/claude-sonnet-4-6 \
  -l 3 -n 2
```

## Head-to-head comparison against the reference harness

```bash
# Same tasks, same model, Terminal-Bench 2.0 reference agent (terminus-2)
uv run harbor run \
  -d terminal-bench@2.0 \
  -a terminus-2 \
  -m anthropic/claude-sonnet-4-6 \
  -l 10 -n 2
```

## Run SWE-bench Verified with the same adapter

```bash
uv run harbor run \
  -d swe-bench/swe-bench-verified \
  -a calliope_harbor.agent:CalliopeAgent \
  -m anthropic/claude-sonnet-4-6 \
  -l 5 -n 2
```

## Useful agent options (`--ak key=value`)

- `version=3.17.0`: pin a published `@calliopelabs/cli` npm version (default: `latest`).
- `local_tarball=/abs/path/to/calliopelabs-cli.tgz`: upload and install a local `npm pack` build inside each task container instead of pulling from npm.
- `reasoning_effort=low|medium|high` (or `--effort`): forward `--reasoning-effort` to Calliope CLI.
- `anthropic_default_effort=low|medium|high|max|off`: forward `CALLIOPE_ANTHROPIC_DEFAULT_EFFORT` inside the container.
- `anthropic_max_output_tokens=16384`: forward `CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS` inside the container.
- `max_cost=2.0`: hard USD spend cap per trial (`--max-cost`).
- `max_time=600`: hard wall-clock cap in seconds (`--max-time`).
- `max_retries=3`: retry count per tool/provider failure (`--max-retries`).

On Apple Silicon hosts running x86_64 Docker task images under Rosetta emulation, pass `--agent-setup-timeout-multiplier 2` so Node/npm installation never hits Harbor's default setup timer.

## Adapter tests

```bash
uv run --with pytest pytest -v tests/test_agent.py
```

## Baseline Results (`terminal-bench@2.0`)

See [docs/harness-benchmark-roadmap.md](../../docs/harness-benchmark-roadmap.md) for the full Phase 1-3 harness roadmap, competitive targets, and per-task diagnostics.

### Full 89-Task Native x86_64 Matrix (`1bf1cba`, PRs `#629`-`#630`, 356 trials, 0 infra/setup errors)

| Model | Effort | Pass Rate (89 tasks) | Total Cost | Avg / Task | Cache Hit |
|---|---|---:|---:|---:|---:|
| `google/gemini-3.1-pro-preview` | default | **60 / 89 (67.4%)** (`68.2%` ex-env `/app`) | `$63.08` | `$0.71` | 75.0% |
| `openai/gpt-5.4` | default `medium` | **55 / 89 (61.8%)** | **`$40.83`** | **`$0.46`** | **82.8%** |
| `anthropic/claude-opus-4-6` | `medium` | **52 / 89 (58.4%)** | `$106.72` | `$1.20` | 77.2% |
| `anthropic/claude-sonnet-4-6` | `low` | **46 / 89 (51.7%)** | `$66.89` | `$0.75` | 79.3% |

Cross-model union: **71 / 89 (79.8%)** across the 3 flagships, **72 / 89 (80.9%)** across all 4 models.

### Earlier 10-Task Slice (`-l 10`, identical tasks, macOS ARM64 Rosetta)

| Harness & Model | Pass Rate | Timeouts / Excs | Total Cost | Wall Time |
|---|---:|---:|---:|---:|
| Calliope CLI v1 (`eea1943`, `claude-sonnet-4-6`) | 4 / 10 (40%) | 4 | `$18.80` | - |
| Calliope CLI v4 (`a151c58`, `claude-sonnet-4-6`) | 5 / 10 (50%) | 2 | `$4.56` | 1h 07m |
| `terminus-2` (TB2 reference, `claude-sonnet-4-6`) | 5 / 10 (50%) | 4 | `$5.79` | 2h 05m |
| Calliope CLI v6 (`8b13b8f`, `claude-sonnet-4-6`) | 6 / 10 (60%) | 2 | `$3.74` | 1h 22m |
| Calliope CLI `v3.18.0` (`9f94ee2`, `openai/gpt-5.4`) | 4 / 10 (40%) | 2 | `$2.15`* | 1h 31m |
| **Calliope CLI `v3.18.1` (`2c16e13`, `openai/gpt-5.4`)** | **7 / 10 (70% eff.)** | **0 on re-run** | - | - |
| **Calliope CLI `v3.18.1` (`2c16e13`, `google/gemini-3.1-pro-preview`)** | **7 / 10 (70%)** | 1 | `$1.61`* (~`$4.07` true) | 1h 02m |

Phase 1 live validation (`6a49de6`, PRs `#621`-`#626`, closing `#613`-`#618`):
- `anthropic/claude-sonnet-4-6`: `db-wal-recovery` flipped from `0.0 -> 1.0` (28.2s, `$0.05`, 85.5% cache read) and `adaptive-rejection-sampler` passed `1.0` (`$0.41`, 85.3% cache read).
- `google/gemini-3.1-pro-preview`: `google/` prefix resolved cleanly, `n_cache_tokens` populated, and `chess-best-move` dropped from 248.6s / 21 iters / 295k input / 31.5k output to 94.6s (-62%) / 8 iters (-62%) / 88.9k input (-70%) / 11.2k output (-65%).

20-task Terminal-Bench 2.0 sweep (`-l 20`, `anthropic/claude-sonnet-4-6`, `v3.18.0` @ `9f94ee2`):
- **12 / 20 (60.0%)** overall (`$3.63` reported, 2h 22m), including **7 / 10 (70.0%)** on tasks #11-#20.

Repeatable local consistency suite (`node bench/agent-eval.mjs --model claude-sonnet-4-6 --runs 2`):
- **12 / 12 (100.0%)**, **6 / 6 tasks consistent**, 0 zero-output timeouts, `$1.115` total (`$0.093` avg/trial) on Phase 1 (`6a49de6`).
