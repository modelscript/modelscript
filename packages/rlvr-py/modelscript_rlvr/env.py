# SPDX-License-Identifier: AGPL-3.0-or-later
"""Gymnasium-compatible RLVR environment, ``make()`` helper, and ``VerifiersAdapter``."""

from __future__ import annotations

import copy
import json
import re
import time
from typing import Any, Callable, Mapping, Sequence

from .client import (
    DaemonManager,
    RlvrClient,
    RlvrStepResult,
    RlvrVerdict,
    RolloutPool,
)

try:
    import gymnasium as gym  # type: ignore[import-not-found]

    _BaseRlvrEnv: type[Any] = gym.Env
    _HAS_GYMNASIUM = True
except ImportError:
    _HAS_GYMNASIUM = False

    class _BaseRlvrEnv:  # type: ignore[no-redef]
        """Minimal duck-typed base class when ``gymnasium`` is not installed."""

        metadata: dict[str, Any] = {"render_modes": []}


_FENCED_CODE_RE = re.compile(r"```[a-zA-Z0-9_+-]*\s*\n(.*?)```", re.DOTALL)


class ModelScriptRlvrEnv(_BaseRlvrEnv):
    """Multi-turn RLVR environment backed by ``msx rlvr serve`` (HTTP or Unix socket).

    Implements the standard Gymnasium ``reset(seed=None) -> (obs, info)`` and
    ``step(action) -> (obs, reward, terminated, truncated, info)`` contract,
    subclasses ``gymnasium.Env`` when installed, and works with zero third-party
    dependencies otherwise.

    Call :meth:`export_trace` at any point to obtain a JSONL-ready trace dictionary
    loadable directly in the ModelScript Ansatz Editor.
    """

    metadata: dict[str, Any] = {"render_modes": []}

    def __init__(
        self,
        env_dir: str,
        *,
        seed: int | None = None,
        endpoint: str | None = None,
        max_steps: int | None = None,
        timeout: float = 30.0,
        client: RlvrClient | None = None,
        daemon: DaemonManager | None = None,
        socket_path: str | None = None,
        server_command: Sequence[str] | None = None,
        startup_timeout: float = 15.0,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        self.env_dir = str(env_dir)
        self.default_seed = int(seed) if seed is not None else None
        self.max_steps = int(max_steps) if max_steps is not None else None

        self._owns_client = False
        self._owns_daemon = False
        self._daemon: DaemonManager | None = None

        if client is not None:
            self.client = client
        elif endpoint is not None:
            self.client = RlvrClient(
                endpoint=endpoint,
                auto_spawn=False,
                timeout=timeout,
                headers=headers,
            )
            self._owns_client = True
        elif daemon is not None:
            self._daemon = daemon
            if not daemon.is_running:
                daemon.start()
            self.client = RlvrClient(
                endpoint=daemon.endpoint,
                auto_spawn=False,
                timeout=timeout,
                headers=headers,
            )
            self._owns_client = True
        else:
            self._daemon = DaemonManager(
                command=server_command,
                socket_path=socket_path,
                startup_timeout=startup_timeout,
                auto_start=True,
            )
            self._owns_daemon = True
            self.client = RlvrClient(
                endpoint=self._daemon.endpoint,
                auto_spawn=False,
                timeout=timeout,
                headers=headers,
            )
            self._owns_client = True

        self._session_id: str | None = None
        self._closed = False
        self._seed: int = 0 if self.default_seed is None else self.default_seed
        self._started_at_ms: int = 0
        self._completed_at_ms: int = 0
        self._initial_observation: Any = None
        self._initial_info: dict[str, Any] = {}
        self._steps: list[dict[str, Any]] = []
        self._total_reward: float = 0.0
        self._last_reward: float = 0.0
        self._terminated: bool = False
        self._truncated: bool = False
        self._last_verdict: RlvrVerdict | None = None
        self._final_files: dict[str, str] = {}
        self._dialect: str | None = None

    @property
    def session_id(self) -> str | None:
        return self._session_id

    @property
    def endpoint(self) -> str:
        return self.client.endpoint

    def reset(
        self,
        *,
        seed: int | None = None,
        options: Mapping[str, Any] | None = None,
    ) -> tuple[Any, dict[str, Any]]:
        """Start a new RLVR episode session and return ``(observation, info)``."""
        if self._closed:
            raise RuntimeError("Cannot reset a closed ModelScriptRlvrEnv.")

        ep_seed = self.default_seed if seed is None else int(seed)
        payload = self.client.reset(self.env_dir, seed=ep_seed, options=options)

        sess_id = (
            payload.get("session_id")
            or payload.get("sessionId")
            or payload.get("episode_id")
            or payload.get("id")
        )
        if not sess_id:
            raise RuntimeError(f"Server did not return a session_id: {payload!r}")
        self._session_id = str(sess_id)

        obs = (
            payload["observation"]
            if "observation" in payload
            else (payload["obs"] if "obs" in payload else payload)
        )
        raw_info = payload.get("info")
        info: dict[str, Any] = dict(raw_info) if isinstance(raw_info, Mapping) else {}
        info.setdefault("session_id", self._session_id)
        if ep_seed is not None:
            info.setdefault("seed", ep_seed)

        now_ms = int(time.time() * 1000)
        self._seed = 0 if ep_seed is None else int(ep_seed)
        self._started_at_ms = now_ms
        self._completed_at_ms = now_ms
        self._initial_observation = obs
        self._initial_info = dict(info)
        self._steps = []
        self._total_reward = 0.0
        self._last_reward = 0.0
        self._terminated = False
        self._truncated = False
        self._last_verdict = None
        self._dialect = (
            str(payload["dialect"])
            if payload.get("dialect") is not None
            else (str(info["dialect"]) if info.get("dialect") is not None else None)
        )

        # Capture any initial public files reported by the server
        self._final_files = {}
        init_files = payload.get("files") or info.get("files")
        if isinstance(init_files, Mapping):
            self._final_files = {str(k): str(v) for k, v in init_files.items()}

        return obs, info

    def step(self, action: Any) -> tuple[Any, float, bool, bool, dict[str, Any]]:
        """Execute one agent action and return ``(obs, reward, terminated, truncated, info)``."""
        if self._closed:
            raise RuntimeError("Cannot step a closed ModelScriptRlvrEnv.")
        if self._session_id is None:
            raise RuntimeError("Environment must be reset() before calling step().")

        result: RlvrStepResult = self.client.step(self._session_id, action)
        now_ms = int(time.time() * 1000)
        step_idx = len(self._steps)

        terminated = result.terminated
        truncated = result.truncated
        if self.max_steps is not None and not terminated and (step_idx + 1) >= self.max_steps:
            truncated = True

        # Track file edits locally for complete Ansatz Editor trace replay
        if isinstance(action, Mapping):
            if action.get("type") == "edit_file" and "path" in action and "content" in action:
                self._final_files[str(action["path"])] = str(action["content"])
            elif isinstance(action.get("files"), Mapping):
                for fname, content in action["files"].items():
                    self._final_files[str(fname)] = str(content)
        if isinstance(result.info.get("files"), Mapping):
            for fname, content in result.info["files"].items():
                self._final_files[str(fname)] = str(content)

        self._steps.append(
            {
                "stepIndex": step_idx,
                "action": action,
                "observation": result.observation,
                "reward": result.reward,
                "terminated": terminated,
                "truncated": truncated,
                "diagnostics": list(result.diagnostics),
                "info": dict(result.info),
                "timestampMs": now_ms,
            }
        )
        self._completed_at_ms = now_ms
        self._last_reward = result.reward
        self._total_reward += result.reward
        self._terminated = terminated
        self._truncated = truncated
        if result.verdict is not None:
            self._last_verdict = result.verdict

        return result.observation, result.reward, terminated, truncated, dict(result.info)

    def fork(self) -> ModelScriptRlvrEnv:
        """Fork the active session/episode on the server and return an independent child env."""
        if self._closed:
            raise RuntimeError("Cannot fork a closed ModelScriptRlvrEnv.")
        if self._session_id is None:
            raise RuntimeError("Environment must be reset() before calling fork().")

        payload = self.client.fork_episode(self._session_id)
        fork_sess_id = (
            payload.get("session_id")
            or payload.get("sessionId")
            or payload.get("episode_id")
            or payload.get("id")
        )
        if not fork_sess_id:
            raise RuntimeError(f"Server did not return a forked session_id: {payload!r}")

        child = ModelScriptRlvrEnv(
            self.env_dir,
            seed=self._seed,
            max_steps=self.max_steps,
            client=self.client,
        )
        child._session_id = str(fork_sess_id)
        child._started_at_ms = self._started_at_ms
        child._completed_at_ms = self._completed_at_ms
        child._initial_observation = copy.deepcopy(self._initial_observation)
        child._initial_info = copy.deepcopy(self._initial_info)
        child._initial_info["session_id"] = str(fork_sess_id)
        child._initial_info["parent_session_id"] = self._session_id
        child._steps = copy.deepcopy(self._steps)
        child._total_reward = self._total_reward
        child._last_reward = self._last_reward
        child._terminated = self._terminated
        child._truncated = self._truncated
        child._last_verdict = copy.deepcopy(self._last_verdict)
        child._final_files = dict(self._final_files)
        if isinstance(payload.get("files"), Mapping):
            for fname, content in payload["files"].items():
                child._final_files[str(fname)] = str(content)
        child._dialect = self._dialect
        return child

    def export_trace(self) -> dict[str, Any]:
        """Return a JSONL-ready trace dict loadable in the ModelScript Ansatz Editor."""
        passed = False
        if self._last_verdict is not None:
            passed = self._last_verdict.passed
        elif self._terminated and self._last_reward > 0.0:
            passed = True

        trace: dict[str, Any] = {
            "schemaVersion": "1.0.0",
            "envId": self.env_dir,
            "envDir": self.env_dir,
            "sessionId": self._session_id,
            "seed": self._seed,
            "startedAtMs": self._started_at_ms,
            "completedAtMs": self._completed_at_ms,
            "totalSteps": len(self._steps),
            "finalReward": self._last_reward,
            "totalReward": self._total_reward,
            "passed": passed,
            "terminated": self._terminated,
            "truncated": self._truncated,
            "initialObservation": self._initial_observation,
            "initialInfo": dict(self._initial_info),
            "finalFiles": dict(self._final_files),
            "steps": list(self._steps),
        }
        if self._dialect is not None:
            trace["dialect"] = self._dialect
        if self._last_verdict is not None:
            trace["verdict"] = self._last_verdict.to_dict()
        return trace

    def export_trace_jsonl(self) -> str:
        """Serialize :meth:`export_trace` as a single compact JSONL line."""
        return json.dumps(self.export_trace(), separators=(",", ":"))

    def close(self) -> None:
        """Release any owned client and background daemon resources."""
        if self._closed:
            return
        self._closed = True
        self._session_id = None
        if self._owns_client:
            self.client.close()
        if self._owns_daemon and self._daemon is not None:
            self._daemon.close()

    def __enter__(self) -> ModelScriptRlvrEnv:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()


def make(
    env_dir: str,
    seed: int | None = None,
    endpoint: str | None = None,
    *,
    max_steps: int | None = None,
    client: RlvrClient | None = None,
    daemon: DaemonManager | None = None,
    **kwargs: Any,
) -> Any:
    """Create a :class:`ModelScriptRlvrEnv` for ``env_dir``.

    For backward compatibility with the legacy v1 REST episode adapter, passing
    ``base_url=...`` without ``endpoint`` returns :class:`ModelScriptGymEnv`.
    """
    if "base_url" in kwargs and endpoint is None:
        from .gym_env import ModelScriptGymEnv

        base_url = kwargs.pop("base_url")
        return ModelScriptGymEnv(
            env_dir,
            seed=0 if seed is None else int(seed),
            max_steps=8 if max_steps is None else int(max_steps),
            base_url=base_url,
            client=client,
            **kwargs,
        )

    return ModelScriptRlvrEnv(
        env_dir,
        seed=seed,
        endpoint=endpoint,
        max_steps=max_steps,
        client=client,
        daemon=daemon,
        **kwargs,
    )


def _extract_completion_code(completion: Any, *, extract_fenced: bool = True) -> str | dict[str, str]:
    if isinstance(completion, Mapping):
        if "files" in completion and isinstance(completion["files"], Mapping):
            return {str(k): str(v) for k, v in completion["files"].items()}
        for key in ("content", "text", "code"):
            if key in completion and isinstance(completion[key], str):
                text = completion[key]
                break
        else:
            text = str(completion)
    elif isinstance(completion, list):
        text = ""
        for msg in reversed(completion):
            if isinstance(msg, Mapping) and msg.get("content") is not None:
                text = str(msg["content"])
                break
        if not text and completion:
            text = str(completion[-1])
    else:
        text = str(completion)

    if extract_fenced:
        matches = _FENCED_CODE_RE.findall(text)
        if matches:
            return matches[-1].strip()
    return text


class VerifiersAdapter:
    """Adapter for Prime Intellect ``verifiers``-style rollouts and GRPO scoring.

    Supports both:
      - Multi-turn agent rollouts via :meth:`rollout`
      - Single-turn batch completion scoring via :meth:`score_completions` or calling
        the adapter directly as a reward function (``verifiers`` / ``TRL`` / ``veRL``).
    """

    def __init__(
        self,
        env_dir: str,
        *,
        endpoint: str | None = None,
        workers: int = 4,
        default_filename: str = "main.mo",
        default_seed: int = 0,
        extract_fenced: bool = True,
        pool: RolloutPool | None = None,
        client: RlvrClient | None = None,
        daemon: DaemonManager | None = None,
        **pool_kwargs: Any,
    ) -> None:
        self.env_dir = str(env_dir)
        self.default_filename = default_filename
        self.default_seed = int(default_seed)
        self.extract_fenced = bool(extract_fenced)

        if pool is not None:
            self.pool = pool
            self._owns_pool = False
        else:
            self.pool = RolloutPool(
                endpoint=endpoint,
                workers=workers,
                client=client,
                daemon=daemon,
                **pool_kwargs,
            )
            self._owns_pool = True

    def rollout(
        self,
        policy_fn: Callable[[Any, dict[str, Any]], Any],
        *,
        seed: int | None = None,
        max_turns: int = 8,
    ) -> dict[str, Any]:
        """Run a multi-turn ``verifiers``-style rollout using ``policy_fn(obs, info) -> action``."""
        env = ModelScriptRlvrEnv(
            self.env_dir,
            seed=self.default_seed if seed is None else int(seed),
            max_steps=max_turns,
            client=self.pool.client,
        )
        try:
            obs, info = env.reset(seed=self.default_seed if seed is None else int(seed))
            reward = 0.0
            terminated = False
            truncated = False
            turns = 0
            while not (terminated or truncated) and turns < max_turns:
                action = policy_fn(obs, info)
                obs, reward, terminated, truncated, info = env.step(action)
                turns += 1
            trace = env.export_trace()
            return {
                "reward": float(reward),
                "total_reward": float(trace["totalReward"]),
                "passed": bool(trace["passed"]),
                "turns": turns,
                "terminated": terminated,
                "truncated": truncated,
                "trace": trace,
            }
        finally:
            env.close()

    def score_completions(
        self,
        completions: Sequence[Any],
        *,
        seeds: Sequence[int] | None = None,
        filename: str | None = None,
    ) -> list[float]:
        """Score a batch of LLM completions via :class:`RolloutPool` and return float rewards."""
        fname = filename or self.default_filename
        items: list[dict[str, Any]] = []
        for idx, comp in enumerate(completions):
            item_seed = (
                int(seeds[idx])
                if seeds is not None and idx < len(seeds)
                else self.default_seed
            )
            extracted = _extract_completion_code(comp, extract_fenced=self.extract_fenced)
            files = extracted if isinstance(extracted, dict) else {fname: extracted}
            items.append(
                {
                    "env_dir": self.env_dir,
                    "seed": item_seed,
                    "files": files,
                }
            )
        verdicts = self.pool.verify_batch(items)
        return [float(v.reward) for v in verdicts]

    def __call__(self, *args: Any, **kwargs: Any) -> list[float]:
        """Direct callable interface for ``verifiers`` / ``TRL`` / ``veRL`` reward hooks."""
        completions = kwargs.get("completions")
        if completions is None:
            completions = kwargs.get("solution_strs")
        if completions is None:
            if len(args) == 1:
                completions = args[0]
            elif len(args) >= 2:
                completions = args[1]
            else:
                raise TypeError("VerifiersAdapter expected `completions` (or `solution_strs`).")
        seeds = kwargs.get("seeds")
        filename = kwargs.get("filename")
        return self.score_completions(list(completions), seeds=seeds, filename=filename)

    def close(self) -> None:
        if self._owns_pool:
            self.pool.close()

    def __enter__(self) -> VerifiersAdapter:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()
