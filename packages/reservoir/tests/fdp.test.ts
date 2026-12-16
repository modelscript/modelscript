// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseEclipse } from "@modelscript/eclipse";
import { parseNexus } from "@modelscript/nexus";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeSurfaceNetworkBottlenecks, designArtificialLift, optimizeInfillPlacement } from "../src/fdp/index.js";
import type { ArtificialLiftInputWell, EconomicsAssumptions, WellTrajectorySpec } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

describe("@modelscript/reservoir — Field Development Planning (Pillar 3)", () => {
  test("optimizeInfillPlacement ranks DFN-perpendicular horizontal above parallel & vertical", () => {
    const deckSource = `RUNSPEC
TITLE
  Fractured Carbonate Infill Evaluation
DIMENS
  6 6 2 /
FIELD
OIL
WATER
GRID
DX
  72*600.0 /
DY
  72*600.0 /
DZ
  72*80.0 /
TOPS
  72*7500.0 /
PORO
  72*0.20 /
PERMX
  72*18.0 /
PERMY
  72*18.0 /
PERMZ
  72*4.0 /
PROPS
PVTW
  4200.0 1.02 3.0e-6 0.45 0.0 /
PVDO
  500.0  1.15 1.4 /
  4500.0 1.28 0.9 /
/
SWOF
  0.20 0.00 1.00 0.0 /
  0.50 0.25 0.35 0.0 /
  0.80 0.85 0.00 0.0 /
/
SOLUTION
PRESSURE
  72*4200.0 /
SWAT
  72*0.22 /
SCHEDULE
WELSPECS
  'P_BASE' 'G1' 1 1 7500.0 'OIL' /
/
COMPDAT
  'P_BASE' 1 1 1 2 'OPEN' 1 1* 0.5 /
/
WCONPROD
  'P_BASE' 'OPEN' 'BHP' 5* 1800.0 /
/
TSTEP
  30 30 30 30 30 30 30 30 30 30 30 35 /
END
`;

    const baseDeck = parseEclipse(deckSource);
    const initialWellCount = baseDeck.wells.size;
    const dfnStrikeDeg = 0; // N-S fractures

    const candidates: WellTrajectorySpec[] = [
      {
        name: "INFILL_VERT",
        kind: "vertical",
        heelI: 4,
        heelJ: 4,
        heelK: 1,
        toeI: 4,
        toeJ: 4,
        toeK: 2,
        azimuthDeg: 0,
        lateralLengthFt: 0,
        drillingCostUsd: 2_500_000,
      },
      {
        name: "INFILL_HZ_PARA",
        kind: "horizontal",
        heelI: 4,
        heelJ: 2,
        heelK: 1,
        toeI: 4,
        toeJ: 6,
        toeK: 1,
        azimuthDeg: 0, // Parallel to N-S DFN (0 deg)
        lateralLengthFt: 2000,
        drillingCostUsd: 4_500_000,
      },
      {
        name: "INFILL_HZ_PERP",
        kind: "horizontal",
        heelI: 2,
        heelJ: 3,
        heelK: 1,
        toeI: 6,
        toeJ: 3,
        toeK: 1,
        azimuthDeg: 90, // Perpendicular to N-S DFN (90 deg)
        lateralLengthFt: 2000,
        drillingCostUsd: 4_500_000,
      },
      {
        name: "INFILL_DEV",
        kind: "deviated",
        heelI: 2,
        heelJ: 5,
        heelK: 1,
        toeI: 5,
        toeJ: 5,
        toeK: 2,
        azimuthDeg: 60,
        lateralLengthFt: 1500,
        drillingCostUsd: 3_800_000,
      },
    ];

    const economics: EconomicsAssumptions = {
      oilPriceUsdPerBbl: 75,
      fixedOpexUsdPerYear: 150_000,
      variableWaterOpexUsdPerBbl: 3,
      capexUsd: 500_000,
      royaltyFraction: 0.125,
      taxRate: 0.25,
      discountRate: 0.1,
    };

    const ranked = optimizeInfillPlacement(baseDeck, dfnStrikeDeg, candidates, economics, {
      totalDays: 365,
      stepDays: 30,
    });

    assert.equal(baseDeck.wells.size, initialWellCount, "baseDeck must not be mutated");
    assert.equal(ranked.length, 4);
    assert.equal(ranked[0]!.wellName, "INFILL_HZ_PERP");
    assert.equal(ranked[0]!.rank, 1);
    assert.equal(ranked[0]!.fractureIntersectionAngleDeg, 90);
    assert.equal(ranked[0]!.completedCells, 5);
    assert.ok(ranked[0]!.incrementalOilBbl > 0);
    assert.ok(ranked[0]!.npvUsd > 0);

    const parallel = ranked.find((r) => r.wellName === "INFILL_HZ_PARA")!;
    const vertical = ranked.find((r) => r.wellName === "INFILL_VERT")!;
    assert.equal(parallel.fractureIntersectionAngleDeg, 0);
    assert.equal(vertical.completedCells, 2);
    assert.ok(
      ranked[0]!.incrementalOilBbl > parallel.incrementalOilBbl,
      "Perpendicular horizontal should recover more oil than parallel horizontal",
    );
    assert.ok(
      ranked[0]!.incrementalOilBbl > vertical.incrementalOilBbl,
      "Perpendicular horizontal should recover more oil than vertical",
    );

    // Strictly descending NPV and sequential ranks 1..4
    for (let i = 0; i < ranked.length; i++) {
      assert.equal(ranked[i]!.rank, i + 1);
      if (i > 0) {
        assert.ok(ranked[i - 1]!.npvUsd >= ranked[i]!.npvUsd);
      }
    }

    assert.match(ranked[0]!.comdatSnippet, /WELSPECS/);
    assert.match(ranked[0]!.comdatSnippet, /COMPDAT/);
    assert.match(ranked[0]!.comdatSnippet, /'INFILL_HZ_PERP'/);
  });

  test("designArtificialLift handles natural flow, lift-onset year detection, ESP sizing, gas-lift optimization, and VFPPROD", () => {
    const wells: ArtificialLiftInputWell[] = [
      {
        wellName: "W_NAT",
        reservoirPressurePsi: 4400,
        productivityIndexBpdPsi: 4.0,
        targetLiquidRateBpd: 2000,
        waterCut: 0.1,
        gorScfStb: 600,
        tvdFt: 7500,
        whpPsi: 250,
        tubingIdIn: 3.5,
      },
      {
        wellName: "W_ESP",
        reservoirPressurePsi: 2400,
        productivityIndexBpdPsi: 3.5,
        targetLiquidRateBpd: 3000,
        waterCut: 0.75,
        gorScfStb: 180,
        tvdFt: 8500,
        whpPsi: 220,
        tubingIdIn: 3.5,
      },
      {
        wellName: "W_GL",
        reservoirPressurePsi: 1650,
        productivityIndexBpdPsi: 3.0,
        targetLiquidRateBpd: 1800,
        waterCut: 0.25,
        gorScfStb: 900,
        tvdFt: 8000,
        whpPsi: 250,
        tubingIdIn: 2.992,
      },
    ];

    // Year 0: 4400, Year 1: 3400, Year 2: 2400, Year 3: 1700
    const pressureTrajectory = [4400, 3400, 2400, 1700];
    const designs = designArtificialLift(wells, pressureTrajectory);

    assert.equal(designs.length, 3);

    // 1. Natural-flow well currently flowing, but hits lift onset later in trajectory
    const nat = designs[0]!;
    assert.equal(nat.wellName, "W_NAT");
    assert.equal(nat.naturalFlowPossible, true);
    assert.equal(nat.recommendedMethod, "natural-flow");
    assert.ok(
      nat.liftOnsetYear !== null && nat.liftOnsetYear >= 1,
      `Expected future liftOnsetYear, got ${nat.liftOnsetYear}`,
    );
    assert.equal(nat.espDesign, undefined);
    assert.equal(nat.gasLiftDesign, undefined);
    assert.match(nat.vfpprodSnippet, /VFPPROD/);

    // 2. ESP-sized well (high water cut, low GOR, low reservoir pressure)
    const esp = designs[1]!;
    assert.equal(esp.wellName, "W_ESP");
    assert.equal(esp.naturalFlowPossible, false);
    assert.equal(esp.recommendedMethod, "esp");
    assert.equal(esp.liftOnsetYear, 0);
    assert.ok(esp.espDesign !== undefined);
    assert.ok(esp.espDesign.totalDynamicHeadFt > 1000);
    assert.ok(esp.espDesign.stages >= 40);
    assert.ok(esp.espDesign.hydraulicKw > 0);
    assert.ok(esp.espDesign.shaftKw > esp.espDesign.hydraulicKw);
    assert.ok(esp.espDesign.pumpIntakePressurePsi > 0);
    assert.match(esp.vfpprodSnippet, /VFPPROD/);
    assert.match(esp.vfpprodSnippet, /'PUMP'/);

    // 3. Gas-Lift optimized well (high GOR)
    const gl = designs[2]!;
    assert.equal(gl.wellName, "W_GL");
    assert.equal(gl.naturalFlowPossible, false);
    assert.equal(gl.recommendedMethod, "gas-lift");
    assert.ok(gl.gasLiftDesign !== undefined);
    assert.ok(gl.gasLiftDesign.optimalGlrScfStb > wells[2]!.gorScfStb * (1 - wells[2]!.waterCut));
    assert.ok(gl.gasLiftDesign.injectionGasMscfd > 0);
    assert.ok(gl.gasLiftDesign.valveDepthFt > 0 && gl.gasLiftDesign.valveDepthFt < wells[2]!.tvdFt);
    assert.ok(gl.gasLiftDesign.flowingBhpPsi < wells[2]!.reservoirPressurePsi);
    assert.match(gl.vfpprodSnippet, /VFPPROD/);
    assert.match(gl.vfpprodSnippet, /'GLR'/);

    // Sustained high pressure keeps natural-flow well with liftOnsetYear === null
    const sustained = designArtificialLift([wells[0]!], [4600, 4500, 4400]);
    assert.equal(sustained[0]!.liftOnsetYear, null);
  });

  test("analyzeSurfaceNetworkBottlenecks identifies choked flowline & computes debottlenecking uplift", () => {
    const nxPath = path.join(REPO_ROOT, "languages/nexus/examples/02-gas-condensate-manifold/network.nx");
    const source = fs.readFileSync(nxPath, "utf-8");
    const nexusDeck = parseNexus(source, nxPath);

    const report = analyzeSurfaceNetworkBottlenecks(nexusDeck, { totalDays: 180, stepDays: 30 });

    assert.equal(report.converged, true);
    assert.ok(report.maxNodalResidual <= 1e-4, `Residual too high: ${report.maxNodalResidual}`);
    assert.ok(report.totalOilRateBpd > 0);
    assert.equal(report.bottleneckConnections.length, nexusDeck.network.connections.length);

    // Must be sorted descending by pressureDropPsi
    for (let i = 1; i < report.bottleneckConnections.length; i++) {
      assert.ok(
        report.bottleneckConnections[i - 1]!.pressureDropPsi >= report.bottleneckConnections[i]!.pressureDropPsi - 1e-6,
      );
    }

    const top = report.bottleneckConnections[0]!;
    assert.ok(top.pressureDropPsi > 0);
    assert.ok(top.flowRateBpd > 0);
    assert.ok(top.utilizationRatio > 0);
    assert.ok(report.upliftPotentialBpd >= 0);

    // Custom heavily choked trunkline deck -> TRUNK must be #1 bottleneck with significant uplift
    const chokedDeckSource = `TITLE Choked Trunkline Test
ENGLISH
GRID 4 4 2
DX CON 400.0
DY CON 400.0
DZ CON 50.0
PORO CON 0.20
PERMX CON 150.0
PERMY CON 150.0
PERMZ CON 30.0
PRESSURE CON 4500.0
SW CON 0.20

WELLSPEC P1
  IW JW L RADW SKIN WI
  2 2 1 0.25 0.0 40.0
ENDWELLSPEC

WELLSPEC P2
  IW JW L RADW SKIN WI
  3 3 1 0.25 0.0 40.0
ENDWELLSPEC

NODES
  NAME   TYPE      DEPTH PFIXED
  WH1    WELLHEAD  0.0   NA
  WH2    WELLHEAD  0.0   NA
  MAN    MANIFOLD  0.0   NA
  SEP    SEPARATOR 0.0   250.0
ENDNODES

CONNS
  NAME   NODEIN NODEOUT DIAM LENGTH  ROUGH   CHOKE
  FL1    WH1    MAN     6.0  1000.0  0.00015 NA
  FL2    WH2    MAN     6.0  1000.0  0.00015 NA
  TRUNK  MAN    SEP     2.5  8000.0  0.00015 1.55
ENDCONNS

WELLHEAD
  WELL NODE
  P1   WH1
  P2   WH2
ENDWELLHEAD

TIME 30 60 90
END
`;
    const chokedDeck = parseNexus(chokedDeckSource);
    const chokedReport = analyzeSurfaceNetworkBottlenecks(chokedDeck);
    assert.equal(chokedReport.converged, true);
    assert.equal(chokedReport.bottleneckConnections[0]!.name, "TRUNK");
    assert.ok(chokedReport.upliftPotentialBpd > 100.0);
  });
});
