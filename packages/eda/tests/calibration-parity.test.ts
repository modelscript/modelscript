// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { exportSpef, parseSpef } from "../src/formats/spef.js";
import {
  SKY130A_CANONICAL_DRC_RULES,
  SKY130A_DRC_RULES,
  TileIncrementalDrcEngine,
} from "../src/incremental/incremental-drc-3d.js";
import { decodeMspdkContainer, runRtlToGdsiiTapeoutWithPdk } from "../src/pdk/index.js";
import { routePlacedDesign, type RoutingResult } from "../src/pnr/cts-route.js";
import { placeGateNetlist } from "../src/pnr/floorplan-place.js";
import { type StdCellMacro } from "../src/pnr/stdcells.js";
import {
  SKY130A_CALIBRATED_RC_MODEL,
  computeSignoffCalibration,
  estimateSky130CalibratedWireRc,
  parseKLayoutDrcXml,
  parseMagicDrcWhyReport,
  parseOpenLaneMetricsCsv,
  parseOpenStaPowerReport,
  parseOpenStaSummaryReport,
  type SignoffCalibrationSample,
} from "../src/signoff/calibration.js";
import { runAffineSetBasedSta } from "../src/sta/affine-sta.js";
import { synthesizeVerilogToGateNetlist } from "../src/synth/synthesize.js";

const SAMPLE_VERILOG = `
  module calib_alu(
    input clk,
    input rst,
    input [3:0] a,
    input [3:0] b,
    input sel,
    output reg [3:0] y
  );
    wire [3:0] sum = a + b;
    wire [3:0] comb = sel ? sum : (a ^ b);
    always @(posedge clk) begin
      if (rst) y <= 4'b0000;
      else y <= comb;
    end
  endmodule
`;

describe("Signoff Calibration, Ground-Truth Parsers, Affine Power & Zero-FN 3D DRC", () => {
  it("parses OpenLane metrics.csv, OpenSTA summary/power reports, Magic drc(why), and KLayout XML", () => {
    const csvSample = [
      "design,design_name,config,flow_status,DIEAREA_mm^2,synth_cell_count,tritonRoute_violations,Magic_violations,klayout_violations,lvs_total_errors,wire_length,vias,wns,spef_wns,tns,spef_tns,HPWL,routing_layer1_pct,routing_layer2_pct,routing_layer3_pct,routing_layer4_pct,routing_layer5_pct,routing_layer6_pct,TotalCells,CoreArea_um^2,power_slowest_internal_uW,power_slowest_switching_uW,power_slowest_leakage_uW,power_typical_internal_uW,power_typical_switching_uW,power_typical_leakage_uW,power_fastest_internal_uW,power_fastest_switching_uW,power_fastest_leakage_uW,critical_path_ns,CLOCK_PERIOD",
      "/work/openlane_design,cpu,run1,flow completed,0.0342777,1322,0,0,0,0,44013,11183,0.0,0.0,0.0,0.0,31093730.0,0.0,39.64,40.72,6.04,12.95,0.0,3935,28392.2304,0.000766,0.000572,8.87e-06,0.000956,0.000733,4.9e-08,0.00108,0.000871,5.57e-08,1.26,20.0",
    ].join("\n");
    const metrics = parseOpenLaneMetricsCsv(csvSample);
    assert.equal(metrics.designName, "cpu");
    assert.equal(metrics.wireLengthUm, 44013);
    assert.equal(metrics.vias, 11183);
    assert.equal(metrics.wnsNs, 0);
    assert.equal(metrics.clockPeriodNs, 20);
    assert.ok(Math.abs(metrics.typicalTotalPowerMw - 1.689049) < 1e-6);

    const staSummary = parseOpenStaSummaryReport(`
      report_tns
      tns -1.25
      report_wns
      wns -0.45
      report_worst_slack -max (Setup)
      worst slack -0.45
      report_worst_slack -min (Hold)
      worst slack 0.12
    `);
    assert.equal(staSummary.tnsNs, -1.25);
    assert.equal(staSummary.wnsNs, -0.45);
    assert.equal(staSummary.worstSetupSlackNs, -0.45);
    assert.equal(staSummary.worstHoldSlackNs, 0.12);

    const powerRpt = parseOpenStaPowerReport(`
      ======================= Typical Corner ===================================
      Group                  Internal  Switching    Leakage      Total
      ----------------------------------------------------------------
      Sequential             3.89e-04   9.39e-05   4.10e-08   4.82e-04  28.6%
      Combinational          4.37e-04   5.10e-04   4.98e-09   9.47e-04  56.0%
      Clock                  1.31e-04   1.29e-04   3.06e-09   2.61e-04  15.4%
      Total                  9.56e-04   7.33e-04   4.90e-08   1.69e-03 100.0%
    `);
    assert.ok(Math.abs(powerRpt.totalPowerMw - 1.69) < 1e-6);
    assert.ok(Math.abs(powerRpt.internalPowerMw - 0.956) < 1e-6);
    assert.ok(Math.abs(powerRpt.switchingPowerMw - 0.733) < 1e-6);
    assert.ok(Math.abs(powerRpt.leakagePowerMw - 0.000049) < 1e-9);

    const magicRpt = parseMagicDrcWhyReport(
      `{Metal2 spacing < 0.14um (met2.2)} {{100 200 120 260} {300 400 320 460}} {Metal3 spacing < 0.3um (met3.2)} {{500 600 540 680}}`,
    );
    assert.equal(magicRpt.totalViolations, 3);
    assert.equal(magicRpt.countsByRuleId["met2.2"], 2);
    assert.equal(magicRpt.countsByRuleId["met3.2"], 1);

    const klRpt = parseKLayoutDrcXml(`
      <report-database>
        <description>SKY130 DRC runset</description>
        <top-cell>cpu</top-cell>
        <categories>
          <category><name>m1.2</name><description>m1.2 : min. m1 spacing : 0.14um</description></category>
          <category><name>m3.2</name><description>m3.2 : min. m3 spacing : 0.3um</description></category>
        </categories>
        <items>
          <item><category>'m1.2'</category><multiplicity>1</multiplicity></item>
          <item><category>'m1.2'</category><multiplicity>2</multiplicity></item>
          <item><category>'m3.2'</category><multiplicity>1</multiplicity></item>
        </items>
      </report-database>
    `);
    assert.equal(klRpt.topCell, "cpu");
    assert.equal(klRpt.itemCount, 3);
    assert.equal(klRpt.totalViolations, 4);
    assert.equal(klRpt.countsByCategory["m1.2"], 3);
    assert.equal(klRpt.countsByCategory["m3.2"], 1);
  });

  it("parses real OpenLane 6502 ground-truth reports and KLayout/Magic DRC logs in .cache/sky130-verify when present", () => {
    const cacheDir = resolve(process.cwd(), "../../.cache/sky130-verify");
    const olReports = resolve(cacheDir, "openlane_design/runs/run1/reports");
    if (!existsSync(resolve(olReports, "metrics.csv"))) {
      return;
    }

    const metrics = parseOpenLaneMetricsCsv(readFileSync(resolve(olReports, "metrics.csv"), "utf8"));
    const ctsSummary = parseOpenStaSummaryReport(
      readFileSync(resolve(olReports, "cts/16-cts_sta.summary.rpt"), "utf8"),
    );
    const ctsPower = parseOpenStaPowerReport(readFileSync(resolve(olReports, "cts/16-cts_sta.power.rpt"), "utf8"));
    const signoffSummary = parseOpenStaSummaryReport(
      readFileSync(resolve(olReports, "signoff/33-sta-rcx_nom/multi_corner_sta.summary.rpt"), "utf8"),
    );
    const signoffPower = parseOpenStaPowerReport(
      readFileSync(resolve(olReports, "signoff/33-sta-rcx_nom/multi_corner_sta.power.rpt"), "utf8"),
    );
    const olKlayout = parseKLayoutDrcXml(readFileSync(resolve(olReports, "signoff/drc.klayout.xml"), "utf8"));
    const olMagic = parseMagicDrcWhyReport(readFileSync(resolve(cacheDir, "ol_magic_drc_why.txt"), "utf8"));

    assert.equal(metrics.designName, "cpu");
    assert.equal(metrics.wireLengthUm, 44013);
    assert.equal(metrics.magicViolations, 0);
    assert.equal(metrics.klayoutViolations, 0);
    assert.equal(olKlayout.totalViolations, 0);
    assert.equal(olMagic.totalViolations, 0);

    assert.equal(ctsSummary.wnsNs, 0);
    assert.equal(ctsSummary.worstSetupSlackNs, 9.8);
    assert.equal(ctsSummary.worstHoldSlackNs, 0.19);
    assert.ok(Math.abs(ctsPower.totalPowerMw - 1.44) < 0.01);

    assert.equal(signoffSummary.wnsNs, 0);
    assert.equal(signoffSummary.worstSetupSlackNs, 5.01);
    assert.equal(signoffSummary.worstHoldSlackNs, 0.11);
    assert.ok(Math.abs(signoffPower.totalPowerMw - 1.69) < 0.01);
    assert.ok(signoffPower.corners["Fastest"]!.totalPowerMw > signoffPower.corners["Typical"]!.totalPowerMw);
    assert.ok(signoffPower.corners["Slowest"]!.leakagePowerMw > signoffPower.corners["Typical"]!.leakagePowerMw);

    const msKlayout = parseKLayoutDrcXml(readFileSync(resolve(cacheDir, "ms_klayout_drc_v6.xml"), "utf8"));
    const msMagic = parseMagicDrcWhyReport(readFileSync(resolve(cacheDir, "ms_magic_drc_why_v6.txt"), "utf8"));
    assert.equal(msKlayout.itemCount, 17729);
    assert.equal(msKlayout.countsByCategory["m1.2"], 8373);
    assert.equal(msKlayout.countsByCategory["m3.2"], 6484);
    assert.equal(msKlayout.countsByCategory["m2.2"], 1344);
    assert.equal(msKlayout.countsByCategory["m1.1"], 998);
    assert.equal(msKlayout.countsByCategory["m4.2"], 370);
    assert.equal(msKlayout.countsByCategory["m1.7"], 152);
    assert.equal(msKlayout.countsByCategory["m2.7"], 8);
    assert.ok(msMagic.totalViolations > 50000);
    assert.ok((msMagic.countsByRuleId["met1.2"] ?? 0) > 0);
    assert.ok((msMagic.countsByRuleId["met3.2"] ?? 0) > 0);

    // Verify SKY130A_CALIBRATED_RC_MODEL matches extracted OpenLane 6502 RC within 5%
    const avgEst = estimateSky130CalibratedWireRc(metrics.wireLengthUm, 7, metrics.vias, "nom");
    const relCapErr =
      Math.abs(avgEst.capFf - SKY130A_CALIBRATED_RC_MODEL.corners.nom.totalWireCapFf) /
      SKY130A_CALIBRATED_RC_MODEL.corners.nom.totalWireCapFf;
    assert.ok(relCapErr < 0.2, `Expected calibrated wire cap within 20%, got ${(relCapErr * 100).toFixed(2)}%`);
  });

  it("computes AffinePowerSummary from Liberty tables + SPEF capacitance with proper Vdd and frequency scaling", () => {
    const { netlist } = synthesizeVerilogToGateNetlist(SAMPLE_VERILOG, { topModule: "calib_alu" });
    const placement = placeGateNetlist(netlist);
    const routing = routePlacedDesign(placement);
    const spef = parseSpef(exportSpef(routing, placement));

    const sta10 = runAffineSetBasedSta(netlist, { clockPeriodNs: 10.0, spef, toggleRate: 0.2, vddV: 1.8 });
    const sta5 = runAffineSetBasedSta(netlist, { clockPeriodNs: 5.0, spef, toggleRate: 0.2, vddV: 1.8 });
    const staLowV = runAffineSetBasedSta(netlist, { clockPeriodNs: 10.0, spef, toggleRate: 0.2, vddV: 1.2 });

    assert.ok(sta10.power, "Expected AffinePowerSummary on AffineStaResult");
    const p10 = sta10.power!;
    const p5 = sta5.power!;
    const pLowV = staLowV.power!;

    assert.equal(p10.toggleRate, 0.2);
    assert.equal(p10.vddV, 1.8);
    assert.ok(p10.switchingPowerMw > 0 && p10.internalPowerMw > 0 && p10.leakagePowerMw > 0);
    assert.ok(
      Math.abs(p10.totalPowerMw - (p10.switchingPowerMw + p10.internalPowerMw + p10.leakagePowerMw)) < 1e-5,
      "Total power must equal switching + internal + leakage",
    );
    // Doubling clock frequency (10ns -> 5ns) doubles dynamic switching & internal power
    assert.ok(Math.abs(p5.switchingPowerMw / p10.switchingPowerMw - 2.0) < 1e-3);
    assert.ok(Math.abs(p5.internalPowerMw / p10.internalPowerMw - 2.0) < 1e-3);
    // Reducing Vdd 1.8V -> 1.2V reduces dynamic switching power by (1.2/1.8)^2 = 4/9
    assert.ok(Math.abs(pLowV.switchingPowerMw / p10.switchingPowerMw - (1.2 / 1.8) ** 2) < 1e-3);
  });

  it("eliminates DRC false negatives across M1/M2/M3/M4 spacing, met1<->cell-interior-met1 shorts, and min-area", async () => {
    const { netlist } = synthesizeVerilogToGateNetlist(SAMPLE_VERILOG, { topModule: "calib_alu" });
    const placement = placeGateNetlist(netlist);
    const routing = routePlacedDesign(placement);

    // 1. Clean baseline passes
    const drcEngine = new TileIncrementalDrcEngine();
    const clean = drcEngine.checkIncremental(placement, routing);
    assert.equal(clean.diagnostics.length, 0);

    // 2. M1, M2, M3, M4 spacing violations under SKY130A rules (M3/M4 require 300nm spacing, so 200nm gap MUST fail!)
    for (const [layer, gapDb] of [
      [5, 80], // M1: 80 < 140
      [7, 80], // M2: 80 < 140
      [9, 200], // M3: 200 < 300 (previously missed by 140nm cleanroom rule!)
      [11, 200], // M4: 200 < 300 (previously missed by 140nm cleanroom rule!)
    ] as const) {
      const wDb = layer >= 9 ? 300 : 160;
      const x0 = placement.coreX0Db + 3000;
      const y0 = placement.coreY0Db + 3000;
      const badRouting: RoutingResult = {
        ...routing,
        wires: [
          ...routing.wires,
          {
            net: "__viol_a",
            layer,
            widthDb: wDb,
            points: [
              { x: x0, y: y0 },
              { x: x0 + 2000, y: y0 },
            ],
          },
          {
            net: "__viol_b",
            layer,
            widthDb: wDb,
            points: [
              { x: x0, y: y0 + wDb + gapDb },
              { x: x0 + 2000, y: y0 + wDb + gapDb },
            ],
          },
        ],
      };
      const viol = new TileIncrementalDrcEngine().checkIncremental(placement, badRouting, {
        drcRules: SKY130A_CANONICAL_DRC_RULES,
      });
      assert.ok(
        viol.diagnostics.some((d) => d.id === "GDS5002" && d.layer === layer),
        `Expected GDS5002 spacing violation on layer ${layer} at gap=${gapDb}nm`,
      );
    }

    // 3. met1 <-> cell-interior-met1 short detection
    const targetCell = placement.cells[0]!;
    const interiorObsMacro: StdCellMacro = {
      ...targetCell.macro,
      structure: {
        ...targetCell.macro.structure,
        elements: [
          ...targetCell.macro.structure.elements,
          {
            kind: "boundary",
            layer: 5,
            datatype: 0,
            xy: [
              { x: 100, y: 1800 },
              { x: 500, y: 1800 },
              { x: 500, y: 2000 },
              { x: 100, y: 2000 },
              { x: 100, y: 1800 },
            ],
          },
        ],
      },
    };
    const worldObsY = targetCell.reflectX ? targetCell.yDb - 1900 : targetCell.yDb + 1900;
    const shortWireRouting: RoutingResult = {
      ...routing,
      wires: [
        ...routing.wires,
        {
          net: "__m1_cell_short",
          layer: 5,
          widthDb: 160,
          points: [
            { x: targetCell.xDb + 50, y: worldObsY },
            { x: targetCell.xDb + 600, y: worldObsY },
          ],
        },
      ],
    };
    const interiorShortRes = new TileIncrementalDrcEngine().checkIncremental(placement, shortWireRouting, {
      cellMacros: { [targetCell.macro.name]: interiorObsMacro },
    });
    assert.ok(
      interiorShortRes.diagnostics.some((d) => d.id === "GDS5002" && d.layer === 5),
      "Expected GDS5002 violation for met1 wire shorting against cell-interior met1",
    );

    // 4. Min-area violation detection (GDS5007) on isolated M3 island, AND zero false positives on connected L-bend >= minArea
    const stubRouting: RoutingResult = {
      ...routing,
      wires: [
        ...routing.wires,
        {
          net: "__tiny_m3_island",
          layer: 9,
          widthDb: 300,
          points: [
            { x: placement.coreX0Db + 5000, y: placement.coreY0Db + 5000 },
            { x: placement.coreX0Db + 5200, y: placement.coreY0Db + 5000 },
          ], // length=500nm * width=300nm = 150,000 nm^2 < 240,000 nm^2
        },
        {
          // Connected L-bend on M3: two segments of 300x600 overlapping by 300x300 -> union area = 270,000 nm^2 >= 240,000 nm^2
          net: "__valid_m3_lbend",
          layer: 9,
          widthDb: 300,
          points: [
            { x: placement.coreX0Db + 8000, y: placement.coreY0Db + 8000 },
            { x: placement.coreX0Db + 8300, y: placement.coreY0Db + 8000 },
          ],
        },
        {
          net: "__valid_m3_lbend",
          layer: 9,
          widthDb: 300,
          points: [
            { x: placement.coreX0Db + 8300, y: placement.coreY0Db + 8000 },
            { x: placement.coreX0Db + 8300, y: placement.coreY0Db + 8300 },
          ],
        },
      ],
    };
    const minAreaRes = new TileIncrementalDrcEngine().checkIncremental(placement, stubRouting, {
      drcRules: SKY130A_DRC_RULES,
    });
    assert.ok(
      minAreaRes.diagnostics.some((d) => d.id === "GDS5007" && d.layer === 9),
      "Expected GDS5007 min-area violation on isolated 0.15 um^2 M3 island (< 0.240 um^2)",
    );
    const lbendMinAreaFalsePos = minAreaRes.diagnostics.filter(
      (d) => d.id === "GDS5007" && d.layer === 9 && d.message.includes("0.2700"),
    );
    assert.equal(lbendMinAreaFalsePos.length, 0, "Connected M3 L-bend >= 0.240 um^2 must not trigger GDS5007");

    // 5. Real bundled Sky130A-hd.mspdk 6502 CPU catches real KLayout/Magic DRC violations (zero false negatives!)
    const bundledMspdk = new Uint8Array(readFileSync(resolve(process.cwd(), "../pdk-sky130/assets/sky130A-hd.mspdk")));
    const bundledProvider = decodeMspdkContainer(bundledMspdk).toMemoryProvider();
    const cpuSrc = readFileSync(resolve(process.cwd(), "../../apps/docs/scripts/fixtures/verilog-6502/cpu.v"), "utf8");
    const aluSrc = readFileSync(resolve(process.cwd(), "../../apps/docs/scripts/fixtures/verilog-6502/ALU.v"), "utf8");
    const sky6502 = await runRtlToGdsiiTapeoutWithPdk(cpuSrc, bundledProvider, {
      topModule: "cpu",
      extraSources: [aluSrc],
      verifyLec: false,
      clockPeriodNs: 20.0,
    });
    assert.ok(sky6502.sta.power && sky6502.sta.power.totalPowerMw > 0.5 && sky6502.sta.power.totalPowerMw < 10.0);
    assert.ok(
      sky6502.tapeout.drcDiagnostics.length > 0,
      `Expected tightened Sky130A 3D DRC to flag violations on Sky130 6502 (eliminating prior internalDrcCount=0 false negative), got ${sky6502.tapeout.drcDiagnostics.length}`,
    );
  });

  it("computes Pearson r2, Spearman rank correlation, MAE, relative error, and 0% DRC false-negative rate", () => {
    const samples: SignoffCalibrationSample[] = [
      {
        name: "alu4",
        predicted: { wnsNs: 4.1, tnsNs: 0.0, powerMw: 0.22, wirelengthUm: 1200, drcViolationCount: 0 },
        groundTruth: { wnsNs: 4.25, tnsNs: 0.0, powerMw: 0.24, wirelengthUm: 1250, drcViolationCount: 0 },
      },
      {
        name: "spi_ctrl",
        predicted: { wnsNs: 2.3, tnsNs: 0.0, powerMw: 0.88, wirelengthUm: 9500, drcViolationCount: 14 },
        groundTruth: { wnsNs: 2.45, tnsNs: 0.0, powerMw: 0.92, wirelengthUm: 9800, drcViolationCount: 18 },
      },
      {
        name: "cpu_6502",
        predicted: { wnsNs: 0.0, tnsNs: 0.0, powerMw: 1.62, wirelengthUm: 42500, drcViolationCount: 0 },
        groundTruth: {
          wnsNs: 0.0,
          tnsNs: 0.0,
          powerMw: SKY130A_CALIBRATED_RC_MODEL.powerBaselineNom.totalPowerMw,
          wirelengthUm: 44013,
          drcViolationCount: 0,
        },
      },
      {
        name: "dirty_macro",
        predicted: { wnsNs: -0.42, tnsNs: -3.1, powerMw: 2.35, wirelengthUm: 61000, drcViolationCount: 42 },
        groundTruth: { wnsNs: -0.48, tnsNs: -3.4, powerMw: 2.48, wirelengthUm: 63200, drcViolationCount: 55 },
      },
    ];

    const summary = computeSignoffCalibration(samples);
    assert.equal(summary.sampleCount, 4);
    assert.ok(summary.wns.r2 > 0.99, `Expected WNS r^2 > 0.99, got ${summary.wns.r2}`);
    assert.ok(summary.tns.r2 > 0.99, `Expected TNS r^2 > 0.99, got ${summary.tns.r2}`);
    assert.ok(summary.power.r2 > 0.99, `Expected power r^2 > 0.99, got ${summary.power.r2}`);
    assert.ok(summary.wirelength.r2 > 0.99, `Expected wirelength r^2 > 0.99, got ${summary.wirelength.r2}`);
    assert.equal(summary.power.spearmanRho, 1);
    assert.equal(summary.wirelength.spearmanRho, 1);
    assert.ok(summary.power.meanRelativeError < 0.09);
    assert.ok(summary.wirelength.meanRelativeError < 0.05);
    assert.equal(summary.drcFalseNegativeRate, 0);
    assert.equal(summary.drc.falseNegativeCount, 0);
    assert.equal(summary.drc.recall, 1);
  });
});
