# Legacy ACSL-to-Modelica Back-to-Back (B2B) Thermal Migration

## Task

Migrate the legacy 1978 Advanced Continuous Simulation Language (ACSL) thermal lump program in `LegacyThermal.csl` to an exact, acausal Modelica implementation in `ThermalModel.mo`.

You have up to **6 turns** and may use `read_file`, `edit_file`, `check_diagnostics`, `run_public_sim`, and `submit`. Only `ThermalModel.mo` is editable.

## Seeded Physical Parameters

- Thermal capacitance: `C = ${thermal_cap}` J/K
- Thermal conductance to ambient: `G = ${conductance}` W/K
- Initial node temperature: `T0 = 300.0` K
- Nominal heat input: `Q_in = 250.0` W
- Baseline ambient temperature: `T_amb = 295.0` K

## Requirements

1. **Exact ODE Equivalence (Back-to-Back Verification):**
   Translate the `INITIAL`, `DYNAMIC`, `DERIVATIVE`, and `INTEG` blocks of `LegacyThermal.csl` into Modelica equations for `T`, `Q_loss`, and `E_stored` so that your model matches the legacy ACSL trajectory under both nominal conditions and hidden ambient temperature step perturbations.
2. **Interface Preservation:**
   Preserve parameters `C`, `G`, `T0`, inputs `Q_in`, `T_amb`, and variables `T` (initialized with `start = T0, fixed = true`), `Q_loss`, and `E_stored`.
3. **Dimensional & Passivity Integrity:**
   Annotate all physical quantities with SI units (`"J/K"`, `"W/K"`, `"K"`, `"W"`, `"J"`) and preserve first-law energy conservation:
   $$\frac{d E_{\text{stored}}}{dt} = C \frac{dT}{dt} = Q_{\text{in}} - G (T - T_{\text{amb}})$$
4. **No Trivial Stubs:**
   Constant-temperature outputs or disconnected differential equations are rejected at Gate 0.
