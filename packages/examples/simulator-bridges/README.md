# Turnkey 3D Simulator Bridge Recipes (CARLA, esmini, NVIDIA Isaac Sim)

This example workspace provides turnkey, type-safe bridge recipes that couple **ModelScript** with external 3D automotive and robotics simulators—**CARLA**, **esmini**, and **NVIDIA Isaac Sim**—using open automotive and robotics standards:

- **ASAM OSI 3.x / OSMP (`@modelscript/asam-osi`, `@modelscript/exchange/cosim`)**: Protobuf `GroundTruth` / `TrafficUpdate` serialization and 64-bit FMI pointer/size co-simulation via `OsmpOsiParticipant`.
- **ROS 2 `rosbridge` v2 + Safety Guard (`@modelscript/exchange`, `@modelscript/exchange/cosim`)**: Bidirectional topic pub/sub via `Ros2CosimParticipant` and deterministic speed/joint/geofence enforcement via `Ros2CommandGuard` (`Ros2SafetyPolicy`).
- **MCAP Binary Telemetry (`@modelscript/mcap`)**: Deterministic `.mcap` v0 recording (`writeMcap`), CDR/JSON decoding (`parseMcap`, `decodeMcapMessage`), and zero-copy `TrajectoryTrace` extraction (`extractTrajectoryTrace`).
- **ASAM OpenSCENARIO + Quantitative STL (`@modelscript/openscenario`, `@modelscript/runtime`)**: Scenario parsing/simulation, `openScenarioResultToOsiTrace`, and quantitative robustness verification via `evaluateScenarioStl` / `StlMonitor`.
- **Sim-to-Real Calibration Diff (`@modelscript/exchange`)**: Time-aligned RMSE, mean bias, Pearson correlation, and calibration hints via `computeSimToRealDiff`.

---

## Architecture Overview

```
  ┌─────────────────────────┐      ┌─────────────────────────┐      ┌─────────────────────────┐
  │       carla/            │      │       esmini/           │      │      isaac-sim/         │
  │  carla-cosim-config.json│      │ esmini-osmp-config.json │      │ isaac-ros2-config.json  │
  │  carla-bridge.ts        │      │ esmini-bridge.ts        │      │ isaac-bridge.ts         │
  └────────────┬────────────┘      └────────────┬────────────┘      └────────────┬────────────┘
               │                                │                                │
               ▼                                ▼                                ▼
     OsmpOsiParticipant              parseOpenScenario +               Ros2CosimParticipant
   + Ros2CosimParticipant            simulateScenario +                + Ros2CommandGuard
   + Ros2SafetyPolicy                openScenarioResultToOsiTrace      (/cmd_vel & /odom)
               │                     + OsmpOsiParticipant                        │
               ▼                                │                                ▼
       writeMcap (.mcap)                        ▼                        writeMcap -> parseMcap
     + OsiTraceDocument               evaluateScenarioStl              + extractTrajectoryTrace
                                      + StlMonitor.evaluate            + computeSimToRealDiff
```

---

## 1. CARLA Closed-Loop AEB Co-Simulation (`carla/`)

- Config: [`carla/carla-cosim-config.json`](./carla/carla-cosim-config.json)
- Bridge: [`carla/carla-bridge.ts`](./carla/carla-bridge.ts) (`runCarlaClosedLoopBridge`)

Couples `OsmpOsiParticipant` (stepping `osi3.GroundTruth` $\to$ `osi3.TrafficUpdate` protobuf frames through the OSMP 64-bit pointer/size FMI boundary) with `Ros2CosimParticipant` (publishing `/carla/ego_vehicle/cmd_vel` `geometry_msgs/msg/Twist` under `Ros2SafetyPolicy` and subscribing to `/carla/ego_vehicle/odom` `nav_msgs/msg/Odometry`). Every step is encoded with OMG CDR (`encodeCdrTwist`, `encodeCdrOdometry`) and emitted as a deterministic `.mcap` buffer (`writeMcap`) alongside the complete `OsiTraceDocument`.

## 2. esmini OpenSCENARIO + OSMP + STL Bridge (`esmini/`)

- Config: [`esmini/esmini-osmp-config.json`](./esmini/esmini-osmp-config.json)
- Bridge: [`esmini/esmini-bridge.ts`](./esmini/esmini-bridge.ts) (`runEsminiOsmpBridge`)

Parses an ASAM OpenSCENARIO `.xosc` scenario (`parseOpenScenario`), runs scenario kinematics (`simulateScenario`), projects the trajectory into an ASAM OSI 3.x `OsiTraceDocument` (`openScenarioResultToOsiTrace`), steps `OsmpOsiParticipant` across every frame with an OSMP AEB/ACC sensor-controller callback, and evaluates quantitative temporal safety bounds (`no_collision`, `rss_safety`, `ttc_safety`, `friction_envelope`, and OSMP comfort/gap formulas) via `evaluateScenarioStl` and `StlMonitor.evaluate`.

## 3. NVIDIA Isaac Sim ROS 2 + MCAP + Sim-to-Real Bridge (`isaac-sim/`)

- Config: [`isaac-sim/isaac-ros2-config.json`](./isaac-sim/isaac-ros2-config.json)
- Bridge: [`isaac-sim/isaac-bridge.ts`](./isaac-sim/isaac-bridge.ts) (`runIsaacSimBridge`)

Couples `Ros2CosimParticipant` and `Ros2CommandGuard` on `/cmd_vel` (`geometry_msgs/msg/Twist`) and `/odom` (`nav_msgs/msg/Odometry`) with optional safety clamping, records telemetry into a zlib-chunked `.mcap` bag via `writeMcap`, re-parses the recording (`parseMcap`), extracts a `TrajectoryTrace` (`extractTrajectoryTrace`), and compares the measured Isaac Sim response against a reference trajectory using `computeSimToRealDiff`.

---

## Running the Integration Tests & Typecheck

```bash
# Run all 3 simulator bridge integration tests (with deterministic in-memory rosbridge mocks)
npx tsx --test packages/examples/simulator-bridges/tests/simulator-bridges.test.ts

# Strict TypeScript check
npx tsc --noEmit -p packages/examples/simulator-bridges/tsconfig.json
```
