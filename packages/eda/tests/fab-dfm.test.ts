// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FAB_PROFILES, getFabProfile, runFabDfmAudit, type FabProfileId } from "../src/ecad/engine/fab-dfm.js";
import type { PCBLayout } from "../src/ecad/gerber.js";

function makeBaseCleanLayout(): PCBLayout {
  return {
    outline: {
      vertices: [
        [0, 0],
        [40, 0],
        [40, 30],
        [0, 30],
      ],
    },
    traces: [
      {
        start: [10, 15],
        end: [20, 15],
        width: 0.25,
        layer: "TopCopper",
        net: "SIG1",
      },
      {
        start: [20, 15],
        end: [20, 20],
        width: 0.25,
        layer: "TopCopper",
        net: "SIG1",
      },
      {
        start: [10, 18],
        end: [20, 18],
        width: 0.25,
        layer: "BottomCopper",
        net: "GND",
      },
      {
        start: [20, 18],
        end: [20, 22],
        width: 0.25,
        layer: "BottomCopper",
        net: "GND",
      },
    ],
    pads: [
      {
        center: [10, 15],
        shape: "rect",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "TopCopper",
        net: "SIG1",
        component: "R1",
      },
      {
        center: [20, 20],
        shape: "rect",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "TopCopper",
        net: "SIG1",
        component: "C1",
      },
      {
        center: [10, 18],
        shape: "rect",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "BottomCopper",
        net: "GND",
        component: "R1",
      },
      {
        center: [20, 22],
        shape: "rect",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "BottomCopper",
        net: "GND",
        component: "C1",
      },
    ],
    vias: [
      {
        center: [28, 15],
        drill: 0.35,
        annularRing: 0.15,
        net: "SIG1",
      },
    ],
    netlist: {
      nets: [
        {
          id: "SIG1",
          pins: [
            { name: "R1.1", component: "R1", localName: "1" },
            { name: "C1.1", component: "C1", localName: "1" },
          ],
        },
        {
          id: "GND",
          pins: [
            { name: "R1.2", component: "R1", localName: "2" },
            { name: "C1.2", component: "C1", localName: "2" },
          ],
        },
      ],
      components: [
        {
          name: "R1",
          pins: ["1", "2"],
          placement: { footprint: "Resistor_SMD:R_0603", layer: "TopCopper", x: 10, y: 16.5, angle: 0 },
        },
        {
          name: "C1",
          pins: ["1", "2"],
          placement: { footprint: "Capacitor_SMD:C_0603", layer: "TopCopper", x: 20, y: 21, angle: 0 },
        },
      ],
      totalPins: 4,
      totalConnections: 2,
    },
  };
}

describe("Fab-Calibrated DFM/DFA Rulepacks", () => {
  it("exposes all 7 calibrated fab profiles via FAB_PROFILES and getFabProfile", () => {
    const expectedIds: FabProfileId[] = [
      "jlcpcb-standard-2l",
      "jlcpcb-standard-4l",
      "jlcpcb-hdi",
      "pcbway-standard",
      "sierra-proto",
      "oshpark-2l",
      "eurocircuits-std",
    ];
    for (const id of expectedIds) {
      const profile = getFabProfile(id);
      assert.equal(profile.id, id);
      assert.equal(FAB_PROFILES[id], profile);
      assert.equal(profile.rules.checkAcidTraps, true);
      assert.equal(profile.rules.checkCopperBalance, true);
      assert.equal(profile.rules.checkTombstoning, true);
      assert.equal(profile.rules.checkReflowShadowing, true);
    }
  });

  it("passes a clean board with passed === true and fabReadinessScore >= 95", () => {
    const layout = makeBaseCleanLayout();
    const report = runFabDfmAudit(layout, { profileId: "jlcpcb-standard-2l" });

    assert.equal(report.profileId, "jlcpcb-standard-2l");
    assert.equal(report.passed, true);
    assert.equal(report.errorCount, 0);
    assert.ok(report.fabReadinessScore >= 95, `Expected score >= 95, got ${report.fabReadinessScore}`);
    assert.equal(report.estimatedTier, "standard");
    assert.equal(report.costCliffTriggers.length, 0);
  });

  it("detects under-width trace with widen_trace fixProposal and acute acid trap (<90 deg)", () => {
    const layout = makeBaseCleanLayout();
    // Replace SIG1 traces with an under-width 0.08mm trace forming an acute 45 deg bend at (18, 15)
    layout.traces = [
      {
        start: [10, 15],
        end: [18, 15],
        width: 0.08,
        layer: "TopCopper",
        net: "SIG1",
      },
      {
        start: [18, 15],
        end: [14, 18],
        width: 0.08,
        layer: "TopCopper",
        net: "SIG1",
      },
      {
        start: [14, 18],
        end: [20, 20],
        width: 0.25,
        layer: "TopCopper",
        net: "SIG1",
      },
      ...layout.traces.filter((t) => t.net === "GND"),
    ];

    const report = runFabDfmAudit(layout, { profileId: "jlcpcb-standard-2l" });
    assert.equal(report.passed, false);

    const traceWidthFinding = report.findings.find(
      (f) => f.rule === "min-trace-width" && f.fixProposal.type === "widen_trace",
    );
    assert.ok(traceWidthFinding, "Expected min-trace-width finding with widen_trace fixProposal");
    assert.equal(traceWidthFinding.severity, "error");
    assert.equal(traceWidthFinding.fixProposal.params["targetWidthMm"], 0.127);

    const acidTrapFinding = report.findings.find((f) => f.rule === "acid-trap");
    assert.ok(acidTrapFinding, "Expected acid-trap finding for < 90 degree bend");
    assert.equal(acidTrapFinding.category, "fab_dfm");
  });

  it("detects VIPPO (via inside SMD pad) with move_via_out_of_pad fixProposal", () => {
    const layout = makeBaseCleanLayout();
    layout.vias.push({
      center: [10.1, 15.1], // inside R1 pad at [10, 15] (1.0 x 1.0mm)
      drill: 0.3,
      annularRing: 0.12,
      net: "SIG1",
    });

    const stdReport = runFabDfmAudit(layout, { profileId: "jlcpcb-standard-2l" });
    const vippoFinding = stdReport.findings.find(
      (f) => f.rule === "via-in-pad" && f.fixProposal.type === "move_via_out_of_pad",
    );
    assert.ok(vippoFinding, "Expected via-in-pad finding with move_via_out_of_pad");
    assert.equal(vippoFinding.fixProposal.params["padCenterX"], 10);
    assert.equal(vippoFinding.fixProposal.params["padCenterY"], 15);
    assert.equal(vippoFinding.fixProposal.params["padWidth"], 1.0);
    assert.equal(vippoFinding.fixProposal.params["padHeight"], 1.0);
    assert.equal(vippoFinding.fixProposal.params["viaX"], 10.1);
    assert.equal(vippoFinding.fixProposal.params["viaY"], 15.1);
    assert.ok(stdReport.costCliffTriggers.some((t) => t.includes("vippo")));
    assert.equal(stdReport.estimatedTier, "hdi");

    const hdiReport = runFabDfmAudit(layout, { profileId: "jlcpcb-hdi" });
    const hdiVippoWarning = hdiReport.findings.find((f) => f.rule === "via-in-pad");
    assert.equal(hdiVippoWarning, undefined, "HDI profile supporting VIPPO should not warn on via-in-pad");
  });

  it("detects high drill aspect ratio, drill-to-drill, and drill-to-copper violations", () => {
    const layout = makeBaseCleanLayout();
    layout.vias = [
      // Aspect ratio: 2.4 / 0.25 = 9.6 > 8 (maxDrillAspectRatio on jlcpcb-standard-2l)
      {
        center: [25, 10],
        drill: 0.25,
        annularRing: 0.15,
        net: "SIG1",
      },
      // Close second via: center dist = 0.45mm, radii = 0.125 + 0.15 = 0.275 -> wall-to-wall = 0.175mm < 0.5mm
      {
        center: [25.45, 10],
        drill: 0.3,
        annularRing: 0.15,
        net: "SIG1",
      },
      // Via close to unrelated GND pad at [20, 22] (width=1.0 -> right edge 20.5)
      // Via center at [20.7, 22], drill=0.3 (r=0.15) -> drill wall at 20.55 -> dist to pad = 0.05 < 0.25mm
      {
        center: [20.75, 22],
        drill: 0.3,
        annularRing: 0.15,
        net: "SIG1",
      },
    ];

    const report = runFabDfmAudit(layout, {
      profileId: "jlcpcb-standard-2l",
      boardThicknessMm: 2.4,
    });

    assert.equal(report.passed, false);

    const aspectFinding = report.findings.find(
      (f) => f.rule === "max-drill-aspect-ratio" && f.fixProposal.type === "enlarge_drill",
    );
    assert.ok(aspectFinding, "Expected drill aspect ratio error with enlarge_drill fixProposal");
    assert.equal(aspectFinding.severity, "error");

    const drillToDrillFinding = report.findings.find(
      (f) => f.rule === "min-drill-to-drill" && f.fixProposal.type === "nudge_clearance",
    );
    assert.ok(drillToDrillFinding, "Expected drill-to-drill error with nudge_clearance fixProposal");
    assert.equal(drillToDrillFinding.severity, "error");

    const drillToCopperFinding = report.findings.find(
      (f) => f.rule === "min-drill-to-copper" && f.fixProposal.type === "nudge_clearance",
    );
    assert.ok(drillToCopperFinding, "Expected drill-to-copper error with nudge_clearance fixProposal");
    assert.equal(drillToCopperFinding.severity, "error");
  });

  it("detects MLCC and BGA near board edge (vScoreMlccKeepoutMm) with move_component_from_edge", () => {
    const layout = makeBaseCleanLayout();
    layout.netlist.components.push(
      {
        name: "C2",
        pins: ["1", "2"],
        placement: { footprint: "Capacitor_SMD:C_0805", layer: "TopCopper", x: 1.0, y: 15, angle: 0 },
      },
      {
        name: "C3",
        pins: ["1", "2"],
        placement: { footprint: "Capacitor_SMD:CP_Elec_6.3x5.4", layer: "TopCopper", x: 1.0, y: 20, angle: 0 },
      },
      {
        name: "U2",
        pins: ["A1", "A2"],
        placement: { footprint: "Package_BGA:BGA-64_8x8mm", layer: "TopCopper", x: 38.5, y: 15, angle: 0 },
      },
    );

    const report = runFabDfmAudit(layout, { profileId: "jlcpcb-standard-2l" }); // keepout = 2.5mm
    const edgeFindings = report.findings.filter(
      (f) => f.rule === "depanelization-edge-keepout" && f.fixProposal.type === "move_component_from_edge",
    );

    const c2Finding = edgeFindings.find((f) => f.fixProposal.params["refDes"] === "C2");
    assert.ok(c2Finding, "Expected MLCC C2 within 2.5mm of board edge to be flagged");
    assert.equal(c2Finding.fixProposal.params["requiredKeepoutMm"], 2.5);
    assert.equal(c2Finding.fixProposal.params["currentEdgeDistMm"], 1);

    const u2Finding = edgeFindings.find((f) => f.fixProposal.params["refDes"] === "U2");
    assert.ok(u2Finding, "Expected BGA U2 within 2.5mm of board edge to be flagged");

    const c3Finding = edgeFindings.find((f) => f.fixProposal.params["refDes"] === "C3");
    assert.equal(c3Finding, undefined, "Electrolytic CP_Elec capacitor should not be flagged as MLCC");
  });

  it("detects cost-tier cliffs and bumps estimatedTier from standard", () => {
    const layout = makeBaseCleanLayout();
    // 0.11mm trace is below pcbway-standard minStandardTraceMm (0.15mm) and jlcpcb-standard-2l (0.127mm),
    // yet >= 0.09mm so it bumps to "advanced" (unless 6+ layers / VIPPO / <0.09mm)
    layout.traces[0]!.width = 0.11;

    const report = runFabDfmAudit(layout, {
      profileId: "jlcpcb-standard-4l",
      layerCount: 6,
    });

    assert.ok(report.costCliffTriggers.length >= 2, "Expected trace-width and layer-count cost cliffs");
    assert.ok(
      report.costCliffTriggers.some((t) => t.startsWith("trace-width:")),
      "Expected trace-width cost cliff trigger",
    );
    assert.ok(
      report.costCliffTriggers.some((t) => t.startsWith("layers:")),
      "Expected layer-count cost cliff trigger",
    );
    assert.equal(report.estimatedTier, "hdi");

    // 2-layer board with 0.11mm trace on jlcpcb-standard-2l -> "advanced"
    const layoutAdv = makeBaseCleanLayout();
    layoutAdv.traces[0]!.width = 0.11;
    const advReport = runFabDfmAudit(layoutAdv, { profileId: "jlcpcb-standard-2l" });
    assert.equal(advReport.estimatedTier, "advanced");
    assert.ok(advReport.costCliffTriggers.some((t) => t.startsWith("trace-width:")));
  });

  it("audits CPL rotation offsets for SOT-23, QFN, and LQFP footprints", () => {
    const layout = makeBaseCleanLayout();
    layout.netlist.components.push(
      {
        name: "Q1",
        pins: ["1", "2", "3"],
        placement: { footprint: "Package_TO_SOT_SMD:SOT-23", layer: "TopCopper", x: 15, y: 10, angle: 0 },
      },
      {
        name: "U1",
        pins: ["1", "2"],
        placement: { footprint: "Package_DFN_QFN:QFN-32-1EP_5x5mm", layer: "TopCopper", x: 25, y: 20, angle: 90 },
      },
      {
        name: "U3",
        pins: ["1", "2"],
        placement: null, // footprint provided via BOM
      },
    );
    layout.bom = {
      U3: {
        refDes: "U3",
        footprint: "Package_QFP:LQFP-48_7x7mm",
      },
    };

    const report = runFabDfmAudit(layout, { profileId: "jlcpcb-standard-2l" });

    assert.equal(report.cplCorrections.length, 3);
    const q1 = report.cplCorrections.find((c) => c.refDes === "Q1");
    const u1 = report.cplCorrections.find((c) => c.refDes === "U1");
    const u3 = report.cplCorrections.find((c) => c.refDes === "U3");

    assert.equal(q1?.recommendedOffsetDeg, 180);
    assert.equal(u1?.recommendedOffsetDeg, 270);
    assert.equal(u3?.recommendedOffsetDeg, 270);

    const cplFindings = report.findings.filter(
      (f) => f.category === "cpl_orientation" && f.fixProposal.type === "rotate_cpl_offset",
    );
    assert.equal(cplFindings.length, 3);
    const u1Finding = cplFindings.find((f) => f.fixProposal.params["refDes"] === "U1");
    assert.equal(u1Finding?.fixProposal.params["correctedAngleDeg"], 0); // (90 + 270) % 360
  });
});
