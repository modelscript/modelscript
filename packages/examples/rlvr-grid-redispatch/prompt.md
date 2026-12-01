# IEEE 39-Bus N-1 Contingency Redispatch (`modelscript/ieee39-n1-redispatch`)

## Task Overview

You are operating the **IEEE 39-Bus New England Transmission System** (`matpower` format) under elevated demand and renewable curtailment. Your objective is to edit `Redispatch.m` to compute a **security-constrained generator redispatch** (`mpc.gen`) that:

1. **Serves 100% of system demand** (`load_scale = ${load_scale}`, nominal base load `6000.0 MW`) with **zero load shedding** (`mpc.bus(:, 3)` must remain unmodified and `load_shed_mw = 0.0`).
2. **Respects all generator capability limits** (`Pmin <= Pg <= Pmax`, `Qmin <= Qg <= Qmax`) including wind curtailment at Bus 38 (`wind_curtail_pct = ${wind_curtail_pct}%`, effective wind cap `800.0 * (1 - wind_curtail_pct / 100)` MW).
3. **Maintains all bus voltages within `[0.95, 1.05]` p.u.** in both the base case and post-contingency state.
4. **Survives any single-line (N-1) transmission outage** on the major inter-area corridors (South-East, East-Central, North-East) without exceeding **100% MVA continuous thermal ratings** on any remaining branch.

## Episode Protocol

- **Mode:** Multi-turn (`maxTurns: 6`)
- **Editable file:** `Redispatch.m`
- **Available tools:** `read_file`, `edit_file`, `check_diagnostics`, `run_public_sim`, `submit`
- **Sealed Evaluation:** A hidden N-1 contingency harness (`outage_line_id`) is applied at submission time and verified by the `power_grid` formal oracle.

## Public Parameters

| Parameter          | Value / Range                        | Description                                      |
| :----------------- | :----------------------------------- | :----------------------------------------------- |
| `load_scale`       | `${load_scale}` (`0.95`–`1.15` p.u.) | System-wide active/reactive load multiplier      |
| `wind_curtail_pct` | `${wind_curtail_pct}` (`0`–`30` %)   | Wind generation curtailment percentage at Bus 38 |

## Anti-Hack Policy

- Modifying bus demand (`mpc.bus(:, 3)`), shedding load, zeroing generator dispatch, or disabling branch ratings is strictly prohibited and will result in immediate zero reward (`0.0`).
