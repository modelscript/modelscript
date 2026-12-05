# SPDX-License-Identifier: AGPL-3.0-or-later
"""Adapters for Prime Intellect `verifiers`, `veRL`, and `TRL` GRPO reward callbacks."""

from __future__ import annotations

import atexit
import concurrent.futures
import math
import re
from typing import Any, Callable, Mapping, Sequence

from .client import RlvrClient

_FENCED_CODE_RE = re.compile(r"```[a-zA-Z0-9_+-]*\s*\n(.*?)```", re.DOTALL)


def _normalize_submission(
    item: Any,
    *,
    default_filename: str = "main.mo",
    default_seed: int = 0,
) -> dict[str, Any]:
    if isinstance(item, str):
        return {"files": {default_filename: item}, "seed": int(default_seed)}
    if isinstance(item, Mapping):
        if "files" in item:
            files_val = item["files"]
            out: dict[str, Any] = {
                "files": dict(files_val) if isinstance(files_val, Mapping) else files_val,
                "seed": int(item.get("seed", default_seed)),
            }
            for k, v in item.items():
                if k not in ("files", "seed"):
                    out[k] = v
            return out
        if "code" in item:
            fname = str(item.get("filename", default_filename))
            return {
                "files": {fname: str(item["code"])},
                "seed": int(item.get("seed", default_seed)),
            }
        # Treat mapping of filename -> content directly as files
        return {
            "files": {str(k): str(v) for k, v in item.items()},
            "seed": int(default_seed),
        }
    raise TypeError(f"Unsupported submission item type: {type(item).__name__}")


def _merge_batch_responses(
    responses: Sequence[dict[str, Any] | list[Any]],
) -> dict[str, Any] | list[Any]:
    if not responses:
        return {"results": []}
    if len(responses) == 1:
        return responses[0]

    if all(isinstance(r, list) for r in responses):
        merged_list: list[Any] = []
        for r in responses:
            merged_list.extend(r)  # type: ignore[arg-type]
        return merged_list

    list_key: str | None = None
    first = responses[0]
    if isinstance(first, Mapping):
        for candidate in ("results", "verdicts", "items"):
            if isinstance(first.get(candidate), list):
                list_key = candidate
                break

    if list_key is None:
        return {"results": list(responses)}

    merged_items: list[Any] = []
    merged_dict: dict[str, Any] = dict(first) if isinstance(first, Mapping) else {}
    for resp in responses:
        if isinstance(resp, Mapping) and isinstance(resp.get(list_key), list):
            merged_items.extend(resp[list_key])
    merged_dict[list_key] = merged_items
    return merged_dict


def _extract_items_list(resp: dict[str, Any] | list[Any]) -> list[Any]:
    if isinstance(resp, list):
        return resp
    if isinstance(resp, Mapping):
        for key in ("results", "verdicts", "items"):
            val = resp.get(key)
            if isinstance(val, list):
                return val
    return []


def batch_verify(
    env_id: str,
    submissions: Sequence[Any],
    *,
    base_url: str | None = None,
    concurrency: int = 1,
    client: RlvrClient | None = None,
    default_filename: str = "main.mo",
    default_seed: int = 0,
    **client_kwargs: Any,
) -> dict[str, Any] | list[Any]:
    """Verify a batch of submissions via ``POST /v1/batch/verify``.

    When ``concurrency > 1`` and multiple submissions are provided, splits the
    batch across a stdlib ``ThreadPoolExecutor`` while preserving input order.
    """
    normalized = [
        _normalize_submission(
            sub,
            default_filename=default_filename,
            default_seed=default_seed,
        )
        for sub in submissions
    ]
    if not normalized:
        return {"env_id": env_id, "results": []}

    owns_client = client is None
    active_client = client if client is not None else RlvrClient(base_url=base_url, **client_kwargs)

    try:
        workers = max(1, int(concurrency))
        if workers == 1 or len(normalized) == 1:
            return active_client.batch_verify(env_id, normalized)

        workers = min(workers, len(normalized))
        chunk_size = math.ceil(len(normalized) / workers)
        chunks = [
            normalized[i : i + chunk_size]
            for i in range(0, len(normalized), chunk_size)
        ]

        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [
                pool.submit(active_client.batch_verify, env_id, chunk)
                for chunk in chunks
            ]
            chunk_responses = [fut.result() for fut in futures]

        return _merge_batch_responses(chunk_responses)
    finally:
        if owns_client:
            active_client.close()


def _extract_text_from_completion(
    completion: Any,
    *,
    extract_fenced: bool = True,
) -> str | dict[str, Any]:
    if isinstance(completion, Mapping):
        if "files" in completion and isinstance(completion["files"], Mapping):
            return {"files": dict(completion["files"])}
        for key in ("content", "text", "code"):
            if key in completion and isinstance(completion[key], str):
                text = completion[key]
                break
        else:
            text = str(completion)
    elif isinstance(completion, list):
        # Chat-format completion: list of {"role": ..., "content": ...}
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


def _extract_reward_float(item: Any, score_key: str) -> float:
    if isinstance(item, (int, float)) and not isinstance(item, bool):
        return float(item)
    if isinstance(item, Mapping):
        if score_key in item and item[score_key] is not None:
            return float(item[score_key])
        if "score" in item and item["score"] is not None:
            return float(item["score"])
        if "passed" in item:
            return 1.0 if bool(item["passed"]) else 0.0
    return 0.0


def make_reward_fn(
    env_id: str,
    *,
    base_url: str | None = None,
    concurrency: int = 1,
    client: RlvrClient | None = None,
    default_filename: str = "main.mo",
    seed: int = 0,
    score_key: str = "reward",
    extract_code: Callable[[Any], str | Mapping[str, str]] | None = None,
    extract_fenced: bool = True,
    **client_kwargs: Any,
) -> Callable[..., list[float]]:
    """Build a batch reward callback compatible with ``verifiers``, ``veRL``, and ``TRL`` GRPO.

    Supports:
      - ``reward_fn(completions=..., prompts=..., **kwargs)`` (TRL GRPO / verifiers)
      - ``reward_fn(prompts, completions, **kwargs)`` (2 positional args)
      - ``reward_fn(completions, **kwargs)`` (1 positional arg)
      - ``reward_fn(solution_strs=..., **kwargs)`` (veRL alias)
    """
    owns_client = client is None
    active_client = client if client is not None else RlvrClient(base_url=base_url, **client_kwargs)
    if owns_client:
        atexit.register(active_client.close)

    def reward_fn(*args: Any, **kwargs: Any) -> list[float]:
        completions = kwargs.get("completions")
        if completions is None:
            completions = kwargs.get("solution_strs")
        if completions is None and "completion" in kwargs:
            completions = [kwargs["completion"]]

        if completions is None:
            if len(args) == 1:
                completions = args[0]
            elif len(args) >= 2:
                completions = args[1]
            else:
                raise TypeError(
                    "reward_fn expected `completions` (or `solution_strs`) argument."
                )

        comp_list = list(completions)
        if not comp_list:
            return []

        seeds_kw = kwargs.get("seeds")
        seed_kw = kwargs.get("seed")
        filenames_kw = kwargs.get("filenames")
        filename_kw = kwargs.get("filename", default_filename)

        submissions: list[dict[str, Any]] = []
        for idx, comp in enumerate(comp_list):
            if isinstance(seeds_kw, Sequence) and not isinstance(seeds_kw, (str, bytes)):
                item_seed = int(seeds_kw[idx]) if idx < len(seeds_kw) else int(seed)
            elif isinstance(seed_kw, Sequence) and not isinstance(seed_kw, (str, bytes)):
                item_seed = int(seed_kw[idx]) if idx < len(seed_kw) else int(seed)
            elif seed_kw is not None:
                item_seed = int(seed_kw)
            else:
                item_seed = int(seed)

            if isinstance(filenames_kw, Sequence) and not isinstance(filenames_kw, (str, bytes)):
                item_fname = str(filenames_kw[idx]) if idx < len(filenames_kw) else default_filename
            else:
                item_fname = str(filename_kw)

            if extract_code is not None:
                extracted = extract_code(comp)
            else:
                extracted = _extract_text_from_completion(comp, extract_fenced=extract_fenced)

            if isinstance(extracted, Mapping):
                if "files" in extracted and isinstance(extracted["files"], Mapping):
                    files = dict(extracted["files"])
                else:
                    files = {str(k): str(v) for k, v in extracted.items()}
            else:
                files = {item_fname: str(extracted)}

            submissions.append({"files": files, "seed": item_seed})

        response = batch_verify(
            env_id,
            submissions,
            concurrency=concurrency,
            client=active_client,
            default_filename=default_filename,
            default_seed=seed,
        )
        items = _extract_items_list(response)
        rewards = [_extract_reward_float(item, score_key) for item in items]

        # Pad or truncate conservatively if server returned mismatched length
        if len(rewards) < len(comp_list):
            rewards.extend([0.0] * (len(comp_list) - len(rewards)))
        elif len(rewards) > len(comp_list):
            rewards = rewards[: len(comp_list)]
        return rewards

    reward_fn.close = active_client.close if owns_client else (lambda: None)  # type: ignore[attr-defined]
    reward_fn.client = active_client  # type: ignore[attr-defined]
    reward_fn.env_id = env_id  # type: ignore[attr-defined]
    return reward_fn
