#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Pure-Python GRPO policy-gradient smoke trainer for ModelScript RLVR.

Zero GPU, zero PyTorch, zero third-party dependencies — runs end-to-end against
a live local ``msx rlvr serve`` daemon on ``packages/examples/rlvr-buck-controller``.

What it demonstrates:
  1. Auto-launches a local ``DaemonManager`` + parallel ``RolloutPool``.
  2. Maintains a diagonal Gaussian policy over buck-converter controller gains
     ``(Kp, Ki, Kff)``.
  3. At each GRPO step, samples a group of ``G`` candidate Modelica
     ``Controller.mo`` completions, verifies all ``G`` in parallel via
     ``RolloutPool.verify_batch()``, computes group-relative advantages
     ``A_i = (r_i - mean) / (std + 1e-6)``, and performs a clipped
     GRPO policy-gradient update.
  4. Exports the final group rollout trace to ``--trace-out`` as JSONL directly
     importable into ``ModelScriptRlvrSandboxPanel`` in the ModelScript Editor.

Example:
  python3 packages/rlvr-py/examples/grpo_smoke_train.py \\
    --steps 6 --group-size 4 --trace-out rollouts.jsonl
"""

from __future__ import annotations

import argparse
import json
import math
import random
import shutil
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

# Ensure `packages/rlvr-py` is importable even without `pip install -e`
_PKG_ROOT = Path(__file__).resolve().parents[1]
_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT))

from modelscript_rlvr import DaemonManager, RlvrVerdict, RolloutPool  # noqa: E402


# ── Parameterized Controller Template ─────────────────────────────────────────


def render_controller_mo(kp: float, ki: float, kff: float) -> str:
    """Render a candidate Modelica PI + feedforward buck controller."""
    return (
        'model Controller "GRPO candidate PI + feedforward buck converter voltage regulator"\n'
        '  parameter Real Vin = 48.0 "Nominal input supply voltage (V)";\n'
        f'  parameter Real Kp = {kp:.6f} "Proportional gain (1/V)";\n'
        f'  parameter Real Ki = {ki:.6f} "Integral gain (1/(V*s))";\n'
        f'  parameter Real Kff = {kff:.6f} "Feedforward scaling gain (1)";\n'
        "\n"
        '  input Real vRef "Reference output voltage (V)";\n'
        '  input Real vMeas "Measured output voltage (V)";\n'
        '  output Real duty "PWM duty cycle command [0.0, 0.95]";\n'
        "\n"
        '  Real err "Voltage tracking error (V)";\n'
        '  Real xInt(start = 0.0) "Integral error state (V*s)";\n'
        '  Real uFf "Scaled nominal duty feedforward";\n'
        '  Real uRaw "Unclamped duty cycle command";\n'
        "equation\n"
        "  err = vRef - vMeas;\n"
        "  der(xInt) = err;\n"
        "  uFf = Kff * (vRef / Vin);\n"
        "  uRaw = uFf + Kp * err + Ki * xInt;\n"
        "  duty = min(0.95, max(0.0, uRaw));\n"
        "end Controller;\n"
    )


# ── Pure-Python Diagonal Gaussian Policy + Clipped GRPO Update ────────────────

# Physical parameter bounds: (Kp, Ki, Kff)
PARAM_NAMES = ("Kp", "Ki", "Kff")
PARAM_BOUNDS: tuple[tuple[float, float], ...] = (
    (0.005, 0.25),   # Kp (1/V)
    (5.0, 150.0),    # Ki (1/(V*s))
    (0.50, 1.40),    # Kff (dimensionless)
)
# Scales normalize each parameter to O(1) for isotropic gradient steps
PARAM_SCALES: tuple[float, ...] = (0.05, 40.0, 0.25)


@dataclass
class GaussianPolicy:
    """Factorized diagonal Gaussian policy over normalized (Kp, Ki, Kff) gains."""

    mu: list[float]       # Normalized means
    log_std: list[float]  # Normalized log standard deviations

    @classmethod
    def from_physical(
        cls,
        kp: float = 0.035,
        ki: float = 32.0,
        kff: float = 0.88,
        init_std: float = 0.45,
    ) -> GaussianPolicy:
        phys = (kp, ki, kff)
        mu = [p / s for p, s in zip(phys, PARAM_SCALES)]
        log_std = [math.log(init_std)] * len(phys)
        return cls(mu=mu, log_std=log_std)

    def physical_mean(self) -> tuple[float, float, float]:
        vals = [
            _clamp(m * s, lo, hi)
            for m, s, (lo, hi) in zip(self.mu, PARAM_SCALES, PARAM_BOUNDS)
        ]
        return (vals[0], vals[1], vals[2])

    def physical_std(self) -> tuple[float, float, float]:
        vals = [math.exp(ls) * s for ls, s in zip(self.log_std, PARAM_SCALES)]
        return (vals[0], vals[1], vals[2])

    def sample(self, rng: random.Random) -> tuple[list[float], tuple[float, float, float]]:
        """Sample normalized action ``z`` and clamped physical gains ``(Kp, Ki, Kff)``."""
        z: list[float] = []
        phys: list[float] = []
        for m, ls, s, (lo, hi) in zip(self.mu, self.log_std, PARAM_SCALES, PARAM_BOUNDS):
            sigma = math.exp(ls)
            zi = rng.gauss(m, sigma)
            # Keep sample within physical bounds (reflecting back into normalized space)
            pi = _clamp(zi * s, lo, hi)
            z.append(pi / s)
            phys.append(pi)
        return z, (phys[0], phys[1], phys[2])

    def log_prob(self, z: Sequence[float]) -> float:
        total = 0.0
        half_log_2pi = 0.5 * math.log(2.0 * math.pi)
        for zi, m, ls in zip(z, self.mu, self.log_std):
            inv_var = math.exp(-2.0 * ls)
            diff = zi - m
            total += -0.5 * (diff * diff) * inv_var - ls - half_log_2pi
        return total

    def grad_log_prob(self, z: Sequence[float]) -> tuple[list[float], list[float]]:
        g_mu: list[float] = []
        g_ls: list[float] = []
        for zi, m, ls in zip(z, self.mu, self.log_std):
            inv_var = math.exp(-2.0 * ls)
            diff = zi - m
            g_mu.append(diff * inv_var)
            g_ls.append((diff * diff) * inv_var - 1.0)
        return g_mu, g_ls

    def grpo_update(
        self,
        actions: Sequence[Sequence[float]],
        advantages: Sequence[float],
        *,
        lr_mu: float = 0.18,
        lr_log_std: float = 0.04,
        clip_eps: float = 0.2,
        inner_epochs: int = 2,
        min_log_std: float = math.log(0.08),
        max_log_std: float = math.log(0.80),
    ) -> float:
        """Apply a clipped GRPO policy-gradient ascent step; return mean surrogate objective."""
        group_size = len(actions)
        if group_size == 0:
            return 0.0

        old_log_probs = [self.log_prob(z) for z in actions]
        last_obj = 0.0

        for _ in range(max(1, inner_epochs)):
            acc_mu = [0.0] * len(self.mu)
            acc_ls = [0.0] * len(self.log_std)
            obj_sum = 0.0

            for z, adv, old_lp in zip(actions, advantages, old_log_probs):
                new_lp = self.log_prob(z)
                ratio = math.exp(_clamp(new_lp - old_lp, -10.0, 10.0))
                clipped_ratio = _clamp(ratio, 1.0 - clip_eps, 1.0 + clip_eps)
                surr1 = ratio * adv
                surr2 = clipped_ratio * adv
                obj_sum += min(surr1, surr2)

                # Subgradient of min(ratio * A, clip(ratio) * A):
                # active only when the unclipped term is not strictly higher than the clipped bound.
                unclipped_active = not (
                    (adv > 0.0 and ratio > 1.0 + clip_eps)
                    or (adv < 0.0 and ratio < 1.0 - clip_eps)
                )
                if unclipped_active:
                    weight = ratio * adv
                    g_mu, g_ls = self.grad_log_prob(z)
                    for d in range(len(self.mu)):
                        acc_mu[d] += weight * g_mu[d]
                        acc_ls[d] += weight * g_ls[d]

            scale = 1.0 / group_size
            for d, (s, (lo, hi)) in enumerate(zip(PARAM_SCALES, PARAM_BOUNDS)):
                step_mu = _clamp(lr_mu * acc_mu[d] * scale, -0.35, 0.35)
                step_ls = _clamp(lr_log_std * acc_ls[d] * scale, -0.15, 0.15)
                self.mu[d] = _clamp(self.mu[d] + step_mu, lo / s, hi / s)
                self.log_std[d] = _clamp(self.log_std[d] + step_ls, min_log_std, max_log_std)

            last_obj = obj_sum * scale

        return last_obj


def _clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, value))


def compute_group_advantages(rewards: Sequence[float]) -> tuple[list[float], float, float]:
    """Compute GRPO group-relative advantages ``A_i = (r_i - mean) / (std + 1e-6)``."""
    n = len(rewards)
    if n == 0:
        return [], 0.0, 0.0
    mean_r = sum(rewards) / n
    var_r = sum((r - mean_r) ** 2 for r in rewards) / n
    std_r = math.sqrt(var_r)
    advantages = [(r - mean_r) / (std_r + 1e-6) for r in rewards]
    return advantages, mean_r, std_r


def _resolve_daemon_command(workers: int) -> list[str] | None:
    """Prefer the pre-built CLI dist or bundled daemon for fast startup; else use SDK default."""
    node_bin = shutil.which("node")
    dist_main = _REPO_ROOT / "apps" / "cli" / "dist" / "main.js"
    if node_bin and dist_main.is_file():
        return [node_bin, str(dist_main), "rlvr", "serve", "--workers", str(workers)]
    bundled_mjs = _PKG_ROOT / "modelscript_rlvr" / "bin" / "msx-rlvr-daemon.mjs"
    if node_bin and bundled_mjs.is_file():
        return [node_bin, str(bundled_mjs), "rlvr", "serve", "--workers", str(workers)]
    return None


def export_group_trace_jsonl(
    verdicts: Sequence[RlvrVerdict],
    trace_out: Path,
    *,
    step_index: int,
    gains_list: Sequence[tuple[float, float, float]],
    advantages: Sequence[float],
) -> None:
    """Export a group of verdicts as JSONL directly importable into ModelScriptRlvrSandboxPanel."""
    trace_out.parent.mkdir(parents=True, exist_ok=True)
    with trace_out.open("w", encoding="utf-8") as fh:
        for idx, (verdict, (kp, ki, kff), adv) in enumerate(
            zip(verdicts, gains_list, advantages)
        ):
            record = verdict.to_trace_dict()
            record["grpoStep"] = step_index
            record["candidateIndex"] = idx
            record["advantage"] = round(adv, 6)
            record["policyGains"] = {
                "Kp": round(kp, 6),
                "Ki": round(ki, 6),
                "Kff": round(kff, 6),
            }
            fh.write(json.dumps(record) + "\n")


# ── CLI & Main Training Loop ──────────────────────────────────────────────────


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Pure-Python GRPO smoke trainer against ModelScript RLVR."
    )
    parser.add_argument(
        "--env-dir",
        type=Path,
        default=_REPO_ROOT / "packages" / "examples" / "rlvr-buck-controller",
        help="Path to the RLVR environment directory (default: packages/examples/rlvr-buck-controller).",
    )
    parser.add_argument(
        "--steps",
        type=int,
        default=6,
        help="Number of GRPO optimization steps (default: 6).",
    )
    parser.add_argument(
        "--group-size",
        type=int,
        default=4,
        help="Number of candidate completions sampled per GRPO group (default: 4).",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=4,
        help="Parallel verification workers for DaemonManager / RolloutPool (default: 4).",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=4821,
        help="Base RNG and environment seed (default: 4821).",
    )
    parser.add_argument(
        "--endpoint",
        type=str,
        default=None,
        help="Optional existing msx rlvr serve endpoint (e.g. http://127.0.0.1:7890). "
        "If omitted, a local DaemonManager is started automatically.",
    )
    parser.add_argument(
        "--trace-out",
        type=Path,
        default=None,
        help="Optional path to write the final GRPO group rollout trace (.jsonl) "
        "for ModelScriptRlvrSandboxPanel replay.",
    )
    return parser.parse_args(argv)


def run_grpo_smoke(args: argparse.Namespace) -> int:
    env_dir = args.env_dir.resolve()
    if not (env_dir / "modelscript.yaml").is_file():
        print(f"Error: modelscript.yaml not found in {env_dir}", file=sys.stderr)
        return 1

    rng = random.Random(args.seed)
    policy = GaussianPolicy.from_physical()

    daemon: DaemonManager | None = None
    if args.endpoint is None:
        daemon = DaemonManager(
            command=_resolve_daemon_command(args.workers),
            startup_timeout=25.0,
        )
        endpoint = daemon.start()
    else:
        endpoint = args.endpoint

    print(
        f"[GRPO] env={env_dir.name} endpoint={endpoint} "
        f"steps={args.steps} G={args.group_size} workers={args.workers}"
    )
    print(
        f"{'Step':>4} | {'Mean R':>7} | {'Max R':>7} | {'Pass':>6} | "
        f"{'Kp':>8} | {'Ki':>8} | {'Kff':>7} | {'Time':>6}"
    )
    print("-" * 74)

    final_verdicts: list[RlvrVerdict] = []
    final_gains: list[tuple[float, float, float]] = []
    final_advantages: list[float] = []

    try:
        with RolloutPool(endpoint=endpoint, workers=args.workers, timeout=60.0) as pool:
            for step in range(1, args.steps + 1):
                t0 = time.monotonic()
                actions_z: list[list[float]] = []
                gains_group: list[tuple[float, float, float]] = []
                batch_items: list[dict[str, object]] = []

                for g in range(args.group_size):
                    z, (kp, ki, kff) = policy.sample(rng)
                    actions_z.append(z)
                    gains_group.append((kp, ki, kff))
                    source_mo = render_controller_mo(kp, ki, kff)
                    batch_items.append(
                        {
                            "env_dir": str(env_dir),
                            "seed": args.seed + step * 100 + g,
                            "submission": source_mo,
                            "files": {
                                "Controller.mo": source_mo,
                            },
                        }
                    )

                verdicts = pool.verify_batch(batch_items)
                rewards = [v.reward for v in verdicts]
                advantages, mean_r, _std_r = compute_group_advantages(rewards)
                pass_count = sum(1 for v in verdicts if v.passed)
                pass_rate = pass_count / max(1, len(verdicts))
                max_r = max(rewards) if rewards else 0.0

                policy.grpo_update(actions_z, advantages)
                kp_m, ki_m, kff_m = policy.physical_mean()
                elapsed = time.monotonic() - t0

                print(
                    f"{step:4d} | {mean_r:7.4f} | {max_r:7.4f} | {pass_rate:5.0%}  | "
                    f"{kp_m:8.4f} | {ki_m:8.2f} | {kff_m:7.4f} | {elapsed:5.2f}s"
                )

                final_verdicts = verdicts
                final_gains = gains_group
                final_advantages = advantages
    finally:
        if daemon is not None:
            daemon.close()

    if args.trace_out is not None and final_verdicts:
        export_group_trace_jsonl(
            final_verdicts,
            args.trace_out,
            step_index=args.steps,
            gains_list=final_gains,
            advantages=final_advantages,
        )
        print(
            f"[GRPO] Exported {len(final_verdicts)} rollout traces to {args.trace_out} "
            "(importable into ModelScriptRlvrSandboxPanel)"
        )

    return 0


def main() -> None:
    raise SystemExit(run_grpo_smoke(parse_args()))


if __name__ == "__main__":
    main()
