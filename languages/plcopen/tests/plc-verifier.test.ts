// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyPlcStructuredText } from "../src/index.js";

describe("PLCopen Structured Text Formal Abstract Verifier (verifyPlcStructuredText)", () => {
  it("verifies a clean PLC program with clamped accumulator, converging loop, and guarded division", () => {
    const res = verifyPlcStructuredText(`
      PROGRAM SafeController
        VAR_INPUT
          Denom : INT;
        END_VAR
        VAR
          Acc : INT := 0;
          Idx : INT := 0;
          Ratio : INT := 0;
        END_VAR

        IF Acc < 1000 THEN
          Acc := Acc + 1;
        END_IF;

        Idx := 0;
        WHILE Idx < 10 DO
          Idx := Idx + 1;
        END_WHILE;

        IF Denom <> 0 THEN
          Ratio := 100 / Denom;
        END_IF;
      END_PROGRAM
    `);

    assert.strictEqual(res.verified, true, `Expected clean verification, got: ${JSON.stringify(res.diagnostics)}`);
    assert.strictEqual(res.diagnostics.length, 0);
    assert.deepStrictEqual(res.pouNames, ["SafeController"]);
    assert.ok(res.cfgSummary.blockCount > 0);
  });

  describe("Unbounded Loop Watchdog Hazard (PLC_UNBOUNDED_LOOP)", () => {
    it("flags WHILE loop whose condition variable is never modified", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM WatchdogHazard1
          VAR
            i : INT := 0;
            x : INT := 0;
          END_VAR
          WHILE i < 10 DO
            x := 1;
          END_WHILE;
        END_PROGRAM
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "PLC_UNBOUNDED_LOOP" && d.variableName === "i"),
        `Expected PLC_UNBOUNDED_LOOP for 'i', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("flags WHILE loop whose condition variable diverges away from bound", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM WatchdogDiverge
          VAR
            i : INT := 0;
          END_VAR
          WHILE i < 10 DO
            i := i - 1;
          END_WHILE;
        END_PROGRAM
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "PLC_UNBOUNDED_LOOP" && d.variableName === "i"),
        `Expected PLC_UNBOUNDED_LOOP for diverging 'i', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("flags REPEAT..UNTIL loop whose condition variable is not converging", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM RepeatHazard
          VAR
            cnt : INT := 5;
            y : INT := 0;
          END_VAR
          REPEAT
            y := 1;
          UNTIL cnt <= 0
          END_REPEAT;
        END_PROGRAM
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "PLC_UNBOUNDED_LOOP" && d.variableName === "cnt"),
        `Expected PLC_UNBOUNDED_LOOP for 'cnt', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("accepts monotonically converging REPEAT..UNTIL countdown loop", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM SafeRepeat
          VAR
            cnt : INT := 5;
          END_VAR
          cnt := 5;
          REPEAT
            cnt := cnt - 1;
          UNTIL cnt <= 0
          END_REPEAT;
        END_PROGRAM
      `);

      assert.strictEqual(
        res.diagnostics.some((d) => d.code === "PLC_UNBOUNDED_LOOP"),
        false,
        `Did not expect PLC_UNBOUNDED_LOOP, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });
  });

  describe("Integer Accumulator Overflow (PLC_INT_OVERFLOW)", () => {
    it("detects 16-bit INT scan-cycle accumulator overflow without saturation clamping", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM UnclampedIntAcc
          VAR
            Acc : INT := 0;
          END_VAR
          Acc := Acc + 1;
        END_PROGRAM
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "PLC_INT_OVERFLOW" && d.variableName === "Acc"),
        `Expected PLC_INT_OVERFLOW for 'Acc', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("detects 16-bit UINT direct constant overflow", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM UintOverflow
          VAR
            Val : UINT := 0;
          END_VAR
          Val := 70000;
        END_PROGRAM
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "PLC_INT_OVERFLOW" && d.variableName === "Val"),
        `Expected PLC_INT_OVERFLOW for 'Val', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("detects 32-bit DINT / UDINT unclamped accumulator overflow", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM UnclampedDint
          VAR
            Total : DINT := 0;
            PulseCount : UDINT := 0;
          END_VAR
          Total := Total + 1000;
          PulseCount := PulseCount + 1;
        END_PROGRAM
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(res.diagnostics.some((d) => d.code === "PLC_INT_OVERFLOW" && d.variableName === "Total"));
      assert.ok(res.diagnostics.some((d) => d.code === "PLC_INT_OVERFLOW" && d.variableName === "PulseCount"));
    });

    it("proves 16-bit INT accumulator safe when saturation-clamped via LIMIT()", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM ClampedWithLimit
          VAR
            Acc : INT := 0;
          END_VAR
          Acc := LIMIT(0, Acc + 1, 30000);
        END_PROGRAM
      `);

      assert.strictEqual(
        res.verified,
        true,
        `Expected LIMIT-clamped accumulator to be safe, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });
  });

  describe("Division by Zero (PLC_DIV_BY_ZERO)", () => {
    it("detects definite division and modulo by zero", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM DivZeroConst
          VAR
            a : INT := 42;
            b : INT := 0;
            c : INT := 0;
          END_VAR
          b := a / 0;
          c := a MOD 0;
        END_PROGRAM
      `);

      assert.strictEqual(res.verified, false);
      const divDiags = res.diagnostics.filter((d) => d.code === "PLC_DIV_BY_ZERO");
      assert.ok(
        divDiags.length >= 2,
        `Expected 2 PLC_DIV_BY_ZERO diagnostics, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("detects potential division by zero from unconstrained VAR_INPUT", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM DivUncheckedInput
          VAR_INPUT
            Scale : INT;
          END_VAR
          VAR
            OutVal : INT := 0;
          END_VAR
          OutVal := 100 / Scale;
        END_PROGRAM
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "PLC_DIV_BY_ZERO"),
        `Expected PLC_DIV_BY_ZERO, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("suppresses false positives when divisor is guarded by IF Scale > 0", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM DivGuardedPositive
          VAR_INPUT
            Scale : INT;
          END_VAR
          VAR
            OutVal : INT := 0;
          END_VAR
          IF Scale > 0 THEN
            OutVal := 100 / Scale;
          END_IF;
        END_PROGRAM
      `);

      assert.strictEqual(
        res.verified,
        true,
        `Expected guarded division to be safe, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });
  });

  describe("KnownBits Tracking & Array Bounds Safety (KnownBitsDomain / PLC_ARRAY_OOB)", () => {
    it("tightens masked BYTE/WORD/DWORD/INT/DINT values via AND/OR/XOR/NOT/SHL/SHR and proves array access safe", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM SafeMaskedArray
          VAR_INPUT
            rawByte : BYTE;
            rawWord : WORD;
            rawDword : DWORD;
            rawDint : DINT;
          END_VAR
          VAR
            arr : ARRAY[0..7] OF INT;
            bConst : BYTE := 16#F8;
            idxAnd : INT := 0;
            idxShift : INT := 0;
            idxOr : DINT := 0;
            invMask : BYTE := 0;
            xorVal : WORD := 0;
            shlAligned : INT := 0;
            outSum : DINT := 0;
          END_VAR

          idxAnd := rawByte AND 7;
          idxShift := SHR(rawWord AND 16#FF, 5);
          idxOr := (rawDint AND 3) OR 4;
          invMask := NOT bConst;
          xorVal := (rawDword AND 16#07) XOR 16#08;
          shlAligned := SHL(rawByte AND 3, 1);

          outSum := arr[idxAnd] + arr[idxShift] + arr[idxOr] + arr[invMask] + arr[shlAligned];
        END_PROGRAM
      `);

      assert.strictEqual(
        res.verified,
        true,
        `Expected KnownBits-masked array accesses to be safe, got: ${JSON.stringify(res.diagnostics)}`,
      );
      const idxAndIv = res.variableIntervals.get("idxAnd");
      assert.ok(idxAndIv);
      assert.strictEqual(idxAndIv.low, 0);
      assert.strictEqual(idxAndIv.high, 7);

      const idxShiftIv = res.variableIntervals.get("idxShift");
      assert.ok(idxShiftIv);
      assert.strictEqual(idxShiftIv.low, 0);
      assert.strictEqual(idxShiftIv.high, 7);

      const idxOrIv = res.variableIntervals.get("idxOr");
      assert.ok(idxOrIv);
      assert.strictEqual(idxOrIv.low, 4);
      assert.strictEqual(idxOrIv.high, 7);

      const invMaskIv = res.variableIntervals.get("invMask");
      assert.ok(invMaskIv);
      assert.strictEqual(invMaskIv.low, 7);
      assert.strictEqual(invMaskIv.high, 7);

      const xorIv = res.variableIntervals.get("xorVal");
      assert.ok(xorIv);
      assert.strictEqual(xorIv.low, 8);
      assert.strictEqual(xorIv.high, 15);

      const shlIv = res.variableIntervals.get("shlAligned");
      assert.ok(shlIv);
      assert.strictEqual(shlIv.low, 0);
      assert.strictEqual(shlIv.high, 6);
    });

    it("detects out-of-bounds array access when bitmask exceeds declared array bounds", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM UnsafeMaskedArray
          VAR_INPUT
            raw : BYTE;
          END_VAR
          VAR
            arr : ARRAY[0..7] OF INT;
            idx : INT := 0;
            val : INT := 0;
          END_VAR

          idx := raw AND 15;
          val := arr[idx];
        END_PROGRAM
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "PLC_ARRAY_OOB" && d.variableName === "arr"),
        `Expected PLC_ARRAY_OOB for 'arr', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("prunes unreachable branches via impossible bitmask guard (flags AND 16#04) = 16#02", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM DeadBitmaskBranch
          VAR_INPUT
            flags : BYTE;
          END_VAR
          VAR
            outVal : INT := 0;
          END_VAR

          IF (flags AND 16#04) = 16#02 THEN
            outVal := 100 / 0;
          END_IF;
        END_PROGRAM
      `);

      assert.strictEqual(
        res.verified,
        true,
        `Expected impossible bitmask branch to be pruned, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });
  });

  describe("Safety Interlock & Timer TypestateDomain (PLC_INTERLOCK_PROTOCOL / PLC_INTERLOCK_VIOLATION)", () => {
    it("allows safety-gated actuators when guarded by active interlock and NOT ESTOP", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM SafeActuators
          VAR_INPUT
            Interlock : BOOL;
            ESTOP : BOOL;
            StartCmd : BOOL;
          END_VAR
          VAR_OUTPUT
            MOTOR_CMD : BOOL := FALSE;
            VALVE_OPEN : BOOL := FALSE;
          END_VAR

          IF Interlock AND NOT ESTOP THEN
            MOTOR_CMD := TRUE;
          ELSE
            MOTOR_CMD := FALSE;
          END_IF;

          VALVE_OPEN := Interlock AND StartCmd AND NOT ESTOP;
        END_PROGRAM
      `);

      assert.strictEqual(
        res.verified,
        true,
        `Expected interlocked actuators to verify cleanly, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("flags unguarded actuator write and energizing while ESTOP is active", () => {
      const res1 = verifyPlcStructuredText(`
        PROGRAM UnguardedActuator
          VAR_INPUT
            Interlock : BOOL;
            ESTOP : BOOL;
          END_VAR
          VAR_OUTPUT
            MOTOR_CMD : BOOL := FALSE;
          END_VAR

          MOTOR_CMD := TRUE;
        END_PROGRAM
      `);

      assert.strictEqual(res1.verified, false);
      assert.ok(
        res1.diagnostics.some((d) => d.code === "PLC_INTERLOCK_VIOLATION" && d.variableName === "MOTOR_CMD"),
        `Expected PLC_INTERLOCK_VIOLATION for unguarded MOTOR_CMD, got: ${JSON.stringify(res1.diagnostics)}`,
      );

      const res2 = verifyPlcStructuredText(`
        PROGRAM EstopActiveActuator
          VAR_INPUT
            Interlock : BOOL;
          END_VAR
          VAR
            ESTOP : BOOL := TRUE;
          END_VAR
          VAR_OUTPUT
            ACTUATOR_GATE : BOOL := FALSE;
          END_VAR

          IF Interlock THEN
            ACTUATOR_GATE := TRUE;
          END_IF;
        END_PROGRAM
      `);

      assert.strictEqual(res2.verified, false);
      assert.ok(
        res2.diagnostics.some((d) => d.code === "PLC_INTERLOCK_VIOLATION" && d.variableName === "ACTUATOR_GATE"),
        `Expected PLC_INTERLOCK_VIOLATION when ESTOP is active, got: ${JSON.stringify(res2.diagnostics)}`,
      );
    });

    it("detects TON/TOF timer enable/reset protocol anomalies while accepting valid timer calls", () => {
      const cleanRes = verifyPlcStructuredText(`
        PROGRAM CleanTimer
          VAR_INPUT
            Start : BOOL;
          END_VAR
          VAR
            T1 : TON;
            Done : BOOL := FALSE;
          END_VAR
          T1(IN := Start, PT := T#500ms);
          Done := T1.Q;
        END_PROGRAM
      `);
      assert.strictEqual(
        cleanRes.verified,
        true,
        `Expected clean timer to pass, got: ${JSON.stringify(cleanRes.diagnostics)}`,
      );

      const missingPtRes = verifyPlcStructuredText(`
        PROGRAM TimerMissingPt
          VAR_INPUT Start : BOOL; END_VAR
          VAR T1 : TON; END_VAR
          T1(IN := Start);
        END_PROGRAM
      `);
      assert.strictEqual(missingPtRes.verified, false);
      assert.ok(
        missingPtRes.diagnostics.some((d) => d.code === "PLC_INTERLOCK_VIOLATION" && d.variableName === "T1"),
        `Expected timer missing PT violation, got: ${JSON.stringify(missingPtRes.diagnostics)}`,
      );

      const conflictRes = verifyPlcStructuredText(`
        PROGRAM TimerResetConflict
          VAR T1 : TOF; END_VAR
          T1(IN := TRUE, PT := T#2s);
          T1(IN := FALSE, PT := T#2s);
        END_PROGRAM
      `);
      assert.strictEqual(conflictRes.verified, false);
      assert.ok(
        conflictRes.diagnostics.some((d) => d.code === "PLC_INTERLOCK_VIOLATION" && d.variableName === "T1"),
        `Expected timer enable+reset conflict violation, got: ${JSON.stringify(conflictRes.diagnostics)}`,
      );
    });
  });

  describe("Level 2 CHC CEGAR Loop Verification (runCegarRefinement)", () => {
    it("discharges safe bounded FOR array loop and WHILE division loop to Green", () => {
      const res = verifyPlcStructuredText(`
        PROGRAM SafeCegarLoops
          VAR
            arr : ARRAY[0..7] OF INT;
            i : INT := 0;
            k : INT := 1;
            sum : INT := 0;
            q : INT := 0;
          END_VAR

          FOR i := 0 TO 7 DO
            sum := LIMIT(-30000, sum + arr[i], 30000);
          END_FOR;

          k := 1;
          WHILE k <= 50 DO
            q := LIMIT(-30000, 100 / k, 30000);
            k := k + 1;
          END_WHILE;
        END_PROGRAM
      `);

      assert.strictEqual(
        res.verified,
        true,
        `Expected CEGAR-discharged loops to be safe, got: ${JSON.stringify(res.diagnostics)}`,
      );
      assert.ok(res.cegarReport);
      assert.ok(
        res.cegarReport.greenCount >= 2,
        `Expected >= 2 Green CEGAR outcomes, got: ${JSON.stringify(res.cegarReport)}`,
      );
      assert.strictEqual(res.cegarReport.redCount, 0);
    });

    it("witnesses unsafe FOR array OOB, WHILE div-by-zero, and unbounded WHILE loop with [CHC witness: ...]", () => {
      const oobRes = verifyPlcStructuredText(`
        PROGRAM UnsafeCegarArrayLoop
          VAR
            arr : ARRAY[0..7] OF INT;
            i : INT := 0;
            val : INT := 0;
          END_VAR
          FOR i := 0 TO 10 DO
            val := arr[i];
          END_FOR;
        END_PROGRAM
      `);
      assert.strictEqual(oobRes.verified, false);
      assert.ok(oobRes.cegarReport && oobRes.cegarReport.redCount >= 1);
      const oobDiag = oobRes.diagnostics.find((d) => d.code === "PLC_ARRAY_OOB");
      assert.ok(oobDiag, `Expected PLC_ARRAY_OOB, got: ${JSON.stringify(oobRes.diagnostics)}`);
      assert.ok(oobDiag.message.includes("[CHC witness:"), `Expected [CHC witness: ...] in '${oobDiag.message}'`);

      const divRes = verifyPlcStructuredText(`
        PROGRAM UnsafeCegarDivLoop
          VAR
            d : INT := 3;
            y : INT := 0;
          END_VAR
          d := 3;
          WHILE d >= 0 DO
            y := LIMIT(-30000, 100 / d, 30000);
            d := d - 1;
          END_WHILE;
        END_PROGRAM
      `);
      assert.strictEqual(divRes.verified, false);
      assert.ok(divRes.cegarReport && divRes.cegarReport.redCount >= 1);
      const divDiag = divRes.diagnostics.find((d) => d.code === "PLC_DIV_BY_ZERO");
      assert.ok(divDiag, `Expected PLC_DIV_BY_ZERO, got: ${JSON.stringify(divRes.diagnostics)}`);
      assert.ok(divDiag.message.includes("[CHC witness:"), `Expected [CHC witness: ...] in '${divDiag.message}'`);

      const loopRes = verifyPlcStructuredText(`
        PROGRAM UnsafeCegarWatchdog
          VAR
            i : INT := 0;
          END_VAR
          i := 0;
          WHILE i < 10 DO
            i := i - 1;
          END_WHILE;
        END_PROGRAM
      `);
      assert.strictEqual(loopRes.verified, false);
      const loopDiag = loopRes.diagnostics.find((d) => d.code === "PLC_UNBOUNDED_LOOP");
      assert.ok(loopDiag);
      assert.ok(loopDiag.message.includes("[CHC witness:"), `Expected [CHC witness: ...] in '${loopDiag.message}'`);
    });
  });

  describe("Inline ST Contracts (*@ requires / ensures / decreases *)", () => {
    it("verifies valid requires/ensures contracts and refines division preconditions via DpllTSolver", () => {
      const res = verifyPlcStructuredText(`
        (*@ requires x >= 0; requires denom > 0; ensures y >= 1; *)
        PROGRAM SafeContract
          VAR_INPUT
            x : INT;
            denom : INT;
          END_VAR
          VAR_OUTPUT
            y : INT;
            ratio : INT;
          END_VAR

          y := LIMIT(-30000, x + 1, 30000);
          ratio := LIMIT(-30000, 100 / denom, 30000);
        END_PROGRAM
      `);

      // Note: x >= 0 => x + 1 >= 1, tested directly without LIMIT on y for exact SSA check
      const exactRes = verifyPlcStructuredText(`
        (*@ requires x >= 0 AND x <= 100; requires denom > 0; ensures y >= 1 AND absX >= 0; *)
        PROGRAM ExactContract
          VAR_INPUT
            x : INT;
            denom : INT;
          END_VAR
          VAR_OUTPUT
            y : INT;
            absX : INT;
            q : INT;
          END_VAR

          y := x + 1;
          IF x < 0 THEN
            absX := -x;
          ELSE
            absX := x;
          END_IF;
          q := LIMIT(-30000, 100 / denom, 30000);
        END_PROGRAM
      `);

      assert.ok(res.contracts && res.contracts.length >= 3);
      assert.strictEqual(
        exactRes.verified,
        true,
        `Expected valid contracts to pass, got: ${JSON.stringify(exactRes.diagnostics)}`,
      );
    });

    it("detects violated ensures and unsatisfiable requires as PLC_CONTRACT_VIOLATION", () => {
      const badEns = verifyPlcStructuredText(`
        (*@ requires x >= 0 AND x <= 100; ensures y >= 10; *)
        PROGRAM BadPostcondition
          VAR_INPUT
            x : INT;
          END_VAR
          VAR_OUTPUT
            y : INT;
          END_VAR
          y := x + 1;
        END_PROGRAM
      `);

      assert.strictEqual(badEns.verified, false);
      assert.ok(
        badEns.diagnostics.some((d) => d.code === "PLC_CONTRACT_VIOLATION"),
        `Expected PLC_CONTRACT_VIOLATION for bad ensures, got: ${JSON.stringify(badEns.diagnostics)}`,
      );

      const unsatReq = verifyPlcStructuredText(`
        (*@ requires x > 10 AND x < 5; *)
        PROGRAM UnsatPrecondition
          VAR_INPUT x : INT; END_VAR
          VAR_OUTPUT y : INT; END_VAR
          y := x;
        END_PROGRAM
      `);

      assert.strictEqual(unsatReq.verified, false);
      assert.ok(
        unsatReq.diagnostics.some((d) => d.code === "PLC_CONTRACT_VIOLATION"),
        `Expected PLC_CONTRACT_VIOLATION for unsat requires, got: ${JSON.stringify(unsatReq.diagnostics)}`,
      );
    });

    it("verifies decreases loop termination contracts and flags non-decreasing or negative ranking functions", () => {
      const safeDec = verifyPlcStructuredText(`
        PROGRAM SafeDecreases
          VAR_INPUT
            limit : INT;
          END_VAR
          VAR
            i : INT := 0;
          END_VAR
          i := 0;
          (*@ decreases limit - i; *)
          WHILE i < limit DO
            i := i + 1;
          END_WHILE;
        END_PROGRAM
      `);
      assert.strictEqual(
        safeDec.verified,
        true,
        `Expected valid decreases to pass, got: ${JSON.stringify(safeDec.diagnostics)}`,
      );

      const badDec = verifyPlcStructuredText(`
        PROGRAM BadDecreases
          VAR
            i : INT := 0;
          END_VAR
          i := 0;
          (*@ decreases 10 - i; *)
          WHILE i < 10 DO
            i := i - 1;
          END_WHILE;
        END_PROGRAM
      `);
      assert.strictEqual(badDec.verified, false);
      assert.ok(
        badDec.diagnostics.some((d) => d.code === "PLC_TERMINATION_VIOLATION"),
        `Expected PLC_TERMINATION_VIOLATION, got: ${JSON.stringify(badDec.diagnostics)}`,
      );

      const negDec = verifyPlcStructuredText(`
        PROGRAM NegativeDecreasesEntry
          VAR_INPUT
            n : INT;
          END_VAR
          (*@ decreases n; *)
          WHILE n <> 0 DO
            n := n - 1;
          END_WHILE;
        END_PROGRAM
      `);
      assert.strictEqual(negDec.verified, false);
      assert.ok(
        negDec.diagnostics.some((d) => d.code === "PLC_TERMINATION_VIOLATION"),
        `Expected PLC_TERMINATION_VIOLATION when ranking fn can be negative, got: ${JSON.stringify(negDec.diagnostics)}`,
      );
    });
  });
});
