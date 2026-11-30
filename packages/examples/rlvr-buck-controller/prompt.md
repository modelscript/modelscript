# RLVR Task: Synchronous DC-DC Buck Converter Voltage Controller

## Objective

Implement a feedback voltage regulator in `Controller.mo` for an averaged synchronous DC-DC buck converter (`PublicPlant.mo`).

Your controller receives:

- `input Real vRef` — reference output voltage (V)
- `input Real vMeas` — measured output voltage (V)
- `parameter Real Vin` — nominal input supply voltage (V), bound by the testbench

And must drive:

- `output Real duty` — PWM duty cycle command in `[0.0, 0.95]`

## Requirements

1. **Valid Modelica & Closed-Loop Feedback**: `Controller.mo` must parse cleanly, declare `vRef`, `vMeas`, and `duty`, and genuinely use `vMeas` in closed-loop feedback (open-loop constant clamps are rejected).
2. **Causal / Loop-Free Structure**: No direct algebraic loops (`M6012`) — algebraic equations must be topologically sortable without cyclic dependencies.
3. **Transient Disturbance Rejection**: Under sudden unannounced load-current steps and supply ripple, the output voltage `vOut` must:
   - Stay within `±8%` of `vRef` at all times (overshoot and undershoot).
   - Settle back within `±2%` of `vRef` within `8 ms` of the load step.
   - Keep `duty` strictly within `[0.0, 0.95]`.
4. **Parametric Robustness**: The controller must satisfy all transient and steady-state bounds across a `±15%` uncertainty box on the LC filter parameters `(L, C)`.

## Editable Files

- `Controller.mo` (only editable file)

## Public Reference Files

- `PublicPlant.mo` — averaged buck converter plant model
- `PublicTestbench.mo` — nominal open/closed-loop testbench
