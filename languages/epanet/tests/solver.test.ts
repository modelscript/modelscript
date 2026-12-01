// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { parseInp } from "../src/parser/index.js";
import { solveHydraulics } from "../src/solver/index.js";

const SIMPLE_GRAVITY_SYSTEM = `
[TITLE]
Gravity Feed Network

[RESERVOIRS]
;ID  Head
 R1  100.0

[JUNCTIONS]
;ID  Elev  Demand
 J1  50.0  10.0
 J2  40.0  15.0

[PIPES]
;ID  Node1  Node2  Length  Diam  Roughness  MinorLoss  Status
 P1  R1     J1     1000    200   100        0          OPEN
 P2  J1     J2     800     150   100        0          OPEN
`;

describe("EPANET Todini Global Gradient Hydraulic Solver", () => {
  it("solves gravity network pressures and flows to strict convergence", () => {
    const net = parseInp(SIMPLE_GRAVITY_SYSTEM);
    const res = solveHydraulics(net);

    assert.strictEqual(res.converged, true);
    assert(res.iterations <= 15, `Expected <= 15 iterations, got ${res.iterations}`);

    // Check flow conservation at Junction J1
    // Inflow from P1 should equal demand at J1 (10) + outflow to P2 (15) = 25
    const q1 = res.linkFlows.get("P1") ?? 0;
    const q2 = res.linkFlows.get("P2") ?? 0;
    assert.strictEqual(Math.round(q1), 25);
    assert.strictEqual(Math.round(q2), 15);

    // Check pressure heads: Head at J1 should be lower than R1 (100) and higher than J2
    const hR1 = res.nodeHeads.get("R1") ?? 0;
    const hJ1 = res.nodeHeads.get("J1") ?? 0;
    const hJ2 = res.nodeHeads.get("J2") ?? 0;

    assert.strictEqual(hR1, 100.0);
    assert(hJ1 < hR1 && hJ1 > 80.0, `Expected 80 < hJ1 < 100, got ${hJ1}`);
    assert(hJ2 < hJ1 && hJ2 > 60.0, `Expected 60 < hJ2 < hJ1, got ${hJ2}`);

    // Pressure = Head - Elevation > 0
    const pJ1 = res.nodePressures.get("J1") ?? 0;
    const pJ2 = res.nodePressures.get("J2") ?? 0;
    assert(pJ1 > 0, `Expected positive pressure at J1, got ${pJ1}`);
    assert(pJ2 > 0, `Expected positive pressure at J2, got ${pJ2}`);
  });

  it("solves gravity network pressures and flows using WebAssembly Cholesky kernel", () => {
    const net = parseInp(SIMPLE_GRAVITY_SYSTEM);
    const res = solveHydraulics(net, { useWasm: true });

    assert.strictEqual(res.converged, true);
    assert(res.iterations <= 15, `Expected <= 15 iterations, got ${res.iterations}`);

    const q1 = res.linkFlows.get("P1") ?? 0;
    const q2 = res.linkFlows.get("P2") ?? 0;
    assert.strictEqual(Math.round(q1), 25);
    assert.strictEqual(Math.round(q2), 15);

    const hR1 = res.nodeHeads.get("R1") ?? 0;
    const hJ1 = res.nodeHeads.get("J1") ?? 0;
    const hJ2 = res.nodeHeads.get("J2") ?? 0;

    assert.strictEqual(hR1, 100.0);
    assert(hJ1 < hR1 && hJ1 > 80.0, `Expected 80 < hJ1 < 100, got ${hJ1}`);
    assert(hJ2 < hJ1 && hJ2 > 60.0, `Expected 60 < hJ2 < hJ1, got ${hJ2}`);

    const pJ1 = res.nodePressures.get("J1") ?? 0;
    const pJ2 = res.nodePressures.get("J2") ?? 0;
    assert(pJ1 > 0, `Expected positive pressure at J1, got ${pJ1}`);
    assert(pJ2 > 0, `Expected positive pressure at J2, got ${pJ2}`);
  });

  it("supports Darcy-Weisbach friction, minor losses, pumps, and valves (TCV/FCV/PRV)", () => {
    const pumpValveInp = `
[OPTIONS]
 Headloss D-W

[RESERVOIRS]
 R1  50.0

[JUNCTIONS]
 J1  50.0  0.0
 J2  60.0  0.0
 J3  55.0  12.0

[PUMPS]
 PMP1  R1  J1  HEAD C_PUMP

[VALVES]
 V1  J1  J2  150  TCV  5.0  2.0

[PIPES]
 P1  J2  J3  400  150  0.1  1.5  OPEN

[CURVES]
 C_PUMP  20.0  45.0
`;
    const net = parseInp(pumpValveInp);
    const res = solveHydraulics(net);

    assert.strictEqual(res.converged, true);
    const hR1 = res.nodeHeads.get("R1") ?? 0;
    const hJ1 = res.nodeHeads.get("J1") ?? 0;
    assert(hJ1 > hR1, `Pump PMP1 must increase head above reservoir R1 (${hJ1} > ${hR1})`);
    assert(Math.abs((res.linkFlows.get("PMP1") ?? 0) - 12.0) < 0.5);
    assert(Math.abs((res.linkFlows.get("V1") ?? 0) - 12.0) < 0.5);
    assert(Math.abs((res.linkFlows.get("P1") ?? 0) - 12.0) < 0.5);
  });

  it("converts US Customary (GPM/CFS/MGD/AFD/IMGD) and SI (LPS/LPM/MLD/CMH/CMD) units consistently for H-W and D-W", () => {
    const FT_PER_M = 1 / 0.3048;
    const IN_PER_M = 1 / 0.0254;
    const FLOW_FROM_LPS: Record<string, { factor: number; isUs: boolean }> = {
      LPS: { factor: 1.0, isUs: false },
      LPM: { factor: 60.0, isUs: false },
      MLD: { factor: 86.4 / 1000.0, isUs: false },
      CMH: { factor: 3.6, isUs: false },
      CMD: { factor: 86.4, isUs: false },
      CFS: { factor: 1 / 28.316846592, isUs: true },
      GPM: { factor: 1 / 0.0630901964, isUs: true },
      MGD: { factor: 86400.0 / (1e6 * 3.785411784), isUs: true },
      IMGD: { factor: 86400.0 / (1e6 * 4.54609), isUs: true },
      AFD: { factor: 86400.0 / (43560.0 * 28.316846592), isUs: true },
    };

    for (const headloss of ["H-W", "D-W"] as const) {
      const makeInp = (units: string) => {
        const cfg = FLOW_FROM_LPS[units]!;
        const lenScale = cfg.isUs ? FT_PER_M : 1.0;
        const diamScale = cfg.isUs ? IN_PER_M / 1000.0 : 1.0; // base diam in mm
        const rough = headloss === "H-W" ? 110.0 : cfg.isUs ? 0.15 * (FT_PER_M / 1.0) : 0.15; // 0.15 mm = 0.15*FT_PER_M millifeet
        const qDem1 = 15.0 * cfg.factor;
        const qDem2 = 25.0 * cfg.factor;
        const qPump = 50.0 * cfg.factor;
        const hPump = 35.0 * lenScale;

        return `
[OPTIONS]
 UNITS ${units}
 HEADLOSS ${headloss}

[RESERVOIRS]
 R1 ${(40.0 * lenScale).toFixed(6)}

[TANKS]
 T1 ${(80.0 * lenScale).toFixed(6)} ${(10.0 * lenScale).toFixed(6)} ${(2.0 * lenScale).toFixed(6)} ${(20.0 * lenScale).toFixed(6)} ${(15.0 * lenScale).toFixed(6)} 0

[JUNCTIONS]
 J1 ${(30.0 * lenScale).toFixed(6)} ${qDem1.toFixed(8)}
 J2 ${(35.0 * lenScale).toFixed(6)} ${qDem2.toFixed(8)}

[PUMPS]
 PMP1 R1 J1 HEAD C1

[PIPES]
 P1 J1 J2 ${(600.0 * lenScale).toFixed(6)} ${(250.0 * diamScale).toFixed(6)} ${rough.toFixed(6)} 0.5 OPEN
 P2 J2 T1 ${(400.0 * lenScale).toFixed(6)} ${(200.0 * diamScale).toFixed(6)} ${rough.toFixed(6)} 0.0 OPEN

[CURVES]
 C1 ${qPump.toFixed(8)} ${hPump.toFixed(6)}
`;
      };

      const baseRes = solveHydraulics(parseInp(makeInp("LPS")));
      assert.strictEqual(baseRes.converged, true);

      const baseH1 = baseRes.nodeHeads.get("J1")!;
      const baseH2 = baseRes.nodeHeads.get("J2")!;
      const baseQ1 = baseRes.linkFlows.get("P1")!;
      const baseQ2 = baseRes.linkFlows.get("P2")!;
      const baseQPump = baseRes.linkFlows.get("PMP1")!;

      for (const units of Object.keys(FLOW_FROM_LPS)) {
        const res = solveHydraulics(parseInp(makeInp(units)));
        assert.strictEqual(res.converged, true, `${units} (${headloss}) failed to converge`);
        assert(Math.abs(res.nodeHeads.get("J1")! - baseH1) < 1e-4, `${units} (${headloss}) J1 head mismatch`);
        assert(Math.abs(res.nodeHeads.get("J2")! - baseH2) < 1e-4, `${units} (${headloss}) J2 head mismatch`);
        assert(Math.abs(res.linkFlows.get("P1")! - baseQ1) < 1e-3, `${units} (${headloss}) P1 flow mismatch`);
        assert(Math.abs(res.linkFlows.get("P2")! - baseQ2) < 1e-3, `${units} (${headloss}) P2 flow mismatch`);
        assert(Math.abs(res.linkFlows.get("PMP1")! - baseQPump) < 1e-3, `${units} (${headloss}) PMP1 flow mismatch`);
      }
    }
  });

  it("solves EPANET Net1 (GPM + ft + inches + 1-point pump curve) accurately in SI", () => {
    const net1Inp = `
[JUNCTIONS]
 10  710  0
 11  710  150
 12  700  150
 13  695  100
 21  700  150
 22  695  200
 23  690  150
 31  700  100
 32  710  100

[RESERVOIRS]
 9   800

[TANKS]
 2   850  120  100  150  50.5  0

[PIPES]
 10  10  11  10530  18  100  0  Open
 11  11  12  5280   14  100  0  Open
 12  12  13  5280   10  100  0  Open
 21  21  22  5280   10  100  0  Open
 22  22  23  5280   12  100  0  Open
 31  31  32  5280   6   100  0  Open
 110 2   12  200    18  100  0  Open
 111 11  21  5280   10  100  0  Open
 112 12  22  5280   12  100  0  Open
 113 13  23  5280   8   100  0  Open
 121 21  31  5280   8   100  0  Open
 122 22  32  5280   6   100  0  Open

[PUMPS]
 9   9   10  HEAD 1

[CURVES]
 1   1500  250

[OPTIONS]
 Units     GPM
 Headloss  H-W
`;
    const res = solveHydraulics(parseInp(net1Inp));
    assert.strictEqual(res.converged, true);

    const FT_TO_M = 0.3048;
    const expectedFt: Record<string, number> = {
      "10": 1004.35,
      "11": 985.23,
      "12": 970.07,
      "13": 968.87,
      "21": 971.55,
      "31": 967.44,
    };
    for (const [id, ft] of Object.entries(expectedFt)) {
      const headM = res.nodeHeads.get(id)!;
      assert(
        Math.abs(headM - ft * FT_TO_M) < 0.05,
        `Node ${id} head ${headM}m vs expected ${(ft * FT_TO_M).toFixed(3)}m`,
      );
    }
    // Tank 2 head = (850 + 120) * 0.3048 = 295.656m; reservoir 9 head = 800 * 0.3048 = 243.84m
    assert(Math.abs(res.nodeHeads.get("2")! - 970 * FT_TO_M) < 1e-6);
    assert(Math.abs(res.nodeHeads.get("9")! - 800 * FT_TO_M) < 1e-6);
  });
});
