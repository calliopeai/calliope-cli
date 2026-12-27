"""Unit tests for the Calliope remote benchmark runner facility."""
from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest
import zipfile

from calliope_harbor import facility


def _make_fake_archive(path: Path, job: str, model: str, passed: list[str], failed: list[str], cost: float) -> Path:
    with zipfile.ZipFile(path, "w") as z:
        z.writestr(
            f"{job}/config.json",
            json.dumps({
                "n_concurrent_trials": 6,
                "agents": [{"import_path": "calliope_harbor:CalliopeAgent", "model_name": model}],
            }),
        )
        z.writestr(
            f"{job}/result.json",
            json.dumps({
                "n_total_trials": len(passed) + len(failed),
                "stats": {
                    "n_input_tokens": 1_000_000,
                    "n_cache_tokens": 800_000,
                    "cost_usd": cost,
                    "evals": {
                        "eval": {
                            "n_trials": len(passed) + len(failed),
                            "reward_stats": {
                                "reward": {
                                    "1.0": [f"{t}__abc" for t in passed],
                                    "0.0": [f"{t}__def" for t in failed],
                                }
                            },
                            "exception_stats": {"AgentTimeoutError": [f"{failed[0]}__def"] if failed else []},
                        }
                    },
                },
            }),
        )
    return path


class FacilityTests(unittest.TestCase):
    def test_bootstrap_and_reset_scripts_include_ttl_and_docker_prune(self):
        boot = facility.bootstrap_script(workroot="~/bench", ref="v3.19.2", ttl_hours=6)
        self.assertIn("shutdown -h +360", boot)
        self.assertIn("v3.19.2", boot)
        self.assertIn("docker.io", boot)

        rst = facility.reset_script(workroot="~/bench", clean_jobs=True)
        self.assertIn("docker system prune -af --volumes", rst)
        self.assertIn('rm -rf "$WORKROOT/jobs/"*', rst)

    def test_build_harbor_command_supports_effort_council_and_tarball(self):
        cmd = facility.build_harbor_command(
            workroot="~/bench",
            dataset="terminal-bench@2.0",
            agent="calliope",
            model="openai/gpt-5.4",
            job_name="tb2-v3192-gpt54",
            concurrency=6,
            include_tasks=["circuit-fibsqrt", "video-processing"],
            tarball_remote_path="~/bench/tarballs/cli.tgz",
            effort="high",
            council_verify_model="google/gemini-3.1-pro-preview",
            escalate_model="anthropic/claude-opus-4-6",
        )
        self.assertIn("calliope_harbor.agent:CalliopeAgent", cmd)
        self.assertIn("reasoning_effort=high", cmd)
        self.assertIn("verify_model=google/gemini-3.1-pro-preview", cmd)
        self.assertIn("escalate_model=anthropic/claude-opus-4-6", cmd)
        self.assertIn("CALLIOPE_REASONING_EFFORT=high", cmd)
        self.assertIn("CALLIOPE_VERIFY_MODEL=google/gemini-3.1-pro-preview", cmd)
        self.assertIn("CALLIOPE_ESCALATE_MODEL=anthropic/claude-opus-4-6", cmd)
        self.assertIn("--max-retries 1", cmd)
        self.assertIn("--include-task-name circuit-fibsqrt", cmd)
        self.assertIn("local_tarball=~/bench/tarballs/cli.tgz", cmd)

    def test_gcp_hydrate_run_reset_dehydrate_kill_dry_run(self):
        calls: list[list[str]] = []

        def fake_exec(argv, *, input_text=None, check=True):
            calls.append(list(argv))
            return facility.ExecResult(list(argv), 0, "HYDRATED x86_64 16cpu 62GiB 180Gfree\n", "")

        for sub in (
            ["--provider", "gcp", "--dry-run", "hydrate", "--ref", "v3.19.2"],
            ["--provider", "gcp", "--dry-run", "run", "--model", "openai/gpt-5.4", "--job-name", "j1"],
            ["--provider", "gcp", "--dry-run", "reset", "--clean-jobs"],
            ["--provider", "gcp", "--dry-run", "dehydrate"],
            ["--provider", "gcp", "--dry-run", "kill"],
            ["--provider", "aws", "--zone", "us-west-2a", "--dry-run", "hydrate"],
            ["--provider", "aws", "--zone", "us-west-2a", "--dry-run", "dehydrate"],
            ["--provider", "aws", "--zone", "us-west-2a", "--dry-run", "kill"],
        ):
            self.assertEqual(facility.main(sub, run=fake_exec), 0)
        # Dry run never invokes subprocesses
        self.assertEqual(calls, [])

    def test_scorecard_aggregates_archives_and_computes_union_and_unique_wins(self):
        with tempfile.TemporaryDirectory() as td:
            p1 = _make_fake_archive(Path(td) / "a.zip", "run-gemini", "google/gemini-3.1-pro-preview", ["t1", "t2"], ["t3"], 10.0)
            p2 = _make_fake_archive(Path(td) / "b.zip", "run-gpt54", "openai/gpt-5.4", ["t2", "t3"], ["t1"], 6.0)
            sc = facility.build_scorecard([p1, p2])
            self.assertEqual(sc["union_passed"], 3)
            self.assertEqual(sc["union_total"], 3)
            self.assertEqual(sc["union_pass_rate"], 1.0)
            self.assertEqual(sc["unique_wins"]["run-gemini"], ["t1"])
            self.assertEqual(sc["unique_wins"]["run-gpt54"], ["t3"])
            self.assertEqual(sc["runs"][0]["cache_hit_rate"], 0.8)
            self.assertEqual(sc["runs"][1]["cost_per_pass_usd"], 3.0)
            md = facility.format_scorecard_markdown(sc)
            self.assertIn("| `run-gemini` | `google/gemini-3.1-pro-preview` |", md)
            self.assertIn("**Cross-Model Union:** **3 / 3 (100.00%)**", md)
            self.assertIn("`run-gpt54` (1): `t3`", md)

    def test_matrix_dry_run_executes_all_specs_and_resets_between(self):
        with tempfile.TemporaryDirectory() as td:
            mpath = Path(td) / "matrix.json"
            mpath.write_text(
                json.dumps([
                    {"dataset": "terminal-bench@2.0", "agent": "calliope", "model": "openai/gpt-5.4", "job_name": "m1", "effort": "high"},
                    {"dataset": "terminal-bench@2.0", "agent": "claude-code", "model": "anthropic/claude-opus-4-6", "job_name": "m2"},
                ]),
                encoding="utf-8",
            )
            calls: list[list[str]] = []

            def fake_exec(argv, *, input_text=None, check=True):
                calls.append(list(argv))
                return facility.ExecResult(list(argv), 0, "", "")

            rc = facility.main(
                ["--provider", "gcp", "--dry-run", "matrix", str(mpath), "--out-dir", td, "--reset-between", "--on-complete", "kill"],
                run=fake_exec,
            )
            self.assertEqual(rc, 0)
            self.assertEqual(calls, [])

            # Verify --on-complete runs even if a matrix entry raises during execution
            cleanup_calls: list[list[str]] = []

            def failing_exec(argv, *, input_text=None, check=True):
                cleanup_calls.append(list(argv))
                if "ssh" in argv:
                    raise RuntimeError("simulated ssh failure")
                return facility.ExecResult(list(argv), 0, "", "")

            with self.assertRaises(RuntimeError):
                facility.main(
                    ["--provider", "gcp", "matrix", str(mpath), "--out-dir", td, "--on-complete", "dehydrate"],
                    run=failing_exec,
                )
            self.assertTrue(any("stop" in c for c in cleanup_calls))

    def test_gcp_no_external_ip_uses_iap_and_cloud_nat(self):
        calls: list[list[str]] = []

        def fake_exec(argv, *, input_text=None, check=True):
            calls.append(list(argv))
            if "describe" in argv:
                return facility.ExecResult(list(argv), 1, "", "not found")
            return facility.ExecResult(list(argv), 0, "HYDRATED x86_64 16cpu 62GiB 180Gfree\n", "")

        rc = facility.main(
            [
                "--provider", "gcp",
                "--project", "calliopealpha",
                "--zone", "us-central1-a",
                "--no-external-ip",
                "hydrate",
            ],
            run=fake_exec,
        )
        self.assertEqual(rc, 0)
        self.assertTrue(any("routers" in c and "create" in c and "calliope-bench-runner-router" in c for c in calls))
        self.assertTrue(any("nats" in c and "create" in c and "calliope-bench-runner-nat" in c for c in calls))
        self.assertTrue(any("instances" in c and "create" in c and "--no-address" in c for c in calls))
        self.assertTrue(any("ssh" in c and "--tunnel-through-iap" in c for c in calls))

        calls.clear()
        rc = facility.main(
            [
                "--provider", "gcp",
                "--project", "calliopealpha",
                "--zone", "us-central1-a",
                "--no-external-ip",
                "kill",
            ],
            run=fake_exec,
        )
        self.assertEqual(rc, 0)
        self.assertTrue(any("routers" in c and "delete" in c and "calliope-bench-runner-router" in c for c in calls))

    def test_shipped_matrix_presets_validate_in_dry_run(self):
        matrices_dir = Path(__file__).resolve().parents[1] / "matrices"
        preset_files = sorted(matrices_dir.glob("*.json"))
        self.assertGreaterEqual(len(preset_files), 3)
        with tempfile.TemporaryDirectory() as td:
            for preset in preset_files:
                specs = json.loads(preset.read_text(encoding="utf-8"))
                self.assertIsInstance(specs, list)
                self.assertGreater(len(specs), 0)
                rc = facility.main(
                    ["--provider", "gcp", "--dry-run", "matrix", str(preset), "--out-dir", td, "--reset-between"],
                    run=lambda argv, *, input_text=None, check=True: facility.ExecResult(list(argv), 0, "", ""),
                )
                self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
