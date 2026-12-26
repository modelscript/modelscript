# REGFMA1 validation cases (PSS/E and Modelica)

Five single-machine cases of the WECC grid-forming converter model REGFMA1 (droop control), with the PSS/E inputs, the Modelica twins built on [OpenIPSL](https://github.com/OpenIPSL/OpenIPSL), the trajectories of PSS/E, Dymola and OpenModelica, and the verification reports. They come from PSSE-2-Modelica, a translation and verification tool of ALSETLab that is not public yet (commit `3e3483e3`, 2026-12-13).

Nothing in this folder is read by `languages/psse/tests/corpus-regression.test.ts`, which takes the `.raw` files at the top of `testsuite/` only.

## Cases

All five cases use the same network and the same events. They differ in two flags of the model and in its power limits.

| Case               | Vflag (ICON 1) | QVflag (ICON 2) | P and Q limits                               | PSS/E inputs | Modelica twin | Result                              |
| :----------------- | :------------- | :-------------- | :------------------------------------------- | :----------- | :------------ | :---------------------------------- |
| `ut_regfma1`       | 1              | 1               | Pmax 0.9, Pmin 0, Qmax 0.44, Qmin -0.44 pu   | yes          | yes           | Match in Dymola and OpenModelica    |
| `ut_regfma1_qv1v0` | 0              | 1               | as above                                     | yes          | yes           | Match in Dymola and OpenModelica    |
| `ut_regfma1_qv0v1` | 1              | 0               | as above                                     | yes          | yes           | Match in Dymola and OpenModelica    |
| `ut_regfma1_qv0v0` | 0              | 0               | as above                                     | yes          | yes           | Match in Dymola and OpenModelica    |
| `ut_regfma1_light` | 1              | 1               | +-99 pu (never reached)                      | yes          | no            | PSS/E run only (`reference/`)       |

`ut_regfma1_light` has no Modelica twin because OpenIPSL has no test model of its variant without power limiters (`REGFMA1.Variants.Light`) on this network. Its PSS/E run is in `psse/ut_regfma1_light/reference/`.

## Network and events

1. Network: the single-machine infinite-bus system of `OpenIPSL.Tests.BaseClasses.SMIB` at 60 Hz, 100 MVA base. Buses 1 (converter), 2 (load, 50 MW and 10 Mvar), 3 (infinite bus, `GENCLS`) and 22 (fault bus). The converter at bus 1 is a renewable machine (WMOD 1) of 100 MVA with a source impedance of 0.001 + j0.2 pu, dispatched at 40 MW.
2. Model data: the default values of OpenIPSL's REGFMA1 on the machine base, with Imax = 99 pu so that the current limit is never reached.
3. Events (`events.json` in each case): line 2-3 opens at 2 s and closes at 5 s; a fault at bus 22 (R = 1e-4, X = 1e-3 pu on 100 MVA) from 8 s to 8.05 s; the run ends at 10 s. PSS/E's REGFMA1 has no electrical-control model, so its references cannot be stepped: only network events test it.

## Layout

```text
regfma1/
  psse/<case>/<case>.raw            RAW, version 33
  psse/<case>/<case>.dyr            REGFMA1 at bus 1, GENCLS at bus 3
  psse/<case>/events.json           the events, for PSS/E and for the twin
  psse/ut_regfma1_light/reference/  PSS/E 36.2.1 run of the case without a twin
  modelica/<case>/package.mo        the twin: three operating points, with and without events
  modelica/<case>/wrapper.json      the power flow and the settings the twin was written from
  modelica/<case>/Resources/Verification/   trajectories, metrics and reports
```

## How the trajectories were produced

1. PSS/E 36.2.1, built-in `REGFMA1` and `GENCLS`, time step (DELT) 0.25 ms, loads converted to constant current (P) and constant admittance (Q), `netfrq` 0. PSS/E computes in single precision.
2. Dymola 2026x Refresh 1 and OpenModelica 1.27.1, on OpenIPSL at commit `a8c84de9`. Each twin extends an OpenIPSL test model (`OpenIPSL.Tests.GFCs.GFMs.REGFMA1.Variants.PQLims.FlagsQV*`) and starts from PSS/E's power flow. The twins switch at PSS/E's step times (for example 2.00025 s for the event at 2 s).
3. One caution on PSS/E 36.2.1: its reactive power-voltage droop has the opposite sign of PSS/E 36.4, of PSS/E 36.7.1 and of the WECC specification. The trajectories are valid before the first event, for the active power-frequency path, for the network and for the fault-on interval. They are not a reference for the reactive power-voltage droop once Q moves.

## Files in `Resources/Verification`

| File                                                 | Content                                                                                                                                                                  |
| :--------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `psse_td.csv`, `dymola_td.csv`, `openmodelica_td.csv` | Trajectories of the nominal operating point with the events, on a common 10 ms grid from 0 to 10 s, one column per signal, named after the twin's variables              |
| `metrics.csv`                                        | Per signal and per pair of tools: RMSE, MAE, largest error and its time, NRMSE, fraction of samples inside the tolerance tube, the tolerance, pass (1) or fail (0)       |
| `init_check.csv`                                     | Per tool and operating point: largest move of bus voltage (pu), angle (rad) and speed (pu) in a run without events, and whether the twin stays on the power flow        |
| `diagnostics.csv`                                    | Per tool and run: solver statistics (steps, function and Jacobian evaluations, events, states)                                                                           |
| `summary_row.json`                                   | The verdict of the case, the tool versions and the dominant mode (frequency and damping) from each tool                                                                  |
| `index.html`                                         | The verification report of the case: power flow, initialisation, trajectories against PSS/E and between the Modelica tools. Self-contained, opens in a browser offline   |
| `signals/index.html`                                 | Every signal of every tool overlaid, with the error. Self-contained                                                                                                      |

Columns of the three trajectory files (the first is `time` in seconds):

| Column                                              | Meaning                                                 | Unit                |
| :-------------------------------------------------- | :------------------------------------------------------ | :------------------ |
| `GFC.P_meas`, `GFC.Q_meas`                          | Active and reactive power of the converter              | pu on 100 MVA       |
| `GFC.omega_dev`                                     | Frequency deviation of the converter                    | pu                  |
| `GFC.Edelta`                                        | Angle of the converter's internal voltage               | rad                 |
| `gENCLS.P`, `gENCLS.Q`                              | Active and reactive power of the infinite-bus machine   | pu on 100 MVA       |
| `gENCLS.omega`, `gENCLS.delta`                      | Speed deviation and rotor angle of that machine         | pu, rad             |
| `GEN1.v`, `GEN2.v` (first occurrence)               | Terminal voltage of the machine at bus 1 and at bus 3   | pu                  |
| `GEN1.v`, `LOAD.v`, `GEN2.v`, `FAULT.v` (bus block) | Voltage magnitude of buses 1, 2, 3 and 22               | pu                  |
| `GEN1.angle`, `LOAD.angle`, `GEN2.angle`, `FAULT.angle` | Voltage angle of buses 1, 2, 3 and 22               | rad                 |

`GEN1.v` and `GEN2.v` appear twice: a machine's terminal voltage and its bus voltage are the same quantity read from two PSS/E channels.

`psse/ut_regfma1_light/reference/psse_td.csv` keeps PSS/E's channel names (`ANGLE_1_1`, `PELEC_1_1`, `QELEC_1_1`, `ETERM_1_1`, `EFD_1_1`, `PMECH_1_1`, `SPEED_1_1` for machine 1 at bus 1, the same for machine 1 at bus 3, then `V_<bus>` and `A_<bus>`), at 1 ms, powers in pu on 100 MVA, angles in rad, speed as deviation in pu. `psse_meta.txt` beside it lists the settings of the run.

## Running the twins

Load OpenIPSL (commit `a8c84de9` or later), then `modelica/<case>/package.mo`, and simulate `<case>.OP_0` for 10 s. `OP_1` and `OP_2` are the low and high operating points; the `_quiet` models have no event and check the initialisation.

## Licence and credit

1. Author: Luigi Vanfretti (ALSETLab). The cases, the twins, the trajectories and the reports are my own work, made with PSSE-2-Modelica, whose licence is the BSD 3-Clause License, Copyright (c) 2026, Luigi Vanfretti. Its text is in [`LICENSE.md`](./LICENSE.md) and stays with the files. They are contributed under the terms of this repository's `CLA.md`.
2. The network data are those of the single-machine infinite-bus test system of OpenIPSL, and the REGFMA1 parameter values are the defaults of OpenIPSL's model. OpenIPSL is under the BSD 3-Clause License, Copyright (c) 2016-2026 Luigi Vanfretti, ALSETLab (formerly SmarTS Lab) and contributors. The twins reference OpenIPSL classes by name and contain no OpenIPSL code.
3. The trajectories in `psse_td.csv` are results of my own runs of PSS/E; no file of Siemens PTI is included.
