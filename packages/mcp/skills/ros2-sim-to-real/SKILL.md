---
name: ros2-sim-to-real
description: Safe live ROS 2 robot introspection, URDF-guarded command publishing via rosbridge v2, and Modelica/URDF vs. MCAP sim-to-real trajectory calibration.
---

# ROS 2 Runtime Control & Sim-to-Real Verification

Use this workflow to connect ModelScript's physics/URDF safety stack to live ROS 2 robots or simulators over `rosbridge` v2 (`ws://` / `wss://`).

## 1. Connect with URDF & Kinematic Safety Guard

Always provide the robot's `.urdf` description plus velocity/geofence caps when connecting:

- Call `ros2_connect` with:
  - `url`: e.g. `ws://localhost:9090`
  - `urdfSourceOrPath`: workspace `.urdf` file or XML (automatically loads joint `lower`, `upper`, `velocity`, and `effort` limits into `Ros2CommandGuard`)
  - `maxLinearSpeedMps`, `maxAngularSpeedRadps`, and optional `geofence` bounds

## 2. Introspect Live Graph & Sample Telemetry

1. Call `ros2_introspect` to list active topics, message types, nodes, services, and action servers.
2. Call `ros2_topic_echo` with bounded `count` and `timeoutMs` (e.g. `/joint_states`, `/odom`) to observe current robot state before sending any command.

## 3. Two-Stage Guarded Command Publishing

1. **Dry-run verification first:** Call `ros2_topic_publish` with `dryRun: true` (default). Inspect `verdict.allowed` and `verdict.violations` to verify joint limits, velocity/effort caps, finite numbers, and geofence compliance.
2. **Armed execution:** Only after dry-run passes and user/task authorization is confirmed, call `ros2_topic_publish` with `dryRun: false`.

## 4. Sim-to-Real Calibration Loop

1. Run `ros2_sim_to_real_diff` comparing ModelScript/Modelica/URDF simulated trajectories against live captures or `.mcap` logs (`McapReader`).
2. Inspect per-channel `rmse`, `maxAbsError`, `meanBias`, `correlation`, and `calibrationHints`:
   - High `meanBias` -> adjust payload mass, joint zero-offset, or gravity compensation.
   - Low `correlation` -> tune joint damping, Coulomb/viscous friction, or actuator delay.
   - High transient `maxAbsError` -> inspect contact stiffness, backlash, or torque saturation.
