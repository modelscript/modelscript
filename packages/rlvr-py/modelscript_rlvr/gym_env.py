# SPDX-License-Identifier: AGPL-3.0-or-later
"""Gymnasium-compatible RL environment wrapper for ModelScript RLVR episodes."""

from __future__ import annotations

import copy
import json
from typing import Any, Mapping

from .client import RlvrClient

try:
    import gymnasium as gym  # type: ignore[import-not-found]

    _BaseGymEnv: type[Any] = gym.Env
    _HAS_GYMNASIUM = True
except ImportError:
    _HAS_GYMNASIUM = False

    class _BaseGymEnv:  # type: ignore[no-redef]
        """Minimal duck-typed base class when `gymnasium` is not installed."""

        metadata: dict[str, Any] = {"render_modes": []}


class ModelScriptGymEnv(_BaseGymEnv):
    """Gymnasium-style RL environment backed by a ModelScript RLVR HTTP server.

    Subclasses ``gymnasium.Env`` automatically when ``gymnasium`` is installed,
    and remains usable with zero third-party dependencies otherwise.
    """

    metadata: dict[str, Any] = {"render_modes": []}

    def __init__(
        self,
        env_id: str,
        *,
        seed: int = 0,
        max_steps: int = 8,
        base_url: str | None = None,
        client: RlvrClient | None = None,
        **client_kwargs: Any,
    ) -> None:
        self.env_id = env_id
        self.default_seed = int(seed)
        self.max_steps = int(max_steps)

        if client is not None:
            self.client = client
            self._owns_client = False
        else:
            self.client = RlvrClient(base_url=base_url, **client_kwargs)
            self._owns_client = True

        self._episode_id: str | None = None
        self._closed = False
        self._trace: dict[str, Any] = self._empty_trace(self.default_seed)

    def _empty_trace(self, seed: int) -> dict[str, Any]:
        return {
            "env_id": self.env_id,
            "episode_id": None,
            "seed": int(seed),
            "max_steps": self.max_steps,
            "initial_observation": None,
            "initial_info": {},
            "total_reward": 0.0,
            "terminated": False,
            "truncated": False,
            "steps": [],
        }

    @property
    def episode_id(self) -> str | None:
        return self._episode_id

    def _cleanup_episode(self) -> None:
        if self._episode_id is not None:
            ep_id = self._episode_id
            self._episode_id = None
            try:
                self.client.delete_episode(ep_id)
            except Exception:
                pass

    def reset(
        self,
        *,
        seed: int | None = None,
        options: Mapping[str, Any] | None = None,
    ) -> tuple[Any, dict[str, Any]]:
        """Start a new RLVR episode and return ``(observation, info)``."""
        if self._closed:
            raise RuntimeError("Cannot reset a closed ModelScriptGymEnv.")

        self._cleanup_episode()

        ep_seed = self.default_seed if seed is None else int(seed)
        payload = self.client.create_episode(
            self.env_id,
            seed=ep_seed,
            max_steps=self.max_steps,
            options=options,
        )

        ep_id = payload.get("episode_id") or payload.get("id")
        if not ep_id:
            raise RuntimeError(f"Server did not return an episode_id: {payload!r}")
        self._episode_id = str(ep_id)

        obs = payload["observation"] if "observation" in payload else payload.get("obs")
        raw_info = payload.get("info")
        info: dict[str, Any] = dict(raw_info) if isinstance(raw_info, Mapping) else {}
        info.setdefault("episode_id", self._episode_id)

        self._trace = self._empty_trace(ep_seed)
        self._trace["episode_id"] = self._episode_id
        self._trace["initial_observation"] = obs
        self._trace["initial_info"] = info

        return obs, info

    def step(self, action: Any) -> tuple[Any, float, bool, bool, dict[str, Any]]:
        """Submit ``action`` to the active episode and return Gymnasium 5-tuple."""
        if self._closed:
            raise RuntimeError("Cannot step a closed ModelScriptGymEnv.")
        if self._episode_id is None:
            raise RuntimeError("Environment must be reset() before calling step().")

        payload = self.client.step_episode(self._episode_id, action)
        obs = payload["observation"] if "observation" in payload else payload.get("obs")
        reward = float(payload.get("reward", 0.0))
        terminated = bool(payload.get("terminated", payload.get("done", False)))
        truncated = bool(payload.get("truncated", False))
        raw_info = payload.get("info")
        info: dict[str, Any] = dict(raw_info) if isinstance(raw_info, Mapping) else {}

        step_idx = len(self._trace["steps"])
        self._trace["steps"].append(
            {
                "step": step_idx,
                "action": action,
                "observation": obs,
                "reward": reward,
                "terminated": terminated,
                "truncated": truncated,
                "info": info,
            }
        )
        self._trace["total_reward"] = float(self._trace["total_reward"]) + reward
        self._trace["terminated"] = terminated
        self._trace["truncated"] = truncated

        return obs, reward, terminated, truncated, info

    def fork(self) -> ModelScriptGymEnv:
        """Fork the active episode on the server and return an independent child env."""
        if self._closed:
            raise RuntimeError("Cannot fork a closed ModelScriptGymEnv.")
        if self._episode_id is None:
            raise RuntimeError("Environment must be reset() before calling fork().")

        payload = self.client.fork_episode(self._episode_id)
        fork_ep_id = payload.get("episode_id") or payload.get("session_id") or payload.get("id")
        if not fork_ep_id:
            raise RuntimeError(f"Server did not return a forked episode_id: {payload!r}")

        child = ModelScriptGymEnv(
            self.env_id,
            seed=int(self._trace.get("seed", self.default_seed)),
            max_steps=self.max_steps,
            client=self.client,
        )
        child._episode_id = str(fork_ep_id)
        child._trace = copy.deepcopy(self._trace)
        child._trace["parent_episode_id"] = self._episode_id
        child._trace["episode_id"] = str(fork_ep_id)
        return child

    def to_trace_dict(self) -> dict[str, Any]:
        """Return a JSON-serializable dictionary of the recorded episode trace."""
        return dict(self._trace)

    def to_trace_json(self, *, indent: int | None = 2) -> str:
        """Serialize the recorded episode trace to a JSON string."""
        return json.dumps(self._trace, indent=indent)

    def close(self) -> None:
        """Delete any active remote episode and close owned HTTP client resources."""
        if self._closed:
            return
        self._cleanup_episode()
        self._closed = True
        if self._owns_client:
            self.client.close()

    def __enter__(self) -> ModelScriptGymEnv:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()


def make(
    env_id: str,
    seed: int = 0,
    max_steps: int = 8,
    base_url: str | None = None,
    client: RlvrClient | None = None,
    **client_kwargs: Any,
) -> ModelScriptGymEnv:
    """Create a :class:`ModelScriptGymEnv` for ``env_id``."""
    return ModelScriptGymEnv(
        env_id,
        seed=seed,
        max_steps=max_steps,
        base_url=base_url,
        client=client,
        **client_kwargs,
    )
