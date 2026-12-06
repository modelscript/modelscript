// SPDX-License-Identifier: AGPL-3.0-or-later

import { McuFirmwareSimulator, generatePcbEnclosure, type PCBLayout } from "@modelscript/eda/ecad";
import type { FabQuoteComparison } from "@modelscript/kicad/live-providers";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_FIRMWARE_SKETCH,
  PcbCollabTimeMachineBar,
  PcbEnclosureAndOrderDrawer,
  PcbFirmwareLabPanel,
  PcbStudioOverlay,
  PcbSynthesizerDrawer,
  createCollabSessionFromLayout,
  createDefaultFirmwareDemoLayout,
  createEmptyFallbackPcbLayout,
  createInitialStudioState,
  formatQuoteSummaryRows,
  renderOledPixelsToRgba,
  type PcbStudioTab,
} from "../src/internal/PcbStudioPanels.js";

function makeSampleLayout(): PCBLayout {
  return {
    outline: {
      vertices: [
        [0, 0],
        [45, 0],
        [45, 35],
        [0, 35],
      ],
    },
    stackup: [
      { name: "TopCopper", type: "CONDUCTOR", sequence: 1, side: "TOP", thicknessMm: 0.035, material: "Copper" },
      { name: "BottomCopper", type: "CONDUCTOR", sequence: 2, side: "BOTTOM", thicknessMm: 0.035, material: "Copper" },
    ],
    netlist: {
      components: [
        {
          name: "U1",
          pins: ["1", "2"],
          placement: { footprint: "Package_QFP:TQFP-32", layer: "TopCopper", x: 20, y: 18, angle: 0 },
        },
        {
          name: "J1",
          pins: ["1", "2"],
          placement: { footprint: "Connector_USB:USB_C_Receptacle", layer: "TopCopper", x: 3, y: 18, angle: 0 },
        },
      ],
      nets: [
        {
          id: "VCC",
          pins: [
            { name: "U1.1", component: "U1", localName: "1" },
            { name: "J1.1", component: "J1", localName: "1" },
          ],
        },
      ],
      totalPins: 4,
      totalConnections: 1,
    },
    pads: [
      {
        center: [20, 18],
        shape: "rect",
        width: 1,
        height: 1,
        drill: 0,
        layer: "TopCopper",
        net: "VCC",
        component: "U1",
      },
      {
        center: [3, 18],
        shape: "rect",
        width: 1.5,
        height: 1.5,
        drill: 0,
        layer: "TopCopper",
        net: "VCC",
        component: "J1",
      },
    ],
    traces: [
      {
        start: [3, 18],
        end: [20, 18],
        width: 0.25,
        layer: "TopCopper",
        net: "VCC",
      },
    ],
    vias: [],
  };
}

describe("PcbStudioPanels — Exports & Pure Helpers", () => {
  it("exports all required React components and helper functions", () => {
    assert.equal(typeof PcbSynthesizerDrawer, "function");
    assert.equal(typeof PcbCollabTimeMachineBar, "function");
    assert.equal(typeof PcbFirmwareLabPanel, "function");
    assert.equal(typeof PcbEnclosureAndOrderDrawer, "function");
    assert.equal(typeof PcbStudioOverlay, "function");

    assert.equal(typeof createInitialStudioState, "function");
    assert.equal(typeof renderOledPixelsToRgba, "function");
    assert.equal(typeof formatQuoteSummaryRows, "function");
    assert.equal(typeof createCollabSessionFromLayout, "function");
  });

  it("createInitialStudioState produces valid defaults and respects overrides", () => {
    const def = createInitialStudioState();
    assert.equal(def.activeTab, "synthesize");
    assert.ok(def.synthesizer.prompt.length > 0);
    assert.equal(def.synthesizer.includeEnclosure, true);
    assert.equal(def.synthesizer.includeQuote, true);
    assert.equal(def.firmware.sketch, DEFAULT_FIRMWARE_SKETCH);
    assert.equal(def.enclosure.wallThicknessMm, 2.0);
    assert.equal(def.enclosure.includeLid, true);
    assert.equal(def.enclosure.autoPortCutouts, true);
    assert.equal(def.enclosure.quantity, 5);
    assert.equal(def.enclosure.orderVendor, "jlcpcb");

    const tab: PcbStudioTab = "firmware";
    const custom = createInitialStudioState({
      defaultTab: tab,
      initialPrompt: "Custom CAN bus node",
      initialDatasheetText: "MPN: TCAN1051",
      initialSketch: "void setup() {} void loop() {}",
    });
    assert.equal(custom.activeTab, "firmware");
    assert.equal(custom.synthesizer.prompt, "Custom CAN bus node");
    assert.equal(custom.synthesizer.datasheetText, "MPN: TCAN1051");
    assert.equal(custom.firmware.sketch, "void setup() {} void loop() {}");
  });

  it("renderOledPixelsToRgba maps 1-bit pixel buffer to RGBA Uint8ClampedArray", () => {
    const pixels = new Uint8Array(128 * 64);
    pixels[0] = 1; // (0, 0) ON
    pixels[128 * 10 + 25] = 1; // (25, 10) ON

    const rgba = renderOledPixelsToRgba(pixels, 128, 64, {
      fgRgba: [10, 200, 255, 255],
      bgRgba: [1, 2, 3, 255],
    });
    assert.ok(rgba instanceof Uint8ClampedArray);
    assert.equal(rgba.length, 128 * 64 * 4);

    // Pixel (0, 0) -> foreground
    assert.deepEqual([rgba[0], rgba[1], rgba[2], rgba[3]], [10, 200, 255, 255]);
    // Pixel (1, 0) -> background
    assert.deepEqual([rgba[4], rgba[5], rgba[6], rgba[7]], [1, 2, 3, 255]);
    // Pixel (25, 10) -> foreground
    const idx = (128 * 10 + 25) * 4;
    assert.deepEqual([rgba[idx], rgba[idx + 1], rgba[idx + 2], rgba[idx + 3]], [10, 200, 255, 255]);

    // Handles short/truncated buffer without throwing
    const shortRgba = renderOledPixelsToRgba(new Uint8Array([1]), 4, 2);
    assert.equal(shortRgba.length, 4 * 2 * 4);
    assert.equal(shortRgba[3], 255);
    assert.equal(shortRgba[7], 255);
  });

  it("formatQuoteSummaryRows formats multi-vendor quotes with cheapest/fastest flags", () => {
    const comparison: FabQuoteComparison = {
      boardWidthMm: 45,
      boardHeightMm: 35,
      areaCm2: 15.75,
      layerCount: 2,
      quantity: 5,
      cheapestVendor: "jlcpcb",
      fastestVendor: "jlcpcb",
      quotes: [
        {
          vendor: "jlcpcb",
          available: true,
          pcbCostUsd: 2.0,
          assemblySetupFeeUsd: 8.05,
          componentBomCostUsd: 1.45,
          extendedFeederFeeUsd: 3.0,
          shippingEstimateUsd: 16.5,
          totalCostUsd: 31.0,
          unitCostUsd: 6.2,
          leadTimeDays: 7,
          currency: "USD",
          source: "heuristic",
        },
        {
          vendor: "pcbway",
          available: true,
          pcbCostUsd: 5.0,
          assemblySetupFeeUsd: 30.0,
          componentBomCostUsd: 1.45,
          extendedFeederFeeUsd: 0,
          shippingEstimateUsd: 21.0,
          totalCostUsd: 57.45,
          unitCostUsd: 11.49,
          leadTimeDays: 9,
          currency: "USD",
          source: "heuristic",
        },
        {
          vendor: "oshpark",
          available: false,
          reason: "Bare PCB only",
          pcbCostUsd: 24.41,
          assemblySetupFeeUsd: 0,
          componentBomCostUsd: 0,
          extendedFeederFeeUsd: 0,
          shippingEstimateUsd: 0,
          totalCostUsd: 0,
          unitCostUsd: 0,
          leadTimeDays: 12,
          currency: "USD",
          source: "heuristic",
        },
      ],
    };

    const rows = formatQuoteSummaryRows(comparison);
    assert.equal(rows.length, 3);

    const jlc = rows[0]!;
    assert.equal(jlc.vendorLabel, "JLCPCB");
    assert.equal(jlc.pcbCostLabel, "$2.00");
    assert.equal(jlc.assemblyCostLabel, "$12.50");
    assert.equal(jlc.shippingLabel, "$16.50");
    assert.equal(jlc.totalCostLabel, "$31.00");
    assert.equal(jlc.unitCostLabel, "$6.20 / ea");
    assert.equal(jlc.leadTimeLabel, "7 days");
    assert.equal(jlc.isCheapest, true);
    assert.equal(jlc.isFastest, true);

    const osh = rows[2]!;
    assert.equal(osh.vendorLabel, "OSH Park");
    assert.equal(osh.available, false);
    assert.equal(osh.totalCostLabel, "N/A");
    assert.equal(osh.unitCostLabel, "N/A");
    assert.equal(osh.isCheapest, false);
    assert.equal(osh.reason, "Bare PCB only");
  });

  it("createCollabSessionFromLayout initializes presence, comments, snapshots, diff, and rollback", () => {
    const layout = makeSampleLayout();
    const session = createCollabSessionFromLayout(layout, "peer-alice", "Alice");

    const peers = session.getActivePeers();
    assert.equal(peers.length, 1);
    assert.equal(peers[0]!.peerId, "peer-alice");
    assert.equal(peers[0]!.displayName, "Alice");

    const initialSnapshots = session.listSnapshots();
    assert.equal(initialSnapshots.length, 1);
    assert.equal(initialSnapshots[0]!.label, "Initial state");

    session.moveComponent("U1", 28, 22, 90);
    const cmt = session.addComment({
      xMm: 28,
      yMm: 22,
      layer: "F.Cu",
      refDes: "U1",
      text: "Check decoupling cap clearance",
    });
    assert.equal(cmt.resolved, false);
    session.resolveComment(cmt.id, true);
    assert.equal(session.getComments()[0]!.resolved, true);

    const snap2 = session.createSnapshot("Moved U1");
    const diff = session.diffSnapshots(initialSnapshots[0]!.id, snap2.id);
    assert.equal(diff.movedComponents.length, 1);
    assert.equal(diff.movedComponents[0]!.refDes, "U1");
    assert.equal(diff.addedComments, 1);

    const rolled = session.rollbackToSnapshot(initialSnapshots[0]!.id);
    const u1 = rolled.layout.netlist.components.find((c) => c.name === "U1");
    assert.equal(u1?.placement?.x, 20);
    assert.equal(u1?.placement?.y, 18);

    // Also works with null layout fallback
    const fallbackSession = createCollabSessionFromLayout(null);
    assert.equal(fallbackSession.listSnapshots().length, 1);
  });

  it("integrates default firmware demo layout with McuFirmwareSimulator & OLED RGBA rendering", () => {
    const demoLayout = createDefaultFirmwareDemoLayout();
    const sim = new McuFirmwareSimulator(demoLayout);
    sim.loadArduinoSketch(DEFAULT_FIRMWARE_SKETCH);
    const tick1 = sim.step(1);

    assert.equal(sim.getPrimaryMcuRefDes(), "U1");
    assert.equal(tick1.leds.length, 1);
    assert.equal(tick1.leds[0]!.on, true);
    assert.equal(tick1.buttons.length, 1);
    assert.ok(tick1.oled);
    assert.ok(tick1.oled.textLines.includes("MODELSCRIPT LAB"));

    const rgba = renderOledPixelsToRgba(tick1.oled.pixels, tick1.oled.width, tick1.oled.height);
    assert.equal(rgba.length, 128 * 64 * 4);
    // At least some pixels should be lit from text rendering
    let litCount = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i] !== 8) litCount++;
    }
    assert.ok(litCount > 0);
  });

  it("generates a 3D enclosure cleanly from createEmptyFallbackPcbLayout", () => {
    const layout = createEmptyFallbackPcbLayout(40, 30);
    const enc = generatePcbEnclosure(layout, { wallThicknessMm: 2, includeLid: true });
    assert.ok(enc.stepEnclosure.includes("ISO-10303-21"));
    assert.equal(enc.clearanceReport.isCompliant, true);
  });
});
