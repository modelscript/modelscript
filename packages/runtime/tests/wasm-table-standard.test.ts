// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BinOp, DAEBuilder, Variability, VarType } from "../src/dae/wasm_dae.js";
import {
  evalBooleanTableValue,
  evalIntegerTableValue,
  evalTable2DValue,
  evalTimeTableNextEvent,
  evalTimeTableTmax,
  evalTimeTableTmin,
  evalTimeTableValue,
  getOrCreateCachedTable,
  getTableTimeEventInstants,
  interpolate1DTable,
  interpolate2DTable,
  TableExtrapolation,
  TableSmoothness,
  TableTimeEvents,
} from "../src/dae/wasm_table.js";

function addBoundVar(dae: DAEBuilder, name: string, exprId: number, type = VarType.Real): number {
  const vIdx = dae.addVariable(name, type, Variability.Parameter);
  dae.setVarExpression(vIdx, exprId);
  return vIdx;
}

describe("ModelicaStandardTables complete runtime behavior", () => {
  it("supports all 1D smoothness and extrapolation modes", () => {
    const table = [
      [0.0, 0.0],
      [1.0, 2.0],
      [2.0, 1.0],
      [3.0, 4.0],
      [4.0, 4.0],
    ];

    // LinearSegments + LastTwoPoints
    assert.ok(
      Math.abs(
        interpolate1DTable(table, 1, 0.5, TableSmoothness.LinearSegments, TableExtrapolation.LastTwoPoints) - 1.0,
      ) < 1e-12,
    );
    assert.ok(
      Math.abs(
        interpolate1DTable(table, 1, -1.0, TableSmoothness.LinearSegments, TableExtrapolation.LastTwoPoints) - -2.0,
      ) < 1e-12,
    );
    assert.ok(
      Math.abs(
        interpolate1DTable(table, 1, 5.0, TableSmoothness.LinearSegments, TableExtrapolation.LastTwoPoints) - 4.0,
      ) < 1e-12,
    );

    // LinearSegments + Periodic
    assert.ok(
      Math.abs(interpolate1DTable(table, 1, -3.5, TableSmoothness.LinearSegments, TableExtrapolation.Periodic) - 1.0) <
        1e-12,
    );
    assert.ok(
      Math.abs(interpolate1DTable(table, 1, 4.5, TableSmoothness.LinearSegments, TableExtrapolation.Periodic) - 1.0) <
        1e-12,
    );

    // LinearSegments + NoExtrapolation
    assert.throws(
      () => interpolate1DTable(table, 1, -0.1, TableSmoothness.LinearSegments, TableExtrapolation.NoExtrapolation),
      /Extrapolation error/,
    );
    assert.throws(
      () => interpolate1DTable(table, 1, 4.1, TableSmoothness.LinearSegments, TableExtrapolation.NoExtrapolation),
      /Extrapolation error/,
    );
    assert.equal(
      interpolate1DTable(table, 1, 4.0, TableSmoothness.LinearSegments, TableExtrapolation.NoExtrapolation),
      4.0,
    );

    // ConstantSegments including duplicate abscissae discontinuity
    const stepTable = [
      [0.5, 0.0],
      [0.5, 1.0],
      [1.0, 0.0],
      [2.0, 1.0],
    ];
    assert.equal(
      interpolate1DTable(stepTable, 1, 0.2, TableSmoothness.ConstantSegments, TableExtrapolation.HoldLastPoint),
      0.0,
    );
    assert.equal(
      interpolate1DTable(stepTable, 1, 0.5, TableSmoothness.ConstantSegments, TableExtrapolation.HoldLastPoint),
      1.0,
    );
    assert.equal(
      interpolate1DTable(stepTable, 1, 0.99, TableSmoothness.ConstantSegments, TableExtrapolation.HoldLastPoint),
      1.0,
    );
    assert.equal(
      interpolate1DTable(stepTable, 1, 1.0, TableSmoothness.ConstantSegments, TableExtrapolation.HoldLastPoint),
      0.0,
    );
    assert.equal(
      interpolate1DTable(stepTable, 1, 2.0, TableSmoothness.ConstantSegments, TableExtrapolation.HoldLastPoint),
      1.0,
    );

    // C1 splines pass cleanly through every knot and are continuous across knots
    for (const sm of [
      TableSmoothness.ContinuousDerivative,
      TableSmoothness.ModifiedContinuousDerivative,
      TableSmoothness.MonotoneContinuousDerivative1,
      TableSmoothness.MonotoneContinuousDerivative2,
    ]) {
      for (const [x, y] of table) {
        const val = interpolate1DTable(table, 1, x!, sm, TableExtrapolation.HoldLastPoint);
        assert.ok(Math.abs(val - y!) < 1e-12, `smoothness=${sm} knot (${x},${y}) got ${val}`);
      }
      // Left/right limit derivative continuity at x=1.0, 2.0, 3.0
      for (const knot of [1.0, 2.0, 3.0]) {
        const eps = 1e-6;
        const dLeft =
          (interpolate1DTable(table, 1, knot, sm, TableExtrapolation.LastTwoPoints) -
            interpolate1DTable(table, 1, knot - eps, sm, TableExtrapolation.LastTwoPoints)) /
          eps;
        const dRight =
          (interpolate1DTable(table, 1, knot + eps, sm, TableExtrapolation.LastTwoPoints) -
            interpolate1DTable(table, 1, knot, sm, TableExtrapolation.LastTwoPoints)) /
          eps;
        assert.ok(Math.abs(dLeft - dRight) < 1e-3, `smoothness=${sm} C1 at x=${knot}: ${dLeft} vs ${dRight}`);
      }
    }

    // Monotone interpolants on monotone data never overshoot [0, 1]
    const monoTable = [
      [0.0, 0.0],
      [1.0, 0.0],
      [2.0, 1.0],
      [3.0, 1.0],
    ];
    for (const sm of [TableSmoothness.MonotoneContinuousDerivative1, TableSmoothness.MonotoneContinuousDerivative2]) {
      for (let u = 0; u <= 3.0; u += 0.1) {
        const val = interpolate1DTable(monoTable, 1, u, sm, TableExtrapolation.HoldLastPoint);
        assert.ok(val >= -1e-12 && val <= 1.0 + 1e-12, `monotone overshoot at u=${u}: ${val}`);
      }
    }
  });

  it("extracts DAE table parameters with IfElse/EnumLiteral and evaluates CombiTimeTable with startTime, shiftTime, timeScale, and nextTimeEvent", () => {
    const dae = new DAEBuilder();
    addBoundVar(dae, "tbl.tableID", dae.addStringLiteral("stub"));

    // Simulate BooleanTable-style conditional cell: if (startFlag and n > 0) then 1.0 else 0.0
    addBoundVar(dae, "tbl.startFlag", dae.addBoolLiteral(true), VarType.Boolean);
    addBoundVar(dae, "tbl.n", dae.addIntLiteral(2), VarType.Integer);
    const condExpr = dae.addBinaryExpr(
      BinOp.And,
      dae.addNameExpr("tbl.startFlag"),
      dae.addBinaryExpr(BinOp.Gt, dae.addNameExpr("tbl.n"), dae.addIntLiteral(0)),
    );

    addBoundVar(dae, "tbl.table[1,1]", dae.addRealLiteral(0.5));
    addBoundVar(dae, "tbl.table[1,2]", dae.addIfElseExpr(condExpr, dae.addRealLiteral(1.0), dae.addRealLiteral(0.0)));
    addBoundVar(dae, "tbl.table[2,1]", dae.addRealLiteral(0.5));
    addBoundVar(dae, "tbl.table[2,2]", dae.addRealLiteral(0.0));
    addBoundVar(dae, "tbl.table[3,1]", dae.addRealLiteral(1.5));
    addBoundVar(dae, "tbl.table[3,2]", dae.addRealLiteral(1.0));

    addBoundVar(dae, "tbl.columns[1]", dae.addIntLiteral(2), VarType.Integer);
    addBoundVar(
      dae,
      "tbl.smoothness",
      dae.addEnumLiteral(TableSmoothness.ConstantSegments, "Modelica.Blocks.Types.Smoothness.ConstantSegments"),
      VarType.Enumeration,
    );
    addBoundVar(
      dae,
      "tbl.extrapolation",
      dae.addEnumLiteral(TableExtrapolation.Periodic, "Modelica.Blocks.Types.Extrapolation.Periodic"),
      VarType.Enumeration,
    );
    addBoundVar(
      dae,
      "tbl.timeEvents",
      dae.addEnumLiteral(TableTimeEvents.Always, "Modelica.Blocks.Types.TimeEvents.Always"),
      VarType.Enumeration,
    );
    addBoundVar(dae, "tbl.startTime", dae.addRealLiteral(0.2));
    addBoundVar(dae, "tbl.shiftTime", dae.addRealLiteral(0.1));
    addBoundVar(dae, "tbl.timeScale", dae.addRealLiteral(2.0));

    const tableIdName = dae.interner.intern("tbl.tableID");
    const cached = getOrCreateCachedTable(dae, tableIdName);
    assert.ok(cached !== null);
    assert.equal(cached.smoothness, TableSmoothness.ConstantSegments);
    assert.equal(cached.extrapolation, TableExtrapolation.Periodic);
    assert.equal(evalTimeTableTmin(cached), 0.5);
    assert.equal(evalTimeTableTmax(cached), 1.5);
    assert.deepEqual(cached.table, [
      [0.5, 1.0],
      [0.5, 0.0],
      [1.5, 1.0],
    ]);

    // Before startTime = 0.2 -> output is 0.0
    assert.equal(evalTimeTableValue(cached, 1, 0.1), 0.0);
    // At t = 1.1: (1.1 - 0.1)/2.0 = 0.5 -> table[0.5] after step = 0.0
    assert.equal(evalTimeTableValue(cached, 1, 1.1), 0.0);
    // At t = 3.1: (3.1 - 0.1)/2.0 = 1.5 -> 1.0
    assert.equal(evalTimeTableValue(cached, 1, 3.1), 1.0);

    // Next time events (raw time): startTime=0.2, then 0.5*2+0.1=1.1, then 1.5*2+0.1=3.1, periodic +2.0 -> 5.1
    assert.ok(Math.abs(evalTimeTableNextEvent(cached, 0.0) - 0.2) < 1e-12);
    assert.ok(Math.abs(evalTimeTableNextEvent(cached, 0.2) - 1.1) < 1e-12);
    assert.ok(Math.abs(evalTimeTableNextEvent(cached, 1.1) - 3.1) < 1e-12);
    assert.ok(Math.abs(evalTimeTableNextEvent(cached, 3.1) - 5.1) < 1e-12);

    const events = getTableTimeEventInstants(cached, 0.0, 5.5);
    assert.equal(events.length, 4);
    assert.ok(Math.abs(events[0]! - 0.2) < 1e-12);
    assert.ok(Math.abs(events[1]! - 1.1) < 1e-12);
    assert.ok(Math.abs(events[2]! - 3.1) < 1e-12);
    assert.ok(Math.abs(events[3]! - 5.1) < 1e-12);
  });

  it("evaluates CombiTable2D across bilinear, constant-segments, and bivariate Akima", () => {
    const grid2D = [
      [0.0, 0.0, 1.0, 2.0, 3.0],
      [0.0, 1.0, 2.0, 3.0, 4.0],
      [1.0, 3.0, 4.0, 5.0, 6.0],
      [2.0, 5.0, 6.0, 7.0, 8.0],
      [3.0, 7.0, 8.0, 9.0, 10.0],
    ];
    // z(u1, u2) = 1 + 2*u1 + u2 (exact under bilinear AND Akima!)
    for (const sm of [TableSmoothness.LinearSegments, TableSmoothness.ContinuousDerivative]) {
      assert.ok(
        Math.abs(interpolate2DTable(grid2D, 1.5, 2.25, sm, TableExtrapolation.HoldLastPoint) - (1 + 3.0 + 2.25)) <
          1e-11,
      );
      assert.ok(
        Math.abs(interpolate2DTable(grid2D, 4.0, -1.0, sm, TableExtrapolation.LastTwoPoints) - (1 + 8.0 - 1.0)) < 1e-11,
      );
      assert.ok(Math.abs(interpolate2DTable(grid2D, 5.0, 5.0, sm, TableExtrapolation.HoldLastPoint) - 10.0) < 1e-11);
    }

    // ConstantSegments 2D
    assert.equal(
      interpolate2DTable(grid2D, 1.8, 2.9, TableSmoothness.ConstantSegments, TableExtrapolation.HoldLastPoint),
      5.0,
    );
    assert.equal(
      interpolate2DTable(grid2D, 2.0, 3.0, TableSmoothness.ConstantSegments, TableExtrapolation.HoldLastPoint),
      8.0,
    );

    const dae = new DAEBuilder();
    addBoundVar(dae, "t2d.tableID", dae.addStringLiteral("stub"));
    dae.addVariable("t2d.u1", VarType.Real, Variability.Continuous);
    dae.addVariable("t2d.u2", VarType.Real, Variability.Continuous);
    for (let r = 0; r < grid2D.length; r++) {
      for (let c = 0; c < grid2D[0]!.length; c++) {
        addBoundVar(dae, `t2d.table[${r + 1},${c + 1}]`, dae.addRealLiteral(grid2D[r]![c]!));
      }
    }
    addBoundVar(
      dae,
      "t2d.smoothness",
      dae.addEnumLiteral(TableSmoothness.ContinuousDerivative, "Modelica.Blocks.Types.Smoothness.ContinuousDerivative"),
      VarType.Enumeration,
    );
    addBoundVar(
      dae,
      "t2d.extrapolation",
      dae.addEnumLiteral(TableExtrapolation.Periodic, "Modelica.Blocks.Types.Extrapolation.Periodic"),
      VarType.Enumeration,
    );
    const cached2D = getOrCreateCachedTable(dae, dae.interner.intern("t2d.tableID"));
    assert.ok(cached2D !== null);
    assert.equal(cached2D.is2D, true);
    // Periodic wrap: (4.5, 3.5) -> (1.5, 0.5) => 1 + 3.0 + 0.5 = 4.5
    const wrapped = evalTable2DValue(cached2D, 4.5, 3.5);
    assert.ok(Math.abs(wrapped - 4.5) < 1e-11, `expected 4.5, got ${wrapped}`);
  });

  it("evaluates BooleanTable and IntegerTable accurately", () => {
    const pts = [0.2, 0.5, 0.8];
    assert.equal(evalBooleanTableValue(pts, false, 0.0), false);
    assert.equal(evalBooleanTableValue(pts, false, 0.2), true);
    assert.equal(evalBooleanTableValue(pts, false, 0.49), true);
    assert.equal(evalBooleanTableValue(pts, false, 0.5), false);
    assert.equal(evalBooleanTableValue(pts, false, 0.8), true);
    assert.equal(evalBooleanTableValue(pts, true, 0.1), true);
    assert.equal(evalBooleanTableValue(pts, true, 0.2), false);

    // IntegerTable
    const intTbl = [
      [0.0, 1],
      [0.3, 4],
      [0.7, -2],
    ];
    assert.equal(evalIntegerTableValue(intTbl, -0.5, TableExtrapolation.HoldLastPoint), 1);
    assert.equal(evalIntegerTableValue(intTbl, 0.3, TableExtrapolation.HoldLastPoint), 4);
    assert.equal(evalIntegerTableValue(intTbl, 0.69, TableExtrapolation.HoldLastPoint), 4);
    assert.equal(evalIntegerTableValue(intTbl, 0.7, TableExtrapolation.HoldLastPoint), -2);
    assert.equal(evalIntegerTableValue(intTbl, 0.2, TableExtrapolation.HoldLastPoint, 0.5), 0); // t < startTime
  });
});
