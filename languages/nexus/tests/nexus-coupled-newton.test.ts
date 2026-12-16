// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { parseNexus, solveCoupledNexus } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/nexus — Coupled 3D TPFA & Damped Newton-Raphson Solver", () => {
  test("solves 3D TPFA cell field and converges damped Newton-Raphson on multi-manifold choked network", () => {
    const nxPath = path.join(EXAMPLES_DIR, "02-gas-condensate-manifold", "network.nx");
    const source = fs.readFileSync(nxPath, "utf-8");
    const deck = parseNexus(source, nxPath);
    const res = solveCoupledNexus(deck);

    const expectedCells = deck.grid.nx * deck.grid.ny * deck.grid.nz; // 6 * 6 * 2 = 72
    assert.equal(expectedCells, 72);
    assert.equal(res.cellPressures.length, expectedCells);
    assert.equal(res.cellWaterSaturations.length, expectedCells);
    assert.ok(res.avgNewtonIterations >= 1, `Expected >= 1 Newton iteration, got ${res.avgNewtonIterations}`);
    assert.ok(res.maxNodalResidual <= 1e-4, `Expected maxNodalResidual <= 1e-4, got ${res.maxNodalResidual}`);

    // Verify per-step TPFA and Newton convergence records
    for (const step of res.trajectory) {
      assert.equal(step.cellPressures.length, expectedCells);
      assert.equal(step.cellWaterSaturations.length, expectedCells);
      assert.ok(step.newtonIterations >= 1);
      assert.ok(step.maxNodalResidual <= 1e-4, `Step t=${step.timeDays} residual ${step.maxNodalResidual} > 1e-4`);
      for (const sw of step.cellWaterSaturations) {
        assert.ok(sw >= 0.05 && sw <= 0.85, `Expected cell Sw in [0.05, 0.85], got ${sw}`);
      }
    }

    // Verify 3D TPFA spatial pressure drawdown: perforated cell (2,2,1) < unperforated far cell (1,1,2)
    const idxPerf = 1 + 1 * deck.grid.nx + 0 * deck.grid.nx * deck.grid.ny;
    const idxFar = 0 + 0 * deck.grid.nx + 1 * deck.grid.nx * deck.grid.ny;
    assert.ok(
      res.cellPressures[idxPerf]! < res.cellPressures[idxFar]!,
      `Expected TPFA drawdown at perforated cell (${res.cellPressures[idxPerf]}) < far cell (${res.cellPressures[idxFar]})`,
    );

    // Verify nodal pressure cascade and nodal mass conservation at MAN_W, MAN_E, JUNC_C
    const last = res.trajectory[res.trajectory.length - 1]!;
    const pWh1 = last.nodePressures["WH_1"]!;
    const pManW = last.nodePressures["MAN_W"]!;
    const pJuncC = last.nodePressures["JUNC_C"]!;
    const pSep = last.nodePressures["SEP_GC"]!;
    assert.equal(pSep, 350.0);
    assert.ok(pWh1 > pManW && pManW > pJuncC && pJuncC > pSep);

    const qFl1 = last.connectionFlows["FL_1"]!;
    const qFl2 = last.connectionFlows["FL_2"]!;
    const qHdrW = last.connectionFlows["HDR_W"]!;
    const qHdrE = last.connectionFlows["HDR_E"]!;
    const qTrunk = last.connectionFlows["TRUNK_C"]!;
    assert.ok(Math.abs(qFl1 + qFl2 - qHdrW) < 1e-4, `MAN_W mass balance error: ${qFl1 + qFl2 - qHdrW}`);
    assert.ok(Math.abs(qHdrW + qHdrE - qTrunk) < 1e-4, `JUNC_C mass balance error: ${qHdrW + qHdrE - qTrunk}`);
  });

  test("solves multi-file offshore .fcs example with tight Newton residual", () => {
    const fcsDir = path.join(EXAMPLES_DIR, "01-coupled-offshore-network");
    const fcsPath = path.join(fcsDir, "field.fcs");
    const fcsSource = fs.readFileSync(fcsPath, "utf-8");
    const deck = parseNexus(fcsSource, "field.fcs", (rel) => {
      const full = path.resolve(fcsDir, rel);
      return fs.existsSync(full) ? fs.readFileSync(full, "utf-8") : undefined;
    });

    const res = solveCoupledNexus(deck);
    assert.equal(res.stepsCount, 6);
    assert.equal(res.cellPressures.length, 8 * 8 * 3);
    assert.ok(res.maxNodalResidual <= 1e-4);
    assert.ok(res.finalPressure < res.initialPressure);
    assert.ok(res.cumulativeOilProduced > 0);
    assert.equal(res.finalNodePressures["FPSO_S"], 280.0);
  });
});
