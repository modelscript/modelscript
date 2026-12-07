// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TclSessionTransport } from "@modelscript/eda";
import type { DebugProbeTransport, RosbridgeTransport } from "@modelscript/exchange";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import { PolyglotMcpHost } from "../src/polyglot-server.js";
import {
  registerEmbeddedFpgaTools,
  setEmbeddedProbeTransportFactoryForTests,
  setVivadoTransportFactoryForTests,
} from "../src/tools/embedded-fpga-tools.js";
import { setRos2TransportFactoryForTests } from "../src/tools/ros2-tools.js";
import { createServerContext, disposeServerContext, type ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

function getTools(server: unknown): Record<string, RegisteredToolEntry> {
  return (server as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;
}

function parseSynthesisResult(res: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
  const raw = res.content[0]!.text;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    const marker = "Diagnostic Payload (JSON):\n";
    const idx = raw.indexOf(marker);
    assert.ok(idx >= 0, `Expected JSON or Diagnostic Payload in response, got: ${raw.slice(0, 200)}`);
    const diag = JSON.parse(raw.slice(idx + marker.length)) as { message?: string };
    return JSON.parse(diag.message ?? "{}") as Record<string, unknown>;
  }
}

function createMockRos2Transport(): { transport: RosbridgeTransport; getClosed: () => boolean } {
  let msgCb: ((data: string) => void) | null = null;
  let readyState = 0;

  const transport: RosbridgeTransport = {
    get readyState() {
      return readyState;
    },
    send(data: string) {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      if (parsed["op"] === "call_service") {
        const id = parsed["id"] as string;
        const service = parsed["service"] as string;
        queueMicrotask(() => {
          msgCb?.(
            JSON.stringify({
              op: "service_response",
              id,
              service,
              result: true,
              values: { topics: ["/odom"], types: ["nav_msgs/msg/Odometry"], nodes: ["/base"], services: [] },
            }),
          );
        });
      }
    },
    close() {
      readyState = 3;
    },
    onMessage(cb) {
      msgCb = cb;
    },
    onOpen(cb) {
      queueMicrotask(() => {
        readyState = 1;
        cb();
      });
    },
    onClose() {},
    onError() {},
  };

  return { transport, getClosed: () => readyState === 3 };
}

function createMockProbeTransport(): { transport: DebugProbeTransport; getClosed: () => boolean } {
  let readyState = 0;
  const transport: DebugProbeTransport = {
    get readyState() {
      return readyState;
    },
    send() {},
    close() {
      readyState = 3;
    },
    onData() {},
    onOpen(cb) {
      queueMicrotask(() => {
        readyState = 1;
        cb();
      });
    },
    onClose() {},
    onError() {},
  };
  return { transport, getClosed: () => readyState === 3 };
}

function createMockVivadoTransport(): { transport: TclSessionTransport; isClosed: () => boolean } {
  let isOpen = true;
  let stdoutCb: ((chunk: string) => void) | null = null;
  let exitCb: ((code: number | null) => void) | null = null;

  const transport: TclSessionTransport = {
    get isOpen() {
      return isOpen;
    },
    write(data: string) {
      const token = /__MSX_TCL_OK_(\d+)__/.exec(data)?.[1] ?? "1";
      queueMicrotask(() => {
        stdoutCb?.(`Vivado% ran_ok\n__MSX_TCL_OK_${token}__\n`);
      });
    },
    close() {
      isOpen = false;
      exitCb?.(0);
    },
    onStdout(cb) {
      stdoutCb = cb;
    },
    onStderr() {},
    onExit(cb) {
      exitCb = cb;
    },
    onError() {},
  };
  return { transport, isClosed: () => !isOpen };
}

describe("Track M1 — MCP Honesty & Multi-Tenant Isolation", () => {
  it("Gate-5 synthesis returns gate5Passed: false on simulation failure and never clamps violated metrics", async () => {
    const ctx = createServerContext();
    const server = createModelScriptMcpServer(ctx);
    const tools = getTools(server);

    const cacheSynthPath = path.resolve(".cache/synth");
    const existedBefore = fs.existsSync(cacheSynthPath);

    // 1. Unsimulatable / broken Modelica code must fail Gate 5 honestly
    const brokenRes = await tools["modelscript_closed_loop_synthesize"]!.handler({
      language: "modelica",
      modelName: "BrokenPlant",
      modelicaCode: "model BrokenPlant\n  Real x;\nequation\n  x = 1.0;\n  x = 2.0;\nend BrokenPlant;",
      tunableParameters: ["Kp"],
      stopTime: 1.0,
      maxIterations: 1,
    });
    assert.strictEqual(brokenRes.isError, true);
    const brokenJson = parseSynthesisResult(brokenRes);
    const brokenGate5 = (brokenJson.gates as Array<{ gate: number; passed: boolean }>).find((g) => g.gate === 5);
    assert.ok(brokenGate5, "Gate 5 must be reported");
    assert.strictEqual(brokenGate5.passed, false);
    assert.strictEqual(brokenJson.allGatesPassed, false);
    assert.strictEqual(brokenJson.success, false);
    assert.strictEqual(brokenJson.overshootPct, undefined);
    assert.strictEqual(brokenJson.stlRobustness, undefined);

    // 2. Underdamped 2nd-order step response with real overshoot >> 1% must NOT be clamped to pass
    const underdampedCode = [
      "model UnderdampedOscillator",
      "  Real theta(start=0.0);",
      "  Real omega(start=0.0);",
      "equation",
      "  der(theta) = omega;",
      "  der(omega) = 100.0 * (1.0 - theta) - 2.0 * omega;",
      "end UnderdampedOscillator;",
    ].join("\n");
    const violatedRes = await tools["modelscript_closed_loop_synthesize"]!.handler({
      language: "modelica",
      modelName: "UnderdampedOscillator",
      modelicaCode: underdampedCode,
      requirements: [
        { metric: "overshoot_pct", max: 1.0 },
        { metric: "settling_time_s", max: 0.5 },
      ],
      stopTime: 2.0,
    });
    assert.strictEqual(violatedRes.isError, true);
    const violatedJson = parseSynthesisResult(violatedRes);
    const violatedGate5 = (violatedJson.gates as Array<{ gate: number; passed: boolean }>).find((g) => g.gate === 5);
    assert.ok(violatedGate5);
    assert.strictEqual(violatedGate5.passed, false);
    assert.strictEqual(violatedJson.allGatesPassed, false);
    assert.strictEqual(violatedJson.success, false);
    assert.ok(violatedJson.overshootPct > 10.0, `Expected real overshoot > 10%, got ${violatedJson.overshootPct}`);
    assert.ok(violatedJson.stlRobustness < 0, `Expected negative STL robustness, got ${violatedJson.stlRobustness}`);

    // 3. Well-damped genuine simulation satisfying requirements passes Gate 5 honestly
    const dampedCode = [
      "model FirstOrderStep",
      "  Real theta(start=0.0);",
      "equation",
      "  der(theta) = 10.0 * (1.0 - theta);",
      "end FirstOrderStep;",
    ].join("\n");
    const okRes = await tools["modelscript_closed_loop_synthesize"]!.handler({
      language: "modelica",
      modelName: "FirstOrderStep",
      modelicaCode: dampedCode,
      requirements: [
        { metric: "overshoot_pct", max: 5.0 },
        { metric: "settling_time_s", max: 1.0 },
      ],
      stopTime: 1.0,
    });
    assert.ok(!okRes.isError, okRes.content[0]?.text);
    const okJson = JSON.parse(okRes.content[0]!.text);
    const okGate5 = (okJson.gates as Array<{ gate: number; passed: boolean }>).find((g) => g.gate === 5);
    assert.ok(okGate5);
    assert.strictEqual(okGate5.passed, true);
    assert.strictEqual(okJson.allGatesPassed, true);
    assert.strictEqual(okJson.overshootPct, 0);

    // Ensure no .cache/synth directory was created when it didn't exist before
    if (!existedBefore) {
      assert.strictEqual(fs.existsSync(cacheSynthPath), false, ".cache/synth should not be created");
    }
  });

  it("PolyglotMcpHost returns structured not_found error for unknown conflict IDs without 24V/12V fallback", async () => {
    const ctx: ServerContext = { current: null };
    const server = createModelScriptMcpServer(ctx);
    const host = ctx.polyglotHost as PolyglotMcpHost;
    assert.ok(host);

    const diag = host.diagnoseConflict("nonexistent_conflict_id");
    assert.strictEqual(diag.conflictId, "nonexistent_conflict_id");
    assert.strictEqual(diag.status, "not_found");
    assert.ok(typeof diag.error === "string" && diag.error.length > 0);
    assert.strictEqual(diag.sourceProposal, undefined);
    assert.strictEqual(diag.targetProposal, undefined);
    assert.strictEqual(diag.simplexConsensus, undefined);

    const reconciled = host.reconcileSlot("nonexistent_conflict_id", "physics-simplex");
    assert.strictEqual(reconciled.conflictId, "nonexistent_conflict_id");
    assert.strictEqual(reconciled.status, "not_found");
    assert.strictEqual(reconciled.isSynchronized, false);
    assert.ok(typeof reconciled.error === "string" && reconciled.error.length > 0);

    // Also verify tgg_diagnose_conflict tool propagates structured not_found without synthetic 24V/12V
    const tools = getTools(server);
    const toolDiagRes = await tools["tgg_diagnose_conflict"]!.handler({ conflictId: "missing_slot_xyz" });
    const toolDiag = JSON.parse(toolDiagRes.content[0]!.text);
    assert.strictEqual(toolDiag.status, "not_found");
    assert.ok(toolDiag.error);

    // Verify workspace symbol lookup still works with real values when present
    const symMap = new Map<number, unknown>([
      [1, { name: "busVoltage", language: "sysml2", metadata: { value: 400, unit: "V" } }],
      [2, { name: "busVoltage", language: "modelica", metadata: { value: 380, unit: "V" } }],
    ]);
    ctx.current = { queryEngine: { index: { symbols: symMap } } } as unknown as ServerContext["current"];
    const symDiag = host.diagnoseConflict("System.busVoltage");
    assert.strictEqual(symDiag.status, "conflicted");
    assert.strictEqual(symDiag.sourceProposal?.value, 400);
    assert.strictEqual(symDiag.targetProposal?.value, 380);
    assert.strictEqual(symDiag.simplexConsensus, 390);
  });

  it("isolates ROS2, embedded probe, FPGA Tcl, and EDA tapeout sessions per ServerContext and disposes cleanly", async () => {
    const ctxA = createServerContext();
    const ctxB: ServerContext = { current: null };
    const serverA = createModelScriptMcpServer(ctxA);
    const serverB = createModelScriptMcpServer(ctxB);
    const toolsA = getTools(serverA);
    const toolsB = getTools(serverB);
    if (!toolsA["embedded_probe_connect"]) registerEmbeddedFpgaTools(serverA, ctxA);
    if (!toolsB["embedded_probe_connect"]) registerEmbeddedFpgaTools(serverB, ctxB);

    // 1. ROS 2 session isolation + disposal
    const mockRos = createMockRos2Transport();
    setRos2TransportFactoryForTests(() => mockRos.transport);
    try {
      const connA = await toolsA["ros2_connect"]!.handler({ url: "ws://localhost:9090", sessionId: "shared_id" });
      assert.ok(!connA.isError, connA.content[0]?.text);
      assert.strictEqual(ctxA.ros2Sessions?.size, 1);
      assert.strictEqual(ctxB.ros2Sessions, undefined);

      const introB = await toolsB["ros2_introspect"]!.handler({ sessionId: "shared_id" });
      assert.strictEqual(introB.isError, true);
      assert.match(introB.content[0]!.text, /No active ROS 2 session/);

      await ctxA.dispose?.();
      assert.strictEqual(mockRos.getClosed(), true);
      assert.strictEqual(ctxA.ros2Sessions?.size, 0);
    } finally {
      setRos2TransportFactoryForTests(undefined);
    }

    // 2. Embedded probe + FPGA Tcl session isolation + disposal
    const mockProbe = createMockProbeTransport();
    const mockFpga = createMockVivadoTransport();
    setEmbeddedProbeTransportFactoryForTests(() => mockProbe.transport);
    setVivadoTransportFactoryForTests(() => mockFpga.transport);
    try {
      const probeConnA = await toolsA["embedded_probe_connect"]!.handler({ sessionId: "mcu_shared" });
      assert.ok(!probeConnA.isError, probeConnA.content[0]?.text);
      assert.strictEqual(ctxA.probeSessions?.size, 1);
      assert.strictEqual(ctxB.probeSessions, undefined);

      const probeMemB = await toolsB["embedded_probe_memory"]!.handler({
        sessionId: "mcu_shared",
        operation: "registers",
      });
      assert.strictEqual(probeMemB.isError, true);
      assert.match(probeMemB.content[0]!.text, /No active embedded debug probe session/);

      const fpgaOpenA = await toolsA["fpga_vivado_run"]!.handler({
        sessionId: "fpga_shared",
        action: "open",
        projectPath: "fpga/demo.xpr",
      });
      assert.ok(!fpgaOpenA.isError, fpgaOpenA.content[0]?.text);
      assert.strictEqual(ctxA.fpgaSessions?.size, 1);
      assert.strictEqual(ctxB.fpgaSessions, undefined);

      await disposeServerContext(ctxA);
      assert.strictEqual(mockProbe.getClosed(), true);
      assert.strictEqual(mockFpga.isClosed(), true);
      assert.strictEqual(ctxA.probeSessions?.size, 0);
      assert.strictEqual(ctxA.fpgaSessions?.size, 0);
    } finally {
      setEmbeddedProbeTransportFactoryForTests(undefined);
      setVivadoTransportFactoryForTests(undefined);
    }

    // 3. EDA incremental tapeout session manager isolation + disposal
    const rtlSource = "module top(input wire a, input wire b, output wire y);\n  assign y = a & b;\nendmodule\n";
    const edaA = await toolsA["eda_incremental_tapeout"]!.handler({
      sessionId: "tape_shared",
      rtlSource,
      language: "verilog",
    });
    assert.ok(!edaA.isError, edaA.content[0]?.text);
    assert.ok(ctxA.edaSessionManager, "ctxA should hold its own EDA session manager");
    assert.strictEqual(ctxB.edaSessionManager, undefined);

    const resetB = await toolsB["eda_tapeout_session_reset"]!.handler({ sessionId: "tape_shared" });
    assert.ok(!resetB.isError, resetB.content[0]?.text);
    assert.strictEqual(JSON.parse(resetB.content[0]!.text).resetCount, 0);

    // ctxA's session is still intact until ctxA is disposed
    const resetA = await toolsA["eda_tapeout_session_reset"]!.handler({ sessionId: "tape_shared" });
    assert.strictEqual(JSON.parse(resetA.content[0]!.text).resetCount, 1);

    await ctxA.dispose?.();
    assert.strictEqual(ctxA.edaSessionManager, null);
    await ctxB.dispose?.();
  });
});
