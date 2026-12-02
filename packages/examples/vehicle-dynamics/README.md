# Validated Open-Source Vehicle Dynamics & EV Powertrain Library

This workspace provides a self-contained, open-source Modelica 3.x vehicle dynamics and EV powertrain library with closed-loop ASAM OpenDRIVE / OpenSCENARIO safety verification, SSP 1.0 co-simulation architecture, and FMI 3.0 FMU export.

---

## Multi-Domain Architecture

```
  ┌──────────────────────────┐      ┌──────────────────────────┐
  │  scenarios/              │      │  modelica/               │
  │  - highway_curve_dry.xodr│      │  - PacejkaTire.mo        │
  │  - highway_curve_wet.xodr│      │  - Bicycle3DOF.mo        │
  │  - aeb_cutin.xosc        │      │  - Vehicle7DOF.mo        │
  └────────────┬─────────────┘      │  - Vehicle14DOF.mo       │
               │                    │  - EvPowertrainThermal.mo│
               │                    └────────────┬─────────────┘
               ▼                                 ▼
    ODD Zonotope Reachability          Arena-Native WASM DAE
     & STL Scenario Falsifier          Flattening & Integration
   (PROVEN_SAFE dry / FALSIFIED wet)  (DOPRI5 / RK4 / FMI 3.0 XML)
               │                                 │
               └────────────────┬────────────────┘
                                ▼
                  ┌───────────────────────────┐
                  │  ssp/VehicleSystem.ssd    │
                  │  SSP 1.0 Co-Simulation    │
                  │  14-DOF + EV + AEB Loop   │
                  └───────────────────────────┘
```

## Plant Library (`modelica/`)

1. **`PacejkaTire.mo`** — Pacejka Magic Formula (MF-5.2/6.1) pure longitudinal $F_x(\kappa, F_z)$, pure lateral $F_y(\alpha, F_z, \gamma)$, cosine combined-slip weighting ($G_{x\alpha}, G_{y\kappa}$), load-sensitive friction $\mu(F_z)$, and first-order lateral relaxation length ($\tau_\alpha \dot{\alpha}_{\text{dyn}} + \alpha_{\text{dyn}} = \alpha_{\text{ss}}$).
2. **`Bicycle3DOF.mo`** — 3-DOF planar bicycle handling model ($v_x, v_y, r$, pose $\psi, X, Y$) with nonlinear Pacejka axle saturation, step steer, FMVSS 126 sine-with-dwell, and ISO 3888-2 double-lane-change excitations.
3. **`Vehicle7DOF.mo`** — 7-DOF planar vehicle ($v_x, v_y, r$) with 4 wheel spin states ($\omega_{fl}, \omega_{fr}, \omega_{rl}, \omega_{rr}$), compliant longitudinal/lateral load transfer ($F_{z,ij}$), and 4-corner combined-slip Pacejka tires.
4. **`Vehicle14DOF.mo`** — 14-DOF full-vehicle model: 6-DOF sprung mass ($v_x, v_y, r, z_s, \phi, \theta$), 4 unsprung wheel vertical DOFs ($z_{u,ij}$), 4 wheel spin DOFs ($\omega_{ij}$), front/rear anti-roll bars, and asymmetric compression/rebound suspension damping.
5. **`EvPowertrainThermal.mo`** — PMSM traction motor + inverter loss map, 2-RC Thevenin Li-ion battery pack (`SOC`, `V_oc`, `V_rc1`, `V_rc2`, `V_term`), lumped cell/coolant thermal ODE (`T_cell`, `T_coolant`), regenerative braking torque blender, and longitudinal wheel-slip ABS/ESC limiter.

## Running the Validation & Benchmark Suite

```bash
npx tsx --test packages/examples/vehicle-dynamics/tests/vehicle-dynamics-benchmarks.test.ts
```
