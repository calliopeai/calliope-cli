"""Remote benchmark runner facility for Calliope CLI Harbor sweeps.

Provides a provider-pluggable lifecycle CLI (`hydrate`, `run`, `reset`,
`export`, `dehydrate`, `kill`, `scorecard`) supporting GCP (`gcloud`) and
AWS (`aws ec2`) native x86_64 Linux Docker runners. Designed for both human
operators and Astrolift Benchmark Factory automation (`--json` mode).
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time
from typing import Any, Callable, Sequence
import zipfile

FORMAT = "calliope-bench-facility/v1"
DEFAULT_REMOTE_WORKROOT = "~/calliope-bench"
DEFAULT_TTL_HOURS = 8
ALLOWED_SECRET_VARS = (
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
    "FIREWORKS_API_KEY",
)

AGENT_SPECS: dict[str, str] = {
    "calliope": "calliope_harbor.agent:CalliopeAgent",
    "claude-code": "claude-code",
    "codex": "codex",
    "opencode": "opencode",
    "terminus-2": "terminus-2",
}


@dataclass(frozen=True)
class RunnerConfig:
    provider: str = "gcp"
    name: str = "calliope-bench-runner"
    zone: str = "us-central1-a"
    project: str | None = None
    machine_type: str | None = None
    disk_gb: int = 200
    disk_type: str = "pd-ssd"
    spot: bool = True
    ttl_hours: int = DEFAULT_TTL_HOURS
    remote_workroot: str = DEFAULT_REMOTE_WORKROOT
    ssh_user: str | None = None
    ssh_key: str | None = None
    ami: str | None = None
    subnet_id: str | None = None
    security_group_id: str | None = None
    no_external_ip: bool = False

    @property
    def effective_machine_type(self) -> str:
        if self.machine_type:
            return self.machine_type
        return "e2-standard-16" if self.provider == "gcp" else "m7i.4xlarge"


@dataclass
class ExecResult:
    argv: list[str]
    returncode: int
    stdout: str
    stderr: str


RunnerFn = Callable[..., ExecResult]


def default_exec(argv: Sequence[str], *, input_text: str | None = None, check: bool = True) -> ExecResult:
    proc = subprocess.run(
        list(argv),
        input=input_text,
        text=True,
        capture_output=True,
        check=False,
    )
    res = ExecResult(list(argv), proc.returncode, proc.stdout, proc.stderr)
    if check and proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip()
        raise RuntimeError(f"Command failed ({proc.returncode}): {' '.join(argv)}\n{detail}")
    return res


def bootstrap_script(
    *,
    workroot: str,
    repo_url: str = "https://github.com/calliopeai/calliope-cli.git",
    ref: str = "main",
    ttl_hours: int = DEFAULT_TTL_HOURS,
) -> str:
    """Idempotent remote host bootstrap: Docker, uv, Node 24, Harbor checkout, TTL auto-shutdown."""
    q_repo = shlex.quote(repo_url)
    q_ref = shlex.quote(ref)
    ttl_minutes = max(30, int(ttl_hours) * 60)
    return "\n".join([
        "set -euo pipefail",
        f"WORKROOT={workroot}",
        'mkdir -p "$WORKROOT/jobs" "$WORKROOT/tarballs" "$WORKROOT/exports"',
        "if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then",
        "  sudo apt-get update -qq",
        "  sudo apt-get install -y -qq ca-certificates curl git zip unzip jq docker.io docker-compose-v2",
        "  sudo usermod -aG docker \"$USER\" || true",
        "  sudo systemctl enable --now docker",
        "fi",
        "if ! command -v uv >/dev/null 2>&1; then",
        "  curl -LsSf https://astral.sh/uv/install.sh | sh",
        "fi",
        'export PATH="$HOME/.local/bin:$PATH"',
        "if ! command -v node >/dev/null 2>&1; then",
        "  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -",
        "  sudo apt-get install -y -qq nodejs",
        "fi",
        'if [ ! -d "$WORKROOT/calliope-cli/.git" ]; then',
        f'  git clone --depth=1 --branch {q_ref} {q_repo} "$WORKROOT/calliope-cli"',
        "else",
        '  git -C "$WORKROOT/calliope-cli" fetch --depth=1 origin ' + q_ref,
        '  git -C "$WORKROOT/calliope-cli" checkout -f FETCH_HEAD',
        "fi",
        'cd "$WORKROOT/calliope-cli/bench/harbor" && uv sync --frozen || uv sync',
        # Auto-shutdown safety net so an idle runner never burns cloud spend overnight.
        f"sudo shutdown -c >/dev/null 2>&1 || true",
        f"sudo shutdown -h +{ttl_minutes} 'calliope-bench-facility TTL reached' >/dev/null 2>&1 || true",
        'echo "HYDRATED $(uname -m) $(nproc)cpu $(free -g | awk \'/Mem:/{print $2}\')GiB $(df -BG "$WORKROOT" | awk \'NR==2{print $4}\')free"',
    ])


def reset_script(*, workroot: str, clean_jobs: bool = False) -> str:
    """Between-run Docker and disk hygiene so multi-run sweeps never run out of disk."""
    lines = [
        "set -euo pipefail",
        f"WORKROOT={workroot}",
        "docker ps -aq | xargs -r docker rm -f >/dev/null 2>&1 || true",
        "docker system prune -af --volumes >/dev/null 2>&1 || true",
        "docker builder prune -af >/dev/null 2>&1 || true",
        "rm -rf /tmp/harbor-* /tmp/calliope-* 2>/dev/null || true",
    ]
    if clean_jobs:
        lines.append('rm -rf "$WORKROOT/jobs/"* "$WORKROOT/exports/"* 2>/dev/null || true')
    lines.append(
        'df -BG "$WORKROOT" | awk \'NR==2{printf "RESET_OK avail_gb=%s used_pct=%s\\n", $4, $5}\''
    )
    return "\n".join(lines)


def _bash_path(path: str) -> str:
    """Quote a remote path for bash while still allowing leading ~/ to expand via $HOME."""
    if path == "~":
        return '"$HOME"'
    if path.startswith("~/"):
        return f'"$HOME"/{shlex.quote(path[2:])}'
    return shlex.quote(path)


def build_harbor_command(
    *,
    workroot: str,
    dataset: str,
    agent: str,
    model: str,
    job_name: str,
    concurrency: int = 6,
    limit: int | None = None,
    include_tasks: Sequence[str] = (),
    tarball_remote_path: str | None = None,
    effort: str | None = None,
    council_verify_model: str | None = None,
    escalate_model: str | None = None,
) -> str:
    """Render the remote Harbor execution command sourcing the 0600 secrets file."""
    agent_spec = AGENT_SPECS.get(agent, agent)
    cmd_parts: list[str] = [
        "uv", "run", "harbor", "run",
        "-d", shlex.quote(dataset),
        "-a", shlex.quote(agent_spec),
        "-m", shlex.quote(model),
        "-n", shlex.quote(str(max(1, int(concurrency)))),
        "--jobs-dir", _bash_path(f"{workroot}/jobs"),
        "--job-name", shlex.quote(job_name),
        "--agent-setup-timeout-multiplier", "2",
        "--max-retries", "1",
        "--retry-include", "EnvironmentStartTimeoutError",
    ]
    if limit is not None and limit > 0:
        cmd_parts += ["-l", shlex.quote(str(int(limit)))]
    for task in include_tasks:
        cmd_parts += ["--include-task-name", shlex.quote(task)]
    if agent == "calliope":
        if tarball_remote_path:
            cmd_parts += ["--ak", shlex.quote(f"local_tarball={tarball_remote_path}")]
        if effort:
            cmd_parts += ["--ak", shlex.quote(f"reasoning_effort={effort}")]
        if council_verify_model:
            cmd_parts += ["--ak", shlex.quote(f"verify_model={council_verify_model}")]
        if escalate_model:
            cmd_parts += ["--ak", shlex.quote(f"escalate_model={escalate_model}")]

    env_exports: list[str] = []
    if effort:
        env_exports.append(f"export CALLIOPE_REASONING_EFFORT={shlex.quote(effort)}")
    if council_verify_model:
        env_exports.append(f"export CALLIOPE_VERIFY_MODEL={shlex.quote(council_verify_model)}")
    if escalate_model:
        env_exports.append(f"export CALLIOPE_ESCALATE_MODEL={shlex.quote(escalate_model)}")

    parts = [
        "set -euo pipefail",
        'export PATH="$HOME/.local/bin:$PATH"',
        f'if [ -f {workroot}/.env ]; then set -a; . {workroot}/.env; set +a; fi',
        *env_exports,
        f"cd {workroot}/calliope-cli/bench/harbor",
        " ".join(cmd_parts),
    ]
    return "\n".join(parts)


class CloudProvider:
    def create_or_start(self, cfg: RunnerConfig, run: RunnerFn, *, dry_run: bool = False) -> dict[str, Any]:
        raise NotImplementedError

    def ssh_exec(
        self,
        cfg: RunnerConfig,
        script: str,
        run: RunnerFn,
        *,
        input_text: str | None = None,
        dry_run: bool = False,
    ) -> ExecResult:
        raise NotImplementedError

    def upload(self, cfg: RunnerConfig, local_path: Path, remote_path: str, run: RunnerFn, *, dry_run: bool = False) -> ExecResult:
        raise NotImplementedError

    def download(self, cfg: RunnerConfig, remote_path: str, local_path: Path, run: RunnerFn, *, dry_run: bool = False) -> ExecResult:
        raise NotImplementedError

    def stop(self, cfg: RunnerConfig, run: RunnerFn, *, dry_run: bool = False) -> dict[str, Any]:
        raise NotImplementedError

    def destroy(self, cfg: RunnerConfig, run: RunnerFn, *, dry_run: bool = False) -> dict[str, Any]:
        raise NotImplementedError


class GcpProvider(CloudProvider):
    def _base(self, cfg: RunnerConfig) -> list[str]:
        base = ["gcloud", "compute"]
        if cfg.project:
            base += ["--project", cfg.project]
        return base

    def _region(self, cfg: RunnerConfig) -> str:
        parts = cfg.zone.split("-")
        return "-".join(parts[:-1]) if len(parts) >= 3 else cfg.zone

    def _ensure_cloud_nat(self, cfg: RunnerConfig, run: RunnerFn) -> dict[str, Any]:
        region = self._region(cfg)
        router = f"{cfg.name}-router"
        nat = f"{cfg.name}-nat"
        r_probe = run(self._base(cfg) + ["routers", "describe", router, "--region", region], check=False)
        if r_probe.returncode != 0:
            run(self._base(cfg) + ["routers", "create", router, "--network", "default", "--region", region])
        n_probe = run(
            self._base(cfg) + ["routers", "nats", "describe", nat, "--router", router, "--region", region],
            check=False,
        )
        if n_probe.returncode != 0:
            run(self._base(cfg) + [
                "routers", "nats", "create", nat,
                "--router", router,
                "--region", region,
                "--auto-allocate-nat-external-ips",
                "--nat-all-subnet-ip-ranges",
            ])
        return {"router": router, "nat": nat, "region": region}

    def create_or_start(self, cfg: RunnerConfig, run: RunnerFn, *, dry_run: bool = False) -> dict[str, Any]:
        desc = self._base(cfg) + [
            "instances", "describe", cfg.name, "--zone", cfg.zone, "--format=value(status)",
        ]
        if dry_run:
            create = self._create_argv(cfg)
            return {
                "action": "create_or_start",
                "dry_run": True,
                "argv": create,
                "no_external_ip": cfg.no_external_ip,
            }
        nat_info: dict[str, Any] | None = None
        if cfg.no_external_ip:
            nat_info = self._ensure_cloud_nat(cfg, run)
        probe = run(desc, check=False)
        status = probe.stdout.strip().upper()
        if probe.returncode == 0 and status == "RUNNING":
            return {"action": "already_running", "status": status, "cloud_nat": nat_info}
        if probe.returncode == 0 and status in ("TERMINATED", "STOPPED"):
            start = self._base(cfg) + ["instances", "start", cfg.name, "--zone", cfg.zone]
            run(start)
            return {"action": "started", "previous_status": status, "cloud_nat": nat_info}
        run(self._create_argv(cfg))
        return {"action": "created", "machine_type": cfg.effective_machine_type, "spot": cfg.spot, "cloud_nat": nat_info}

    def _create_argv(self, cfg: RunnerConfig) -> list[str]:
        argv = self._base(cfg) + [
            "instances", "create", cfg.name,
            "--zone", cfg.zone,
            "--machine-type", cfg.effective_machine_type,
            "--image-family", "ubuntu-2404-lts-amd64",
            "--image-project", "ubuntu-os-cloud",
            "--boot-disk-size", f"{cfg.disk_gb}GB",
            "--boot-disk-type", cfg.disk_type,
            "--labels", "purpose=calliope-bench-facility",
        ]
        if cfg.no_external_ip:
            argv += ["--no-address"]
        if cfg.spot:
            argv += ["--provisioning-model=SPOT", "--instance-termination-action=STOP"]
        return argv

    def ssh_exec(
        self,
        cfg: RunnerConfig,
        script: str,
        run: RunnerFn,
        *,
        input_text: str | None = None,
        dry_run: bool = False,
    ) -> ExecResult:
        target = f"{cfg.ssh_user}@{cfg.name}" if cfg.ssh_user else cfg.name
        argv = self._base(cfg) + ["ssh", target, "--zone", cfg.zone]
        if cfg.no_external_ip:
            argv += ["--tunnel-through-iap"]
        argv += [
            "--ssh-flag=-o", "--ssh-flag=ServerAliveInterval=30",
            "--ssh-flag=-o", "--ssh-flag=ServerAliveCountMax=6",
            "--command", f"bash -lc {shlex.quote(script)}",
        ]
        if dry_run:
            return ExecResult(argv, 0, "", "")
        return run(argv, input_text=input_text)

    def upload(self, cfg: RunnerConfig, local_path: Path, remote_path: str, run: RunnerFn, *, dry_run: bool = False) -> ExecResult:
        target = f"{cfg.ssh_user}@{cfg.name}" if cfg.ssh_user else cfg.name
        argv = self._base(cfg) + ["scp", "--zone", cfg.zone]
        if cfg.no_external_ip:
            argv += ["--tunnel-through-iap"]
        argv += [str(local_path), f"{target}:{remote_path}"]
        return ExecResult(argv, 0, "", "") if dry_run else run(argv)

    def download(self, cfg: RunnerConfig, remote_path: str, local_path: Path, run: RunnerFn, *, dry_run: bool = False) -> ExecResult:
        target = f"{cfg.ssh_user}@{cfg.name}" if cfg.ssh_user else cfg.name
        argv = self._base(cfg) + ["scp", "--zone", cfg.zone]
        if cfg.no_external_ip:
            argv += ["--tunnel-through-iap"]
        argv += [f"{target}:{remote_path}", str(local_path)]
        return ExecResult(argv, 0, "", "") if dry_run else run(argv)

    def stop(self, cfg: RunnerConfig, run: RunnerFn, *, dry_run: bool = False) -> dict[str, Any]:
        argv = self._base(cfg) + ["instances", "stop", cfg.name, "--zone", cfg.zone]
        if not dry_run:
            run(argv)
        return {"action": "dehydrated", "dry_run": dry_run, "argv": argv}

    def destroy(self, cfg: RunnerConfig, run: RunnerFn, *, dry_run: bool = False) -> dict[str, Any]:
        argv = self._base(cfg) + ["instances", "delete", cfg.name, "--zone", cfg.zone, "--quiet"]
        nat_router_deleted = False
        if not dry_run:
            run(argv)
            if cfg.no_external_ip:
                region = self._region(cfg)
                router = f"{cfg.name}-router"
                res = run(self._base(cfg) + ["routers", "delete", router, "--region", region, "--quiet"], check=False)
                nat_router_deleted = res.returncode == 0
        return {"action": "killed", "dry_run": dry_run, "argv": argv, "nat_router_deleted": nat_router_deleted}


class AwsProvider(CloudProvider):
    def _region(self, cfg: RunnerConfig) -> str:
        # Accept either region (us-west-2) or AZ (us-west-2a)
        if cfg.zone and cfg.zone[-1].isalpha() and cfg.zone[:-1].endswith(tuple("0123456789")):
            return cfg.zone[:-1]
        return cfg.zone or "us-west-2"

    def _find_instance(self, cfg: RunnerConfig, run: RunnerFn) -> tuple[str | None, str | None, str | None]:
        argv = [
            "aws", "ec2", "describe-instances",
            "--region", self._region(cfg),
            "--filters",
            f"Name=tag:Name,Values={cfg.name}",
            "Name=instance-state-name,Values=pending,running,stopping,stopped",
            "--query", "Reservations[0].Instances[0].[InstanceId,State.Name,PublicIpAddress]",
            "--output", "json",
        ]
        res = run(argv, check=False)
        if res.returncode != 0 or not res.stdout.strip():
            return None, None, None
        data = json.loads(res.stdout)
        if not data or data == [None, None, None]:
            return None, None, None
        return data[0], data[1], data[2]

    def create_or_start(self, cfg: RunnerConfig, run: RunnerFn, *, dry_run: bool = False) -> dict[str, Any]:
        region = self._region(cfg)
        if dry_run:
            return {"action": "create_or_start", "dry_run": True, "region": region, "machine_type": cfg.effective_machine_type}
        iid, state, ip = self._find_instance(cfg, run)
        if iid and state == "running":
            return {"action": "already_running", "instance_id": iid, "ip": ip}
        if iid and state == "stopped":
            run(["aws", "ec2", "start-instances", "--region", region, "--instance-ids", iid])
            run(["aws", "ec2", "wait", "instance-running", "--region", region, "--instance-ids", iid])
            return {"action": "started", "instance_id": iid}
        if not cfg.ami:
            raise ValueError("AWS hydrate requires --ami (e.g. Ubuntu 24.04 x86_64 AMI id)")
        argv = [
            "aws", "ec2", "run-instances",
            "--region", region,
            "--image-id", cfg.ami,
            "--instance-type", cfg.effective_machine_type,
            "--block-device-mappings",
            json.dumps([{"DeviceName": "/dev/sda1", "Ebs": {"VolumeSize": cfg.disk_gb, "VolumeType": "gp3", "DeleteOnTermination": True}}]),
            "--tag-specifications",
            f"ResourceType=instance,Tags=[{{Key=Name,Value={cfg.name}}},{{Key=Purpose,Value=calliope-bench-facility}}]",
            "--query", "Instances[0].InstanceId",
            "--output", "text",
        ]
        if cfg.spot:
            argv += ["--instance-market-options", '{"MarketType":"spot","SpotOptions":{"SpotInstanceType":"persistent","InstanceInterruptionBehavior":"stop"}}']
        if cfg.subnet_id:
            argv += ["--subnet-id", cfg.subnet_id]
        if cfg.security_group_id:
            argv += ["--security-group-ids", cfg.security_group_id]
        if cfg.ssh_key:
            argv += ["--key-name", Path(cfg.ssh_key).stem]
        iid = run(argv).stdout.strip()
        run(["aws", "ec2", "wait", "instance-running", "--region", region, "--instance-ids", iid])
        return {"action": "created", "instance_id": iid, "machine_type": cfg.effective_machine_type, "spot": cfg.spot}

    def _ssh_target(self, cfg: RunnerConfig, run: RunnerFn) -> tuple[list[str], str]:
        _, _, ip = self._find_instance(cfg, run)
        if not ip:
            raise RuntimeError(f"No running AWS instance named {cfg.name} with public IP in {self._region(cfg)}")
        opts = ["-o", "StrictHostKeyChecking=accept-new"]
        if cfg.ssh_key:
            opts += ["-i", cfg.ssh_key]
        user = cfg.ssh_user or "ubuntu"
        return opts, f"{user}@{ip}"

    def ssh_exec(
        self,
        cfg: RunnerConfig,
        script: str,
        run: RunnerFn,
        *,
        input_text: str | None = None,
        dry_run: bool = False,
    ) -> ExecResult:
        if dry_run:
            return ExecResult(["ssh", cfg.name, f"bash -lc {shlex.quote(script)}"], 0, "", "")
        opts, target = self._ssh_target(cfg, run)
        return run(["ssh", *opts, target, f"bash -lc {shlex.quote(script)}"], input_text=input_text)

    def upload(self, cfg: RunnerConfig, local_path: Path, remote_path: str, run: RunnerFn, *, dry_run: bool = False) -> ExecResult:
        if dry_run:
            return ExecResult(["scp", str(local_path), f"{cfg.name}:{remote_path}"], 0, "", "")
        opts, target = self._ssh_target(cfg, run)
        return run(["scp", *opts, str(local_path), f"{target}:{remote_path}"])

    def download(self, cfg: RunnerConfig, remote_path: str, local_path: Path, run: RunnerFn, *, dry_run: bool = False) -> ExecResult:
        if dry_run:
            return ExecResult(["scp", f"{cfg.name}:{remote_path}", str(local_path)], 0, "", "")
        opts, target = self._ssh_target(cfg, run)
        return run(["scp", *opts, f"{target}:{remote_path}", str(local_path)])

    def stop(self, cfg: RunnerConfig, run: RunnerFn, *, dry_run: bool = False) -> dict[str, Any]:
        region = self._region(cfg)
        if dry_run:
            return {"action": "dehydrated", "dry_run": True, "region": region}
        iid, _, _ = self._find_instance(cfg, run)
        if not iid:
            return {"action": "not_found", "region": region}
        run(["aws", "ec2", "stop-instances", "--region", region, "--instance-ids", iid])
        return {"action": "dehydrated", "instance_id": iid, "region": region}

    def destroy(self, cfg: RunnerConfig, run: RunnerFn, *, dry_run: bool = False) -> dict[str, Any]:
        region = self._region(cfg)
        if dry_run:
            return {"action": "killed", "dry_run": True, "region": region}
        iid, _, _ = self._find_instance(cfg, run)
        if not iid:
            return {"action": "not_found", "region": region}
        run(["aws", "ec2", "terminate-instances", "--region", region, "--instance-ids", iid])
        return {"action": "killed", "instance_id": iid, "region": region}


def provider_for(name: str) -> CloudProvider:
    if name == "gcp":
        return GcpProvider()
    if name == "aws":
        return AwsProvider()
    raise ValueError(f"Unsupported provider: {name!r} (expected 'gcp' or 'aws')")


def summarize_archive(zip_path: Path) -> dict[str, Any]:
    """Parse a Harbor benchmark .zip export into a structured scorecard row."""
    with zipfile.ZipFile(zip_path) as z:
        res_members = [n for n in z.namelist() if n.endswith("/result.json") and n.count("/") == 1]
        if not res_members:
            raise ValueError(f"No top-level result.json found in {zip_path}")
        root = res_members[0].split("/")[0]
        res = json.loads(z.read(f"{root}/result.json"))
        cfg = json.loads(z.read(f"{root}/config.json")) if f"{root}/config.json" in z.namelist() else {}

    st = res.get("stats") or {}
    evals = list((st.get("evals") or {}).values())
    ev = evals[0] if evals else {}
    tname = lambda x: x.rsplit("__", 1)[0]
    r1 = sorted({tname(x) for x in (ev.get("reward_stats", {}).get("reward", {}).get("1.0") or [])})
    r0 = sorted({tname(x) for x in (ev.get("reward_stats", {}).get("reward", {}).get("0.0") or [])})
    exc = {k: len(v) for k, v in (ev.get("exception_stats") or {}).items()}
    total = int(res.get("n_total_trials") or (len(r1) + len(r0)))
    cost = float(st.get("cost_usd") or 0.0)
    in_tok = int(st.get("n_input_tokens") or 0)
    cache_tok = int(st.get("n_cache_tokens") or 0)
    agents = cfg.get("agents") or [{}]
    return {
        "job": root,
        "archive": str(zip_path),
        "model": agents[0].get("model_name"),
        "agent": agents[0].get("import_path") or agents[0].get("name"),
        "concurrency": cfg.get("n_concurrent_trials"),
        "passed": len(r1),
        "failed": len(r0),
        "total": total,
        "pass_rate": round(len(r1) / total, 4) if total else 0.0,
        "cost_usd": round(cost, 4),
        "cost_per_pass_usd": round(cost / len(r1), 4) if r1 else None,
        "cache_hit_rate": round(cache_tok / in_tok, 4) if in_tok else 0.0,
        "exceptions": exc,
        "passed_tasks": r1,
    }


def build_scorecard(zip_paths: Sequence[Path]) -> dict[str, Any]:
    rows = [summarize_archive(p) for p in zip_paths]
    pass_sets = {r["job"]: set(r["passed_tasks"]) for r in rows}
    union = sorted(set().union(*pass_sets.values())) if pass_sets else []
    unique_wins: dict[str, list[str]] = {}
    for job, pset in pass_sets.items():
        others = set().union(*(s for j, s in pass_sets.items() if j != job)) if len(pass_sets) > 1 else set()
        unique_wins[job] = sorted(pset - others)
    total_tasks = max((r["total"] for r in rows), default=0)
    return {
        "format": FORMAT,
        "runs": [{k: v for k, v in r.items() if k != "passed_tasks"} for r in rows],
        "union_passed": len(union),
        "union_total": total_tasks,
        "union_pass_rate": round(len(union) / total_tasks, 4) if total_tasks else 0.0,
        "unique_wins": unique_wins,
    }


def format_scorecard_markdown(scorecard: dict[str, Any]) -> str:
    """Render a scorecard dict as a GitHub-flavored Markdown leaderboard table."""
    lines = [
        "| Job | Model | Agent | Pass Rate | Cost | $/Pass | Cache Hit | Timeouts/Crashes |",
        "|---|---|---|---:|---:|---:|---:|---|",
    ]
    for r in scorecard.get("runs") or []:
        pct = f"{100.0 * float(r.get('pass_rate') or 0.0):.2f}%"
        passed_str = f"**{r.get('passed', 0)}/{r.get('total', 0)} ({pct})**"
        cost_str = f"${float(r.get('cost_usd') or 0.0):.2f}"
        cpp = r.get("cost_per_pass_usd")
        cpp_str = f"${float(cpp):.2f}" if cpp is not None else "—"
        cache_str = f"{100.0 * float(r.get('cache_hit_rate') or 0.0):.1f}%"
        exc = r.get("exceptions") or {}
        exc_str = ", ".join(f"{k}:{v}" for k, v in sorted(exc.items())) if exc else "0"
        lines.append(
            f"| `{r.get('job', '')}` | `{r.get('model') or ''}` | `{r.get('agent') or ''}` | "
            f"{passed_str} | {cost_str} | {cpp_str} | {cache_str} | {exc_str} |"
        )
    up = scorecard.get("union_passed", 0)
    ut = scorecard.get("union_total", 0)
    ur = 100.0 * float(scorecard.get("union_pass_rate") or 0.0)
    lines.append("")
    lines.append(f"**Cross-Model Union:** **{up} / {ut} ({ur:.2f}%)**")
    unique = scorecard.get("unique_wins") or {}
    if any(unique.values()):
        lines.append("")
        lines.append("**Unique Wins:**")
        for job, tasks in unique.items():
            if tasks:
                lines.append(f"- `{job}` ({len(tasks)}): " + ", ".join(f"`{t}`" for t in tasks))
    return "\n".join(lines)


def collect_secret_env(env: dict[str, str] | None = None) -> str:
    source = os.environ if env is None else env
    lines = [f"{k}={shlex.quote(source[k])}" for k in ALLOWED_SECRET_VARS if source.get(k)]
    return "\n".join(lines) + ("\n" if lines else "")


def cmd_hydrate(args: argparse.Namespace, cfg: RunnerConfig, run: RunnerFn = default_exec) -> dict[str, Any]:
    prov = provider_for(cfg.provider)
    vm = prov.create_or_start(cfg, run, dry_run=args.dry_run)
    if not args.dry_run and vm.get("action") in ("created", "started"):
        for attempt in range(12):
            try:
                prov.ssh_exec(cfg, "true", run, dry_run=False)
                break
            except RuntimeError:
                if attempt == 11:
                    raise
                time.sleep(5)
    boot = prov.ssh_exec(
        cfg,
        bootstrap_script(workroot=cfg.remote_workroot, ref=args.ref, ttl_hours=cfg.ttl_hours),
        run,
        dry_run=args.dry_run,
    )
    uploaded_tarball: str | None = None
    if args.tarball:
        local_tb = Path(args.tarball).resolve()
        if not local_tb.is_file() and not args.dry_run:
            raise FileNotFoundError(f"Tarball not found: {local_tb}")
        uploaded_tarball = f"{cfg.remote_workroot}/tarballs/{local_tb.name}"
        prov.upload(cfg, local_tb, uploaded_tarball, run, dry_run=args.dry_run)
    secrets_synced = False
    if args.sync_env:
        env_blob = collect_secret_env()
        if env_blob:
            prov.ssh_exec(
                cfg,
                f"umask 077 && cat > {cfg.remote_workroot}/.env && chmod 600 {cfg.remote_workroot}/.env",
                run,
                input_text=env_blob,
                dry_run=args.dry_run,
            )
            secrets_synced = True
    return {
        "format": FORMAT,
        "command": "hydrate",
        "provider": cfg.provider,
        "runner": cfg.name,
        "vm": vm,
        "bootstrap_summary": boot.stdout.strip().splitlines()[-1] if boot.stdout.strip() else "",
        "tarball": uploaded_tarball,
        "secrets_synced": secrets_synced,
        "ttl_hours": cfg.ttl_hours,
    }


def _run_on_complete(
    action: str,
    cfg: RunnerConfig,
    run: RunnerFn,
    *,
    dry_run: bool = False,
) -> dict[str, Any] | None:
    if action == "dehydrate":
        return provider_for(cfg.provider).stop(cfg, run, dry_run=dry_run)
    if action == "kill":
        return provider_for(cfg.provider).destroy(cfg, run, dry_run=dry_run)
    return None


def cmd_run(args: argparse.Namespace, cfg: RunnerConfig, run: RunnerFn = default_exec) -> dict[str, Any]:
    prov = provider_for(cfg.provider)
    script = build_harbor_command(
        workroot=cfg.remote_workroot,
        dataset=args.dataset,
        agent=args.agent,
        model=args.model,
        job_name=args.job_name,
        concurrency=args.concurrency,
        limit=args.limit,
        include_tasks=args.include_task or (),
        tarball_remote_path=args.remote_tarball,
        effort=args.effort,
        council_verify_model=args.verify_model,
        escalate_model=args.escalate_model,
    )
    on_complete = getattr(args, "on_complete", "keep") or "keep"
    if getattr(args, "keep_warm", False):
        on_complete = "keep"
    cleanup: dict[str, Any] | None = None
    try:
        res = prov.ssh_exec(cfg, script, run, dry_run=args.dry_run)
    finally:
        if on_complete != "keep":
            cleanup = _run_on_complete(on_complete, cfg, run, dry_run=args.dry_run)
    return {
        "format": FORMAT,
        "command": "run",
        "job_name": args.job_name,
        "dataset": args.dataset,
        "agent": args.agent,
        "model": args.model,
        "keep_warm": bool(args.keep_warm),
        "on_complete": on_complete,
        "cleanup": cleanup,
        "dry_run": bool(args.dry_run),
        "returncode": res.returncode,
    }


def cmd_reset(args: argparse.Namespace, cfg: RunnerConfig, run: RunnerFn = default_exec) -> dict[str, Any]:
    prov = provider_for(cfg.provider)
    res = prov.ssh_exec(cfg, reset_script(workroot=cfg.remote_workroot, clean_jobs=args.clean_jobs), run, dry_run=args.dry_run)
    return {
        "format": FORMAT,
        "command": "reset",
        "clean_jobs": bool(args.clean_jobs),
        "dry_run": bool(args.dry_run),
        "status": res.stdout.strip().splitlines()[-1] if res.stdout.strip() else "dry_run",
    }


def cmd_export(args: argparse.Namespace, cfg: RunnerConfig, run: RunnerFn = default_exec) -> dict[str, Any]:
    prov = provider_for(cfg.provider)
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    remote_zip = f"{cfg.remote_workroot}/exports/{args.job_name}.zip"
    zip_script = (
        "set -euo pipefail\n"
        f"cd {_bash_path(f'{cfg.remote_workroot}/jobs')}\n"
        f"zip -qr {_bash_path(remote_zip)} {shlex.quote(args.job_name)}"
    )
    prov.ssh_exec(cfg, zip_script, run, dry_run=args.dry_run)
    local_zip = out_dir / f"{args.job_name}.zip"
    prov.download(cfg, remote_zip, local_zip, run, dry_run=args.dry_run)
    summary = summarize_archive(local_zip) if (not args.dry_run and local_zip.is_file()) else None
    return {
        "format": FORMAT,
        "command": "export",
        "job_name": args.job_name,
        "local_archive": str(local_zip),
        "dry_run": bool(args.dry_run),
        "summary": summary,
    }


def cmd_dehydrate(args: argparse.Namespace, cfg: RunnerConfig, run: RunnerFn = default_exec) -> dict[str, Any]:
    prov = provider_for(cfg.provider)
    out = prov.stop(cfg, run, dry_run=args.dry_run)
    return {"format": FORMAT, "command": "dehydrate", "provider": cfg.provider, "runner": cfg.name, **out}


def cmd_kill(args: argparse.Namespace, cfg: RunnerConfig, run: RunnerFn = default_exec) -> dict[str, Any]:
    prov = provider_for(cfg.provider)
    out = prov.destroy(cfg, run, dry_run=args.dry_run)
    return {"format": FORMAT, "command": "kill", "provider": cfg.provider, "runner": cfg.name, **out}


def cmd_matrix(args: argparse.Namespace, cfg: RunnerConfig, run: RunnerFn = default_exec) -> dict[str, Any]:
    """Execute a JSON matrix of Harbor runs sequentially with optional export, reset, and auto-cleanup."""
    specs = json.loads(Path(args.matrix_file).read_text(encoding="utf-8"))
    if not isinstance(specs, list) or not specs:
        raise ValueError("Matrix JSON must be a non-empty list of run specs")
    on_complete = getattr(args, "on_complete", "dehydrate") or "dehydrate"
    results: list[dict[str, Any]] = []
    exported_archives: list[Path] = []
    cleanup: dict[str, Any] | None = None
    try:
        for idx, spec in enumerate(specs):
            if not isinstance(spec, dict) or not spec.get("model") or not spec.get("job_name"):
                raise ValueError(f"Matrix entry #{idx} requires 'model' and 'job_name'")
            run_ns = argparse.Namespace(
                dataset=spec.get("dataset", "terminal-bench@2.0"),
                agent=spec.get("agent", "calliope"),
                model=spec["model"],
                job_name=spec["job_name"],
                concurrency=int(spec.get("concurrency", 6)),
                limit=spec.get("limit"),
                include_task=spec.get("include_tasks") or [],
                remote_tarball=spec.get("remote_tarball"),
                effort=spec.get("effort"),
                verify_model=spec.get("verify_model"),
                escalate_model=spec.get("escalate_model"),
                keep_warm=True,
                on_complete="keep",
                dry_run=args.dry_run,
            )
            run_out = cmd_run(run_ns, cfg, run=run)
            exp_ns = argparse.Namespace(job_name=spec["job_name"], out_dir=args.out_dir, dry_run=args.dry_run)
            exp_out = cmd_export(exp_ns, cfg, run=run)
            archive = Path(exp_out["local_archive"])
            if archive.is_file():
                exported_archives.append(archive)
            reset_out = None
            if args.reset_between and idx < len(specs) - 1:
                rst_ns = argparse.Namespace(clean_jobs=bool(args.clean_jobs), dry_run=args.dry_run)
                reset_out = cmd_reset(rst_ns, cfg, run=run)
            results.append({"run": run_out, "export": exp_out, "reset": reset_out})
    finally:
        if on_complete != "keep":
            cleanup = _run_on_complete(on_complete, cfg, run, dry_run=args.dry_run)
    scorecard = build_scorecard(exported_archives) if exported_archives else None
    return {
        "format": FORMAT,
        "command": "matrix",
        "dry_run": bool(args.dry_run),
        "on_complete": on_complete,
        "cleanup": cleanup,
        "count": len(results),
        "results": results,
        "scorecard": scorecard,
    }


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Calliope CLI remote benchmark facility (GCP & AWS)")
    p.add_argument("--provider", choices=("gcp", "aws"), default="gcp")
    p.add_argument("--name", default="calliope-bench-runner")
    p.add_argument("--zone", default="us-central1-a")
    p.add_argument("--project", default=None)
    p.add_argument("--machine-type", default=None)
    p.add_argument("--disk-gb", type=int, default=200)
    p.add_argument("--disk-type", default="pd-ssd", help="GCP boot disk type (e.g. pd-ssd, pd-standard)")
    p.add_argument("--on-demand", action="store_true", help="Use on-demand instead of spot/preemptible")
    p.add_argument("--ttl-hours", type=int, default=DEFAULT_TTL_HOURS)
    p.add_argument("--ssh-user", default=None)
    p.add_argument("--ssh-key", default=None)
    p.add_argument("--ami", default=None)
    p.add_argument("--subnet-id", default=None)
    p.add_argument("--security-group-id", default=None)
    p.add_argument(
        "--no-external-ip",
        action="store_true",
        help="GCP: create VM without external IP (uses Cloud NAT + IAP SSH tunnel)",
    )
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--json", action="store_true", dest="as_json")

    sub = p.add_subparsers(dest="command", required=True)

    h = sub.add_parser("hydrate", help="Provision/start VM, install Docker/uv/Harbor, sync secrets & TTL")
    h.add_argument("--ref", default="main")
    h.add_argument("--tarball", default=None, help="Local @calliopelabs/cli .tgz to upload")
    h.add_argument("--sync-env", action="store_true", help="Copy local provider API keys to remote 0600 .env")

    r = sub.add_parser("run", help="Run a Harbor benchmark sweep on the hydrated runner")
    r.add_argument("--dataset", default="terminal-bench@2.0")
    r.add_argument("--agent", default="calliope")
    r.add_argument("--model", required=True)
    r.add_argument("--job-name", required=True)
    r.add_argument("--concurrency", "-n", type=int, default=6)
    r.add_argument("--limit", "-l", type=int, default=None)
    r.add_argument("--include-task", action="append", default=[])
    r.add_argument("--remote-tarball", default=None)
    r.add_argument("--effort", default=None)
    r.add_argument("--verify-model", default=None)
    r.add_argument("--escalate-model", default=None)
    r.add_argument("--keep-warm", action="store_true")
    r.add_argument(
        "--on-complete",
        choices=("keep", "dehydrate", "kill"),
        default="keep",
        help="Auto-cleanup action after run finishes or fails (default: keep)",
    )

    rs = sub.add_parser("reset", help="Prune Docker images/volumes/cache between runs")
    rs.add_argument("--clean-jobs", action="store_true", help="Also remove remote job & export dirs")

    ex = sub.add_parser("export", help="Zip and pull finished Harbor job results + scorecard")
    ex.add_argument("--job-name", required=True)
    ex.add_argument("--out-dir", default="./results")

    sub.add_parser("dehydrate", help="Stop VM while preserving warm disk for fast re-hydration")
    sub.add_parser("kill", help="Permanently delete VM and ephemeral disk")

    sc = sub.add_parser("scorecard", help="Compare one or more exported Harbor .zip archives locally")
    sc.add_argument("archives", nargs="+")
    sc.add_argument("--markdown", action="store_true", help="Render a GitHub-flavored Markdown leaderboard table")

    mx = sub.add_parser("matrix", help="Run a JSON matrix of benchmark sweeps sequentially on the hydrated runner")
    mx.add_argument("matrix_file", help="Path to JSON array of run specs")
    mx.add_argument("--out-dir", default="./results")
    mx.add_argument("--reset-between", action="store_true", help="Run Docker/disk reset between matrix entries")
    mx.add_argument("--clean-jobs", action="store_true", help="Also clear remote job dirs during --reset-between")
    mx.add_argument(
        "--on-complete",
        choices=("keep", "dehydrate", "kill"),
        default="dehydrate",
        help="Auto-cleanup action when matrix finishes or fails (default: dehydrate)",
    )

    return p


def main(argv: Sequence[str] | None = None, *, run: RunnerFn = default_exec) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "scorecard":
        report = build_scorecard([Path(a) for a in args.archives])
        if args.markdown:
            print(format_scorecard_markdown(report))
        else:
            print(json.dumps(report, indent=2))
        return 0

    cfg = RunnerConfig(
        provider=args.provider,
        name=args.name,
        zone=args.zone,
        project=args.project,
        machine_type=args.machine_type,
        disk_gb=args.disk_gb,
        disk_type=args.disk_type,
        spot=not args.on_demand,
        ttl_hours=args.ttl_hours,
        ssh_user=args.ssh_user,
        ssh_key=args.ssh_key,
        ami=args.ami,
        subnet_id=args.subnet_id,
        security_group_id=args.security_group_id,
        no_external_ip=args.no_external_ip,
    )
    handlers = {
        "hydrate": cmd_hydrate,
        "run": cmd_run,
        "reset": cmd_reset,
        "export": cmd_export,
        "dehydrate": cmd_dehydrate,
        "kill": cmd_kill,
        "matrix": cmd_matrix,
    }
    report = handlers[args.command](args, cfg, run=run)
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
