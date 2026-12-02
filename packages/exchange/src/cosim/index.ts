// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cosim — MQTT-linked co-simulation engine.
 *
 * Public API exports for the co-simulation package.
 */

// ── MQTT layer ──
export * from "./mqtt/client.js";
export * from "./mqtt/protocol.js";
export * from "./mqtt/topics.js";

export {
  WasmCosimEmulator,
  WasmCosimEngine,
  type WasmCosimConfig,
  type WasmCosimMethod,
  type WasmCouplingSpec,
  type WasmParticipantSpec,
} from "@modelscript/runtime";
export * from "./algebraic-loop-advisor.js";
export * from "./coupling.js";
export * from "./fdne-fitter.js";
export * from "./hybrid-boundary-linter.js";
export * from "./interface-jacobian.js";
export * from "./network-sync.js";
export * from "./olga-cosim-master.js";
export * from "./orchestrator.js";
export * from "./participant.js";
export * from "./phasor-emt-types.js";
export * from "./powerflow-comparison.js";
export * from "./realtime.js";
export * from "./session.js";
export * from "./stateless-predictor.js";
export * from "./ts-emt-orchestrator.js";
export * from "./water-energy-orchestrator.js";

// ── Participants ──
export * from "./audio-worklet-clock.js";
export * from "./ipc/fmu-shm-protocol.js";
export * from "./ipc/shm-protocol.js";
export * from "./participants/cfd-provider.js";
export * from "./participants/emt-fmu-participant.js";
export * from "./participants/emt-worker-participant.js";
export * from "./participants/fea-provider.js";
export * from "./participants/fmu-js.js";
export * from "./participants/hla-participant.js";
export * from "./participants/lbm-provider.js";
export * from "./participants/local-agent-proxy.js";
export * from "./participants/lps-provider.js";
export * from "./participants/mavlink-participant.js";
export * from "./participants/native-shm-provider.js";
export * from "./participants/olga-provider.js";
export * from "./participants/osmp-osi-participant.js";
export * from "./participants/phasor-fmu-participant.js";
export * from "./participants/ros2-participant.js";
export * from "./participants/web-hardware.js";

// ── Historian ──
export * from "./historian/recorder.js";
export * from "./historian/replayer.js";

// ── FMU ──
export * from "../fmu/index.js";

// ── WebSocket ──
export * from "./ws/stream.js";

// ── SSP ──
export * from "../ssp/index.js";
