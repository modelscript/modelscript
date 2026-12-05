// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, Variability, VarType } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ArenaDigitalRuntime,
  booleanToLogic,
  charToDigitalLogic,
  DIGITAL_AND_TABLE,
  DIGITAL_CLOCK_MAP,
  DIGITAL_DELAY_TABLE,
  DIGITAL_OR_TABLE,
  DIGITAL_RESOLUTION_TABLE,
  DigitalGateBlock,
  DigitalLogic,
  digitalLogicToChar,
  DigitalStrength,
  evalDigitalAnd,
  evalDigitalBuf3s,
  evalDigitalClockEdge,
  evalDigitalMux2x1,
  evalDigitalNand,
  evalDigitalNor,
  evalDigitalNot,
  evalDigitalNxfer,
  evalDigitalOr,
  evalDigitalPxfer,
  evalDigitalStrength,
  evalDigitalWiredX,
  evalDigitalXnor,
  evalDigitalXor,
  InertialDelaySensitiveState,
  InertialDelayState,
  logicToBoolean,
  logicToReal,
  logicToUX01,
  logicToX01,
  logicToX01Z,
  realToLogic,
  TransportDelayState,
} from "../src/core/arena-digital-runtime.js";

function setBoundParam(dae: DAEBuilder, name: string, val: number, type = VarType.Real): number {
  const vIdx = dae.addVariable(name, type, Variability.Parameter);
  dae.setVarExpression(vIdx, type === VarType.Integer ? dae.addIntLiteral(val) : dae.addRealLiteral(val));
  return vIdx;
}

describe("Electrical.Digital 9-valued discrete runtime", () => {
  it("matches IEEE 1164 9-valued Tables and Basic combinational gates", () => {
    assert.equal(charToDigitalLogic("U"), DigitalLogic.U);
    assert.equal(charToDigitalLogic("-"), DigitalLogic.DontCare);
    assert.equal(digitalLogicToChar(DigitalLogic.H), "H");

    // 9x9 matrix symmetry and exact IEEE 1164 identities
    assert.equal(DIGITAL_AND_TABLE[DigitalLogic.One - 1]![DigitalLogic.L - 1], DigitalLogic.Zero);
    assert.equal(DIGITAL_AND_TABLE[DigitalLogic.One - 1]![DigitalLogic.H - 1], DigitalLogic.One);
    assert.equal(DIGITAL_OR_TABLE[DigitalLogic.Zero - 1]![DigitalLogic.H - 1], DigitalLogic.One);
    assert.equal(DIGITAL_OR_TABLE[DigitalLogic.Zero - 1]![DigitalLogic.L - 1], DigitalLogic.Zero);
    assert.equal(DIGITAL_RESOLUTION_TABLE[DigitalLogic.Zero - 1]![DigitalLogic.One - 1], DigitalLogic.X);
    assert.equal(DIGITAL_RESOLUTION_TABLE[DigitalLogic.L - 1]![DigitalLogic.H - 1], DigitalLogic.W);
    assert.equal(DIGITAL_RESOLUTION_TABLE[DigitalLogic.Z - 1]![DigitalLogic.H - 1], DigitalLogic.H);

    // Multi-input gates (And, Nand, Or, Nor, Xor, Xnor, Not, WiredX)
    assert.equal(evalDigitalNot(DigitalLogic.L), DigitalLogic.One);
    assert.equal(evalDigitalNot(DigitalLogic.Z), DigitalLogic.X);
    assert.equal(evalDigitalAnd([DigitalLogic.One, DigitalLogic.H, DigitalLogic.One]), DigitalLogic.One);
    assert.equal(evalDigitalAnd([DigitalLogic.One, DigitalLogic.U, DigitalLogic.Zero]), DigitalLogic.Zero);
    assert.equal(evalDigitalNand([DigitalLogic.One, DigitalLogic.H]), DigitalLogic.Zero);
    assert.equal(evalDigitalOr([DigitalLogic.Zero, DigitalLogic.L, DigitalLogic.Z]), DigitalLogic.X);
    assert.equal(evalDigitalOr([DigitalLogic.Zero, DigitalLogic.L, DigitalLogic.H]), DigitalLogic.One);
    assert.equal(evalDigitalNor([DigitalLogic.Zero, DigitalLogic.L]), DigitalLogic.One);
    assert.equal(evalDigitalXor([DigitalLogic.One, DigitalLogic.H, DigitalLogic.Zero]), DigitalLogic.Zero);
    assert.equal(evalDigitalXnor([DigitalLogic.One, DigitalLogic.Zero]), DigitalLogic.Zero);
    assert.equal(evalDigitalXnor([DigitalLogic.One, DigitalLogic.H]), DigitalLogic.One);
    assert.equal(evalDigitalWiredX([DigitalLogic.Z, DigitalLogic.Z, DigitalLogic.L]), DigitalLogic.L);
    assert.equal(evalDigitalWiredX([DigitalLogic.Zero, DigitalLogic.H]), DigitalLogic.Zero);

    // Buf3s, MUX2x1, Xfer, Strength, ClockMap, Converters
    assert.equal(evalDigitalBuf3s(DigitalStrength.S_X01, DigitalLogic.One, DigitalLogic.One), DigitalLogic.One);
    assert.equal(evalDigitalBuf3s(DigitalStrength.S_X01, DigitalLogic.Zero, DigitalLogic.One), DigitalLogic.Z);
    assert.equal(evalDigitalBuf3s(DigitalStrength.S_WLH, DigitalLogic.Zero, DigitalLogic.One, true), DigitalLogic.H);
    assert.equal(evalDigitalMux2x1(DigitalLogic.One, DigitalLogic.Zero, DigitalLogic.One), DigitalLogic.Zero);
    assert.equal(evalDigitalMux2x1(DigitalLogic.Zero, DigitalLogic.Zero, DigitalLogic.One), DigitalLogic.One);
    assert.equal(evalDigitalNxfer(DigitalLogic.Zero, DigitalLogic.One), DigitalLogic.Z);
    assert.equal(evalDigitalNxfer(DigitalLogic.One, DigitalLogic.One, true), DigitalLogic.H);
    assert.equal(evalDigitalPxfer(DigitalLogic.Zero, DigitalLogic.One), DigitalLogic.One);
    assert.equal(evalDigitalPxfer(DigitalLogic.One, DigitalLogic.Zero, true), DigitalLogic.Z);
    assert.equal(evalDigitalStrength(DigitalLogic.One, DigitalStrength.S_WLH), DigitalLogic.H);

    // Clock edges & DelayTable
    assert.equal(DIGITAL_CLOCK_MAP[DigitalLogic.Zero - 1]![DigitalLogic.One - 1], 1);
    assert.equal(evalDigitalClockEdge(DigitalLogic.Zero, DigitalLogic.H), 1);
    assert.equal(evalDigitalClockEdge(DigitalLogic.X, DigitalLogic.One), 2);
    assert.equal(evalDigitalClockEdge(DigitalLogic.One, DigitalLogic.Zero), 0);
    assert.equal(DIGITAL_DELAY_TABLE[DigitalLogic.Zero - 1]![DigitalLogic.One - 1], 1); // LH
    assert.equal(DIGITAL_DELAY_TABLE[DigitalLogic.One - 1]![DigitalLogic.Zero - 1], -1); // HL
    assert.equal(DIGITAL_DELAY_TABLE[DigitalLogic.Zero - 1]![DigitalLogic.L - 1], 0); // no delay

    assert.equal(logicToX01(DigitalLogic.L), DigitalLogic.Zero);
    assert.equal(logicToX01Z(DigitalLogic.Z), DigitalLogic.Z);
    assert.equal(logicToUX01(DigitalLogic.U), DigitalLogic.U);
    assert.equal(booleanToLogic(true), DigitalLogic.One);
    assert.equal(logicToBoolean(DigitalLogic.H), true);
    assert.equal(logicToBoolean(DigitalLogic.H, true), false);
    assert.equal(realToLogic(3.3), DigitalLogic.One);
    assert.equal(realToLogic(0.2), DigitalLogic.Zero);
    assert.equal(realToLogic(1.5), DigitalLogic.X);
    assert.equal(logicToReal(DigitalLogic.L), 0.0);
    assert.equal(logicToReal(DigitalLogic.H), 5.0);
  });

  it("preserves short pulses in TransportDelay and rejects glitches in InertialDelay & InertialDelaySensitive", () => {
    // 1. TransportDelay preserves pulses shorter than delayTime (delayTime = 1.0, pulse = 0.2s)
    const td = new TransportDelayState(1.0, DigitalLogic.U);
    assert.equal(td.initialize(0.0, DigitalLogic.Zero), DigitalLogic.U);
    assert.equal(td.nextEventTime, 1.0);
    assert.equal(td.step(0.5, DigitalLogic.One), DigitalLogic.U);
    assert.equal(td.step(0.7, DigitalLogic.Zero), DigitalLogic.U);
    assert.equal(td.step(1.0, DigitalLogic.Zero), DigitalLogic.Zero);
    assert.equal(td.nextEventTime, 1.5);
    assert.equal(td.step(1.5, DigitalLogic.Zero), DigitalLogic.One);
    assert.equal(td.nextEventTime, 1.7);
    assert.equal(td.step(1.7, DigitalLogic.Zero), DigitalLogic.Zero);
    assert.equal(td.nextEventTime, Infinity);

    // 2. InertialDelay rejects short pulses (< delayTime)
    const id = new InertialDelayState(0.5, DigitalLogic.Zero);
    assert.equal(id.initialize(0.0, DigitalLogic.Zero), DigitalLogic.Zero);
    assert.equal(id.step(0.1, DigitalLogic.One), DigitalLogic.Zero);
    assert.equal(id.tNext, 0.6);
    // Input returns to '0' at t=0.4 (< 0.6) -> schedules '0' at 0.9, glitch NEVER reaches output!
    assert.equal(id.step(0.4, DigitalLogic.Zero), DigitalLogic.Zero);
    assert.equal(id.step(0.6, DigitalLogic.Zero), DigitalLogic.Zero);
    assert.equal(id.step(0.9, DigitalLogic.Zero), DigitalLogic.Zero);
    // Sustained pulse >= 0.5s switches cleanly at t=1.0 + 0.5 = 1.5
    assert.equal(id.step(1.0, DigitalLogic.One), DigitalLogic.Zero);
    assert.equal(id.step(1.49, DigitalLogic.One), DigitalLogic.Zero);
    assert.equal(id.step(1.5, DigitalLogic.One), DigitalLogic.One);

    // 3. InertialDelaySensitive asymmetric tLH != tHL & snapshot restore
    const gate = new DigitalGateBlock("NandGate", 0.3, 0.1, DigitalLogic.One);
    assert.equal(gate.initialize(0.0, [DigitalLogic.Zero, DigitalLogic.Zero]), DigitalLogic.One);
    // Inputs become (1, 1) -> combinational NAND becomes '0', HL transition uses tHL = 0.1
    assert.equal(gate.step(1.0, [DigitalLogic.One, DigitalLogic.One]), DigitalLogic.One);
    assert.equal(gate.delay.tNext, 1.1);
    const snap = gate.delay.saveSnapshot();
    assert.equal(gate.step(1.1, [DigitalLogic.One, DigitalLogic.One]), DigitalLogic.Zero);
    // Inputs go (1, 0) -> NAND becomes '1', LH transition uses tLH = 0.3
    assert.equal(gate.step(2.0, [DigitalLogic.One, DigitalLogic.Zero]), DigitalLogic.Zero);
    assert.ok(Math.abs(gate.delay.tNext - 2.3) < 1e-12);
    assert.equal(gate.step(2.2, [DigitalLogic.One, DigitalLogic.Zero]), DigitalLogic.Zero);
    assert.equal(gate.step(2.3, [DigitalLogic.One, DigitalLogic.Zero]), DigitalLogic.One);

    // Restore back to pending HL transition snapshot
    gate.delay.restoreSnapshot(snap);
    assert.equal(gate.delay.yAuxiliary, DigitalLogic.One);
    assert.equal(gate.delay.tNext, 1.1);

    // Zero-delay transition ('0' -> 'L' gives DelayTable = 0 -> immediate)
    const ids = new InertialDelaySensitiveState(0.5, 0.5, DigitalLogic.Zero);
    assert.equal(ids.initialize(0.0, DigitalLogic.Zero), DigitalLogic.Zero);
    assert.equal(ids.step(0.2, DigitalLogic.L), DigitalLogic.L);
    assert.equal(ids.hasScheduled, false);
  });

  it("orchestrates ArenaDigitalRuntime delay scheduling, stepping, and snapshots over DAEBuilder", () => {
    const arena = new DAEBuilder();

    // Node 1: gate.G2 (InertialDelaySensitive, tLH=0.4, tHL=0.2, y0='0')
    arena.addVariable("gate.G2.x", VarType.Enumeration, Variability.Discrete);
    arena.addVariable("gate.G2.y", VarType.Enumeration, Variability.Discrete);
    arena.addVariable("gate.G2.y_auxiliary", VarType.Enumeration, Variability.Discrete);
    arena.addVariable("gate.G2.t_next", VarType.Real, Variability.Discrete);
    setBoundParam(arena, "gate.G2.tLH", 0.4);
    setBoundParam(arena, "gate.G2.tHL", 0.2);
    setBoundParam(arena, "gate.G2.y0", DigitalLogic.Zero, VarType.Enumeration);

    // Node 2: td1 (TransportDelay, delayTime=0.7, y0='U')
    arena.addVariable("td1.x", VarType.Enumeration, Variability.Discrete);
    arena.addVariable("td1.y", VarType.Enumeration, Variability.Discrete);
    arena.addVariable("td1.x_delayed", VarType.Enumeration, Variability.Discrete);
    setBoundParam(arena, "td1.delayTime", 0.7);
    setBoundParam(arena, "td1.y0", DigitalLogic.U, VarType.Enumeration);

    const rt = ArenaDigitalRuntime.analyze(arena, new Map());
    assert.ok(rt !== null);
    assert.equal(rt.hasDigitalEvents, true);
    assert.equal(rt.nodeCount, 2);

    const size = Math.max(256, arena.interner.size + 16);
    const values = new Float64Array(size);
    const preValues = new Float64Array(size);
    const gxId = arena.interner.intern("gate.G2.x");
    const gyId = arena.interner.intern("gate.G2.y");
    const txId = arena.interner.intern("td1.x");
    const tyId = arena.interner.intern("td1.y");

    values[gxId] = DigitalLogic.One;
    values[txId] = DigitalLogic.Zero;
    rt.initialize(0.0, values, preValues);

    assert.equal(values[gyId], DigitalLogic.Zero);
    assert.equal(values[tyId], DigitalLogic.U);
    assert.ok(Math.abs(rt.getNextEventTime() - 0.4) < 1e-12);
    assert.deepEqual(
      rt.getEventsInInterval(0.0, 1.0).map((t) => Number(t.toFixed(6))),
      [0.4, 0.7],
    );
    assert.ok(rt.evalScheduledIndicator(0.3) < 0);
    assert.ok(rt.evalScheduledIndicator(0.4) > 0);

    const snap = rt.saveSnapshot();
    const changedAt04 = rt.stepAtEventTime(0.4, values, preValues);
    assert.equal(changedAt04, true);
    assert.equal(values[gyId], DigitalLogic.One);
    assert.ok(Math.abs(rt.getNextEventTime() - 0.7) < 1e-12);

    const changedAt07 = rt.stepAtEventTime(0.7, values, preValues);
    assert.equal(changedAt07, true);
    assert.equal(values[tyId], DigitalLogic.Zero);
    assert.equal(rt.getNextEventTime(), Infinity);

    // Verify snapshot rewind
    rt.restoreSnapshot(snap);
    assert.ok(Math.abs(rt.getNextEventTime() - 0.4) < 1e-12);
  });
});
