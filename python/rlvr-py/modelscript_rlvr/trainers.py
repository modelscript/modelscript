# SPDX-License-Identifier: AGPL-3.0-or-later
"""Training-loop integrations for ModelScript RLVR: masking, GRPO/Dr.GRPO/DAPO, verifiers, veRL, and TRL."""

from __future__ import annotations

import asyncio
import concurrent.futures
import json
import math
import re
from typing import Any, Callable, Mapping, NamedTuple, Sequence

from .async_client import (
    AsyncRlvrClient,
    DEFAULT_TOOL_SCHEMAS,
    _invoke_policy,
    extract_tool_calls,
    get_openai_tool_schemas,
    normalize_assistant_message,
    parse_openai_tool_call,
)

try:
    import verifiers as _verifiers  # type: ignore[import-not-found]

    _HAS_VERIFIERS = True
except ImportError:
    _verifiers = None
    _HAS_VERIFIERS = False


_FENCED_CODE_RE = re.compile(r"```[a-zA-Z0-9_+-]*\s*\n(.*?)```", re.DOTALL)
_UNIFIED_HUNK_RE = re.compile(r"^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@")
_CODEX_UPDATE_FILE_RE = re.compile(r"^\*\*\*\s+(?:Update|Add)\s+File:\s*(.+)$")
_SEARCH_REPLACE_RE = re.compile(
    r"<<<<<<<\s*SEARCH\s*\n(.*?)\n=======\s*\n(.*?)\n>>>>>>>\s*REPLACE",
    re.DOTALL,
)


# ── TokenTrajectoryMasker ─────────────────────────────────────────────────────


class MaskedTrajectory(NamedTuple):
    """Tokenized multi-turn trajectory with per-token loss mask and per-step rewards."""

    token_ids: list[int]
    loss_mask: list[int]
    step_rewards: list[float]


def _default_byte_tokenizer(text: str) -> list[int]:
    """Deterministic pure-stdlib UTF-8 byte tokenizer fallback."""
    return list(text.encode("utf-8"))


def _resolve_tokenizer(
    tokenizer: Callable[[str], Sequence[int]] | Any | None,
) -> Callable[[str], list[int]]:
    if tokenizer is None:
        return _default_byte_tokenizer
    if callable(tokenizer):
        def _call_tok(text: str) -> list[int]:
            res = tokenizer(text)
            if isinstance(res, Mapping) and "input_ids" in res:
                return [int(t) for t in res["input_ids"]]
            return [int(t) for t in res]

        return _call_tok
    if hasattr(tokenizer, "encode"):
        def _encode_tok(text: str) -> list[int]:
            return [int(t) for t in tokenizer.encode(text)]

        return _encode_tok
    raise TypeError(
        "tokenizer must be None, a callable(str) -> Sequence[int], or expose .encode(str)."
    )


def _serialize_message_body(msg: Mapping[str, Any], include_tool_calls: bool = True) -> str:
    parts: list[str] = []
    content = msg.get("content")
    if content is not None and content != "":
        parts.append(content if isinstance(content, str) else json.dumps(content))
    if include_tool_calls and msg.get("tool_calls"):
        parts.append(json.dumps(msg["tool_calls"], sort_keys=True))
    return "\n".join(parts)


class TokenTrajectoryMasker:
    """Tokenize multi-turn conversations / step transcripts and emit loss masks.

    Assistant completions and assistant tool calls receive ``loss_mask = 1``.
    System, user, tool, environment, and compiler observation messages receive
    ``loss_mask = 0``.
    """

    ASSISTANT_ROLES = frozenset({"assistant", "model"})
    OBSERVATION_ROLES = frozenset(
        {"system", "user", "tool", "environment", "env", "observation", "compiler"}
    )

    def __init__(
        self,
        tokenizer: Callable[[str], Sequence[int]] | Any | None = None,
        *,
        include_tool_calls_in_loss: bool = True,
        role_header: bool = False,
    ) -> None:
        self._tokenize = _resolve_tokenizer(tokenizer)
        self.include_tool_calls_in_loss = bool(include_tool_calls_in_loss)
        self.role_header = bool(role_header)

    def _transcript_to_messages(
        self,
        trajectory: Sequence[Mapping[str, Any]] | Mapping[str, Any],
        step_rewards: Sequence[float] | None,
    ) -> tuple[list[dict[str, Any]], list[float]]:
        extracted_rewards: list[float] = []
        if isinstance(trajectory, Mapping):
            if isinstance(trajectory.get("step_rewards"), Sequence):
                extracted_rewards = [float(r) for r in trajectory["step_rewards"]]
            elif isinstance(trajectory.get("steps"), Sequence):
                extracted_rewards = [
                    float(s.get("reward", 0.0))
                    for s in trajectory["steps"]
                    if isinstance(s, Mapping)
                ]

            if isinstance(trajectory.get("messages"), Sequence):
                msgs = [dict(m) for m in trajectory["messages"] if isinstance(m, Mapping)]
            elif isinstance(trajectory.get("steps"), Sequence):
                msgs = []
                if trajectory.get("prompt") is not None:
                    msgs.append({"role": "user", "content": str(trajectory["prompt"])})
                for s in trajectory["steps"]:
                    if not isinstance(s, Mapping):
                        continue
                    action = s.get("action")
                    obs = s.get("observation")
                    if action is not None:
                        msgs.append(
                            {
                                "role": "assistant",
                                "content": action if isinstance(action, str) else "",
                                "tool_calls": None if isinstance(action, str) else [action],
                            }
                        )
                    if obs is not None:
                        msgs.append(
                            {
                                "role": "tool",
                                "content": obs if isinstance(obs, str) else json.dumps(obs),
                                "reward": float(s.get("reward", 0.0)),
                            }
                        )
            else:
                msgs = [dict(trajectory)]
        else:
            msgs = [dict(m) for m in trajectory if isinstance(m, Mapping)]

        if step_rewards is not None:
            resolved_rewards = [float(r) for r in step_rewards]
        elif extracted_rewards:
            resolved_rewards = extracted_rewards
        else:
            resolved_rewards = [
                float(m["reward"])
                for m in msgs
                if "reward" in m and m["reward"] is not None
            ]

        return msgs, resolved_rewards

    def mask(
        self,
        trajectory: Sequence[Mapping[str, Any]] | Mapping[str, Any],
        *,
        step_rewards: Sequence[float] | None = None,
    ) -> MaskedTrajectory:
        """Emit ``MaskedTrajectory(token_ids, loss_mask, step_rewards)``."""
        msgs, resolved_rewards = self._transcript_to_messages(trajectory, step_rewards)
        token_ids: list[int] = []
        loss_mask: list[int] = []

        for msg in msgs:
            role = str(msg.get("role", "user")).lower()
            is_assistant = role in self.ASSISTANT_ROLES

            if self.role_header:
                hdr_tokens = self._tokenize(f"<{role}>\n")
                token_ids.extend(hdr_tokens)
                loss_mask.extend([0] * len(hdr_tokens))

            content = msg.get("content")
            if content is not None and content != "":
                text = content if isinstance(content, str) else json.dumps(content)
                c_tokens = self._tokenize(text)
                token_ids.extend(c_tokens)
                loss_mask.extend([1 if is_assistant else 0] * len(c_tokens))

            tool_calls = msg.get("tool_calls")
            if tool_calls:
                tc_text = json.dumps(tool_calls, sort_keys=True)
                tc_tokens = self._tokenize(tc_text)
                token_ids.extend(tc_tokens)
                tc_mask_val = 1 if (is_assistant and self.include_tool_calls_in_loss) else 0
                loss_mask.extend([tc_mask_val] * len(tc_tokens))

        return MaskedTrajectory(
            token_ids=token_ids,
            loss_mask=loss_mask,
            step_rewards=resolved_rewards,
        )

    __call__ = mask

    def mask_batch(
        self,
        trajectories: Sequence[Sequence[Mapping[str, Any]] | Mapping[str, Any]],
    ) -> list[MaskedTrajectory]:
        """Mask a batch of trajectories."""
        return [self.mask(t) for t in trajectories]


# ── GRPO / Dr.GRPO / DAPO / REINFORCE++ Advantage & Filtering ───────────────────


def _group_rewards_input(
    rewards: Sequence[Any],
    *,
    group_size: int | None = None,
    group_ids: Sequence[Any] | None = None,
) -> tuple[list[list[float]], bool]:
    if not rewards:
        return [], False

    first = rewards[0]
    if isinstance(first, Sequence) and not isinstance(first, (str, bytes)):
        return [[float(x) for x in grp] for grp in rewards], True

    flat = [float(x) for x in rewards]
    if group_ids is not None:
        if len(group_ids) != len(flat):
            raise ValueError("group_ids length must match rewards length.")
        grouped_map: dict[Any, list[float]] = {}
        order: list[Any] = []
        for gid, val in zip(group_ids, flat):
            if gid not in grouped_map:
                grouped_map[gid] = []
                order.append(gid)
            grouped_map[gid].append(val)
        return [grouped_map[gid] for gid in order], False

    if group_size is not None and int(group_size) > 0:
        g = int(group_size)
        return [flat[i : i + g] for i in range(0, len(flat), g)], False

    return [flat], False


def _mean_and_std(values: Sequence[float]) -> tuple[float, float]:
    n = len(values)
    if n == 0:
        return 0.0, 0.0
    mean = sum(values) / n
    var = sum((x - mean) ** 2 for x in values) / n
    return mean, math.sqrt(var)


def compute_grpo_advantages(
    rewards: Sequence[Any],
    variant: str = "dr_grpo",
    eps: float = 1e-6,
    *,
    group_size: int | None = None,
    group_ids: Sequence[Any] | None = None,
    return_metadata: bool | None = None,
) -> list[Any] | dict[str, Any]:
    """Compute policy-gradient advantages under ``grpo``, ``dr_grpo``, ``dapo``, or ``reinforce_pp``.

    - ``grpo``: ``(r - mean) / max(std, eps)`` per prompt group.
    - ``dr_grpo``: unbiased ``r - mean`` per prompt group (avoids std/length bias).
    - ``dapo``: group-level normalized advantages + mask/filter metadata for zero-variance groups.
    - ``reinforce_pp``: batch-global ``(r - global_mean) / max(global_std, eps)``.
    """
    norm_variant = variant.strip().lower()
    if norm_variant not in ("grpo", "dr_grpo", "dapo", "reinforce_pp"):
        raise ValueError(
            f"Unsupported advantage variant {variant!r}. "
            "Expected 'dr_grpo', 'dapo', 'grpo', or 'reinforce_pp'."
        )

    grouped, was_2d = _group_rewards_input(
        rewards, group_size=group_size, group_ids=group_ids
    )
    want_meta = (norm_variant == "dapo") if return_metadata is None else bool(return_metadata)

    if not grouped:
        empty_adv: list[Any] = []
        if want_meta:
            return {
                "advantages": empty_adv,
                "group_mask": [],
                "sample_mask": [],
                "kept_group_indices": [],
                "dropped_group_indices": [],
                "group_means": [],
                "group_stds": [],
                "zero_variance_count": 0,
                "variant": norm_variant,
            }
        return empty_adv

    group_means: list[float] = []
    group_stds: list[float] = []
    group_mask: list[bool] = []
    kept_indices: list[int] = []
    dropped_indices: list[int] = []
    grouped_advs: list[list[float]] = []
    grouped_sample_mask: list[list[bool]] = []

    if norm_variant == "reinforce_pp":
        all_vals = [r for grp in grouped for r in grp]
        g_mean, g_std = _mean_and_std(all_vals)
        denom = max(g_std, float(eps))
        for idx, grp in enumerate(grouped):
            m, s = _mean_and_std(grp)
            group_means.append(m)
            group_stds.append(s)
            is_active = len(grp) > 0 and s > float(eps)
            group_mask.append(is_active)
            (kept_indices if is_active else dropped_indices).append(idx)
            grouped_advs.append([(r - g_mean) / denom for r in grp])
            grouped_sample_mask.append([True] * len(grp))
    else:
        for idx, grp in enumerate(grouped):
            m, s = _mean_and_std(grp)
            group_means.append(m)
            group_stds.append(s)
            is_active = len(grp) > 0 and s > float(eps)
            group_mask.append(is_active)
            (kept_indices if is_active else dropped_indices).append(idx)

            if norm_variant == "dr_grpo":
                grouped_advs.append([r - m for r in grp])
                grouped_sample_mask.append([True] * len(grp))
            elif norm_variant == "grpo":
                denom = max(s, float(eps))
                grouped_advs.append([0.0 if s <= float(eps) else (r - m) / denom for r in grp])
                grouped_sample_mask.append([True] * len(grp))
            else:  # dapo
                if is_active:
                    denom = max(s, float(eps))
                    grouped_advs.append([(r - m) / denom for r in grp])
                    grouped_sample_mask.append([True] * len(grp))
                else:
                    grouped_advs.append([0.0 for _ in grp])
                    grouped_sample_mask.append([False] * len(grp))

    if was_2d:
        out_adv: Any = grouped_advs
        out_sample_mask: Any = grouped_sample_mask
    else:
        out_adv = [a for grp in grouped_advs for a in grp]
        out_sample_mask = [flag for grp in grouped_sample_mask for flag in grp]

    if want_meta:
        return {
            "advantages": out_adv,
            "group_mask": group_mask,
            "sample_mask": out_sample_mask,
            "kept_group_indices": kept_indices,
            "dropped_group_indices": dropped_indices,
            "group_means": group_means,
            "group_stds": group_stds,
            "zero_variance_count": len(dropped_indices),
            "variant": norm_variant,
        }
    return out_adv


def _extract_group_rewards(group: Any) -> list[float]:
    if isinstance(group, Mapping):
        raw = group.get("rewards")
        if raw is None:
            raw = group.get("scores", [])
        return [float(x) for x in raw]
    rewards: list[float] = []
    for item in group:
        if isinstance(item, Mapping):
            val = item.get("reward", item.get("score", 0.0))
            rewards.append(float(val if val is not None else 0.0))
        else:
            rewards.append(float(item))
    return rewards


def filter_zero_variance_groups(
    groups: Sequence[Any],
    min_std: float = 1e-6,
) -> dict[str, Any]:
    """DAPO dynamic sampling filter returning prompt groups with ``std > min_std``."""
    groups_list = list(groups)
    kept_groups: list[Any] = []
    kept_indices: list[int] = []
    dropped_indices: list[int] = []
    group_means: list[float] = []
    group_stds: list[float] = []

    threshold = float(min_std)
    for idx, grp in enumerate(groups_list):
        rewards = _extract_group_rewards(grp)
        mean, std = _mean_and_std(rewards)
        group_means.append(mean)
        group_stds.append(std)
        if rewards and std > threshold:
            kept_groups.append(grp)
            kept_indices.append(idx)
        else:
            dropped_indices.append(idx)

    total = len(groups_list)
    return {
        "groups": kept_groups,
        "kept_indices": kept_indices,
        "dropped_indices": dropped_indices,
        "group_means": group_means,
        "group_stds": group_stds,
        "stats": {
            "total_groups": total,
            "kept_count": len(kept_groups),
            "dropped_count": len(dropped_indices),
            "kept_fraction": (len(kept_groups) / total) if total > 0 else 0.0,
            "min_std": threshold,
        },
    }


# ── ModelScriptMultiTurnVerifiersEnv ──────────────────────────────────────────


def _extract_gate_scores(step_res: Mapping[str, Any], info: Mapping[str, Any]) -> list[float]:
    raw_gates = step_res.get("gate_results") or step_res.get("gateResults")
    if raw_gates is None:
        raw_gates = info.get("gate_results") or info.get("gateResults")
    if raw_gates is None and isinstance(step_res.get("verdict"), Mapping):
        v = step_res["verdict"]
        raw_gates = v.get("gate_results") or v.get("gateResults")
    if not isinstance(raw_gates, list):
        return []
    scores: list[float] = []
    for g in raw_gates:
        if isinstance(g, Mapping):
            if g.get("score") is not None:
                scores.append(float(g["score"]))
            elif "passed" in g:
                scores.append(1.0 if bool(g["passed"]) else 0.0)
    return scores


class ModelScriptMultiTurnVerifiersEnv:
    """Async ``verifiers.MultiTurnEnv``-compatible environment for ModelScript RLVR.

    Combines intermediate gate-level process credit with terminal verifier reward
    via ``process_weight`` and ``terminal_weight``. Works with zero third-party
    dependencies when ``verifiers`` is not installed.
    """

    def __init__(
        self,
        env_id: str,
        *,
        client: AsyncRlvrClient | None = None,
        base_url: str | None = None,
        endpoint: str | None = None,
        max_turns: int = 8,
        seed: int = 0,
        process_weight: float = 0.2,
        terminal_weight: float = 0.8,
        tools: Sequence[Mapping[str, Any]] | None = None,
        system_prompt: str | None = None,
        **client_kwargs: Any,
    ) -> None:
        self.env_id = str(env_id)
        self.max_turns = max(1, int(max_turns))
        self.default_seed = int(seed)
        self.process_weight = float(process_weight)
        self.terminal_weight = float(terminal_weight)
        self.system_prompt = system_prompt
        self._tools = (
            get_openai_tool_schemas(tools)
            if tools is not None
            else get_openai_tool_schemas(DEFAULT_TOOL_SCHEMAS)
        )

        if client is not None:
            self.client = client
            self._owns_client = False
        else:
            self.client = AsyncRlvrClient(
                endpoint=endpoint,
                base_url=base_url,
                **client_kwargs,
            )
            self._owns_client = True

    def get_tool_schemas(self) -> list[dict[str, Any]]:
        """Return OpenAI-format tool schemas exposed to the policy."""
        return [dict(t) for t in self._tools]

    async def reset(
        self,
        *,
        prompt: Any = None,
        seed: int | None = None,
        max_steps: int | None = None,
        options: Mapping[str, Any] | None = None,
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Start a remote episode and return ``(initial_messages, state)``."""
        ep_seed = self.default_seed if seed is None else int(seed)
        effective_steps = max(1, int(max_steps if max_steps is not None else self.max_turns))
        ep = await self.client.create_episode(
            self.env_id,
            seed=ep_seed,
            max_steps=effective_steps,
            options=options,
        )
        ep_id = str(ep.get("episode_id") or ep.get("session_id") or ep.get("id") or "")
        if not ep_id:
            raise RuntimeError(f"Server did not return episode_id: {ep!r}")

        obs0 = ep.get("observation", ep.get("obs"))
        info0 = dict(ep["info"]) if isinstance(ep.get("info"), Mapping) else {}

        messages: list[dict[str, Any]] = []
        if self.system_prompt:
            messages.append({"role": "system", "content": self.system_prompt})

        if prompt is not None:
            if isinstance(prompt, Sequence) and not isinstance(prompt, (str, bytes)):
                for m in prompt:
                    if isinstance(m, Mapping):
                        messages.append(dict(m))
                    else:
                        messages.append({"role": "user", "content": str(m)})
            else:
                messages.append({"role": "user", "content": str(prompt)})
        else:
            user_text = (
                obs0.get("prompt")
                if isinstance(obs0, Mapping) and obs0.get("prompt") is not None
                else (obs0 if isinstance(obs0, str) else json.dumps(obs0))
            )
            messages.append({"role": "user", "content": str(user_text)})

        state: dict[str, Any] = {
            "episode_id": ep_id,
            "env_id": self.env_id,
            "seed": ep_seed,
            "turn": 0,
            "max_turns": effective_steps,
            "terminated": False,
            "truncated": False,
            "passed": False,
            "terminal_reward": 0.0,
            "step_rewards": [],
            "gate_scores": [],
            "process_step_rewards": [],
            "terminal_gate_scores": [],
            "verdict": None,
            "steps": [],
            "observation": obs0,
            "info": info0,
        }
        return messages, state

    async def is_completed(
        self,
        messages: Sequence[Mapping[str, Any]],
        state: Mapping[str, Any],
    ) -> bool:
        """Return ``True`` when the multi-turn episode has terminated or reached max turns."""
        if state.get("terminated") or state.get("truncated"):
            return True
        max_turns = int(state.get("max_turns", self.max_turns))
        return int(state.get("turn", 0)) >= max_turns

    async def env_response(
        self,
        messages: Sequence[Mapping[str, Any]],
        state: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Execute tool calls from the latest assistant turn and return tool observations."""
        if not messages:
            return [], state

        last_msg = messages[-1]
        tool_calls = extract_tool_calls(last_msg)
        state["turn"] = int(state.get("turn", 0)) + 1

        if not tool_calls:
            # No tool call emitted; prompt once or let max_turns terminate
            return [
                {
                    "role": "user",
                    "content": "No tool call detected. Use edit_file, apply_patch, check_diagnostics, run_public_sim, or submit.",
                }
            ], state

        new_messages: list[dict[str, Any]] = []
        ep_id = str(state["episode_id"])

        for tc in tool_calls:
            call_id, tool_name, action = parse_openai_tool_call(tc)
            step_res = await self.client.step(ep_id, action)
            obs = step_res.get("observation", step_res.get("obs"))
            reward = float(step_res.get("reward", 0.0) or 0.0)
            terminated = bool(step_res.get("terminated", step_res.get("done", False)))
            truncated = bool(step_res.get("truncated", False))
            info = dict(step_res["info"]) if isinstance(step_res.get("info"), Mapping) else {}

            verdict: dict[str, Any] | None = None
            if isinstance(step_res.get("verdict"), Mapping):
                verdict = dict(step_res["verdict"])
            elif isinstance(info.get("verdict"), Mapping):
                verdict = dict(info["verdict"])

            gate_scores = _extract_gate_scores(step_res, info)
            state["step_rewards"].append(reward)

            if terminated:
                state["terminated"] = True
                term_r = float(verdict["reward"]) if verdict and "reward" in verdict else reward
                state["terminal_reward"] = term_r
                if verdict is not None:
                    state["verdict"] = verdict
                if verdict is not None and "passed" in verdict:
                    state["passed"] = bool(verdict["passed"])
                elif "passed" in info:
                    state["passed"] = bool(info["passed"])
                elif term_r > 0.0:
                    state["passed"] = True
                if gate_scores:
                    state["terminal_gate_scores"].extend(gate_scores)
            else:
                if gate_scores:
                    state["gate_scores"].extend(gate_scores)
                else:
                    state["process_step_rewards"].append(reward)

            if truncated:
                state["truncated"] = True

            state["observation"] = obs
            state["info"] = info
            state["steps"].append(
                {
                    "step": len(state["steps"]),
                    "turn": state["turn"],
                    "tool_call_id": call_id,
                    "tool_name": tool_name,
                    "action": action,
                    "observation": obs,
                    "reward": reward,
                    "terminated": terminated,
                    "truncated": truncated,
                    "gate_scores": gate_scores,
                    "info": info,
                }
            )

            obs_text = obs if isinstance(obs, str) else json.dumps(obs)
            new_messages.append(
                {
                    "role": "tool",
                    "tool_call_id": call_id,
                    "name": tool_name,
                    "content": obs_text,
                    "reward": reward,
                }
            )

            if terminated or truncated:
                break

        return new_messages, state

    async def score_rollout(self, state: Mapping[str, Any]) -> dict[str, Any]:
        """Combine gate-level process credit and terminal verifier reward."""
        terminal_reward = float(state.get("terminal_reward", 0.0))
        gate_scores = [float(x) for x in state.get("gate_scores", [])]
        proc_steps = [float(x) for x in state.get("process_step_rewards", [])]
        term_gates = [float(x) for x in state.get("terminal_gate_scores", [])]

        if gate_scores:
            process_reward = sum(gate_scores) / len(gate_scores)
        elif proc_steps:
            process_reward = sum(proc_steps) / len(proc_steps)
        elif term_gates:
            process_reward = sum(term_gates) / len(term_gates)
        else:
            process_reward = terminal_reward

        total_weight = self.process_weight + self.terminal_weight
        if total_weight > 0.0:
            combined = (
                self.process_weight * process_reward
                + self.terminal_weight * terminal_reward
            ) / total_weight
        else:
            combined = terminal_reward

        return {
            "reward": float(combined),
            "terminal_reward": float(terminal_reward),
            "process_reward": float(process_reward),
            "passed": bool(state.get("passed", False)),
            "step_rewards": [float(r) for r in state.get("step_rewards", [])],
            "turns": int(state.get("turn", 0)),
        }

    async def rollout(
        self,
        prompt: Any,
        completion_fn: Callable[..., Any],
        *,
        seed: int | None = None,
        max_turns: int | None = None,
        options: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Run a full async multi-turn rollout using ``completion_fn``."""
        messages, state = await self.reset(
            prompt=prompt,
            seed=seed,
            max_steps=max_turns,
            options=options,
        )
        tools = self.get_tool_schemas()
        try:
            while not await self.is_completed(messages, state):
                raw = await _invoke_policy(completion_fn, messages, tools, state)
                assistant_msg = normalize_assistant_message(raw)
                messages.append(assistant_msg)
                resp_msgs, state = await self.env_response(messages, state)
                messages.extend(resp_msgs)
            score = await self.score_rollout(state)
            return {
                "messages": messages,
                "state": state,
                **score,
            }
        finally:
            ep_id = state.get("episode_id")
            if ep_id:
                try:
                    await self.client.delete_episode(str(ep_id))
                except Exception:
                    pass

    async def close(self) -> None:
        if self._owns_client:
            await self.client.close()

    async def __aenter__(self) -> ModelScriptMultiTurnVerifiersEnv:
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()


# ── VerlAgentLoopAdapter ──────────────────────────────────────────────────────


class VerlAgentLoopAdapter:
    """Async ``veRL`` / ``SkyRL`` multi-turn agent-loop adapter.

    Executes batched group rollouts concurrently, masks token trajectories with
    :class:`TokenTrajectoryMasker`, and computes ``dr_grpo`` / ``dapo`` / ``grpo`` /
    ``reinforce_pp`` advantages with optional DAPO zero-variance group filtering.
    """

    def __init__(
        self,
        env_id: str,
        *,
        client: AsyncRlvrClient | None = None,
        base_url: str | None = None,
        endpoint: str | None = None,
        group_size: int = 4,
        max_turns: int = 8,
        max_concurrency: int = 16,
        advantage_variant: str = "dr_grpo",
        tokenizer: Callable[[str], Sequence[int]] | Any | None = None,
        process_weight: float = 0.2,
        terminal_weight: float = 0.8,
        min_std: float = 1e-6,
        system_prompt: str | None = None,
        tools: Sequence[Mapping[str, Any]] | None = None,
        **client_kwargs: Any,
    ) -> None:
        self.env_id = str(env_id)
        self.group_size = max(1, int(group_size))
        self.max_turns = max(1, int(max_turns))
        self.max_concurrency = max(1, int(max_concurrency))
        self.advantage_variant = advantage_variant
        self.min_std = float(min_std)
        self.masker = TokenTrajectoryMasker(tokenizer=tokenizer)

        if client is not None:
            self.client = client
            self._owns_client = False
        else:
            self.client = AsyncRlvrClient(
                endpoint=endpoint,
                base_url=base_url,
                max_concurrency=max(self.max_concurrency, 16),
                **client_kwargs,
            )
            self._owns_client = True

        self.env = ModelScriptMultiTurnVerifiersEnv(
            self.env_id,
            client=self.client,
            max_turns=self.max_turns,
            process_weight=process_weight,
            terminal_weight=terminal_weight,
            system_prompt=system_prompt,
            tools=tools,
        )

    async def run_group_rollouts(
        self,
        prompts: Sequence[Any],
        policy_fn: Callable[..., Any],
        *,
        seeds: Sequence[int] | None = None,
        group_size: int | None = None,
        variant: str | None = None,
        filter_zero_variance: bool | None = None,
    ) -> dict[str, Any]:
        """Run ``len(prompts) * group_size`` multi-turn rollouts and return masked trajectories + advantages."""
        prompt_list = list(prompts)
        g = max(1, int(group_size if group_size is not None else self.group_size))
        eff_variant = variant if variant is not None else self.advantage_variant
        sem = asyncio.Semaphore(self.max_concurrency)

        async def _one_rollout(p_idx: int, r_idx: int, prompt: Any) -> dict[str, Any]:
            base_seed = (
                int(seeds[p_idx]) if seeds is not None and p_idx < len(seeds) else p_idx
            )
            rollout_seed = base_seed * g + r_idx
            async with sem:
                res = await self.env.rollout(prompt, policy_fn, seed=rollout_seed)
            masked = self.masker.mask(
                {"messages": res["messages"], "step_rewards": res["step_rewards"]}
            )
            return {
                "prompt_index": p_idx,
                "rollout_index": r_idx,
                "seed": rollout_seed,
                "reward": float(res["reward"]),
                "terminal_reward": float(res["terminal_reward"]),
                "process_reward": float(res["process_reward"]),
                "passed": bool(res["passed"]),
                "turns": int(res["turns"]),
                "token_ids": masked.token_ids,
                "loss_mask": masked.loss_mask,
                "step_rewards": masked.step_rewards,
                "messages": res["messages"],
                "steps": res["state"]["steps"],
            }

        coros = [
            _one_rollout(p_idx, r_idx, prompt)
            for p_idx, prompt in enumerate(prompt_list)
            for r_idx in range(g)
        ]
        trajectories = list(await asyncio.gather(*coros)) if coros else []

        grouped_rewards: list[list[float]] = [
            [
                trajectories[p_idx * g + r_idx]["reward"]
                for r_idx in range(g)
            ]
            for p_idx in range(len(prompt_list))
        ]

        adv_meta = compute_grpo_advantages(
            grouped_rewards,
            variant=eff_variant,
            eps=self.min_std,
            return_metadata=True,
        )
        assert isinstance(adv_meta, dict)
        grouped_advantages: list[list[float]] = adv_meta["advantages"]
        group_mask: list[bool] = adv_meta["group_mask"]
        sample_mask_2d: list[list[bool]] = adv_meta["sample_mask"]

        apply_filter = (
            (eff_variant.strip().lower() == "dapo")
            if filter_zero_variance is None
            else bool(filter_zero_variance)
        )
        filter_res = filter_zero_variance_groups(grouped_rewards, min_std=self.min_std)

        flat_advantages: list[float] = []
        flat_rewards: list[float] = []
        flat_sample_mask: list[bool] = []
        for p_idx in range(len(prompt_list)):
            for r_idx in range(g):
                t = trajectories[p_idx * g + r_idx]
                adv = grouped_advantages[p_idx][r_idx]
                active = group_mask[p_idx] if apply_filter else True
                t["advantage"] = adv
                t["active"] = active
                flat_advantages.append(adv)
                flat_rewards.append(t["reward"])
                flat_sample_mask.append(sample_mask_2d[p_idx][r_idx] if apply_filter else True)

        return {
            "trajectories": trajectories,
            "token_ids": [t["token_ids"] for t in trajectories],
            "loss_mask": [t["loss_mask"] for t in trajectories],
            "rewards": grouped_rewards,
            "flat_rewards": flat_rewards,
            "advantages": grouped_advantages,
            "flat_advantages": flat_advantages,
            "group_mask": group_mask,
            "sample_mask": flat_sample_mask,
            "kept_group_indices": filter_res["kept_indices"],
            "dropped_group_indices": filter_res["dropped_indices"],
            "filter_stats": filter_res["stats"],
            "variant": eff_variant,
        }

    __call__ = run_group_rollouts

    async def close(self) -> None:
        if self._owns_client:
            await self.client.close()

    async def __aenter__(self) -> VerlAgentLoopAdapter:
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()


# ── Patch & Multi-Turn Transcript Extraction for TRL ──────────────────────────


def apply_text_patch(original: str, patch_text: str) -> str:
    """Apply a unified diff or search/replace patch to ``original`` using pure stdlib."""
    sr_matches = _SEARCH_REPLACE_RE.findall(patch_text)
    if sr_matches:
        updated = original
        for search_block, replace_block in sr_matches:
            if search_block in updated:
                updated = updated.replace(search_block, replace_block, 1)
        return updated

    orig_lines = original.splitlines()
    patch_lines = patch_text.splitlines()
    hunks: list[tuple[int, int, list[str]]] = []

    i = 0
    while i < len(patch_lines):
        line = patch_lines[i]
        m = _UNIFIED_HUNK_RE.match(line)
        if m:
            old_start = max(1, int(m.group(1)))
            old_count = int(m.group(2)) if m.group(2) is not None else 1
            i += 1
            hunk_body: list[str] = []
            while i < len(patch_lines):
                cur = patch_lines[i]
                if (
                    _UNIFIED_HUNK_RE.match(cur)
                    or cur.startswith("--- ")
                    or cur.startswith("+++ ")
                    or cur.startswith("*** ")
                    or cur.startswith("diff --git ")
                ):
                    break
                if cur.startswith((" ", "+", "-")):
                    hunk_body.append(cur)
                elif cur.startswith("\\ No newline at end of file"):
                    pass
                else:
                    # Context line without leading space in loose diffs
                    hunk_body.append(" " + cur)
                i += 1
            hunks.append((old_start, old_count, hunk_body))
            continue
        i += 1

    if not hunks:
        return patch_text

    result_lines: list[str] = []
    cursor = 0  # 0-based index into orig_lines

    for old_start, _old_count, hunk_body in hunks:
        target_idx = max(0, old_start - 1)
        # Try exact position first; if mismatch, search nearby for first context/remove line
        expected_anchor = next(
            (hl[1:] for hl in hunk_body if hl.startswith((" ", "-"))),
            None,
        )
        if expected_anchor is not None and (
            target_idx >= len(orig_lines) or orig_lines[target_idx] != expected_anchor
        ):
            for probe in range(cursor, len(orig_lines)):
                if orig_lines[probe] == expected_anchor:
                    target_idx = probe
                    break

        if target_idx > cursor:
            result_lines.extend(orig_lines[cursor:target_idx])
            cursor = target_idx

        for hl in hunk_body:
            tag = hl[:1]
            text = hl[1:]
            if tag == " ":
                if cursor < len(orig_lines):
                    result_lines.append(orig_lines[cursor])
                    cursor += 1
                else:
                    result_lines.append(text)
            elif tag == "-":
                if cursor < len(orig_lines):
                    cursor += 1
            elif tag == "+":
                result_lines.append(text)

    result_lines.extend(orig_lines[cursor:])
    trailing_nl = "\n" if original.endswith("\n") or patch_text.endswith("\n") else ""
    return "\n".join(result_lines) + (trailing_nl if result_lines else "")


def _split_codex_patch_by_file(patch_text: str, default_filename: str) -> dict[str, str]:
    lines = patch_text.splitlines()
    per_file: dict[str, list[str]] = {}
    current_file: str | None = None

    for line in lines:
        if line.startswith("*** Begin Patch") or line.startswith("*** End Patch"):
            continue
        m_codex = _CODEX_UPDATE_FILE_RE.match(line)
        if m_codex:
            current_file = m_codex.group(1).strip()
            per_file.setdefault(current_file, [])
            continue
        if line.startswith("+++ "):
            target = line[4:].strip()
            if target.startswith("b/"):
                target = target[2:]
            if target and target != "/dev/null":
                current_file = target
                per_file.setdefault(current_file, [])
            continue
        if line.startswith("--- ") or line.startswith("diff --git "):
            continue
        target_key = current_file or default_filename
        per_file.setdefault(target_key, []).append(line)

    return {k: "\n".join(v) for k, v in per_file.items() if v}


def _extract_fenced_code(text: str) -> str:
    matches = _FENCED_CODE_RE.findall(text)
    if matches:
        return matches[-1].strip()
    return text


def extract_submission_files(
    completion: Any,
    *,
    default_filename: str = "main.mo",
    initial_files: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Extract final workspace files from single-turn text, fenced blocks, or multi-turn chat transcripts."""
    files: dict[str, str] = dict(initial_files) if initial_files else {}

    if isinstance(completion, Mapping):
        if isinstance(completion.get("files"), Mapping):
            files.update({str(k): str(v) for k, v in completion["files"].items()})
            return files
        if isinstance(completion.get("messages"), Sequence):
            return extract_submission_files(
                completion["messages"],
                default_filename=default_filename,
                initial_files=files,
            )
        for key in ("content", "text", "code"):
            if key in completion and isinstance(completion[key], str):
                return extract_submission_files(
                    completion[key],
                    default_filename=default_filename,
                    initial_files=files,
                )
        return {**files, default_filename: str(completion)}

    if isinstance(completion, Sequence) and not isinstance(completion, (str, bytes)):
        last_assistant_text: str | None = None
        modified = False

        for msg in completion:
            if not isinstance(msg, Mapping):
                continue
            role = str(msg.get("role", "assistant")).lower()
            if role not in ("assistant", "model"):
                continue

            for tc in extract_tool_calls(msg):
                _cid, name, action = parse_openai_tool_call(tc)
                if name in ("edit_file", "write_file") and "path" in action and "content" in action:
                    files[str(action["path"])] = str(action["content"])
                    modified = True
                elif name == "apply_patch" and "patch" in action:
                    patch_str = str(action["patch"])
                    explicit_path = action.get("path")
                    if explicit_path:
                        fpath = str(explicit_path)
                        files[fpath] = apply_text_patch(files.get(fpath, ""), patch_str)
                    else:
                        by_file = _split_codex_patch_by_file(patch_str, default_filename)
                        for fpath, sub_patch in by_file.items():
                            files[fpath] = apply_text_patch(files.get(fpath, ""), sub_patch)
                    modified = True
                elif name == "submit" and isinstance(action.get("files"), Mapping):
                    for fpath, content in action["files"].items():
                        files[str(fpath)] = str(content)
                    modified = True

            content = msg.get("content")
            if isinstance(content, str) and content.strip():
                last_assistant_text = content
                fenced_matches = _FENCED_CODE_RE.findall(content)
                if fenced_matches:
                    candidate = fenced_matches[-1].strip()
                    if "@@" in candidate or "<<<<<<< SEARCH" in candidate or "*** Update File:" in candidate:
                        by_file = _split_codex_patch_by_file(candidate, default_filename)
                        for fpath, sub_patch in by_file.items():
                            files[fpath] = apply_text_patch(files.get(fpath, ""), sub_patch)
                    else:
                        files[default_filename] = candidate
                    modified = True
                elif "@@" in content or "<<<<<<< SEARCH" in content or "*** Begin Patch" in content:
                    by_file = _split_codex_patch_by_file(content, default_filename)
                    for fpath, sub_patch in by_file.items():
                        files[fpath] = apply_text_patch(files.get(fpath, ""), sub_patch)
                    modified = True

        if not modified and last_assistant_text is not None:
            files[default_filename] = _extract_fenced_code(last_assistant_text)
        elif not files and completion:
            files[default_filename] = _extract_fenced_code(str(completion[-1]))
        return files

    text = str(completion)
    if "@@" in text or "<<<<<<< SEARCH" in text or "*** Begin Patch" in text:
        by_file = _split_codex_patch_by_file(text, default_filename)
        for fpath, sub_patch in by_file.items():
            files[fpath] = apply_text_patch(files.get(fpath, ""), sub_patch)
        return files

    files[default_filename] = _extract_fenced_code(text)
    return files


def _run_coro_sync(coro_fn: Callable[[], Any]) -> Any:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro_fn())

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(lambda: asyncio.run(coro_fn())).result()


# ── TrlMultiTurnRewardAdapter ─────────────────────────────────────────────────


class TrlMultiTurnRewardAdapter:
    """Drop-in ``TRL`` GRPO reward adapter for single- or multi-turn chat transcripts.

    Supports ``apply_patch`` unified diffs / search-replace blocks, ``edit_file`` tool
    calls, fenced Markdown code extraction, and concurrent batch verification via
    :class:`AsyncRlvrClient`.
    """

    def __init__(
        self,
        env_id: str,
        *,
        client: AsyncRlvrClient | None = None,
        base_url: str | None = None,
        endpoint: str | None = None,
        default_filename: str = "main.mo",
        default_seed: int = 0,
        max_concurrency: int = 8,
        chunk_size: int | None = None,
        score_key: str = "reward",
        initial_files: Mapping[str, str] | None = None,
        **client_kwargs: Any,
    ) -> None:
        self.env_id = str(env_id)
        self.client = client
        self.base_url = base_url
        self.endpoint = endpoint
        self.default_filename = default_filename
        self.default_seed = int(default_seed)
        self.max_concurrency = max(1, int(max_concurrency))
        self.chunk_size = chunk_size
        self.score_key = score_key
        self.initial_files = dict(initial_files) if initial_files else {}
        self._client_kwargs = dict(client_kwargs)

    def _build_submissions(
        self,
        completions: Sequence[Any],
        *,
        seeds: Sequence[int] | None = None,
        filename: str | None = None,
        filenames: Sequence[str] | None = None,
        initial_files: Mapping[str, str] | None = None,
    ) -> list[dict[str, Any]]:
        base_files = dict(self.initial_files)
        if initial_files:
            base_files.update({str(k): str(v) for k, v in initial_files.items()})

        submissions: list[dict[str, Any]] = []
        for idx, comp in enumerate(completions):
            item_seed = (
                int(seeds[idx])
                if seeds is not None and idx < len(seeds)
                else self.default_seed
            )
            item_fname = (
                str(filenames[idx])
                if filenames is not None and idx < len(filenames)
                else str(filename or self.default_filename)
            )
            files = extract_submission_files(
                comp,
                default_filename=item_fname,
                initial_files=base_files,
            )
            submissions.append({"files": files, "seed": item_seed})
        return submissions

    def _extract_rewards(
        self,
        response: dict[str, Any] | list[Any],
        expected_len: int,
    ) -> list[float]:
        if isinstance(response, list):
            items = response
        elif isinstance(response, Mapping):
            items = []
            for key in ("results", "verdicts", "items"):
                val = response.get(key)
                if isinstance(val, list):
                    items = val
                    break
        else:
            items = []

        rewards: list[float] = []
        for item in items:
            if isinstance(item, (int, float)) and not isinstance(item, bool):
                rewards.append(float(item))
            elif isinstance(item, Mapping):
                if self.score_key in item and item[self.score_key] is not None:
                    rewards.append(float(item[self.score_key]))
                elif "score" in item and item["score"] is not None:
                    rewards.append(float(item["score"]))
                elif "passed" in item:
                    rewards.append(1.0 if bool(item["passed"]) else 0.0)
                else:
                    rewards.append(0.0)
            else:
                rewards.append(0.0)

        if len(rewards) < expected_len:
            rewards.extend([0.0] * (expected_len - len(rewards)))
        elif len(rewards) > expected_len:
            rewards = rewards[:expected_len]
        return rewards

    async def ascore(
        self,
        completions: Sequence[Any],
        *,
        prompts: Sequence[Any] | None = None,
        seeds: Sequence[int] | None = None,
        filename: str | None = None,
        filenames: Sequence[str] | None = None,
        initial_files: Mapping[str, str] | None = None,
        **_kwargs: Any,
    ) -> list[float]:
        """Asynchronously verify ``completions`` concurrently and return float rewards."""
        _ = prompts  # accepted for TRL signature parity
        comp_list = list(completions)
        if not comp_list:
            return []

        submissions = self._build_submissions(
            comp_list,
            seeds=seeds,
            filename=filename,
            filenames=filenames,
            initial_files=initial_files,
        )

        if self.client is not None:
            resp = await self.client.batch_verify(
                self.env_id,
                submissions,
                max_concurrency=self.max_concurrency,
                chunk_size=self.chunk_size,
            )
        else:
            async with AsyncRlvrClient(
                endpoint=self.endpoint,
                base_url=self.base_url,
                max_concurrency=self.max_concurrency,
                **self._client_kwargs,
            ) as temp_client:
                resp = await temp_client.batch_verify(
                    self.env_id,
                    submissions,
                    max_concurrency=self.max_concurrency,
                    chunk_size=self.chunk_size,
                )

        return self._extract_rewards(resp, len(comp_list))

    def __call__(self, *args: Any, **kwargs: Any) -> list[float]:
        """Synchronous TRL ``GRPOTrainer`` reward callback."""
        completions = kwargs.pop("completions", None)
        if completions is None:
            completions = kwargs.pop("solution_strs", None)
        if completions is None:
            if len(args) == 1:
                completions = args[0]
            elif len(args) >= 2:
                kwargs.setdefault("prompts", args[0])
                completions = args[1]
            else:
                raise TypeError("TrlMultiTurnRewardAdapter expected `completions`.")

        comp_list = list(completions)
        if not comp_list:
            return []
        return _run_coro_sync(lambda: self.ascore(comp_list, **kwargs))
