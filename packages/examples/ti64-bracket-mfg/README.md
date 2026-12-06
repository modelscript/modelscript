# Ti-6Al-4V Aerospace Bracket Manufacturing Example (`@examples/ti64-bracket-mfg`)

This runnable workspace demonstrates ModelScript's **Unit Manufacturing Process (UMP)** architecture for an AS9100-certified 4-stage Ti-6Al-4V aerospace bracket process plan:

1. **LPBF Additive Build** (`@mfg-process/lpbf-additive` on EOS M 290)
2. **Vacuum Stress-Relief Heat Treatment** (`@mfg-process/vacuum-heat-treat`)
3. **3-Axis Finish CNC Milling** (`@mfg-process/cnc-3axis-milling` on Haas VF-2, backed by [`models/cnc_milling_l0.mo`](./models/cnc_milling_l0.mo))
4. **QIF 3.0 CMM Inspection** (with bounded rework loop back to finish CNC)

## Manifest & Physics Model

- [`modelscript.yaml`](./modelscript.yaml): Declares `manufacturing.kind: process-plan`, `L0-dae` physics reference, shop-floor compilation targets (`gcode`, `plcopen`, `ros2`, `qif`, `aasx`), and `AS9100` qualification.
- [`models/cnc_milling_l0.mo`](./models/cnc_milling_l0.mo): Modelica L0 DAE model implementing Kienzle specific cutting force (`F_c = kc11 * a_p * f_z^(1 - m_c)`), cutting power, spindle torque, and material removal rate.

## CLI Workflow (`msx mfg`)

Run the end-to-end UMP lifecycle from the repository root (or inside this folder):

```bash
# 1. Validate process-plan DAG topology, trait bindings, envelopes, and IOF SHACL shapes
msx mfg validate

# 2. Simulate the WorkpieceState token across all stages at L0, L1, L2, or L3 fidelity
msx mfg simulate --fidelity L0-dae
msx mfg simulate --fidelity L1-cosim

# 3. Compute Pareto-optimal spindle speed & feed tradeoffs (cycle time vs. energy vs. Ra)
msx mfg optimize --fidelity L0-dae

# 4. Run seeded Monte Carlo Uncertainty Quantification (yield rate, Cp/Cpk)
msx mfg uq --samples 40 --seed 42

# 5. Formally verify safety, thermal, power, and GD&T invariants
msx mfg verify --fidelity L0-dae

# 6. Compile shop-floor execution artifacts (G-code, PLCopen XML, ROS 2, QIF 3.0, AASX)
msx mfg compile --compile-target all --out ./build/artifacts

# 7. Synchronize Shadow Digital Twin telemetry and emit a calibrated material/tool overlay
msx mfg calibrate --out ./build/calibrated-overlay.yaml --publish-overlay --audit-out ./build/calibration-audit.json
```

Pass `--json` to any command above for machine-readable output.
