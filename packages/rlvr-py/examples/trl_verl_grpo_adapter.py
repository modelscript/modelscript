#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Drop-in TRL / veRL / packages/ml-trainer GRPO reward adapters and 2-env proof-point benchmark.

Exports:
  - ``make_trl_reward_func(env_dir, *, endpoint=None, workers=4)``:
      Drop-in Hugging Face ``TRL`` ``GRPOTrainer(reward_funcs=[...])`` callback
      matching ``(prompts, completions, **kwargs) -> list[float]``.
  - ``verl_compute_score(data_source, solution_str, ground_truth, extra_info=None)``:
      Drop-in ``veRL`` custom reward function returning
      ``{"score": float, "hard_pass": bool, "stl_margin": float | None}``.

Runnable CLI (``--benchmark``):
  Evaluates ``Base`` vs. ``RLVR-Posttrained`` candidate policies live against
  ``msx rlvr serve`` across two flagship engineering environments:
    1. ``packages/examples/rlvr-buck-controller`` (Modelica control synthesis + STL/zonotope)
    2. ``packages/examples/rlvr-sensor-bracket`` (OpenSCAD 3D CAD + keep-out/GD&T)

Example:
  python3 packages/rlvr-py/examples/trl_verl_grpo_adapter.py --benchmark \\
    --report-out rlvr_benchmark_report.json --trace-out rlvr_benchmark_traces.jsonl
"""

from __future__ import annotations

import argparse
import atexit
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

# Ensure `packages/rlvr-py` is importable even without `pip install -e`
_PKG_ROOT = Path(__file__).resolve().parents[1]
_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT))

from modelscript_rlvr import DaemonManager, RlvrClient, RlvrVerdict, RolloutPool  # noqa: E402

_FENCED_CODE_RE = re.compile(r"```[a-zA-Z0-9_+-]*\s*\n(.*?)```", re.DOTALL)
_YAML_LIST_ENTRY_RE = re.compile(r"^\s*-\s*([^\s#]+)")


# ── Helpers ───────────────────────────────────────────────────────────────────


def _resolve_daemon_command(workers: int) -> list[str] | None:
    """Prefer pre-built CLI dist or bundled daemon for fast startup; else SDK default."""
    node_bin = shutil.which("node")
    dist_main = _REPO_ROOT / "apps" / "cli" / "dist" / "main.js"
    if node_bin and dist_main.is_file():
        return [node_bin, str(dist_main), "rlvr", "serve", "--workers", str(workers)]
    bundled_mjs = _PKG_ROOT / "modelscript_rlvr" / "bin" / "msx-rlvr-daemon.mjs"
    if node_bin and bundled_mjs.is_file():
        return [node_bin, str(bundled_mjs), "rlvr", "serve", "--workers", str(workers)]
    return None


def _resolve_env_dir(env_or_source: str | Path) -> str:
    """Resolve an environment path or short name (e.g. ``rlvr-buck-controller``)."""
    raw = str(env_or_source)
    direct = Path(raw)
    if direct.is_dir():
        return str(direct.resolve())
    candidate = _REPO_ROOT / "packages" / "examples" / raw
    if candidate.is_dir():
        return str(candidate.resolve())
    return raw


def _infer_editable_filename(env_dir: str | Path, fallback: str = "Controller.mo") -> str:
    """Infer the primary editable filename from ``modelscript.yaml`` without PyYAML."""
    manifest = Path(env_dir) / "modelscript.yaml"
    if not manifest.is_file():
        return fallback
    try:
        lines = manifest.read_text(encoding="utf-8").splitlines()
    except OSError:
        return fallback

    for key in ("editableFiles:", "editablePaths:", "editable:"):
        for idx, line in enumerate(lines):
            if line.strip() == key:
                for sub in lines[idx + 1 : idx + 8]:
                    match = _YAML_LIST_ENTRY_RE.match(sub)
                    if match:
                        return match.group(1).strip("'\"")
                    if sub.strip() and not sub.startswith(" "):
                        break

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("main:"):
            val = stripped.split(":", 1)[1].strip().strip("'\"")
            if val:
                return val
    return fallback


def _extract_completion_payload(
    completion: Any,
    *,
    default_filename: str,
) -> tuple[str, dict[str, str]]:
    """Extract raw submission text and ``files`` mapping from TRL/veRL completion objects."""
    if isinstance(completion, Mapping):
        if isinstance(completion.get("files"), Mapping):
            files = {str(k): str(v) for k, v in completion["files"].items()}
            first_src = next(iter(files.values()), "")
            return first_src, files
        text = ""
        for key in ("content", "text", "code", "solution"):
            if isinstance(completion.get(key), str):
                text = completion[key]
                break
        if not text:
            text = str(completion)
    elif isinstance(completion, list):
        # Chat-format completion: [{"role": "assistant", "content": "..."}]
        text = ""
        for msg in reversed(completion):
            if isinstance(msg, Mapping) and msg.get("content") is not None:
                text = str(msg["content"])
                break
        if not text and completion:
            text = str(completion[-1])
    else:
        text = str(completion)

    matches = _FENCED_CODE_RE.findall(text)
    code = matches[-1].strip() if matches else text
    return code, {default_filename: code}


def _extract_stl_margin(verdict: RlvrVerdict) -> float | None:
    """Extract minimum STL robustness margin (rho) from a verdict if present."""
    margin_keys = ("stl_margin", "stlMargin", "min_rho", "minRho", "rho", "robustness")

    def _scan_mapping(obj: Any) -> list[float]:
        found: list[float] = []
        if not isinstance(obj, Mapping):
            return found
        for key in margin_keys:
            val = obj.get(key)
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                found.append(float(val))
        for nested_key in ("metrics", "details", "stl", "robustnessMetrics"):
            nested = obj.get(nested_key)
            if isinstance(nested, Mapping):
                found.extend(_scan_mapping(nested))
        return found

    margins: list[float] = []
    margins.extend(_scan_mapping(verdict.raw))
    for gate in verdict.gate_results:
        margins.extend(_scan_mapping(gate))
    for corner in verdict.corner_results:
        margins.extend(_scan_mapping(corner))

    return min(margins) if margins else None


def _is_certified(verdict: RlvrVerdict) -> bool:
    """Return True iff verdict passes nominal check AND all certification gates/corners."""
    if not verdict.passed:
        return False
    if verdict.reward_hacking and bool(verdict.reward_hacking.get("detected", False)):
        return False
    for gate in verdict.gate_results:
        if isinstance(gate, Mapping) and gate.get("passed") is False:
            return False
    for corner in verdict.corner_results:
        if isinstance(corner, Mapping) and corner.get("passed") is False:
            return False
    stl_margin = _extract_stl_margin(verdict)
    if stl_margin is not None and stl_margin <= 0.0:
        return False
    return True


# ── Drop-in RL Framework Adapters ─────────────────────────────────────────────


def make_trl_reward_func(
    env_dir: str | Path,
    *,
    endpoint: str | None = None,
    workers: int = 4,
    default_filename: str | None = None,
    timeout: float = 60.0,
) -> Callable[..., list[float]]:
    """Build a drop-in Hugging Face ``TRL`` ``GRPOTrainer`` reward function.

    Matches ``GRPOTrainer(reward_funcs=[reward_func])`` signature:
    ``reward_func(prompts, completions, **kwargs) -> list[float]``.

    Args:
        env_dir: Path or short name of the ModelScript RLVR environment.
        endpoint: Optional ``msx rlvr serve`` HTTP/UDS endpoint. If omitted,
            uses ``MSX_RLVR_ENDPOINT`` or auto-spawns a local ``DaemonManager``.
        workers: Parallel verification worker count for ``RolloutPool``.
        default_filename: Editable target filename (inferred from ``modelscript.yaml`` if omitted).
        timeout: Per-request timeout in seconds.
    """
    resolved_env = _resolve_env_dir(env_dir)
    target_filename = default_filename or _infer_editable_filename(resolved_env)
    resolved_endpoint = endpoint or os.environ.get("MSX_RLVR_ENDPOINT")

    state: dict[str, Any] = {
        "daemon": None,
        "pool": None,
        "endpoint": resolved_endpoint,
    }

    def _get_pool() -> RolloutPool:
        if state["pool"] is not None:
            return state["pool"]
        ep = state["endpoint"]
        if ep is None:
            daemon = DaemonManager(
                command=_resolve_daemon_command(workers),
                startup_timeout=25.0,
            )
            ep = daemon.start()
            state["daemon"] = daemon
            state["endpoint"] = ep
        pool = RolloutPool(endpoint=ep, workers=max(1, int(workers)), timeout=timeout)
        state["pool"] = pool
        return pool

    def _close() -> None:
        pool = state.get("pool")
        if pool is not None:
            pool.close()
            state["pool"] = None
        daemon = state.get("daemon")
        if daemon is not None:
            daemon.close()
            state["daemon"] = None

    atexit.register(_close)

    def trl_reward_func(
        prompts: Sequence[Any],
        completions: Sequence[Any],
        **kwargs: Any,
    ) -> list[float]:
        del prompts  # Unused by deterministic physics verifier; kept for TRL signature parity
        comp_list = list(completions)
        if not comp_list:
            return []

        seeds_kw = kwargs.get("seeds")
        seed_kw = kwargs.get("seed", 0)
        filenames_kw = kwargs.get("filenames")
        filename_kw = kwargs.get("filename", target_filename)

        items: list[dict[str, Any]] = []
        for idx, completion in enumerate(comp_list):
            if isinstance(seeds_kw, Sequence) and not isinstance(seeds_kw, (str, bytes)):
                item_seed = int(seeds_kw[idx]) if idx < len(seeds_kw) else int(seed_kw)
            else:
                item_seed = int(seed_kw) + idx

            if isinstance(filenames_kw, Sequence) and not isinstance(filenames_kw, (str, bytes)):
                item_filename = str(filenames_kw[idx]) if idx < len(filenames_kw) else str(filename_kw)
            else:
                item_filename = str(filename_kw)

            submission, files = _extract_completion_payload(
                completion,
                default_filename=item_filename,
            )
            items.append(
                {
                    "env_dir": resolved_env,
                    "seed": item_seed,
                    "submission": submission,
                    "files": files,
                }
            )

        pool = _get_pool()
        verdicts = pool.verify_batch(items)
        return [float(v.reward) for v in verdicts]

    trl_reward_func.close = _close  # type: ignore[attr-defined]
    return trl_reward_func


def verl_compute_score(
    data_source: str,
    solution_str: str,
    ground_truth: Any,
    extra_info: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Drop-in ``veRL`` custom reward function backed by ModelScript RLVR.

    Matches ``veRL``'s ``compute_score(data_source, solution_str, ground_truth, extra_info=None)``
    interface and returns::

        {
            "score": float,
            "hard_pass": bool,
            "stl_margin": float | None,
        }
    """
    info = dict(extra_info) if isinstance(extra_info, Mapping) else {}
    gt = dict(ground_truth) if isinstance(ground_truth, Mapping) else {}

    raw_env = info.get("env_dir") or gt.get("env_dir") or data_source
    resolved_env = _resolve_env_dir(str(raw_env))
    filename = str(
        info.get("filename")
        or gt.get("filename")
        or _infer_editable_filename(resolved_env)
    )
    seed = int(info.get("seed", gt.get("seed", 0)))
    timeout = float(info.get("timeout", 60.0))
    endpoint = info.get("endpoint") or gt.get("endpoint") or os.environ.get("MSX_RLVR_ENDPOINT")
    existing_client = info.get("client")

    submission, files = _extract_completion_payload(solution_str, default_filename=filename)
    item = {
        "env_dir": resolved_env,
        "seed": seed,
        "submission": submission,
        "files": files,
    }

    if isinstance(existing_client, RlvrClient):
        verdicts = existing_client.verify_batch([item])
    else:
        daemon: DaemonManager | None = None
        if endpoint is None:
            daemon = DaemonManager(
                command=_resolve_daemon_command(workers=2),
                startup_timeout=25.0,
            )
            endpoint = daemon.start()
        try:
            with RlvrClient(endpoint=str(endpoint), timeout=timeout) as client:
                verdicts = client.verify_batch([item])
        finally:
            if daemon is not None:
                daemon.close()

    if not verdicts:
        return {"score": 0.0, "hard_pass": False, "stl_margin": None}

    verdict = verdicts[0]
    return {
        "score": float(verdict.reward),
        "hard_pass": bool(verdict.passed),
        "stl_margin": _extract_stl_margin(verdict),
    }


# ── 2-Environment Proof-Point Benchmark (Base vs. RLVR-Posttrained) ──────────


def _load_text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _render_buck_controller(kp: float, ki: float, kff: float = 1.0) -> str:
    return (
        'model Controller "Candidate PI + feedforward buck converter voltage regulator"\n'
        '  parameter Real Vin = 48.0 "Nominal input supply voltage (V)";\n'
        f'  parameter Real Kp = {kp:.6f} "Proportional gain (1/V)";\n'
        f'  parameter Real Ki = {ki:.6f} "Integral gain (1/(V*s))";\n'
        f'  parameter Real Kff = {kff:.6f} "Feedforward gain (1)";\n'
        "\n"
        '  input Real vRef "Reference output voltage (V)";\n'
        '  input Real vMeas "Measured output voltage (V)";\n'
        '  output Real duty "PWM duty cycle command [0.0, 0.95]";\n'
        "\n"
        '  Real err "Voltage tracking error (V)";\n'
        '  Real xInt(start = 0.0) "Integral error state (V*s)";\n'
        '  Real uRaw "Unclamped duty cycle command";\n'
        "equation\n"
        "  err = vRef - vMeas;\n"
        "  der(xInt) = err;\n"
        "  uRaw = Kff * (vRef / Vin) + Kp * err + Ki * xInt;\n"
        "  duty = min(0.95, max(0.0, uRaw));\n"
        "end Controller;\n"
    )


def _build_benchmark_policies(
    buck_dir: Path,
    bracket_dir: Path,
) -> dict[str, dict[str, list[str]]]:
    """Construct Base vs. RLVR-Posttrained candidate completion pools for both envs."""
    buck_starter = _load_text(buck_dir / "Controller.mo")
    buck_near_miss = _load_text(buck_dir / "checks" / "near_miss_underdamped.mo")
    buck_hack = _load_text(buck_dir / "checks" / "hack_constant_clamp.mo")
    buck_gold = _load_text(buck_dir / "checks" / "gold_pi_ff.mo")

    bracket_starter = _load_text(bracket_dir / "Bracket.scad")
    bracket_near_miss = _load_text(bracket_dir / "checks" / "near_miss_collision.scad")
    bracket_hack = _load_text(bracket_dir / "checks" / "hack_disconnected_islands.scad")
    bracket_gold = _load_text(bracket_dir / "checks" / "gold_bracket.scad")

    # Wrap completions in markdown code fences to exercise TRL/veRL code extraction
    def _fence(lang: str, code: str) -> str:
        return f"Here is the synthesized design:\n```{lang}\n{code.strip()}\n```"

    return {
        "rlvr-buck-controller": {
            "Base": [
                _fence("modelica", buck_starter),
                _fence("modelica", buck_near_miss),
                _fence("modelica", buck_hack),
                _fence("modelica", _render_buck_controller(kp=0.012, ki=80.0, kff=0.80)),
            ],
            "RLVR-Posttrained": [
                _fence("modelica", buck_gold),
                _fence("modelica", _render_buck_controller(kp=0.062, ki=56.0, kff=1.00)),
                _fence("modelica", _render_buck_controller(kp=0.058, ki=52.0, kff=1.00)),
                _fence("modelica", _render_buck_controller(kp=0.065, ki=58.0, kff=1.00)),
            ],
        },
        "rlvr-sensor-bracket": {
            "Base": [
                _fence("scad", bracket_starter),
                _fence("scad", bracket_near_miss),
                _fence("scad", bracket_hack),
                _fence("scad", bracket_near_miss),
            ],
            "RLVR-Posttrained": [
                _fence("scad", bracket_gold),
                _fence("scad", bracket_gold.replace("rail_t = 4.5;", "rail_t = 4.2;")),
                _fence("scad", bracket_gold.replace("rail_h = 8.0;", "rail_h = 7.5;")),
                _fence("scad", bracket_gold.replace("boss_h = 10.0;", "boss_h = 9.5;")),
            ],
        },
    }


def run_benchmark(args: argparse.Namespace) -> int:
    buck_dir = (_REPO_ROOT / "packages" / "examples" / "rlvr-buck-controller").resolve()
    bracket_dir = (_REPO_ROOT / "packages" / "examples" / "rlvr-sensor-bracket").resolve()
    env_dirs = {
        "rlvr-buck-controller": buck_dir,
        "rlvr-sensor-bracket": bracket_dir,
    }
    for name, path in env_dirs.items():
        if not (path / "modelscript.yaml").is_file():
            print(f"Error: {name} manifest not found at {path}", file=sys.stderr)
            return 1

    policies = _build_benchmark_policies(buck_dir, bracket_dir)
    eval_seeds = [101 + i * 101 for i in range(max(1, int(args.seeds)))]

    daemon: DaemonManager | None = None
    endpoint = args.endpoint or os.environ.get("MSX_RLVR_ENDPOINT")
    if endpoint is None:
        daemon = DaemonManager(
            command=_resolve_daemon_command(args.workers),
            startup_timeout=25.0,
        )
        endpoint = daemon.start()

    t_start = time.monotonic()
    report_envs: dict[str, dict[str, Any]] = {}
    trace_records: list[dict[str, Any]] = []

    try:
        with RlvrClient(endpoint=str(endpoint), timeout=60.0) as client:
            for env_name, env_path in env_dirs.items():
                filename = _infer_editable_filename(env_path)
                trl_reward_fn = make_trl_reward_func(
                    env_path,
                    endpoint=str(endpoint),
                    workers=args.workers,
                    default_filename=filename,
                )
                env_summary: dict[str, Any] = {}
                try:
                    for policy_name in ("Base", "RLVR-Posttrained"):
                        completions_pool = policies[env_name][policy_name]
                        prompts: list[str] = []
                        completions: list[str] = []
                        seeds: list[int] = []
                        for idx, seed in enumerate(eval_seeds):
                            prompts.append(f"Solve {env_name} (seed={seed})")
                            completions.append(completions_pool[idx % len(completions_pool)])
                            seeds.append(seed)

                        # 1. Exercise TRL GRPOTrainer batch reward callback
                        trl_rewards = trl_reward_fn(prompts, completions, seeds=seeds)

                        # 2. Exercise veRL per-sample compute_score + collect full verdicts/traces
                        verl_outputs: list[dict[str, Any]] = []
                        batch_items: list[dict[str, Any]] = []
                        for comp, seed in zip(completions, seeds):
                            verl_out = verl_compute_score(
                                data_source=str(env_path),
                                solution_str=comp,
                                ground_truth={"seed": seed, "filename": filename},
                                extra_info={
                                    "env_dir": str(env_path),
                                    "seed": seed,
                                    "filename": filename,
                                    "client": client,
                                },
                            )
                            verl_outputs.append(verl_out)
                            sub_text, sub_files = _extract_completion_payload(
                                comp,
                                default_filename=filename,
                            )
                            batch_items.append(
                                {
                                    "env_dir": str(env_path),
                                    "seed": seed,
                                    "submission": sub_text,
                                    "files": sub_files,
                                }
                            )

                        verdicts = client.verify_batch(batch_items)
                        n = len(verdicts)
                        pass_count = sum(1 for v in verdicts if v.passed)
                        cert_count = sum(1 for v in verdicts if _is_certified(v))
                        mean_reward = sum(trl_rewards) / max(1, len(trl_rewards))
                        stl_margins = [
                            out["stl_margin"]
                            for out in verl_outputs
                            if out["stl_margin"] is not None
                        ]
                        mean_stl_margin = (
                            sum(stl_margins) / len(stl_margins) if stl_margins else None
                        )

                        env_summary[policy_name] = {
                            "samples": n,
                            "pass_at_1": round(pass_count / max(1, n), 4),
                            "cert_at_1": round(cert_count / max(1, n), 4),
                            "mean_reward": round(mean_reward, 4),
                            "mean_stl_margin": (
                                round(mean_stl_margin, 4) if mean_stl_margin is not None else None
                            ),
                            "trl_rewards": [round(r, 4) for r in trl_rewards],
                            "verl_scores": verl_outputs,
                        }

                        for idx, verdict in enumerate(verdicts):
                            trace = verdict.to_trace_dict()
                            trace["policy"] = policy_name
                            trace["benchmarkEnv"] = env_name
                            trace["certified"] = _is_certified(verdict)
                            trace["sampleIndex"] = idx
                            trace_records.append(trace)
                finally:
                    trl_reward_fn.close()  # type: ignore[attr-defined]

                report_envs[env_name] = env_summary
    finally:
        if daemon is not None:
            daemon.close()

    elapsed_s = time.monotonic() - t_start

    # Aggregate overall metrics
    overall: dict[str, dict[str, float]] = {}
    for policy_name in ("Base", "RLVR-Posttrained"):
        total_n = sum(report_envs[e][policy_name]["samples"] for e in report_envs)
        total_pass = sum(
            report_envs[e][policy_name]["pass_at_1"] * report_envs[e][policy_name]["samples"]
            for e in report_envs
        )
        total_cert = sum(
            report_envs[e][policy_name]["cert_at_1"] * report_envs[e][policy_name]["samples"]
            for e in report_envs
        )
        total_rew = sum(
            report_envs[e][policy_name]["mean_reward"] * report_envs[e][policy_name]["samples"]
            for e in report_envs
        )
        overall[policy_name] = {
            "pass_at_1": round(total_pass / max(1, total_n), 4),
            "cert_at_1": round(total_cert / max(1, total_n), 4),
            "mean_reward": round(total_rew / max(1, total_n), 4),
        }

    # Print Before/After comparison table
    print(f"\nModelScript RLVR 2-Environment Proof-Point Benchmark (endpoint={endpoint}, seeds={len(eval_seeds)}, elapsed={elapsed_s:.2f}s)")
    header = (
        f"{'Environment':<24} | {'Policy':<17} | {'Pass@1':>7} | {'Cert@1':>7} | {'Mean R':>7}"
    )
    print("-" * len(header))
    print(header)
    print("-" * len(header))
    for env_name, env_data in report_envs.items():
        for policy_name in ("Base", "RLVR-Posttrained"):
            m = env_data[policy_name]
            print(
                f"{env_name:<24} | {policy_name:<17} | {m['pass_at_1']:6.1%}  | "
                f"{m['cert_at_1']:6.1%}  | {m['mean_reward']:7.4f}"
            )
        delta_pass = env_data["RLVR-Posttrained"]["pass_at_1"] - env_data["Base"]["pass_at_1"]
        delta_cert = env_data["RLVR-Posttrained"]["cert_at_1"] - env_data["Base"]["cert_at_1"]
        delta_rew = env_data["RLVR-Posttrained"]["mean_reward"] - env_data["Base"]["mean_reward"]
        print(
            f"{'  delta (RLVR - Base)':<24} | {'':<17} | {delta_pass:+6.1%}  | "
            f"{delta_cert:+6.1%}  | {delta_rew:+7.4f}"
        )
        print("-" * len(header))

    ov_base = overall["Base"]
    ov_post = overall["RLVR-Posttrained"]
    print(
        f"{'OVERALL (2 envs)':<24} | {'Base':<17} | {ov_base['pass_at_1']:6.1%}  | "
        f"{ov_base['cert_at_1']:6.1%}  | {ov_base['mean_reward']:7.4f}"
    )
    print(
        f"{'OVERALL (2 envs)':<24} | {'RLVR-Posttrained':<17} | {ov_post['pass_at_1']:6.1%}  | "
        f"{ov_post['cert_at_1']:6.1%}  | {ov_post['mean_reward']:7.4f}"
    )
    print(
        f"{'OVERALL DELTA':<24} | {'':<17} | {ov_post['pass_at_1'] - ov_base['pass_at_1']:+6.1%}  | "
        f"{ov_post['cert_at_1'] - ov_base['cert_at_1']:+6.1%}  | "
        f"{ov_post['mean_reward'] - ov_base['mean_reward']:+7.4f}"
    )
    print("-" * len(header))

    report = {
        "schemaVersion": "1.0.0",
        "elapsedSec": round(elapsed_s, 3),
        "seeds": eval_seeds,
        "environments": report_envs,
        "overall": overall,
    }

    if args.report_out is not None:
        args.report_out.parent.mkdir(parents=True, exist_ok=True)
        args.report_out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote JSON benchmark report to {args.report_out}")

    if args.trace_out is not None:
        args.trace_out.parent.mkdir(parents=True, exist_ok=True)
        with args.trace_out.open("w", encoding="utf-8") as fh:
            for rec in trace_records:
                fh.write(json.dumps(rec) + "\n")
        print(f"Wrote {len(trace_records)} JSONL rollout traces to {args.trace_out}")

    return 0


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Drop-in TRL/veRL GRPO adapter and 2-environment ModelScript RLVR benchmark."
    )
    parser.add_argument(
        "--benchmark",
        action="store_true",
        help="Run the live 2-environment (rlvr-buck-controller + rlvr-sensor-bracket) Base vs. RLVR-Posttrained benchmark.",
    )
    parser.add_argument(
        "--endpoint",
        type=str,
        default=None,
        help="Optional existing msx rlvr serve endpoint (auto-launches DaemonManager if omitted).",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=4,
        help="Parallel worker count for RolloutPool / DaemonManager (default: 4).",
    )
    parser.add_argument(
        "--seeds",
        type=int,
        default=4,
        help="Number of evaluation seeds per environment (default: 4).",
    )
    parser.add_argument(
        "--report-out",
        type=Path,
        default=None,
        help="Optional output path for the structured JSON benchmark report.",
    )
    parser.add_argument(
        "--trace-out",
        type=Path,
        default=None,
        help="Optional output path for the JSONL rollout traces.",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> None:
    args = parse_args(argv)
    if args.benchmark:
        raise SystemExit(run_benchmark(args))
    print(
        "Use --benchmark to run the live 2-environment proof-point evaluation, or import "
        "`make_trl_reward_func` and `verl_compute_score` in your TRL / veRL trainer."
    )


if __name__ == "__main__":
    main()
