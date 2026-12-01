// SPDX-License-Identifier: AGPL-3.0-or-later

import { Causality, type DAEBuilder, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sdlToDae } from "../src/index.js";

function assertSquareDae(builder: DAEBuilder, expectedEqCount?: number): void {
  const vars = builder.variables();
  const unknowns = vars.filter(
    (v) =>
      (v.variability === Variability.Continuous || v.variability === Variability.Discrete) &&
      v.causality !== Causality.Input,
  ).length;
  assert.ok(unknowns > 0, `Expected > 0 unknowns, got ${unknowns}`);
  assert.strictEqual(
    builder.eqCount,
    unknowns,
    `Expected square DAE (unknowns=${unknowns} === eqCount=${builder.eqCount})`,
  );
  if (expectedEqCount !== undefined) {
    assert.strictEqual(builder.eqCount, expectedEqCount);
  }
}

describe("SDL-88 Direct DAEBuilder Arena Lowering", () => {
  it("lowers EFSM states, DCL variables, channels, and TIMER countdown ODEs into DAEBuilder", () => {
    const src = `
      SYSTEM WatchdogSys;
        SIGNAL Kick, Alarm;
        CHANNEL C_WD
          FROM WdBlock TO ENV WITH Alarm;
        ENDCHANNEL C_WD;
        BLOCK WdBlock;
          PROCESS Watchdog;
            DCL misses Integer := 0;
            DCL armed Boolean := TRUE;
            TIMER T_wd;
            START;
              SET(NOW + 2.0, T_wd);
              NEXTSTATE Monitoring;
            STATE Monitoring;
              INPUT Kick;
                RESET(T_wd);
                SET(NOW + 2.0, T_wd);
                NEXTSTATE Monitoring;
              INPUT T_wd;
                TASK misses := misses + 1;
                OUTPUT Alarm TO ENV;
                NEXTSTATE Fault;
            ENDSTATE Monitoring;
            STATE Fault;
              INPUT Kick;
                SET(NOW + 2.0, T_wd);
                NEXTSTATE Monitoring;
            ENDSTATE Fault;
          ENDPROCESS Watchdog;
        ENDBLOCK WdBlock;
      ENDSYSTEM WatchdogSys;
    `;

    const { builder, lowering } = sdlToDae(src);
    assert.strictEqual(lowering.stateVarIndices.length, 1);
    assert.strictEqual(lowering.timerVarIndices.length, 1);
    assert.ok(lowering.equationCount >= 6, `Expected >= 6 equations, got ${lowering.equationCount}`);

    // Verify linear-memory DAE variables exist
    assert.notStrictEqual(builder.lookupVariable("WdBlock_Watchdog_state"), -1);
    assert.notStrictEqual(builder.lookupVariable("WdBlock_Watchdog_misses"), -1);
    assert.notStrictEqual(builder.lookupVariable("WdBlock_Watchdog_armed"), -1);
    assert.notStrictEqual(builder.lookupVariable("WdBlock_Watchdog_T_wd_rem"), -1);
    assert.notStrictEqual(builder.lookupVariable("WdBlock_Watchdog_T_wd_active"), -1);
    assert.notStrictEqual(builder.lookupVariable("ch_C_WD_delay"), -1);

    const enc = lowering.stateEncoding.get("WdBlock_Watchdog");
    assert.ok(enc);
    assert.strictEqual(enc.get("MONITORING"), 1);
    assert.strictEqual(enc.get("FAULT"), 2);

    assert.strictEqual(builder.eqCount, lowering.equationCount);
    assertSquareDae(builder, 7);
  });

  it("maintains square DAE balance (unknowns === eqCount) across multi-process ABP and multi-channel systems", () => {
    const abpSrc = `
      SYSTEM AlternatingBitProtocol;
        SIGNAL DataReq(Integer), Frame(Integer, Integer), Ack(Integer), DataInd(Integer);
        CHANNEL C_Link
          FROM SenderBlock TO ReceiverBlock WITH Frame;
          FROM ReceiverBlock TO SenderBlock WITH Ack;
        ENDCHANNEL C_Link;
        CHANNEL C_Aux NODELAY
          FROM SenderBlock TO ENV WITH DataInd;
        ENDCHANNEL C_Aux;
        BLOCK SenderBlock;
          PROCESS Sender(1, 1);
            DCL seq Integer := 0;
            DCL curPayload Integer := 0;
            DCL rxAck Integer := 0;
            DCL retxCount Integer := 0;
            DCL tag Charstring;
            DCL rate Real := 1.5;
            TIMER T_retx;
            START;
              NEXTSTATE Idle;
            STATE Idle;
              INPUT DataReq(curPayload);
                NEXTSTATE WaitAck;
            ENDSTATE Idle;
            STATE WaitAck;
              INPUT Ack(rxAck);
                NEXTSTATE Idle;
            ENDSTATE WaitAck;
          ENDPROCESS Sender;
        ENDBLOCK SenderBlock;
        BLOCK ReceiverBlock;
          PROCESS Receiver(1, 1);
            DCL expected Integer := 0;
            DCL rxPayload Integer := 0;
            DCL rxSeq Integer := 0;
            START;
              NEXTSTATE Ready;
            STATE Ready;
              INPUT Frame(rxPayload, rxSeq);
                NEXTSTATE Ready;
            ENDSTATE Ready;
          ENDPROCESS Receiver;
        ENDBLOCK ReceiverBlock;
      ENDSYSTEM AlternatingBitProtocol;
    `;

    const { builder, lowering } = sdlToDae(abpSrc);
    assert.strictEqual(lowering.stateVarIndices.length, 2);
    assert.strictEqual(lowering.timerVarIndices.length, 1);
    assert.strictEqual(builder.eqCount, lowering.equationCount);
    // Sender: state, active, queue_len, 6 DCL, T_retx_active, T_retx_rem = 11
    // Receiver: state, active, queue_len, 3 DCL = 6 -> total 17 unknowns & 17 equations
    assertSquareDae(builder, 17);
  });
});
