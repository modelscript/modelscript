// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { BinOp, Causality, DAEBuilder, Variability, VarType } from "../src/dae/wasm_dae.js";
import { getDefaultWasmExports } from "../src/dae/wasm_loader.js";
import {
  isWasmProceduralVmAvailable,
  ProceduralBytecodeBuilder,
  PvmMath1,
  PvmMath2,
  PvmOp,
  PvmTrackedKind,
  WasmProceduralVmInstance,
} from "../src/simulation/wasm_procedural_vm.js";

describe("@modelscript/runtime Shared Procedural Bytecode VM", () => {
  test("WASM procedural VM is compiled and available", () => {
    assert.equal(isWasmProceduralVmAvailable(), true, "Expected pvm_step & pvm_simulate in release.wasm");
  });

  test("executes low-pass filter with math, casts, bitwise, arrays, calls, and EMT intrinsics identically in WASM and TS", () => {
    const b = new ProceduralBytecodeBuilder();
    const inPort = b.allocInputPort("u");
    const outPort = b.allocOutputPort("y");
    const ySlot = b.allocSlot("y");
    const callResSlot = b.allocSlot("callRes");
    const poleSlot = b.allocSlot("pole");
    const limSlot = b.allocSlot("lim");
    const arr = b.allocArray("buf", 4);
    b.numStatesReal = 8;
    b.numStatesInt = 4;

    // if (FIRST_STEP) statesReal[0] = 0.0;
    b.emit(PvmOp.LOAD_FIRST_STEP);
    const skipInit = b.emitJump(PvmOp.JMP_IF_FALSE);
    b.emitConst(0);
    b.emitConst(0);
    b.emit(PvmOp.STORE_STATE_REAL);
    b.patchJump(skipInit);

    // y = statesReal[0] + dt * (u - statesReal[0]) / 0.05
    b.emitConst(0);
    b.emit(PvmOp.LOAD_STATE_REAL);
    b.emit(PvmOp.LOAD_DT);
    b.emit1(PvmOp.LOAD_INPUT, inPort);
    b.emitConst(0);
    b.emit(PvmOp.LOAD_STATE_REAL);
    b.emit(PvmOp.SUB);
    b.emit(PvmOp.MUL);
    b.emitConst(0.05);
    b.emit(PvmOp.DIV);
    b.emit(PvmOp.ADD);
    b.emit1(PvmOp.STORE_SLOT, ySlot);

    // statesReal[0] = y;
    b.emitConst(0);
    b.emit1(PvmOp.LOAD_SLOT, ySlot);
    b.emit(PvmOp.STORE_STATE_REAL);

    // buf[1] = atan2(sin(y), cos(y)) + (double)((int)3.7 & 1)
    b.emitConst(1);
    b.emit1(PvmOp.LOAD_SLOT, ySlot);
    b.emit1(PvmOp.MATH_1, PvmMath1.SIN);
    b.emit1(PvmOp.LOAD_SLOT, ySlot);
    b.emit1(PvmOp.MATH_1, PvmMath1.COS);
    b.emit1(PvmOp.MATH_2, PvmMath2.ATAN2);
    b.emitConst(3.7);
    b.emit(PvmOp.CAST_I32);
    b.emitConst(1);
    b.emit(PvmOp.BIT_AND);
    b.emit(PvmOp.ADD);
    b.emit2(PvmOp.STORE_ARR, arr.baseOffset, arr.len);

    // callRes = helper(y, buf[1])
    b.emit1(PvmOp.LOAD_SLOT, ySlot);
    b.emitConst(1);
    b.emit2(PvmOp.LOAD_ARR, arr.baseOffset, arr.len);
    const callPatch = b.pc;
    b.emit3(PvmOp.CALL, 0, 2, 3);
    b.emit1(PvmOp.STORE_SLOT, callResSlot);

    // pole = REALPOLE(K=1.0, T=0.05, u=u, sIdx=2)
    b.emitConst(1.0);
    b.emitConst(0.05);
    b.emit1(PvmOp.LOAD_INPUT, inPort);
    b.emitConst(2);
    b.emit(PvmOp.EMT_REALPOLE);
    b.emit1(PvmOp.STORE_SLOT, poleSlot);

    // lim = LIMITER(pole, 0.0, 5.0)
    b.emit1(PvmOp.LOAD_SLOT, poleSlot);
    b.emitConst(0.0);
    b.emitConst(5.0);
    b.emit(PvmOp.EMT_LIMITER);
    b.emit1(PvmOp.STORE_SLOT, limSlot);

    b.emit1(PvmOp.LOAD_SLOT, ySlot);
    b.emit1(PvmOp.STORE_OUTPUT, outPort);
    b.emit(PvmOp.HALT);

    // helper(a, b): local0=a, local1=b, local2=a*2 + b; return local2
    const helperPc = b.pc;
    b.emit1(PvmOp.LOAD_LOCAL, 0);
    b.emitConst(2.0);
    b.emit(PvmOp.MUL);
    b.emit1(PvmOp.LOAD_LOCAL, 1);
    b.emit(PvmOp.ADD);
    b.emit1(PvmOp.STORE_LOCAL, 2);
    b.emit1(PvmOp.LOAD_LOCAL, 2);
    b.emit(PvmOp.RET);

    const compiled = b.build();
    compiled.code[callPatch + 1] = helperPc;

    const numSteps = 50;
    const inputTable = new Float64Array(numSteps + 1);
    for (let i = 0; i <= numSteps; i++) {
      inputTable[i] = 10.0;
    }

    const tracked = [
      { kind: PvmTrackedKind.OUTPUT_PORT, index: outPort, name: "y" },
      { kind: PvmTrackedKind.SLOT, index: callResSlot, name: "callRes" },
      { kind: PvmTrackedKind.SLOT, index: poleSlot, name: "pole" },
      { kind: PvmTrackedKind.SLOT, index: limSlot, name: "lim" },
    ];

    const wasmVm = new WasmProceduralVmInstance(compiled);
    const tsVm = new WasmProceduralVmInstance(compiled);

    const wasmRes = wasmVm.simulate({
      startTime: 0,
      stopTime: 0.05,
      dt: 0.001,
      inputTable,
      tracked,
      backend: "wasm",
    });
    const tsRes = tsVm.simulate({
      startTime: 0,
      stopTime: 0.05,
      dt: 0.001,
      inputTable,
      tracked,
      backend: "ts",
    });

    assert.equal(wasmRes.backendUsed, "wasm");
    assert.equal(tsRes.backendUsed, "ts");
    assert.equal(wasmRes.t.length, numSteps + 1);
    assert.equal(tsRes.t.length, numSteps + 1);

    for (let i = 0; i <= numSteps; i++) {
      assert.ok(Math.abs(wasmRes.t[i]! - tsRes.t[i]!) < 1e-12);
      for (let k = 0; k < tracked.length; k++) {
        assert.ok(
          Math.abs(wasmRes.y[i]![k]! - tsRes.y[i]![k]!) < 1e-12,
          `Mismatch at step ${i}, col ${k}: wasm=${wasmRes.y[i]![k]} vs ts=${tsRes.y[i]![k]}`,
        );
      }
    }

    assert.ok(Math.abs(wasmRes.finalArrays["buf"]![1]! - tsRes.finalArrays["buf"]![1]!) < 1e-12);
  });

  test("executes EMT_DELAY1, EMT_LEADLAG, and EMT_DIFF identically in WASM and TS", () => {
    const b = new ProceduralBytecodeBuilder();
    const inPort = b.allocInputPort("u");
    const delayOut = b.allocOutputPort("y_delay");
    const leadLagOut = b.allocOutputPort("y_leadlag");
    const diffOut = b.allocOutputPort("y_diff");
    b.numStatesReal = 8;

    // DELAY1(u, sIdx=0)
    b.emit1(PvmOp.LOAD_INPUT, inPort);
    b.emitConst(0);
    b.emit(PvmOp.EMT_DELAY1);
    b.emit1(PvmOp.STORE_OUTPUT, delayOut);

    // LEADLAG(K=2.0, T1=0.05, T2=0.01, u, sIdx=1)
    b.emitConst(2.0);
    b.emitConst(0.05);
    b.emitConst(0.01);
    b.emit1(PvmOp.LOAD_INPUT, inPort);
    b.emitConst(1);
    b.emit(PvmOp.EMT_LEADLAG);
    b.emit1(PvmOp.STORE_OUTPUT, leadLagOut);

    // DIFF(K=1.5, T=0.02, u, sIdx=3)
    b.emitConst(1.5);
    b.emitConst(0.02);
    b.emit1(PvmOp.LOAD_INPUT, inPort);
    b.emitConst(3);
    b.emit(PvmOp.EMT_DIFF);
    b.emit1(PvmOp.STORE_OUTPUT, diffOut);

    b.emit(PvmOp.HALT);
    const compiled = b.build();

    const numSteps = 30;
    const inputTable = new Float64Array(numSteps + 1);
    for (let i = 0; i <= numSteps; i++) {
      inputTable[i] = 1.0 + Math.sin(i * 0.25);
    }
    const tracked = [
      { kind: PvmTrackedKind.OUTPUT_PORT, index: delayOut, name: "y_delay" },
      { kind: PvmTrackedKind.OUTPUT_PORT, index: leadLagOut, name: "y_leadlag" },
      { kind: PvmTrackedKind.OUTPUT_PORT, index: diffOut, name: "y_diff" },
    ];

    const wasmRes = new WasmProceduralVmInstance(compiled).simulate({
      startTime: 0,
      stopTime: 0.03,
      dt: 0.001,
      inputTable,
      tracked,
      backend: "wasm",
    });
    const tsRes = new WasmProceduralVmInstance(compiled).simulate({
      startTime: 0,
      stopTime: 0.03,
      dt: 0.001,
      inputTable,
      tracked,
      backend: "ts",
    });

    for (let i = 0; i <= numSteps; i++) {
      for (let k = 0; k < tracked.length; k++) {
        assert.ok(Math.abs(wasmRes.y[i]![k]! - tsRes.y[i]![k]!) < 1e-12);
      }
    }
    // Check step 1 delay matches step 0 input
    assert.ok(Math.abs(wasmRes.y[1]![0]! - inputTable[0]!) < 1e-12);
  });

  test("supports persistent linear-memory mount() across repeated step() calls", () => {
    const b = new ProceduralBytecodeBuilder();
    const inPort = b.allocInputPort("u");
    const outPort = b.allocOutputPort("y");
    const accSlot = b.allocSlot("acc", 0);

    b.emit1(PvmOp.LOAD_SLOT, accSlot);
    b.emit1(PvmOp.LOAD_INPUT, inPort);
    b.emit(PvmOp.ADD);
    b.emit(PvmOp.DUP);
    b.emit1(PvmOp.STORE_SLOT, accSlot);
    b.emit1(PvmOp.STORE_OUTPUT, outPort);
    b.emit(PvmOp.HALT);

    const vm = new WasmProceduralVmInstance(b.build());
    assert.equal(vm.mount(), true);
    try {
      for (let i = 1; i <= 5; i++) {
        vm.inputs[inPort] = 2.0;
        const stepRes = vm.step({ time: i * 0.01, dt: 0.01, firstStep: i === 1, persistent: true });
        assert.equal(stepRes.backendUsed, "wasm");
        assert.equal(vm.outputs[outPort], i * 2.0);
      }
    } finally {
      vm.dispose();
    }
  });

  test("couples directly with WasmEmtSolver inside shared linear memory via pvm_simulate_coupled_emt", () => {
    const wasm = getDefaultWasmExports() as unknown as {
      emt_create?: (nNodes: number, maxBranches: number, maxSources: number, dt: number) => number;
      emt_add_branch?: (s: number, from: number, to: number, r: number, l: number, c: number) => number;
      emt_add_source?: (
        s: number,
        node: number,
        vPeakKv: number,
        freqHz: number,
        phaseRad: number,
        gSource: number,
        type: number,
      ) => number;
      emt_add_external_norton_port?: (s: number, node: number, gEq: number) => number;
      emt_build_and_factorize?: (s: number) => boolean;
      atomicChunkFree?: (ptr: number) => void;
    } | null;

    assert.ok(wasm && typeof wasm.emt_create === "function", "Expected WasmEmtSolver exports");
    const solverPtr = wasm.emt_create!(2, 8, 4, 0.0001);
    assert.ok(solverPtr > 0);

    try {
      // Node 0: 1.0 kV DC source (g=1.0), Branch Node 0 -> Node 1 (R=2.0 ohm, L=1mH, C=0), Node 1 -> Ground (R=10.0 ohm)
      wasm.emt_add_source!(solverPtr, 0, 1.0, 0, 0, 1.0, 2);
      wasm.emt_add_branch!(solverPtr, 0, 1, 2.0, 0.001, 0);
      wasm.emt_add_branch!(solverPtr, 1, -1, 10.0, 0, 0);
      const nortonPort = wasm.emt_add_external_norton_port!(solverPtr, 1, 0.01);
      assert.ok(nortonPort >= 0);
      assert.ok(wasm.emt_build_and_factorize!(solverPtr));

      // Procedural controller: reads V(node 1), injects damping current I_inj = -0.05 * V(node 1)
      const b = new ProceduralBytecodeBuilder();
      const vSens = b.allocInputPort("v_node1");
      const iAct = b.allocOutputPort("i_inj");
      b.emit1(PvmOp.LOAD_INPUT, vSens);
      b.emitConst(-0.05);
      b.emit(PvmOp.MUL);
      b.emit1(PvmOp.STORE_OUTPUT, iAct);
      b.emit(PvmOp.HALT);

      const vm = new WasmProceduralVmInstance(b.build());
      const res = vm.simulateCoupledEmt({
        solverPtr,
        numSteps: 20,
        sensorNodes: [1],
        actuatorPorts: [nortonPort],
        tracked: [
          { kind: PvmTrackedKind.EMT_NODE, index: 1, name: "v_node1" },
          { kind: PvmTrackedKind.OUTPUT_PORT, index: iAct, name: "i_inj" },
        ],
      });

      assert.equal(res.t.length, 21);
      const vFinal = res.y[20]![0]!;
      const iFinal = res.y[20]![1]!;
      assert.ok(Number.isFinite(vFinal) && vFinal > 0, `Expected positive finite node 1 voltage, got ${vFinal}`);
      assert.ok(
        Math.abs(iFinal - -0.05 * res.y[19]![0]!) < 1.0 && iFinal < 0,
        `Expected negative damping current, got ${iFinal}`,
      );
    } finally {
      wasm.atomicChunkFree?.(solverPtr);
    }
  });

  test("couples continuous DAE ODE with discrete PVM feedback controller via pvm_simulate_coupled_dae", () => {
    const dae = new DAEBuilder();
    assert.ok(dae.ptr > 0, "Expected allocated WASM DaeBuilder pointer");

    dae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    dae.addVariable("der(x)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    dae.addVariable("u_ctrl", VarType.Real, Variability.Continuous, Causality.Input, 0.0);
    dae.addVariable("time", VarType.Real, Variability.Continuous, Causality.Local, 0.0);

    const xId = dae.interner.intern("x");
    const derXId = dae.interner.intern("der(x)");
    const uCtrlId = dae.interner.intern("u_ctrl");
    const timeId = dae.interner.intern("time");

    // ODE: der(x) = -x + u_ctrl compiled via DAEBuilder + BC_OP_EXPR (8)
    const xExpr = dae.addNameExpr("x");
    const uExpr = dae.addNameExpr("u_ctrl");
    const rhsExpr = dae.addBinaryExpr(BinOp.Add, dae.addNegateExpr(xExpr), uExpr);
    const daeBytecode = new Int32Array([8, derXId, rhsExpr]);

    const maxId = Math.max(xId, derXId, uCtrlId, timeId);
    const env = new Float64Array(maxId + 1);
    env[xId] = 0.0;

    // Discrete PVM proportional feedback controller: u_ctrl = 3.0 * (1.0 - x)
    const b = new ProceduralBytecodeBuilder();
    const xIn = b.allocInputPort("x");
    const xSlot = b.allocSlot("x_sampled");
    const uOut = b.allocOutputPort("u_ctrl");

    b.emitConst(1.0);
    b.emit1(PvmOp.LOAD_INPUT, xIn);
    b.emit(PvmOp.SUB);
    b.emitConst(3.0);
    b.emit(PvmOp.MUL);
    b.emit1(PvmOp.STORE_OUTPUT, uOut);
    b.emit(PvmOp.HALT);

    const vm = new WasmProceduralVmInstance(b.build());
    const dt = 0.001;
    const numSteps = 2000;
    const sampleRatio = 5;

    const res = vm.simulateCoupledDae({
      daePtr: dae.ptr,
      daeBytecode,
      env,
      stateIds: [xId],
      derivIds: [derXId],
      timeId,
      startTime: 0.0,
      dt,
      numSteps,
      sampleRatio,
      daeReadIds: [xId],
      inputSlotMap: [xSlot],
      daeWriteIds: [uCtrlId],
      tracked: [
        { kind: PvmTrackedKind.DAE_VAR, index: xId, name: "x" },
        { kind: PvmTrackedKind.OUTPUT_PORT, index: uOut, name: "u_ctrl" },
        { kind: PvmTrackedKind.DAE_VAR, index: derXId, name: "der(x)" },
        { kind: PvmTrackedKind.SLOT, index: xSlot, name: "x_sampled" },
      ],
    });

    assert.equal(res.t.length, numSteps + 1);

    // Reference discrete-continuous Euler loop for exact verification
    let xRef = 0.0;
    let uRef = 0.0;
    let xSampledRef = 0.0;
    for (let s = 0; s <= numSteps; s++) {
      if (s % sampleRatio === 0) {
        xSampledRef = xRef;
        uRef = 3.0 * (1.0 - xRef);
      }
      const derRef = -xRef + uRef;
      assert.ok(Math.abs(res.t[s]! - s * dt) < 1e-12);
      assert.ok(Math.abs(res.y[s]![0]! - xRef) < 1e-12, `x mismatch at step ${s}: ${res.y[s]![0]} vs ${xRef}`);
      assert.ok(Math.abs(res.y[s]![1]! - uRef) < 1e-12, `u_ctrl mismatch at step ${s}`);
      assert.ok(Math.abs(res.y[s]![2]! - derRef) < 1e-12, `der(x) mismatch at step ${s}`);
      assert.ok(Math.abs(res.y[s]![3]! - xSampledRef) < 1e-12, `x_sampled mismatch at step ${s}`);
      if (s < numSteps) {
        xRef += dt * derRef;
      }
    }

    // dx/dt = -x + 3*(1 - x) = 3 - 4x => steady state x_ss = 0.75 at t = 2.0
    assert.ok(Math.abs(res.finalEnv[xId]! - 0.75) < 1e-3, `Expected x(2.0) near 0.75, got ${res.finalEnv[xId]}`);
    assert.ok(Math.abs(res.finalEnv[timeId]! - 2.0) < 1e-12);
  });

  test("executes 100,000 steps in WASM via pvm_simulate batches in under 500 ms with accurate output", () => {
    const b = new ProceduralBytecodeBuilder();
    const accSlot = b.allocSlot("acc", 0.0);
    const outPort = b.allocOutputPort("y");

    // acc = acc + dt * (1.0 - acc)
    b.emit1(PvmOp.LOAD_SLOT, accSlot);
    b.emit(PvmOp.LOAD_DT);
    b.emitConst(1.0);
    b.emit1(PvmOp.LOAD_SLOT, accSlot);
    b.emit(PvmOp.SUB);
    b.emit(PvmOp.MUL);
    b.emit(PvmOp.ADD);
    b.emit(PvmOp.DUP);
    b.emit1(PvmOp.STORE_SLOT, accSlot);
    b.emit1(PvmOp.STORE_OUTPUT, outPort);
    b.emit(PvmOp.HALT);

    const vm = new WasmProceduralVmInstance(b.build());
    const tracked = [{ kind: PvmTrackedKind.OUTPUT_PORT, index: outPort, name: "y" }];
    const dt = 1e-4;
    const stepsPerBatch = 2000;
    const numBatches = 50; // 50 * 2000 = 100,000 steps total

    let totalStepsExecuted = 0;
    let lastValue = 0;
    const t0 = performance.now();
    for (let batch = 0; batch < numBatches; batch++) {
      const startTime = totalStepsExecuted * dt;
      // pvm_simulate executes (numSteps + 1) steps for stepIdx = 0..numSteps inclusive
      const stopTime = startTime + (stepsPerBatch - 1) * dt;
      const res = vm.simulate({
        startTime,
        stopTime,
        dt,
        tracked,
        backend: "wasm",
      });
      assert.equal(res.backendUsed, "wasm");
      assert.equal(res.t.length, stepsPerBatch);
      totalStepsExecuted += res.t.length;
      lastValue = res.y[res.y.length - 1]![0]!;
    }
    const elapsedMs = performance.now() - t0;

    assert.equal(totalStepsExecuted, 100_000);
    assert.ok(Number.isFinite(lastValue), `Expected finite output, got ${lastValue}`);
    const expected = 1.0 - Math.pow(1.0 - dt, totalStepsExecuted);
    assert.ok(Math.abs(lastValue - expected) < 1e-12, `Expected analytical accumulator ${expected}, got ${lastValue}`);
    assert.ok(elapsedMs < 500, `Expected 100k WASM steps in < 500 ms, took ${elapsedMs.toFixed(2)} ms`);
  });
});
