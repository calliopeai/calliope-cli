"""Unit tests for the Calliope CLI Harbor installed-agent adapter."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from harbor.models.agent.context import AgentContext
from harbor.models.model_api_format import ModelApiFormat

from calliope_harbor.agent import CalliopeAgent


def _make_agent(tmp_path: Path, **kwargs) -> CalliopeAgent:
    return CalliopeAgent(
        logs_dir=tmp_path,
        model_name=kwargs.pop("model_name", "anthropic/claude-sonnet-4-6"),
        **kwargs,
    )


def test_parse_version_strips_prefixes(tmp_path: Path) -> None:
    agent = _make_agent(tmp_path)
    assert agent.parse_version("calliope v3.17.0\n") == "3.17.0"
    assert agent.parse_version("calliope 3.17.0") == "3.17.0"
    assert agent.parse_version("v3.17.0") == "3.17.0"
    assert agent.parse_version("3.17.0") == "3.17.0"


def test_resolve_provider_and_env_forwards_options(tmp_path: Path) -> None:
    agent = _make_agent(
        tmp_path,
        anthropic_default_effort="medium",
        anthropic_max_output_tokens=32768,
    )
    access = SimpleNamespace(
        provider="anthropic",
        api_key="sk-test",
        execution_base_url=None,
        model_api_format=ModelApiFormat.ANTHROPIC_MESSAGES,
        env={},
    )
    provider, model_id, env = agent._resolve_provider_and_env(access)  # type: ignore[arg-type]
    assert provider == "anthropic"
    assert model_id == "claude-sonnet-4-6"
    assert env["ANTHROPIC_API_KEY"] == "sk-test"
    assert env["CALLIOPE_CONTAINER"] == "1"
    assert env["CALLIOPE_PERMISSION_MODE"] == "auto"
    assert env["CALLIOPE_SCOPE"] == "/"
    assert env["CALLIOPE_ANTHROPIC_DEFAULT_EFFORT"] == "medium"
    assert env["CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS"] == "32768"


def test_populate_context_post_run_builds_valid_atif_trajectory(tmp_path: Path) -> None:
    agent = _make_agent(tmp_path)
    events = [
        {"type": "status", "timestamp": "2026-12-12T00:00:00Z", "data": {"sessionId": "sess-1"}},
        {
            "type": "tool_call",
            "timestamp": "2026-12-12T00:00:01Z",
            "data": {"id": "tc-1", "name": "shell", "arguments": {"command": "ls"}},
        },
        {
            "type": "tool_result",
            "timestamp": "2026-12-12T00:00:02Z",
            "data": {"toolCallId": "tc-1", "name": "shell", "result": "README.md\n", "isError": False},
        },
        {
            "type": "message",
            "timestamp": "2026-12-12T00:00:03Z",
            "data": {"role": "assistant", "content": "Done."},
        },
        {
            "type": "done",
            "timestamp": "2026-12-12T00:00:04Z",
            "data": {"costUsd": 0.125, "inputTokens": 1200, "outputTokens": 300},
        },
    ]
    (tmp_path / "calliope.jsonl").write_text(
        "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
    )

    ctx = AgentContext()
    agent.populate_context_post_run(ctx)

    assert ctx.cost_usd == 0.125
    assert ctx.n_input_tokens == 1200
    assert ctx.n_output_tokens == 300

    traj_path = tmp_path / "trajectory.json"
    assert traj_path.is_file()
    traj = json.loads(traj_path.read_text(encoding="utf-8"))
    assert traj["session_id"] == "sess-1"
    assert len(traj["steps"]) == 2
    assert traj["steps"][0]["tool_calls"][0]["tool_call_id"] == "tc-1"
    assert traj["steps"][0]["observation"]["results"][0]["source_call_id"] == "tc-1"


def test_populate_context_post_run_skips_empty_steps(tmp_path: Path) -> None:
    agent = _make_agent(tmp_path)
    (tmp_path / "calliope.jsonl").write_text(
        json.dumps({"type": "status", "timestamp": "2026-12-12T00:00:00Z", "data": {"message": "init"}}) + "\n",
        encoding="utf-8",
    )
    ctx = AgentContext()
    agent.populate_context_post_run(ctx)
    assert not (tmp_path / "trajectory.json").exists()


def test_infer_soft_deadline_from_task_toml_and_override(tmp_path: Path) -> None:
    task_dir = tmp_path / "sample-task"
    task_dir.mkdir()
    (task_dir / "task.toml").write_text("[agent]\ntimeout_sec = 900.0\n", encoding="utf-8")

    trial_dir = tmp_path / "trial"
    logs_dir = trial_dir / "agent"
    logs_dir.mkdir(parents=True)
    (trial_dir / "config.json").write_text(
        json.dumps({"task": {"path": str(task_dir)}, "agent": {"override_timeout_sec": None}, "timeout_multiplier": 1.0}),
        encoding="utf-8",
    )
    agent = _make_agent(logs_dir)
    assert agent._infer_soft_deadline_sec() == 840

    agent_override = _make_agent(logs_dir, soft_deadline_sec=300)
    assert agent_override._infer_soft_deadline_sec() == 300


def test_resolve_google_prefix_and_cache_tokens(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("GOOGLE_API_KEY", "goog-secret")
    agent = _make_agent(tmp_path, model_name="google/gemini-3.1-pro-preview")
    # When LiteLLM does not recognize the provider prefix, Harbor leaves provider=None
    # and may populate api_key with an unrelated fallback key (e.g. OPENAI_API_KEY).
    access = SimpleNamespace(
        provider=None,
        api_key="sk-unrelated-openai-fallback",
        execution_base_url=None,
        model_api_format=None,
        env={"OPENAI_API_KEY": "sk-unrelated-openai-fallback"},
    )
    provider, model_id, env = agent._resolve_provider_and_env(access)  # type: ignore[arg-type]
    assert provider == "google"
    assert model_id == "gemini-3.1-pro-preview"
    assert env["GOOGLE_API_KEY"] == "goog-secret"

    events = [
        {"type": "done", "timestamp": "2026-12-14T00:00:01Z", "data": {
            "costUsd": 0.42, "inputTokens": 50000, "outputTokens": 2000, "cacheReadInputTokens": 40000
        }},
    ]
    (tmp_path / "calliope.jsonl").write_text(
        "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
    )
    ctx = AgentContext()
    agent.populate_context_post_run(ctx)
    assert ctx.n_input_tokens == 50000
    assert ctx.n_output_tokens == 2000
    assert ctx.n_cache_tokens == 40000
    assert ctx.cost_usd == 0.42
