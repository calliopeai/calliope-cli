# Ready-to-Run Harbor Benchmark Matrices

Run any preset below on an isolated native `x86_64` GCP or AWS runner with automatic Docker cleanup between runs and automatic VM stop on completion:

```bash
# 1. Hydrate runner (GCP with Cloud NAT + IAP SSH)
calliope-bench-facility --provider gcp --project calliopealpha --zone us-central1-a \
  --no-external-ip --disk-type pd-standard --ttl-hours 12 \
  hydrate --sync-env

# 2. Execute a matrix preset (auto-dehydrates when done or on error)
calliope-bench-facility --provider gcp --project calliopealpha --zone us-central1-a \
  --no-external-ip \
  matrix bench/harbor/matrices/tb2-v3194-flagship.json \
  --out-dir ./bench-results \
  --reset-between --clean-jobs --on-complete dehydrate

# 3. Render a GitHub-flavored Markdown leaderboard from exported archives
calliope-bench-facility scorecard --markdown ./bench-results/*.zip
```

## Available Presets

- `tb2-v3194-flagship.json` — Full 89-task Terminal-Bench 2.0 sweep across Gemini 3.1 Pro (`medium`), GPT-5.4, Claude Opus 4.6 (`medium`), and `--council` (Gemini + GPT-5.4 verify + Opus 4.6 escalate).
- `tb2-head-to-head.json` — Same-box Terminal-Bench 2.0 comparison of `calliope --council` against `claude-code`, `codex`, and `opencode`.
- `swebench-verified-50.json` — Fast 50-task SWE-bench Verified slice comparing single-model Gemini 3.1 Pro against `--council`.
