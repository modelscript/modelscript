# SPDX-License-Identifier: AGPL-3.0-or-later

"""
Verifier-backed RLVR policy optimization for `modelscript_trainer`.

Supports GRPO, DAPO (dynamic zero-variance group filtering, asymmetric clip-higher
surrogate, and token-level loss averaging), Dr.GRPO (unbiased group advantages),
and REINFORCE++ (batch-global normalization) across both PyTorch and pure-NumPy
autograd backends, with multi-token autoregressive rollouts and token-level
prompt/observation loss masking.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
import urllib.parse
import urllib.request
import numpy as np

from ._backend import (
    AdamW,
    HAS_TORCH,
    as_tensor,
    exp_t,
    log_softmax_t,
    minimum,
    no_grad,
    softmax_t,
    to_numpy,
)

if HAS_TORCH:
    import torch
else:
    torch = None  # type: ignore[assignment]

SUPPORTED_RLVR_ALGORITHMS: Tuple[str, ...] = ("grpo", "dapo", "dr_grpo", "reinforce-pp")

VerifierFn = Callable[[List[List[int]], List[List[int]], List[int]], Any]


def _infer_vocab_size(model: Any) -> int:
    eff_vocab = getattr(model, "eff_vocab", None)
    if isinstance(eff_vocab, int) and eff_vocab > 0:
        return eff_vocab
    cfg = getattr(model, "config", None)
    cfg_vocab = getattr(cfg, "vocab_size", None)
    if isinstance(cfg_vocab, int) and cfg_vocab > 0:
        return cfg_vocab
    lm_head = getattr(model, "lm_head", None)
    if lm_head is not None:
        out_features = getattr(lm_head, "out_features", None)
        if isinstance(out_features, int) and out_features > 0:
            return out_features
        w = getattr(lm_head, "weight", None)
        if w is not None and hasattr(w, "shape") and len(w.shape) == 2:
            return int(w.shape[0])
    embed = getattr(getattr(model, "model", None), "embed_tokens", None)
    num_emb = getattr(embed, "num_embeddings", None)
    if isinstance(num_emb, int) and num_emb > 0:
        return num_emb
    return 128


def _model_device(model: Any) -> Optional[Any]:
    if not HAS_TORCH:
        return None
    for p in model.parameters():
        if hasattr(p, "device"):
            return p.device
    return None


def _prepare_token_ids(token_ids: np.ndarray, model: Any) -> Any:
    if HAS_TORCH and torch is not None:
        t = torch.as_tensor(token_ids, dtype=torch.long)
        dev = _model_device(model)
        if dev is not None:
            t = t.to(dev)
        return t
    return token_ids


def _extract_logits(model_output: Any) -> Any:
    if hasattr(model_output, "logits"):
        return model_output.logits
    if isinstance(model_output, dict) and "logits" in model_output:
        return model_output["logits"]
    if isinstance(model_output, tuple):
        return model_output[0]
    return model_output


def _trainable_named_parameters(model: Any) -> List[Tuple[str, Any]]:
    named = getattr(model, "named_parameters", None)
    if callable(named):
        return [(name, p) for name, p in named() if getattr(p, "requires_grad", False)]
    return [(f"p{i}", p) for i, p in enumerate(model.parameters()) if getattr(p, "requires_grad", False)]


def _gather_token_log_probs(log_probs: Any, target_ids: np.ndarray, vocab_size: int) -> Any:
    """Extracts log_probs[..., target_ids] differentiably on both PyTorch and NumPy autograd."""
    if HAS_TORCH and torch is not None and isinstance(log_probs, torch.Tensor):
        idx = torch.as_tensor(target_ids, dtype=torch.long, device=log_probs.device)
        return torch.gather(log_probs, dim=-1, index=idx.unsqueeze(-1)).squeeze(-1)
    one_hot = np.zeros((*target_ids.shape, vocab_size), dtype=np.float32)
    np.put_along_axis(one_hot, target_ids[..., None], 1.0, axis=-1)
    mask = as_tensor(one_hot, dtype="float")
    return (log_probs * mask).sum(dim=-1)


def _match_tensor(arr: np.ndarray, ref_tensor: Any) -> Any:
    t = as_tensor(arr, dtype="float")
    if HAS_TORCH and torch is not None and isinstance(ref_tensor, torch.Tensor):
        t = t.to(device=ref_tensor.device, dtype=ref_tensor.dtype)
    return t


def _snapshot_trainable_params(trainable: Sequence[Tuple[str, Any]]) -> Dict[str, np.ndarray]:
    return {name: to_numpy(p).copy() for name, p in trainable}


def _restore_trainable_params(trainable: Sequence[Tuple[str, Any]], snapshot: Dict[str, np.ndarray]) -> None:
    with no_grad():
        for name, p in trainable:
            arr = snapshot[name]
            if HAS_TORCH and torch is not None and isinstance(p, torch.Tensor):
                p.data.copy_(torch.as_tensor(arr, dtype=p.dtype, device=p.device))
            else:
                p.data = np.asarray(arr, dtype=p.data.dtype).copy()


def filter_zero_variance_groups(
    rewards: Any,
    tol: float = 1e-8,
) -> Tuple[np.ndarray, np.ndarray, int]:
    """
    DAPO dynamic sampling filter: drops prompt groups whose reward standard deviation
    is at or below `tol` (zero gradient signal).

    Args:
        rewards: Array-like of shape `[num_prompts, group_size]`.
        tol: Minimum standard deviation threshold to keep a group.

    Returns:
        `(keep_mask, filtered_rewards, num_filtered_groups)`
    """
    arr = np.asarray(rewards, dtype=np.float64)
    if arr.ndim != 2:
        raise ValueError(f"Expected 2D rewards [num_prompts, group_size], got shape {arr.shape}.")
    group_std = np.std(arr, axis=-1)
    keep_mask = group_std > float(tol)
    filtered_rewards = arr[keep_mask]
    num_filtered = int(np.sum(~keep_mask))
    return keep_mask, filtered_rewards, num_filtered


def compute_advantages(
    rewards: Any,
    algorithm: str = "grpo",
    tol: float = 1e-8,
) -> Tuple[np.ndarray, np.ndarray, int]:
    """
    Computes policy advantages for `grpo`, `dapo`, `dr_grpo`, or `reinforce-pp`.

    Returns:
        `(advantages [P, G], keep_mask [P], num_filtered_groups)`
    """
    algo = str(algorithm).strip()
    if algo not in SUPPORTED_RLVR_ALGORITHMS:
        raise ValueError(f"Unsupported RLVR algorithm '{algo}'; expected one of {SUPPORTED_RLVR_ALGORITHMS}.")
    r = np.asarray(rewards, dtype=np.float64)
    if r.ndim != 2:
        raise ValueError(f"Expected 2D rewards [num_prompts, group_size], got shape {r.shape}.")

    if algo == "dapo":
        keep_mask, _, num_filtered = filter_zero_variance_groups(r, tol=tol)
        mean_r = np.mean(r, axis=-1, keepdims=True)
        std_r = np.maximum(np.std(r, axis=-1, keepdims=True), 1e-6)
        adv = (r - mean_r) / std_r
        adv[~keep_mask] = 0.0
        return adv, keep_mask, num_filtered

    if algo == "dr_grpo":
        # Dr.GRPO: unbiased group-centered advantage without std division
        mean_r = np.mean(r, axis=-1, keepdims=True)
        adv = r - mean_r
        keep_mask = np.ones((r.shape[0],), dtype=bool)
        return adv, keep_mask, 0

    if algo == "reinforce-pp":
        # REINFORCE++: batch-global reward normalization
        mean_r = float(np.mean(r))
        std_r = max(float(np.std(r)), 1e-6)
        adv = (r - mean_r) / std_r
        keep_mask = np.ones((r.shape[0],), dtype=bool)
        return adv, keep_mask, 0

    # Standard GRPO
    mean_r = np.mean(r, axis=-1, keepdims=True)
    std_r = np.maximum(np.std(r, axis=-1, keepdims=True), 1e-6)
    adv = (r - mean_r) / std_r
    keep_mask = np.ones((r.shape[0],), dtype=bool)
    return adv, keep_mask, 0


def build_completion_loss_mask(
    batch_size: int,
    prompt_len: int,
    completion_len: int,
    observation_masks: Optional[Any] = None,
) -> np.ndarray:
    """
    Builds a token-level `loss_mask` of shape `[batch_size, prompt_len + completion_len - 1]`
    aligned to autoregressive next-token targets (`seq[:, 1:]`), masking prompt and
    environment observation tokens to `0.0` and generated completion tokens to `1.0`.
    """
    if prompt_len < 1 or completion_len < 1:
        raise ValueError(f"prompt_len ({prompt_len}) and completion_len ({completion_len}) must be >= 1.")
    total_target_len = prompt_len + completion_len - 1
    mask = np.zeros((batch_size, total_target_len), dtype=np.float32)
    mask[:, prompt_len - 1 :] = 1.0

    if observation_masks is not None:
        obs = np.asarray(observation_masks, dtype=np.float32)
        if obs.shape == (batch_size, completion_len):
            mask[:, prompt_len - 1 :] *= np.clip(1.0 - obs, 0.0, 1.0)
        elif obs.shape == (batch_size, total_target_len):
            mask *= np.clip(1.0 - obs, 0.0, 1.0)
        elif obs.shape == (batch_size, prompt_len + completion_len):
            mask *= np.clip(1.0 - obs[:, 1:], 0.0, 1.0)
        else:
            raise ValueError(
                f"observation_masks shape {obs.shape} incompatible with batch_size={batch_size}, "
                f"prompt_len={prompt_len}, completion_len={completion_len}."
            )
    return mask


def compute_policy_surrogate_loss(
    cur_token_lp: Any,
    old_token_lp: Any,
    advantages: Any,
    loss_mask: Any,
    *,
    algorithm: str = "grpo",
    eps_low: float = 0.2,
    eps_high: float = 0.28,
    ref_token_lp: Optional[Any] = None,
    kl_beta: float = 0.0,
) -> Tuple[Any, float, float]:
    """
    Computes masked RLVR policy gradient / clipped surrogate loss + optional KL penalty.

    - For `dapo`, uses asymmetric clip-higher surrogate `[1 - eps_low, 1 + eps_high]`
      and token-level loss averaging across all active completion tokens.
    - For `grpo`, `dr_grpo`, and `reinforce-pp`, uses symmetric clipping
      `[1 - eps_low, 1 + eps_low]` and sequence-normalized loss averaging.
    """
    adv_np = np.asarray(to_numpy(advantages), dtype=np.float32).reshape(-1, 1)
    mask_np = np.asarray(to_numpy(loss_mask), dtype=np.float32)
    adv_t = _match_tensor(adv_np, cur_token_lp)
    mask_t = _match_tensor(mask_np, cur_token_lp)
    old_t = _match_tensor(np.asarray(to_numpy(old_token_lp), dtype=np.float32), cur_token_lp)

    log_ratio = (cur_token_lp - old_t).clamp(min=-20.0, max=20.0)
    ratio = exp_t(log_ratio)

    clip_hi = float(eps_high) if algorithm == "dapo" else float(eps_low)
    clip_lo = float(eps_low)
    clipped_ratio = ratio.clamp(min=1.0 - clip_lo, max=1.0 + clip_hi)
    surr1 = ratio * adv_t
    surr2 = clipped_ratio * adv_t
    per_token_pg = -minimum(surr1, surr2)

    if algorithm == "dapo":
        total_active_tokens = max(float(mask_np.sum()), 1.0)
        pg_loss = (per_token_pg * mask_t).sum() / total_active_tokens
    else:
        seq_token_counts = np.maximum(mask_np.sum(axis=-1), 1.0).astype(np.float32)
        active_seqs = (mask_np.sum(axis=-1) > 0.0).astype(np.float32)
        active_seq_denom = max(float(active_seqs.sum()), 1.0)
        seq_counts_t = _match_tensor(seq_token_counts, cur_token_lp)
        active_seqs_t = _match_tensor(active_seqs, cur_token_lp)
        per_seq_pg = (per_token_pg * mask_t).sum(dim=-1) / seq_counts_t
        pg_loss = (per_seq_pg * active_seqs_t).sum() / active_seq_denom

    kl_val = 0.0
    total_loss = pg_loss
    if ref_token_lp is not None:
        ref_t = _match_tensor(np.asarray(to_numpy(ref_token_lp), dtype=np.float32), cur_token_lp)
        delta = (ref_t - cur_token_lp).clamp(min=-20.0, max=20.0)
        per_token_kl = exp_t(delta) - delta - 1.0
        if algorithm == "dapo":
            kl_loss = (per_token_kl * mask_t).sum() / max(float(mask_np.sum()), 1.0)
        else:
            seq_token_counts = np.maximum(mask_np.sum(axis=-1), 1.0).astype(np.float32)
            active_seqs = (mask_np.sum(axis=-1) > 0.0).astype(np.float32)
            seq_counts_t = _match_tensor(seq_token_counts, cur_token_lp)
            active_seqs_t = _match_tensor(active_seqs, cur_token_lp)
            per_seq_kl = (per_token_kl * mask_t).sum(dim=-1) / seq_counts_t
            kl_loss = (per_seq_kl * active_seqs_t).sum() / max(float(active_seqs.sum()), 1.0)
        kl_val = max(0.0, float(kl_loss.item()))
        if float(kl_beta) > 0.0:
            total_loss = pg_loss + float(kl_beta) * kl_loss

    return total_loss, float(pg_loss.item()), kl_val


def _normalize_rlvr_endpoint(endpoint: str) -> str:
    cleaned = endpoint.strip()
    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.path in ("", "/"):
        return f"{cleaned.rstrip('/')}/verify"
    return cleaned


def _parse_verifier_response(
    raw_resp: Any,
    batch_size: int,
) -> Tuple[List[float], Optional[np.ndarray]]:
    obs_masks: Optional[np.ndarray] = None
    if isinstance(raw_resp, dict):
        scores_raw = raw_resp.get("rewards")
        if scores_raw is None:
            scores_raw = raw_resp.get("scores")
        obs_raw = raw_resp.get("observation_masks")
        if obs_raw is None:
            obs_raw = raw_resp.get("observationMasks")
        if obs_raw is not None:
            obs_masks = np.asarray(obs_raw, dtype=np.float32)
    else:
        scores_raw = raw_resp

    if scores_raw is None:
        raise ValueError("Verifier response must be a sequence of rewards or a dict containing 'rewards'.")
    rewards = [float(x) for x in scores_raw]
    if len(rewards) != batch_size:
        raise ValueError(f"Verifier returned {len(rewards)} rewards for batch of size {batch_size}.")
    return rewards, obs_masks


def verify_via_http(
    endpoint: str,
    prompts: List[List[int]],
    completions: List[List[int]],
    seeds: List[int],
    env_refs: Optional[List[Dict[str, Any]]] = None,
    timeout: float = 15.0,
) -> Tuple[List[float], Optional[np.ndarray]]:
    """Posts a batch RLVR verification payload to an HTTP verifier daemon using stdlib `urllib`."""
    url = _normalize_rlvr_endpoint(endpoint)
    payload = {
        "prompts": prompts,
        "completions": completions,
        "seeds": seeds,
        "envRefs": env_refs or [],
    }
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        parsed = json.loads(resp.read().decode("utf-8"))
    return _parse_verifier_response(parsed, len(completions))


def _local_fallback_verifier(
    prompts: List[List[int]],
    completions: List[List[int]],
    seeds: List[int],
    vocab_size: int,
) -> List[float]:
    """Deterministic local fallback verifier for offline/test execution without external servers."""
    rewards: List[float] = []
    for prompt, comp, seed in zip(prompts, completions, seeds):
        if not comp:
            rewards.append(0.0)
            continue
        base_tgt = int((sum(prompt) + int(seed)) % max(1, vocab_size))
        matches = sum(1 for t_idx, tok in enumerate(comp) if int(tok) == ((base_tgt + t_idx) % vocab_size))
        frac_match = float(matches) / float(len(comp))
        first_tok = int(comp[0])
        dist = min(abs(first_tok - base_tgt), vocab_size - abs(first_tok - base_tgt))
        prox = max(0.0, 1.0 - float(dist) / float(max(1, vocab_size)))
        if matches == len(comp):
            rewards.append(1.0)
        else:
            rewards.append(round(0.6 * frac_match + 0.4 * prox, 6))
    return rewards


def _sample_completions(
    model: Any,
    tiled_prompts: np.ndarray,
    max_completion_tokens: int,
    vocab_size: int,
    temperature: float,
    rng: np.random.Generator,
) -> np.ndarray:
    """Autoregressively samples `max_completion_tokens` from `model` under `no_grad()`."""
    batch_size = tiled_prompts.shape[0]
    seq = tiled_prompts.copy()
    completions = np.zeros((batch_size, max_completion_tokens), dtype=np.int64)
    temp = max(float(temperature), 1e-4)

    with no_grad():
        for step_idx in range(max_completion_tokens):
            logits = _extract_logits(model(_prepare_token_ids(seq, model)))[:, -1, :]
            if temp != 1.0:
                logits = logits / temp
            probs_np = np.clip(to_numpy(softmax_t(logits, dim=-1)).astype(np.float64), 1e-12, 1.0)
            probs_np = probs_np / probs_np.sum(axis=-1, keepdims=True)
            cdf = np.cumsum(probs_np, axis=-1)
            cdf[:, -1] = 1.0
            u = rng.random((batch_size, 1))
            next_toks = np.argmax(cdf >= u, axis=-1).astype(np.int64) % vocab_size
            completions[:, step_idx] = next_toks
            seq = np.concatenate([seq, next_toks[:, None]], axis=1)

    return completions


def run_rlvr_grpo_stage(
    model: Any,
    cfg: Dict[str, Any],
    base_seed: int,
    verifier_fn: Optional[VerifierFn] = None,
    rlvr_endpoint: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Executes verifier-backed RLVR training (`grpo`, `dapo`, `dr_grpo`, or `reinforce-pp`)
    with multi-token autoregressive rollouts and token-level prompt/observation masking.
    """
    algorithm = str(cfg.get("algorithm", "grpo")).strip()
    if algorithm not in SUPPORTED_RLVR_ALGORITHMS:
        raise ValueError(f"Unsupported RLVR algorithm '{algorithm}'; expected one of {SUPPORTED_RLVR_ALGORITHMS}.")

    group_size = int(cfg.get("groupSize", cfg.get("group_size", 4)))
    if group_size < 2:
        raise ValueError(f"RLVR 'groupSize' must be >= 2 (got {group_size}).")
    max_completion_tokens = int(cfg.get("maxCompletionTokens", cfg.get("max_completion_tokens", 8)))
    if max_completion_tokens < 1:
        raise ValueError(f"RLVR 'maxCompletionTokens' must be >= 1 (got {max_completion_tokens}).")
    steps = int(cfg.get("steps", 4))
    if steps < 1:
        raise ValueError(f"RLVR 'steps' must be >= 1 (got {steps}).")

    lr = float(cfg.get("lr", 0.01))
    kl_beta = float(cfg.get("klBeta", cfg.get("kl_beta", 0.02)))
    eps_low = float(cfg.get("epsLow", cfg.get("eps_low", 0.2)))
    eps_high = float(cfg.get("epsHigh", cfg.get("eps_high", 0.28)))
    temperature = float(cfg.get("temperature", 1.0))
    pass_threshold = float(cfg.get("passThreshold", cfg.get("pass_threshold", 0.5)))
    ppo_epochs = int(cfg.get("ppoEpochs", cfg.get("ppo_epochs", 2 if algorithm == "dapo" else 1)))
    env_refs = list(
        cfg.get(
            "envRefs",
            cfg.get("env_refs", [{"envId": "modelica-compile-sim", "version": "1.0.0", "seedRange": [0, 16]}]),
        )
    )

    resolved_verifier = verifier_fn if verifier_fn is not None else cfg.get("verifierFn")
    resolved_endpoint = rlvr_endpoint if rlvr_endpoint is not None else (cfg.get("rlvrEndpoint") or cfg.get("rlvr_endpoint"))
    if callable(resolved_verifier):
        verifier_mode = "external_callback"
    elif isinstance(resolved_endpoint, str) and resolved_endpoint.strip():
        verifier_mode = "http_daemon"
        resolved_endpoint = resolved_endpoint.strip()
    else:
        verifier_mode = "local_fallback"

    vocab_size = _infer_vocab_size(model)
    rng = np.random.default_rng(base_seed ^ 0x517CC1B7)

    raw_prompts = cfg.get("prompts")
    if isinstance(raw_prompts, (list, tuple)) and len(raw_prompts) > 0:
        prompt_rows = [[int(t) % vocab_size for t in row] for row in raw_prompts]
        prompt_len = max(1, min(len(row) for row in prompt_rows))
        prompts = np.asarray([row[:prompt_len] for row in prompt_rows], dtype=np.int64)
        num_prompts = prompts.shape[0]
        prompt_seeds: List[int] = []
        for i in range(num_prompts):
            env = env_refs[i % len(env_refs)]
            s_lo = int(env["seedRange"][0])
            s_hi = int(env["seedRange"][1])
            prompt_seeds.append(s_lo + (i % max(1, s_hi - s_lo + 1)))
    else:
        prompt_len = 4
        num_prompts = max(2, len(env_refs) * 2)
        prompts = np.zeros((num_prompts, prompt_len), dtype=np.int64)
        prompt_seeds = []
        for i in range(num_prompts):
            env = env_refs[i % len(env_refs)]
            s_lo = int(env["seedRange"][0])
            s_hi = int(env["seedRange"][1])
            env_seed = s_lo + (i % max(1, s_hi - s_lo + 1))
            prompt_seeds.append(env_seed)
            env_hash = int(
                hashlib.sha256(f"{env['envId']}:{env['version']}:{env_seed}".encode("utf-8")).hexdigest()[:8],
                16,
            )
            prompts[i] = np.asarray([(env_hash + k * 3) % vocab_size for k in range(prompt_len)], dtype=np.int64)

    # Tile prompts & seeds across group_size -> batch_size = num_prompts * group_size
    tiled_prompts = np.repeat(prompts, group_size, axis=0)
    tiled_prompts_list = tiled_prompts.tolist()
    tiled_seeds = [seed for seed in prompt_seeds for _ in range(group_size)]
    obs_token_ids = {int(t) for t in (cfg.get("observationTokenIds") or cfg.get("observation_token_ids") or [])}

    trainable_named = _trainable_named_parameters(model)
    trainable_params = [p for _, p in trainable_named]
    ref_snapshot = _snapshot_trainable_params(trainable_named)
    optimizer = AdamW(trainable_params, lr=lr, weight_decay=0.0) if trainable_params else None

    reward_history: List[float] = []
    kl_history: List[float] = []
    policy_loss_history: List[float] = []
    filtered_zero_var_groups = 0
    total_completions = 0
    total_passes = 0

    for _step in range(steps):
        completions = _sample_completions(
            model,
            tiled_prompts,
            max_completion_tokens=max_completion_tokens,
            vocab_size=vocab_size,
            temperature=temperature,
            rng=rng,
        )
        completions_list = completions.tolist()

        if verifier_mode == "external_callback":
            raw_res = resolved_verifier(tiled_prompts_list, completions_list, tiled_seeds)
            flat_rewards, obs_masks = _parse_verifier_response(raw_res, len(completions_list))
        elif verifier_mode == "http_daemon":
            assert isinstance(resolved_endpoint, str)
            flat_rewards, obs_masks = verify_via_http(
                resolved_endpoint,
                tiled_prompts_list,
                completions_list,
                tiled_seeds,
                env_refs=env_refs,
            )
        else:
            flat_rewards = _local_fallback_verifier(tiled_prompts_list, completions_list, tiled_seeds, vocab_size)
            obs_masks = None

        if obs_masks is None and obs_token_ids:
            obs_masks = np.isin(completions, list(obs_token_ids)).astype(np.float32)

        rewards_2d = np.asarray(flat_rewards, dtype=np.float64).reshape(num_prompts, group_size)
        total_completions += int(rewards_2d.size)
        total_passes += int(np.sum(rewards_2d >= pass_threshold))

        advantages_2d, keep_mask, num_filtered = compute_advantages(rewards_2d, algorithm=algorithm)
        filtered_zero_var_groups += num_filtered

        loss_mask = build_completion_loss_mask(
            batch_size=tiled_prompts.shape[0],
            prompt_len=prompt_len,
            completion_len=max_completion_tokens,
            observation_masks=obs_masks,
        )
        if algorithm == "dapo" and num_filtered > 0:
            row_keep = np.repeat(keep_mask, group_size).astype(np.float32)[:, None]
            loss_mask = loss_mask * row_keep

        full_seq = np.concatenate([tiled_prompts, completions], axis=1)
        model_input_np = full_seq[:, :-1]
        target_ids_np = full_seq[:, 1:]
        model_input_t = _prepare_token_ids(model_input_np, model)

        with no_grad():
            old_logits = _extract_logits(model(model_input_t))
            old_lp_t = _gather_token_log_probs(log_softmax_t(old_logits, dim=-1), target_ids_np, vocab_size)
            old_lp_np = to_numpy(old_lp_t).astype(np.float32)

        cur_snapshot = _snapshot_trainable_params(trainable_named)
        _restore_trainable_params(trainable_named, ref_snapshot)
        try:
            with no_grad():
                ref_logits = _extract_logits(model(model_input_t))
                ref_lp_t = _gather_token_log_probs(log_softmax_t(ref_logits, dim=-1), target_ids_np, vocab_size)
                ref_lp_np = to_numpy(ref_lp_t).astype(np.float32)
        finally:
            _restore_trainable_params(trainable_named, cur_snapshot)

        has_active_tokens = bool(np.any(loss_mask > 0.0))
        step_pg_losses: List[float] = []
        step_kls: List[float] = []

        if has_active_tokens and optimizer is not None:
            flat_adv = advantages_2d.reshape(-1)
            for _inner in range(max(1, ppo_epochs)):
                optimizer.zero_grad()
                logits = _extract_logits(model(model_input_t))
                log_probs = log_softmax_t(logits, dim=-1)
                cur_token_lp = _gather_token_log_probs(log_probs, target_ids_np, vocab_size)
                total_loss, pg_loss_val, kl_val = compute_policy_surrogate_loss(
                    cur_token_lp,
                    old_lp_np,
                    flat_adv,
                    loss_mask,
                    algorithm=algorithm,
                    eps_low=eps_low,
                    eps_high=eps_high,
                    ref_token_lp=ref_lp_np,
                    kl_beta=kl_beta,
                )
                total_loss.backward()
                optimizer.step()
                step_pg_losses.append(pg_loss_val)
                step_kls.append(kl_val)
        else:
            # All groups filtered (e.g. DAPO zero-variance step): record KL telemetry with zero policy loss
            full_mask = build_completion_loss_mask(
                batch_size=tiled_prompts.shape[0],
                prompt_len=prompt_len,
                completion_len=max_completion_tokens,
                observation_masks=obs_masks,
            )
            delta = np.clip(ref_lp_np - old_lp_np, -20.0, 20.0)
            kl_arr = np.exp(delta) - delta - 1.0
            kl_val = float(np.sum(kl_arr * full_mask) / max(float(np.sum(full_mask)), 1.0))
            step_pg_losses.append(0.0)
            step_kls.append(max(0.0, kl_val))

        reward_history.append(round(float(np.mean(rewards_2d)), 6))
        kl_history.append(round(float(np.mean(step_kls)), 6))
        policy_loss_history.append(round(float(np.mean(step_pg_losses)), 6))

    pass_rate = float(total_passes) / float(max(1, total_completions))
    return {
        "status": "ok",
        "algorithm": algorithm,
        "groupSize": group_size,
        "maxCompletionTokens": max_completion_tokens,
        "stepsCompleted": steps,
        "lr": lr,
        "klBeta": kl_beta,
        "initialReward": reward_history[0],
        "finalReward": reward_history[-1],
        "meanReward": round(float(np.mean(reward_history)), 6),
        "passRate": round(pass_rate, 6),
        "filteredZeroVarGroups": int(filtered_zero_var_groups),
        "meanKl": round(float(np.mean(kl_history)), 6),
        "policyLoss": round(float(np.mean(policy_loss_history)), 6),
        "rewardHistory": reward_history,
        "klHistory": kl_history,
        "policyLossHistory": policy_loss_history,
        "verifierMode": verifier_mode,
    }
