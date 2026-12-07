#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later

"""
Generate AC power flow, transient stability (TDS), and small-signal modal (EIG)
reference results using CURENT/ANDES for cross-solver validation against @modelscript/psse.

Usage:
  # JSON mode (PFlow + optional faulted multi-channel TDS + EIG):
  python3 andes-ref-runner.py --raw <case.raw> [--dyr <case.dyr>] --out <out.json> [--fault-bus <bus>] [--tf <0.1>] [--tc <0.2>] [--t-end <1.0>] [--xf <0.25>]

  # Legacy CSV mode (backwards-compatible):
  python3 andes-ref-runner.py <case.raw> <case.dyr> <out.ref.csv> [fault_bus] [t_f] [t_clr] [t_end]
"""

import argparse
import csv
import json
import math
import os
import sys
from typing import Any, Dict, List, Optional


def parse_cli(argv: List[str]) -> argparse.Namespace:
    if any(arg.startswith("--") for arg in argv):
        parser = argparse.ArgumentParser(description="ANDES cross-solver reference runner")
        parser.add_argument("--raw", required=True, help="Path to PSS/E .raw file")
        parser.add_argument("--dyr", default=None, help="Optional path to PSS/E .dyr file")
        parser.add_argument("--out", required=True, help="Output .json or .csv path")
        parser.add_argument("--fault-bus", type=int, default=None, help="Fault bus number")
        parser.add_argument("--tf", type=float, default=0.1, help="Fault start time (s)")
        parser.add_argument("--tc", type=float, default=0.2, help="Fault clear time (s)")
        parser.add_argument("--t-end", type=float, default=1.0, help="Simulation stop time (s)")
        parser.add_argument("--xf", type=float, default=0.25, help="Fault reactance pu (default 0.25 -> B=4.0 pu)")
        return parser.parse_args(argv)

    if len(argv) < 3:
        print(
            "Usage: andes-ref-runner.py <case.raw> <case.dyr> <out.ref.csv|json> [fault_bus] [t_f] [t_clr] [t_end]",
            file=sys.stderr,
        )
        raise SystemExit(2)

    ns = argparse.Namespace()
    ns.raw = argv[0]
    ns.dyr = argv[1] if argv[1] else None
    ns.out = argv[2]
    ns.fault_bus = int(argv[3]) if len(argv) > 3 and argv[3] else None
    ns.tf = float(argv[4]) if len(argv) > 4 else 0.1
    ns.tc = float(argv[5]) if len(argv) > 5 else 0.2
    ns.t_end = float(argv[6]) if len(argv) > 6 else 1.0
    ns.xf = 0.25
    return ns


def extract_syngen_channels(ss: Any, t_len: int, f0: float) -> Dict[str, Dict[str, List[float]]]:
    gen_freq_hz: Dict[str, List[float]] = {}
    gen_delta_deg: Dict[str, List[float]] = {}
    if not hasattr(ss, "SynGen"):
        return {"genFreqHz": gen_freq_hz, "genDeltaDeg": gen_delta_deg}

    rad_to_deg = 180.0 / math.pi
    for mname in ss.SynGen.models:
        model = ss.models.get(mname)
        if model is None or model.n <= 0:
            continue
        buses = list(model.bus.v)
        omega_idx = list(model.omega.a)
        delta_idx = list(model.delta.a)
        for k, bus in enumerate(buses):
            key = str(int(bus))
            if key in gen_freq_hz:
                continue
            w_col = ss.dae.ts.x[:t_len, int(omega_idx[k])]
            d_col = ss.dae.ts.x[:t_len, int(delta_idx[k])]
            gen_freq_hz[key] = [round(float(w) * f0, 6) for w in w_col]
            gen_delta_deg[key] = [round(float(d) * rad_to_deg, 6) for d in d_col]
    return {"genFreqHz": gen_freq_hz, "genDeltaDeg": gen_delta_deg}


def run_eig(raw_path: str, dyr_path: str) -> Dict[str, Any]:
    import andes  # type: ignore

    ss_eig = andes.load(raw_path, addfile=dyr_path, setup=True, default_config=True, no_output=True)
    ss_eig.PFlow.run()
    if not ss_eig.PFlow.converged:
        return {"error": "pflow_not_converged", "modes": []}
    ss_eig.TDS.init()
    ss_eig.EIG.run()
    modes: List[Dict[str, float]] = []
    mu = getattr(ss_eig.EIG, "mu", [])
    two_pi = 2.0 * math.pi
    for val in mu:
        re = float(val.real)
        im = float(val.imag)
        if im <= 0.0:
            continue
        freq_hz = im / two_pi
        if freq_hz < 0.05 or freq_hz > 5.0:
            continue
        mag = math.hypot(re, im)
        zeta = (-re / mag) if mag > 1e-12 else 0.0
        modes.append(
            {
                "real": round(re, 6),
                "imag": round(im, 6),
                "freqHz": round(freq_hz, 6),
                "dampingRatio": round(zeta, 6),
            }
        )
    modes.sort(key=lambda m: m["dampingRatio"])
    return {"modes": modes}


def main() -> int:
    ns = parse_cli(sys.argv[1:])

    try:
        import andes  # type: ignore
    except ImportError:
        print("ANDES is not installed (`pip install andes`). Skipping cross-solver reference generation.", file=sys.stderr)
        return 3

    andes.config_logger(stream_level=50)

    has_dyr = bool(ns.dyr and os.path.exists(ns.dyr))
    ss = andes.load(
        ns.raw,
        addfile=ns.dyr if has_dyr else None,
        setup=False,
        default_config=True,
        no_output=True,
    )
    if has_dyr and ns.fault_bus is not None:
        ss.add("Fault", bus=ns.fault_bus, tf=ns.tf, tc=ns.tc, xf=ns.xf, rf=0.0)
    ss.setup()
    ss.PFlow.run()

    bus_ids = [int(b) for b in ss.Bus.idx.v]
    vm_arr = ss.Bus.v.v
    va_arr = ss.Bus.a.v
    rad_to_deg = 180.0 / math.pi
    slack_buses = [int(b) for b in getattr(ss.Slack.bus, "v", [])] if hasattr(ss, "Slack") else []

    pflow_buses: Dict[str, Dict[str, float]] = {}
    for idx, b in enumerate(bus_ids):
        pflow_buses[str(b)] = {
            "vm": float(vm_arr[idx]),
            "vaDeg": float(va_arr[idx]) * rad_to_deg,
        }

    result: Dict[str, Any] = {
        "pflow": {
            "converged": bool(ss.PFlow.converged),
            "slackBus": slack_buses[0] if slack_buses else (bus_ids[0] if bus_ids else None),
            "buses": pflow_buses,
        },
        "tds": None,
        "eig": None,
    }

    if has_dyr and ss.PFlow.converged:
        f0 = float(getattr(ss.config, "freq", 60.0) or 60.0)
        try:
            result["eig"] = run_eig(ns.raw, ns.dyr)
        except Exception as exc:
            result["eig"] = {"error": f"{type(exc).__name__}: {str(exc).splitlines()[0]}", "modes": []}

        ss.TDS.config.tf = ns.t_end
        ss.TDS.config.tstep = 0.01
        ss.TDS.config.fixt = True
        if hasattr(ss.TDS.config, "no_tqdm"):
            ss.TDS.config.no_tqdm = True
        try:
            ss.TDS.run()
            t_arr = ss.dae.ts.t
            t_len = len(t_arr)
            v_mat = ss.dae.ts.y[:t_len, ss.Bus.v.a]
            max_bus_channels = len(bus_ids) if len(bus_ids) <= 40 else 10
            bus_vm: Dict[str, List[float]] = {}
            for j in range(max_bus_channels):
                bus_vm[str(bus_ids[j])] = [round(float(v_mat[i, j]), 6) for i in range(t_len)]
            syngen = extract_syngen_channels(ss, t_len, f0)
            result["tds"] = {
                "converged": bool(getattr(ss.TDS, "converged", t_len > 1)),
                "t": [round(float(t), 6) for t in t_arr],
                "busVm": bus_vm,
                "genFreqHz": syngen["genFreqHz"],
                "genDeltaDeg": syngen["genDeltaDeg"],
            }
        except Exception as exc:
            result["tds"] = {
                "converged": False,
                "error": f"{type(exc).__name__}: {str(exc).splitlines()[0]}",
                "t": [],
                "busVm": {},
                "genFreqHz": {},
                "genDeltaDeg": {},
            }

    if ns.out.lower().endswith(".json"):
        with open(ns.out, "w", encoding="utf-8") as f:
            json.dump(result, f)
        print(f"[andes-ref] Wrote JSON ({len(bus_ids)} buses) to {ns.out}")
        return 0

    # Legacy CSV output
    tds = result["tds"]
    if tds is None:
        return 1
    t_list = tds["t"]
    tracked_ids = bus_ids[:8]
    headers = ["t"] + [f"vt_{b}" for b in tracked_ids]
    with open(ns.out, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(headers)
        for i in range(len(t_list)):
            row = [f"{t_list[i]:.6f}"] + [f"{tds['busVm'][str(b)][i]:.6f}" for b in tracked_ids]
            writer.writerow(row)
    print(f"[andes-ref] Wrote {len(t_list)} steps to {ns.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
