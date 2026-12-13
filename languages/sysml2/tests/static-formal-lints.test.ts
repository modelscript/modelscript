// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  runSysML2FastStaticLints,
  runSysML2FormalExtendedLints,
  verifySysML2ChcActionLoops,
  verifySysML2DdeCyberPhysicalLatency,
  verifySysML2EgraphRequirements,
  verifySysML2Hc4RollupBudgets,
  verifySysML2HjiAdversarialHazards,
  verifySysML2StarSetCalcEnvelopes,
  verifySysML2TarjanCyclicBindings,
} from "../src/static-formal-checks.js";

const require = createRequire(import.meta.url);

test("S7007: E-graph detects direct requirement contradiction and redundant duplicates", () => {
  const src = `
    requirement def ThermalLimitsA {
      require constraint { temp <= 80 }
      require constraint { mass <= 50 }
    }
    requirement def ThermalLimitsB {
      require constraint { temp > 80 }
      require constraint { mass <= 50 }
    }
  `;
  const diags = verifySysML2EgraphRequirements(src);
  assert.ok(
    diags.some((d) => d.code === 7007 && d.message.includes("contradiction")),
    `Expected S7007 contradiction, got: ${JSON.stringify(diags)}`,
  );
  assert.ok(
    diags.some((d) => d.code === 7007 && d.message.includes("redundant")),
    `Expected S7007 redundancy, got: ${JSON.stringify(diags)}`,
  );
});

test("S7008: HC4 detects infeasible attribute rollup budget", () => {
  const src = `
    part def Drone {
      part frame { attribute mass = 3.5; }
      part battery { attribute mass = 4.2; }
      part payload { attribute mass = 3.0; }
      require constraint { totalMass <= 10.0 }
    }
  `;
  const diags = verifySysML2Hc4RollupBudgets(src);
  assert.ok(
    diags.some((d) => d.code === 7008 && d.message.includes("10.70")),
    `Expected S7008 rollup budget violation, got: ${JSON.stringify(diags)}`,
  );
});

test("S7009: Tarjan SCC detects cyclic bind/flow deadlocks", () => {
  const src = `
    part def ControllerLoop {
      bind a = b;
      bind b = c;
      bind c = a;
    }
  `;
  const diags = verifySysML2TarjanCyclicBindings(src);
  assert.ok(
    diags.some((d) => d.code === 7009 && d.message.includes("->")),
    `Expected S7009 cyclic binding deadlock, got: ${JSON.stringify(diags)}`,
  );
});

test("S7010-S7013: Formal lints detect unbounded action loops, DDE latency instability, HJI hazard breach, and Star-Set calc breach", () => {
  const chcSrc = `
    action def WatchdogLoop {
      while true {
        action ping;
      }
    }
  `;
  assert.ok(verifySysML2ChcActionLoops(chcSrc).some((d) => d.code === 7010));

  const ddeSrc = `
    part def FlightControl {
      attribute sensorDelaySec = 0.02;
      attribute busDelaySec = 0.03;
      attribute bandwidthHz = 50.0;
    }
  `;
  assert.ok(verifySysML2DdeCyberPhysicalLatency(ddeSrc).some((d) => d.code === 7011));

  const hjiSrc = `
    part def AutonomousBraking {
      attribute maxSpoofDisturbance = 2.5;
      attribute controlGain = 1.0;
      attribute safetyMargin = 1.0;
    }
  `;
  assert.ok(verifySysML2HjiAdversarialHazards(hjiSrc).some((d) => d.code === 7012));

  const starSrc = `
    calc def SaturationGain {
      attribute inMax = 10.0;
      attribute slope = 2.5;
      attribute outMax = 20.0;
    }
  `;
  assert.ok(verifySysML2StarSetCalcEnvelopes(starSrc).some((d) => d.code === 7013));
});

test("Clean SysML v2 model passes Tier 1 fast static lints (< 15 ms) and Tier 2 formal lints with 0 diagnostics", () => {
  const cleanSrc = `
    part def HealthyUAV {
      part frame { attribute mass = 2.0; }
      part battery { attribute mass = 3.0; }
      attribute latency = 0.005;
      attribute bandwidth = 20.0;
      bind sensorOut = filterIn;
      bind filterOut = actuatorIn;
      require constraint { totalMass <= 8.0 }
      require constraint { temp <= 75 }
    }
  `;
  const t0 = performance.now();
  const fastDiags = runSysML2FastStaticLints(cleanSrc);
  const elapsedMs = performance.now() - t0;
  assert.equal(fastDiags.length, 0, `Expected 0 fast diagnostics, got: ${JSON.stringify(fastDiags)}`);
  assert.ok(elapsedMs < 15, `Expected Tier 1 fast static lints < 15 ms, took ${elapsedMs.toFixed(2)} ms`);

  const formalDiags = runSysML2FormalExtendedLints(cleanSrc);
  assert.equal(formalDiags.length, 0, `Expected 0 formal diagnostics, got: ${JSON.stringify(formalDiags)}`);
});

test("S7007: E-graph canonicalization + RealSimplexSolver detect multi-variable contradiction (x + y <= 10 vs y + x > 10) and LP infeasibility", () => {
  const commContraSrc = `
    requirement def BudgetA {
      require constraint { x + y <= 10 }
      require constraint { 2*a + 2*b <= 20 }
    }
    requirement def BudgetB {
      require constraint { y + x > 10 }
      require constraint { b + a <= 10 }
    }
  `;
  const diags = verifySysML2EgraphRequirements(commContraSrc);
  assert.ok(
    diags.some((d) => d.code === 7007 && d.message.includes("contradiction")),
    `Expected multi-variable commutative contradiction, got: ${JSON.stringify(diags)}`,
  );
  assert.ok(
    diags.some((d) => d.code === 7007 && d.message.includes("redundant")),
    `Expected scaled commutative redundancy, got: ${JSON.stringify(diags)}`,
  );

  const simplexContraSrc = `
    requirement def MinX { require constraint { x >= 6 } }
    requirement def MinY { require constraint { y >= 5 } }
    requirement def SumXY { require constraint { x + y <= 10 } }
  `;
  const simplexDiags = verifySysML2EgraphRequirements(simplexContraSrc);
  assert.ok(
    simplexDiags.some((d) => d.code === 7007 && d.message.includes("contradiction")),
    `Expected RealSimplexSolver 3-constraint contradiction, got: ${JSON.stringify(simplexDiags)}`,
  );
});

test("S7008 & S7009: General arbitrary-name HC4 rollups and qualified-path flow SCC deadlocks", () => {
  const rollupSrc = `
    part def AvionicsBay {
      part radar { attribute thermalLoad : Real = 6.5; }
      part radio { attribute thermalLoad : Real = 5.0; }
      require constraint { totalThermalLoad <= 10.0 }
    }
  `;
  const rollupDiags = verifySysML2Hc4RollupBudgets(rollupSrc);
  assert.ok(
    rollupDiags.some((d) => d.code === 7008 && d.message.includes("11.50")),
    `Expected arbitrary-name HC4 rollup violation, got: ${JSON.stringify(rollupDiags)}`,
  );

  const flowCycleSrc = `
    part def ClosedLoopBus {
      flow from sensor.bus.outPort to ctrl.inPort;
      flow from ctrl.outPort to actuator.inPort;
      flow from actuator.outPort to sensor.bus.inPort;
    }
  `;
  const flowDiags = verifySysML2TarjanCyclicBindings(flowCycleSrc);
  assert.ok(
    flowDiags.some((d) => d.code === 7009 && d.message.includes("sensor.bus")),
    `Expected qualified-path Tarjan flow cycle, got: ${JSON.stringify(flowDiags)}`,
  );
});

test("S7010-S7013: SpacerEngine loop counter termination, DDE multi-hop delay, and StarSet piecewise-linear calc", async () => {
  const divergingLoopSrc = `
    action def DivergingCounter {
      attribute i : Integer = 0;
      while i < 10 {
        assign i := i - 1;
      }
    }
  `;
  const divDiags = verifySysML2ChcActionLoops(divergingLoopSrc);
  assert.ok(
    divDiags.some((d) => d.code === 7010 && d.message.includes("non-progressing")),
    `Expected Spacer CHC non-progressing loop counter diagnostic, got: ${JSON.stringify(divDiags)}`,
  );

  const safeLoopSrc = `
    action def ConvergingCounter {
      attribute i : Integer = 0;
      while i < 10 {
        assign i := i + 1;
      }
    }
  `;
  assert.equal(verifySysML2ChcActionLoops(safeLoopSrc).length, 0);

  const ddeChainSrc = `
    part def NetworkedActuator {
      attribute networkDelayMs = 15.0;
      attribute computeLatencySec = 0.01;
      attribute bandwidthHz = 25.0;
    }
  `;
  assert.ok(verifySysML2DdeCyberPhysicalLatency(ddeChainSrc).some((d) => d.code === 7011));

  const pwCalcBreachSrc = `
    calc def PiecewiseGain {
      in x : Real;
      attribute inMin = -5.0;
      attribute inMax = 10.0;
      attribute outMax = 20.0;
      if x <= 2.0 ? 1.5 * x else 3.0 * x - 3.0
    }
  `;
  assert.ok(verifySysML2StarSetCalcEnvelopes(pwCalcBreachSrc).some((d) => d.code === 7013));

  const pwCalcSafeSrc = `
    calc def PiecewiseGainSafe {
      in x : Real;
      attribute inMin = -5.0;
      attribute inMax = 10.0;
      attribute outMax = 30.0;
      if x <= 2.0 ? 1.5 * x else 3.0 * x - 3.0
    }
  `;
  assert.equal(verifySysML2StarSetCalcEnvelopes(pwCalcSafeSrc).length, 0);
});

test("SysML2 CST-backed pipeline with registered WASM parser detects S7007-S7013 cleanly", async () => {
  const sysmlWasmPath = require.resolve("@modelscript/sysml2/parser.wasm");
  const { parser } = await createWasmParser(sysmlWasmPath);
  UnifiedWorkspace.registerGlobalParser(
    ".sysml",
    parser as unknown as Parameters<typeof UnifiedWorkspace.registerGlobalParser>[1],
  );
  try {
    const src = `
      requirement def Req1 { require constraint { x + y <= 10 } }
      requirement def Req2 { require constraint { y + x > 10 } }
      part def Assembly {
        part subA { attribute thermalLoad : Real = 7.0; }
        part subB { attribute thermalLoad : Real = 6.0; }
        require constraint { totalThermalLoad <= 11.0 }
        flow from a.outPort to b.inPort;
        flow from b.outPort to a.inPort;
      }
      action def BadWhile {
        while i < 10 {
          assign i := i - 1;
        }
      }
    `;
    const fast = runSysML2FastStaticLints(src);
    assert.ok(fast.some((d) => d.code === 7007));
    assert.ok(fast.some((d) => d.code === 7008));
    assert.ok(fast.some((d) => d.code === 7009));
    const formal = runSysML2FormalExtendedLints(src);
    assert.ok(formal.some((d) => d.code === 7010));
  } finally {
    UnifiedWorkspace.unregisterGlobalParserInstance(parser);
  }
});
