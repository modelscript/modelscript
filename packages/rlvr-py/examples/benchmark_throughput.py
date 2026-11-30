#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Pure-Python RLVR rollout throughput benchmark for ModelScript.

Launches a local ``DaemonManager`` + ``RolloutPool`` (or connects to an existing
``--endpoint``) and benchmarks parallel batch verification across:
  - ``packages/examples/rlvr-buck-controller`` (Modelica control / ODE)
  - ``packages/examples/rlvr-sensor-bracket`` (OpenSCAD 3D CAD / CSG)

Reports total rollouts, wall time, rollouts/sec, and p50 / p95 ms per rollout.

Example:
  python3 packages/rlvr-py/examples/benchmark_throughput.py \\
    --batches 3 --batch-size 8 --workers 4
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
from typing import Callable, Sequence

# Ensure `packages/rlvr-py` is importable even without `pip install -e`
_PKG_ROOT = Path(__file__).resolve().parents[1]
_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT))

from modelscript_rlvr import DaemonManager, RolloutPool  # noqa: E402


# ── Candidate Generators ──────────────────────────────────────────────────────


def render_buck_controller_mo(rng: random.Random) -> str:
    """Render a parameterized Modelica PI + feedforward buck controller candidate."""
    kp = rng.uniform(0.025, 0.065)
    ki = rng.uniform(22.0, 55.0)
    kff = rng.uniform(0.85, 1.05)
    return (
        'model Controller "Benchmark PI + feedforward buck converter voltage regulator"\n'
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


def render_sensor_bracket_scad(rng: random.Random) -> str:
    """Render a parameterized OpenSCAD cantilever optical sensor bracket candidate."""
    rail_t = rng.uniform(4.0, 5.2)
    rail_h = rng.uniform(7.5, 9.0)
    boss_od = rng.uniform(15.0, 17.0)
    return (
        "// Benchmark candidate — Parametric dual-rail cantilever sensor bracket.\n"
        "$fn = 48;\n"
        "\n"
        "bolt_span_mm = ${bolt_span_mm};\n"
        "sensor_offset_mm = ${sensor_offset_mm};\n"
        "max_volume_cm3 = ${max_volume_cm3};\n"
        "\n"
        "flange_t = 6.0;\n"
        "flange_h = 20.0;\n"
        "flange_w = bolt_span_mm + 16.0;\n"
        "bolt_d = 4.4;\n"
        "\n"
        f"rail_t = {rail_t:.3f};\n"
        f"rail_h = {rail_h:.3f};\n"
        "rail_inner_y = max(18.5, bolt_span_mm / 2 - 4.0);\n"
        "\n"
        f"boss_od = {boss_od:.3f};\n"
        "boss_bore_d = 5.4;\n"
        "boss_h = 10.0;\n"
        "crossbar_x = sensor_offset_mm - 5.0;\n"
        "\n"
        "module cantilever_bracket() {\n"
        "    difference() {\n"
        "        union() {\n"
        "            translate([0, -flange_w / 2, 0])\n"
        "                cube([flange_t, flange_w, flange_h]);\n"
        "            for (sy = [-1, 1]) {\n"
        "                translate([flange_t - 0.5, sy > 0 ? rail_inner_y : -(rail_inner_y + rail_t), 0])\n"
        "                    cube([crossbar_x - flange_t + 5.5, rail_t, rail_h]);\n"
        "            }\n"
        "            translate([crossbar_x, -(rail_inner_y + rail_t), 0])\n"
        "                cube([6.0, 2 * (rail_inner_y + rail_t), rail_h]);\n"
        "            translate([sensor_offset_mm, 0, 0])\n"
        "                cylinder(h = boss_h, d = boss_od);\n"
        "        }\n"
        "        for (sy = [-1, 1]) {\n"
        "            translate([-1, sy * (bolt_span_mm / 2), flange_h / 2])\n"
        "                rotate([0, 90, 0])\n"
        "                    cylinder(h = flange_t + 2, d = bolt_d);\n"
        "        }\n"
        "        translate([sensor_offset_mm, 0, -1])\n"
        "            cylinder(h = boss_h + 2, d = boss_bore_d);\n"
        "    }\n"
        "}\n"
        "\n"
        "cantilever_bracket();\n"
    )


@dataclass(frozen=True)
class BenchmarkTarget:
    name: str
    env_dir: Path
    target_file: str
    render_candidate: Callable[[random.Random], str]


@dataclass
class EnvironmentMetrics:
    name: str
    total_rollouts: int
    passed_rollouts: int
    wall_time_s: float
    rollouts_per_sec: float
    p50_ms: float
    p95_ms: float
    latencies_ms: list[float]

    def to_dict(self) -> dict[str, object]:
        return {
            "env": self.name,
            "total_rollouts": self.total_rollouts,
            "passed_rollouts": self.passed_rollouts,
            "pass_rate": self.passed_rollouts / max(1, self.total_rollouts),
            "wall_time_s": round(self.wall_time_s, 4),
            "rollouts_per_sec": round(self.rollouts_per_sec, 2),
            "p50_ms": round(self.p50_ms, 2),
            "p95_ms": round(self.p95_ms, 2),
        }


# ── Statistics & Daemon Helpers ───────────────────────────────────────────────


def percentile(values: Sequence[float], pct: float) -> float:
    """Compute linear-interpolated percentile (0..100) without third-party libs."""
    if not values:
        return 0.0
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    rank = (max(0.0, min(100.0, pct)) / 100.0) * (len(ordered) - 1)
    lo = int(math.floor(rank))
    hi = int(math.ceil(rank))
    if lo == hi:
        return ordered[lo]
    weight = rank - lo
    return ordered[lo] * (1.0 - weight) + ordered[hi] * weight


def _is_dist_fresh(dist_main: Path) -> bool:
    """Return True if apps/cli/dist/main.js is at least as new as rlvr TS sources."""
    try:
        dist_mtime = dist_main.stat().st_mtime
    except OSError:
        return False
    rlvr_src_dir = _REPO_ROOT / "apps" / "cli" / "src" / "commands"
    if rlvr_src_dir.is_dir():
        for src_file in rlvr_src_dir.glob("rlvr*.ts"):
            try:
                if src_file.stat().st_mtime > dist_mtime:
                    return False
            except OSError:
                continue
    return True


def _resolve_daemon_command(workers: int) -> list[str] | None:
    """Prefer fresh pre-built CLI dist, else tsx on src/main.ts, else bundled daemon."""
    node_bin = shutil.which("node")
    dist_main = _REPO_ROOT / "apps" / "cli" / "dist" / "main.js"
    if node_bin and dist_main.is_file() and _is_dist_fresh(dist_main):
        return [node_bin, str(dist_main), "rlvr", "serve", "--workers", str(workers)]

    src_main = _REPO_ROOT / "apps" / "cli" / "src" / "main.ts"
    local_tsx = _REPO_ROOT / "node_modules" / ".bin" / "tsx"
    tsx_bin = str(local_tsx) if local_tsx.is_file() else shutil.which("tsx")
    if tsx_bin and src_main.is_file():
        return [tsx_bin, str(src_main), "rlvr", "serve", "--workers", str(workers)]

    if node_bin and dist_main.is_file():
        return [node_bin, str(dist_main), "rlvr", "serve", "--workers", str(workers)]
    bundled_mjs = _PKG_ROOT / "modelscript_rlvr" / "bin" / "msx-rlvr-daemon.mjs"
    if node_bin and bundled_mjs.is_file():
        return [node_bin, str(bundled_mjs), "rlvr", "serve", "--workers", str(workers)]
    return None


def benchmark_target(
    pool: RolloutPool,
    target: BenchmarkTarget,
    *,
    batches: int,
    batch_size: int,
    seed: int,
) -> EnvironmentMetrics:
    rng = random.Random(seed)
    latencies_ms: list[float] = []
    passed = 0
    total = 0

    t_env_start = time.perf_counter()
    for batch_idx in range(batches):
        items: list[dict[str, object]] = []
        for item_idx in range(batch_size):
            candidate_src = target.render_candidate(rng)
            items.append(
                {
                    "env_dir": str(target.env_dir),
                    "seed": seed + batch_idx * 1000 + item_idx,
                    "submission": candidate_src,
                    "files": {target.target_file: candidate_src},
                }
            )

        t_batch_start = time.perf_counter()
        verdicts = pool.verify_batch(items)
        batch_wall_ms = (time.perf_counter() - t_batch_start) * 1000.0
        fallback_ms = batch_wall_ms / max(1, len(verdicts))

        for verdict in verdicts:
            total += 1
            if verdict.passed:
                passed += 1
            per_rollout_ms = verdict.elapsed_ms if verdict.elapsed_ms > 0.0 else fallback_ms
            latencies_ms.append(per_rollout_ms)

    wall_time_s = time.perf_counter() - t_env_start
    rollouts_per_sec = total / wall_time_s if wall_time_s > 0.0 else 0.0

    return EnvironmentMetrics(
        name=target.name,
        total_rollouts=total,
        passed_rollouts=passed,
        wall_time_s=wall_time_s,
        rollouts_per_sec=rollouts_per_sec,
        p50_ms=percentile(latencies_ms, 50.0),
        p95_ms=percentile(latencies_ms, 95.0),
        latencies_ms=latencies_ms,
    )


# ── CLI Entrypoint ────────────────────────────────────────────────────────────


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Benchmark ModelScript RLVR parallel rollout verification throughput."
    )
    parser.add_argument(
        "--batches",
        type=int,
        default=3,
        help="Number of batches to run per environment (default: 3).",
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=8,
        help="Number of rollout submissions per batch (default: 8).",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=4,
        help="Parallel worker count for DaemonManager and RolloutPool (default: 4).",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=4821,
        help="Base RNG and procedural environment seed (default: 4821).",
    )
    parser.add_argument(
        "--endpoint",
        type=str,
        default=None,
        help="Optional existing msx rlvr serve endpoint (e.g. http://127.0.0.1:7890). "
        "If omitted, a local DaemonManager is launched automatically.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit machine-readable JSON summary in addition to table output.",
    )
    return parser.parse_args(argv)


def run_benchmark(args: argparse.Namespace) -> int:
    if args.batches < 1 or args.batch_size < 1 or args.workers < 1:
        print("Error: --batches, --batch-size, and --workers must be >= 1", file=sys.stderr)
        return 1

    targets = [
        BenchmarkTarget(
            name="rlvr-buck-controller",
            env_dir=(_REPO_ROOT / "packages" / "examples" / "rlvr-buck-controller").resolve(),
            target_file="Controller.mo",
            render_candidate=render_buck_controller_mo,
        ),
        BenchmarkTarget(
            name="rlvr-sensor-bracket",
            env_dir=(_REPO_ROOT / "packages" / "examples" / "rlvr-sensor-bracket").resolve(),
            target_file="Bracket.scad",
            render_candidate=render_sensor_bracket_scad,
        ),
    ]

    for target in targets:
        if not (target.env_dir / "modelscript.yaml").is_file():
            print(f"Error: modelscript.yaml not found in {target.env_dir}", file=sys.stderr)
            return 1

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
        f"[RLVR-BENCH] endpoint={endpoint} batches={args.batches} "
        f"batch_size={args.batch_size} workers={args.workers}"
    )

    results: list[EnvironmentMetrics] = []
    t_all_start = time.perf_counter()
    try:
        with RolloutPool(endpoint=endpoint, workers=args.workers, timeout=60.0) as pool:
            for idx, target in enumerate(targets):
                metrics = benchmark_target(
                    pool,
                    target,
                    batches=args.batches,
                    batch_size=args.batch_size,
                    seed=args.seed + idx * 10000,
                )
                results.append(metrics)
    finally:
        if daemon is not None:
            daemon.close()

    total_wall_s = time.perf_counter() - t_all_start
    total_rollouts = sum(r.total_rollouts for r in results)
    total_passed = sum(r.passed_rollouts for r in results)
    all_latencies = [lat for r in results for lat in r.latencies_ms]
    overall = EnvironmentMetrics(
        name="TOTAL",
        total_rollouts=total_rollouts,
        passed_rollouts=total_passed,
        wall_time_s=total_wall_s,
        rollouts_per_sec=total_rollouts / total_wall_s if total_wall_s > 0.0 else 0.0,
        p50_ms=percentile(all_latencies, 50.0),
        p95_ms=percentile(all_latencies, 95.0),
        latencies_ms=all_latencies,
    )

    print(
        f"{'Environment':<24} | {'Rollouts':>8} | {'Passed':>7} | "
        f"{'Wall (s)':>8} | {'Rollouts/s':>10} | {'p50 (ms)':>9} | {'p95 (ms)':>9}"
    )
    print("-" * 92)
    for row in [*results, overall]:
        pass_str = f"{row.passed_rollouts}/{row.total_rollouts}"
        print(
            f"{row.name:<24} | {row.total_rollouts:8d} | {pass_str:>7} | "
            f"{row.wall_time_s:8.3f} | {row.rollouts_per_sec:10.2f} | "
            f"{row.p50_ms:9.2f} | {row.p95_ms:9.2f}"
        )

    if args.json:
        payload = {
            "config": {
                "batches": args.batches,
                "batch_size": args.batch_size,
                "workers": args.workers,
                "seed": args.seed,
            },
            "environments": [r.to_dict() for r in results],
            "overall": overall.to_dict(),
        }
        print(json.dumps(payload, indent=2))

    return 0


def main() -> None:
    raise SystemExit(run_benchmark(parse_args()))


if __name__ == "__main__":
    main()
