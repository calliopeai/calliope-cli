"""Harbor installed-agent adapter for Calliope CLI (@calliopelabs/cli)."""

from __future__ import annotations

import json
import shlex
import tomllib
import uuid
from pathlib import Path
from typing import Annotated, Any, Literal, override

from pydantic import AliasChoices, Field

from harbor.agents.agent_auth_resolution import (
    ModelConnectionSpec,
    ProviderAccess,
    ResolvedModelConnection,
)
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import (
    BaseInstalledAgent,
    with_prompt_template,
)
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.agents.options import Cli, InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.model_api_format import ModelApiFormat
from harbor.models.trajectories import (
    Agent,
    FinalMetrics,
    Observation,
    ObservationResult,
    Step,
    ToolCall,
    Trajectory,
)
from harbor.utils.trajectory_utils import format_trajectory_json

_PACKAGE_NAME = "@calliopelabs/cli"
_NODE_MAJOR = 24
_OUTPUT_FILENAME = "calliope.jsonl"
_STDERR_FILENAME = "calliope.stderr.log"
_TRAJECTORY_FILENAME = "trajectory.json"
_REMOTE_TARBALL_PATH = "/tmp/calliope-cli-local.tgz"

_PROVIDER_ALIASES: dict[str, str] = {
    "anthropic": "anthropic",
    "openai": "openai",
    "google": "google",
    "gemini": "google",
    "vertex_ai": "google",
    "openrouter": "openrouter",
    "deepseek": "deepseek",
    "groq": "groq",
    "xai": "xai",
    "mistral": "mistral",
    "cerebras": "cerebras",
    "together": "together",
    "together_ai": "together",
    "fireworks": "fireworks",
    "fireworks_ai": "fireworks",
    "huggingface": "huggingface",
    "bedrock": "bedrock",
    "amazon-bedrock": "bedrock",
    "ollama": "ollama",
    "openai-compat": "openai-compat",
}

_PROVIDER_KEY_ENV: dict[str, str] = {
    "anthropic": "ANTHROPIC_API_KEY",
    "openai": "OPENAI_API_KEY",
    "google": "GOOGLE_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "groq": "GROQ_API_KEY",
    "xai": "XAI_API_KEY",
    "mistral": "MISTRAL_API_KEY",
    "cerebras": "CEREBRAS_API_KEY",
    "together": "TOGETHER_API_KEY",
    "fireworks": "FIREWORKS_API_KEY",
    "huggingface": "HUGGINGFACE_API_KEY",
    "openai-compat": "OPENAI_COMPAT_API_KEY",
}


class CalliopeOptions(InstalledAgentOptions):
    reasoning_effort: Annotated[
        Literal["minimal", "low", "medium", "high", "xhigh", "max"] | None,
        Cli("--reasoning-effort"),
    ] = Field(
        default=None,
        validation_alias=AliasChoices("reasoning_effort", "effort"),
        description="Reasoning effort level forwarded to Calliope CLI.",
    )
    max_cost: Annotated[float | None, Cli("--max-cost")] = Field(
        default=None,
        gt=0,
        description="Hard USD spend cap per trial.",
    )
    max_time: Annotated[int | None, Cli("--max-time")] = Field(
        default=None,
        gt=0,
        description="Hard wall-clock cap in seconds per trial.",
    )
    max_retries: Annotated[int | None, Cli("--max-retries")] = Field(
        default=None,
        ge=0,
        description="Retry count on provider or tool failures.",
    )
    local_tarball: str | None = Field(
        default=None,
        description="Local path to a packed @calliopelabs/cli .tgz to upload and install instead of npm.",
    )
    anthropic_default_effort: Literal["low", "medium", "high", "max", "off"] | None = Field(
        default=None,
        description="Optional CALLIOPE_ANTHROPIC_DEFAULT_EFFORT env override inside the container.",
    )
    anthropic_max_output_tokens: int | None = Field(
        default=None,
        ge=1024,
        description="Optional CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS env override inside the container.",
    )
    soft_deadline_sec: int | None = Field(
        default=None,
        ge=60,
        description="Optional CALLIOPE_SOFT_DEADLINE_SEC env override for graceful wrap-up before Harbor timeout.",
    )
    verify_model: Annotated[str | None, Cli("--verify-model")] = Field(
        default=None,
        description="Optional secondary <provider>/<model> for cross-model verification (--verify-model).",
    )
    escalate_model: Annotated[str | None, Cli("--escalate-model")] = Field(
        default=None,
        description="Optional secondary <provider>/<model> for mid-run escalation (--escalate-model).",
    )


class CalliopeAgent(BaseInstalledAgent):
    """Harbor adapter for Calliope CLI (`@calliopelabs/cli`)."""

    capabilities = AgentCapabilities(
        base_url=True,
        reasoning_effort=True,
        atif=True,
    )
    MODEL_CONNECTION = ModelConnectionSpec(
        supported_api_formats=[
            ModelApiFormat.ANTHROPIC_MESSAGES,
            ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
            ModelApiFormat.OPENAI_RESPONSES,
            ModelApiFormat.GOOGLE_GENERATE_CONTENT,
        ],
        default_api_format_by_provider={
            "anthropic": ModelApiFormat.ANTHROPIC_MESSAGES,
            "openai": ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
            "google": ModelApiFormat.GOOGLE_GENERATE_CONTENT,
            "gemini": ModelApiFormat.GOOGLE_GENERATE_CONTENT,
            "default": ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
        },
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=[
                "ANTHROPIC_API_KEY",
                "OPENAI_API_KEY",
                "GOOGLE_API_KEY",
                "GEMINI_API_KEY",
                "OPENROUTER_API_KEY",
                "OPENAI_COMPAT_API_KEY",
            ],
            base_url_candidate_names=[
                "OPENAI_COMPAT_BASE_URL",
                "OPENAI_BASE_URL",
                "ANTHROPIC_BASE_URL",
            ],
        ),
    )

    options_model = CalliopeOptions
    options: CalliopeOptions

    @staticmethod
    @override
    def name() -> str:
        return "calliope-cli"

    @override
    def get_version_command(self) -> str | None:
        return (
            'if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi; '
            "calliope --version"
        )

    @override
    def parse_version(self, stdout: str) -> str:
        text = stdout.strip().splitlines()[-1].strip()
        for prefix in ("calliope v", "calliope ", "v"):
            if text.startswith(prefix):
                return text[len(prefix) :].strip()
        return text

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        if not self.options.local_tarball and await self.is_requested_version_installed(
            environment
        ):
            return

        try:
            await self.ensure_system_dependencies(
                environment, ("curl", "bash", "tar", "ca_certificates")
            )
        except Exception:
            # Handle EOL Debian containers (e.g. bullseye where deb.debian.org/debian-security returns 404).
            await self.exec_as_root(
                environment,
                command=(
                    "set -euo pipefail; "
                    "if ! command -v curl >/dev/null 2>&1; then "
                    "if [ -f /etc/apt/sources.list ]; then "
                    "sed -i -E 's|https?://deb\\.debian\\.org/debian-security|http://archive.debian.org/debian-security|g; "
                    "s|https?://security\\.debian\\.org/debian-security|http://archive.debian.org/debian-security|g; "
                    "s|https?://deb\\.debian\\.org/debian|http://archive.debian.org/debian|g' /etc/apt/sources.list; "
                    "fi; "
                    "apt-get -o Acquire::Check-Valid-Until=false update && "
                    "apt-get install -y --no-install-recommends curl ca-certificates tar bash; "
                    "fi"
                ),
            )

        if self.options.local_tarball:
            tarball = Path(self.options.local_tarball).expanduser().resolve()
            if not tarball.is_file():
                raise FileNotFoundError(f"local_tarball not found: {tarball}")
            await self._upload_agent_owned_file(
                environment, tarball, _REMOTE_TARBALL_PATH
            )
            install_target = shlex.quote(_REMOTE_TARBALL_PATH)
        else:
            version_spec = f"@{self._version}" if self._version else "@latest"
            install_target = shlex.quote(f"{_PACKAGE_NAME}{version_spec}")

        nvm_snippet = nvm_node_install_snippet(_NODE_MAJOR)
        # Prefer direct official Node 24 .tar.gz install into /usr/local (fast, needs no
        # xz-utils, and immune to raw.githubusercontent.com / nvm flakiness), falling back to nvm.
        direct_node_install = (
            'if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1 || '
            '[ "$(node -p "parseInt(process.versions.node,10)" 2>/dev/null || echo 0)" -lt 20 ]; then '
            '  _arch="$(uname -m)"; '
            '  case "$_arch" in x86_64|amd64) _narch="x64";; aarch64|arm64) _narch="arm64";; *) _narch="";; esac; '
            '  if [ -n "$_narch" ] && command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then '
            '    (curl --retry 5 --retry-delay 2 -fsSL '
            '"https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-${_narch}.tar.gz" '
            '| tar -xz -C /usr/local --strip-components=1 2>/dev/null && '
            'export PATH="/usr/local/bin:$PATH") || true; '
            '  fi; '
            'fi; '
            'export PATH="/usr/local/bin:$PATH"; '
            'if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1 || '
            '[ "$(node -p "parseInt(process.versions.node,10)" 2>/dev/null || echo 0)" -lt 20 ]; then '
            '  for _attempt in 1 2 3; do '
            f'    ({nvm_snippet}) && break || '
            '    { [ "$_attempt" -eq 3 ] && exit 1; sleep $((_attempt * 3)); }; '
            '  done; '
            '  export NVM_DIR="$HOME/.nvm"; '
            '  [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"; '
            'fi'
        )
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"{direct_node_install}; "
                f"npm install -g {install_target} && "
                "calliope --version"
            ),
        )

    def _infer_soft_deadline_sec(self) -> int | None:
        if self.options.soft_deadline_sec is not None:
            return self.options.soft_deadline_sec
        if self.options.max_time is not None:
            return None
        config_path = self.logs_dir.parent / "config.json"
        if not config_path.is_file():
            return None
        try:
            cfg = json.loads(config_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        agent_cfg = cfg.get("agent") if isinstance(cfg.get("agent"), dict) else {}
        raw_timeout = agent_cfg.get("override_timeout_sec") or agent_cfg.get("max_timeout_sec")
        if not isinstance(raw_timeout, (int, float)):
            task_cfg = cfg.get("task") if isinstance(cfg.get("task"), dict) else {}
            task_path = task_cfg.get("path")
            if isinstance(task_path, str) and task_path:
                candidates: list[Path] = [Path(task_path) / "task.toml"]
                cache_root = Path.home() / ".cache" / "harbor" / "tasks"
                if cache_root.is_dir():
                    candidates.extend(cache_root.glob(f"*/{task_path}/task.toml"))
                for toml_path in candidates:
                    if not toml_path.is_file():
                        continue
                    try:
                        parsed = tomllib.loads(toml_path.read_text(encoding="utf-8"))
                        val = (parsed.get("agent") or {}).get("timeout_sec")
                        if isinstance(val, (int, float)):
                            raw_timeout = val
                            break
                    except (OSError, tomllib.TOMLDecodeError):
                        continue
        if not isinstance(raw_timeout, (int, float)) or raw_timeout < 180:
            return None
        mult = cfg.get("agent_timeout_multiplier") or cfg.get("timeout_multiplier") or 1.0
        if not isinstance(mult, (int, float)) or mult <= 0:
            mult = 1.0
        effective = int(raw_timeout * mult)
        return max(60, effective - 60)

    def _resolve_provider_and_env(
        self, access: ResolvedModelConnection
    ) -> tuple[str | None, str, dict[str, str]]:
        if not self.model_name:
            raise ValueError(
                "Model name is required (e.g. anthropic/claude-sonnet-4-6)"
            )
        parsed_provider, model_id = self._parse_model_name(self.model_name)
        raw_provider = access.provider or parsed_provider
        if not raw_provider and "/" in model_id:
            prefix, rest = model_id.split("/", 1)
            if prefix.lower() in _PROVIDER_ALIASES and rest:
                raw_provider = prefix
                model_id = rest
        env = dict(access.env)

        # Normalize credential env vars expected by Calliope CLI.
        calliope_provider = (
            _PROVIDER_ALIASES.get(raw_provider.lower(), raw_provider.lower())
            if raw_provider
            else None
        )

        if access.execution_base_url:
            if (
                access.model_api_format == ModelApiFormat.ANTHROPIC_MESSAGES
                or calliope_provider == "anthropic"
            ):
                calliope_provider = "anthropic"
                env["ANTHROPIC_BASE_URL"] = access.execution_base_url
                if access.api_key:
                    env.setdefault("ANTHROPIC_API_KEY", access.api_key)
            else:
                calliope_provider = "openai-compat"
                env["OPENAI_COMPAT_BASE_URL"] = access.execution_base_url
                if access.api_key:
                    env["OPENAI_COMPAT_API_KEY"] = access.api_key
        elif calliope_provider:
            key_var = _PROVIDER_KEY_ENV.get(calliope_provider)
            if key_var:
                resolved_key = (
                    (access.api_key if access.provider else None)
                    or env.get(key_var)
                    or self._get_env(key_var)
                )
                if resolved_key:
                    env.setdefault(key_var, resolved_key)

        if calliope_provider == "google" and "GOOGLE_API_KEY" not in env:
            gemini_key = env.get("GEMINI_API_KEY") or self._get_env("GEMINI_API_KEY")
            if gemini_key:
                env["GOOGLE_API_KEY"] = gemini_key

        # Forward secondary provider API keys when council flags are enabled.
        # Always prefer the real host env var for secondary providers so Harbor's
        # fallback access.env (which may populate OPENAI_API_KEY with another
        # provider's key when LiteLLM falls back) never clobbers council auth.
        for spec in (self.options.verify_model, self.options.escalate_model):
            if not spec or "/" not in spec:
                continue
            sec_prov = _PROVIDER_ALIASES.get(spec.split("/", 1)[0].strip().lower())
            sec_key_var = _PROVIDER_KEY_ENV.get(sec_prov or "")
            if sec_key_var:
                sec_key = self._get_env(sec_key_var)
                if not sec_key and sec_prov == "google":
                    sec_key = self._get_env("GEMINI_API_KEY")
                if sec_key and (sec_prov != calliope_provider or sec_key_var not in env):
                    env[sec_key_var] = sec_key

        env["CALLIOPE_CONTAINER"] = "1"
        env["CALLIOPE_PERMISSION_MODE"] = "auto"
        env.setdefault("CALLIOPE_SCOPE", "/")
        env.setdefault("NO_COLOR", "1")
        if self.options.anthropic_default_effort:
            env["CALLIOPE_ANTHROPIC_DEFAULT_EFFORT"] = self.options.anthropic_default_effort
        if self.options.anthropic_max_output_tokens is not None:
            env["CALLIOPE_ANTHROPIC_MAX_OUTPUT_TOKENS"] = str(
                self.options.anthropic_max_output_tokens
            )
        soft_deadline = self._infer_soft_deadline_sec()
        if soft_deadline is not None:
            env["CALLIOPE_SOFT_DEADLINE_SEC"] = str(soft_deadline)
        return calliope_provider, model_id, env

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        access = self.model_connection
        provider, model_id, env = self._resolve_provider_and_env(access)

        args: list[str] = ["calliope", "--headless", "--json", "--auto"]
        if provider:
            args.extend(["--provider", provider])
        if model_id:
            args.extend(["--model", model_id])

        cli_flags = self.build_cli_flags()
        cmd_str = shlex.join(args)
        if cli_flags:
            cmd_str = f"{cmd_str} {cli_flags}"

        # Pass instruction via a randomized env var piped to stdin so it never
        # appears in process argv (prevents task `pkill -f` collisions) and
        # preserves arbitrary newlines/flags safely.
        inst_shell_var = f"calliope_instruction_{uuid.uuid4().hex}"
        inst_env_var = inst_shell_var.upper()
        env[inst_env_var] = instruction

        stdout_path = shlex.quote(str(self.environment_logs_dir / _OUTPUT_FILENAME))
        stderr_path = shlex.quote(str(self.environment_logs_dir / _STDERR_FILENAME))
        logs_dir = shlex.quote(str(self.environment_logs_dir))

        command = (
            f'{inst_shell_var}="${inst_env_var}"; '
            f"unset {inst_env_var}; "
            'if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi; '
            f"mkdir -p {logs_dir}; "
            f'printf "%s" "${inst_shell_var}" | '
            f"{cmd_str} > {stdout_path} 2> {stderr_path}; "
            "status=$?; "
            'if [ "$status" != 0 ]; then '
            f"tail -c 4096 {stderr_path} >&2 || true; "
            f"tail -c 4096 {stdout_path} >&2 || true; "
            'exit "$status"; fi'
        )
        await self.exec_as_agent(environment, command=command, env=env)

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        output_path = self.logs_dir / _OUTPUT_FILENAME
        if not output_path.is_file():
            return

        events: list[dict[str, Any]] = []
        for raw_line in output_path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = raw_line.strip()
            if not line.startswith("{"):
                continue
            try:
                parsed = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed, dict) and isinstance(parsed.get("type"), str):
                events.append(parsed)

        if not events:
            return

        done_data: dict[str, Any] = {}
        latest_usage: dict[str, Any] = {}
        session_id = str(uuid.uuid4())
        steps: list[Step] = []
        call_to_step: dict[str, int] = {}
        step_results: dict[int, list[ObservationResult]] = {}

        for ev in events:
            ev_type = ev.get("type")
            data = ev.get("data") if isinstance(ev.get("data"), dict) else {}
            ts = ev.get("timestamp") if isinstance(ev.get("timestamp"), str) else None

            if ev_type == "status":
                if isinstance(data.get("sessionId"), str):
                    session_id = data["sessionId"]
                if isinstance(data.get("usage"), dict):
                    latest_usage = data["usage"]
            elif ev_type == "error":
                if isinstance(data.get("usage"), dict):
                    latest_usage = data["usage"]
            elif ev_type == "tool_call":
                call_id = str(data.get("id") or f"call_{len(steps) + 1}")
                fn_name = str(data.get("name") or "unknown")
                raw_args = data.get("arguments")
                arguments = raw_args if isinstance(raw_args, dict) else {"raw": raw_args}
                tc = ToolCall(
                    tool_call_id=call_id,
                    function_name=fn_name,
                    arguments=arguments,
                )
                step_idx = len(steps)
                call_to_step[call_id] = step_idx
                steps.append(
                    Step(
                        step_id=step_idx + 1,
                        timestamp=ts,
                        source="agent",
                        model_name=self.model_name,
                        message="",
                        tool_calls=[tc],
                    )
                )
            elif ev_type == "tool_result":
                call_id = str(data.get("toolCallId") or "")
                result_text = str(data.get("result") or "")
                obs = ObservationResult(
                    source_call_id=call_id or None,
                    content=result_text,
                    extra={"is_error": bool(data.get("isError"))},
                )
                owner_idx = call_to_step.get(call_id)
                if owner_idx is not None:
                    step_results.setdefault(owner_idx, []).append(obs)
                else:
                    step_idx = len(steps)
                    steps.append(
                        Step(
                            step_id=step_idx + 1,
                            timestamp=ts,
                            source="system",
                            message=result_text,
                        )
                    )
            elif ev_type == "message":
                content = str(data.get("content") or "")
                step_idx = len(steps)
                steps.append(
                    Step(
                        step_id=step_idx + 1,
                        timestamp=ts,
                        source="agent",
                        model_name=self.model_name,
                        message=content,
                    )
                )
            elif ev_type == "done":
                done_data = data

        for owner_idx, results in step_results.items():
            steps[owner_idx].observation = Observation(results=results)

        input_tokens = done_data.get("inputTokens") if "inputTokens" in done_data else latest_usage.get("inputTokens")
        output_tokens = done_data.get("outputTokens") if "outputTokens" in done_data else latest_usage.get("outputTokens")
        cache_tokens = (
            done_data.get("cacheReadInputTokens")
            if "cacheReadInputTokens" in done_data
            else latest_usage.get("cacheReadInputTokens")
        )
        cost_usd = done_data.get("costUsd") if "costUsd" in done_data else latest_usage.get("costUsd")

        if isinstance(input_tokens, (int, float)):
            context.n_input_tokens = int(input_tokens)
        if isinstance(output_tokens, (int, float)):
            context.n_output_tokens = int(output_tokens)
        if isinstance(cache_tokens, (int, float)) and cache_tokens > 0:
            context.n_cache_tokens = int(cache_tokens)
        if isinstance(cost_usd, (int, float)):
            context.cost_usd = float(cost_usd)

        if not steps:
            return

        trajectory = Trajectory(
            session_id=session_id,
            agent=Agent(
                name=self.name(),
                version=self.version() or "unknown",
                model_name=self.model_name,
            ),
            steps=steps,
            final_metrics=FinalMetrics(
                total_prompt_tokens=context.n_input_tokens,
                total_completion_tokens=context.n_output_tokens,
                total_cost_usd=context.cost_usd,
                total_steps=len(steps),
                extra={
                    k: done_data[k]
                    for k in ("iterations", "reason", "elapsedMs", "stoppedBy")
                    if k in done_data
                }
                or None,
            ),
        )
        trajectory_path = self.logs_dir / _TRAJECTORY_FILENAME
        try:
            trajectory_path.write_text(
                format_trajectory_json(trajectory.to_json_dict()),
                encoding="utf-8",
            )
        except OSError as exc:
            self.logger.debug("Failed to write Calliope trajectory: %s", exc)
