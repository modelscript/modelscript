// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_DESIGN_RULES, runDRC, type DRCPad } from "../src/ecad/engine/drc.js";
import type { RenderTrace } from "../src/ecad/engine/renderer.js";

function runPadTraceDrc(pad: DRCPad, trace: RenderTrace) {
  return runDRC({
    pads: [pad],
    traces: [trace],
    vias: [],
    boardOutline: [],
    expectedNets: new Map(),
    rules: DEFAULT_DESIGN_RULES,
  });
}

describe("DRC fine-pitch rectangular pad clearance", () => {
  const qfnPad: DRCPad = {
    center: { x: 10, y: 10 },
    width: 0.25,
    height: 0.8,
    shape: "rect",
    layer: "F.Cu",
    netId: "PAD_NET",
    component: "U1",
    pinName: "1",
    selected: false,
  };

  const usbcPad: DRCPad = {
    center: { x: 20, y: 10 },
    width: 0.3,
    height: 1.0,
    shape: "rect",
    layer: "F.Cu",
    netId: "USBC_NET",
    component: "J1",
    pinName: "A1",
    selected: false,
  };

  const traceWidth = 0.15;
  const halfTrace = traceWidth / 2;

  it("passes when a trace runs parallel to an elongated QFN pad narrow edge clearing it by 0.15mm", () => {
    // Pad half-width hx = 0.125 (right edge x = 10.125), half-height hy = 0.4.
    // Trace centerline at x = 10.125 + halfTrace + 0.15 = 10.35.
    // Old isotropic check gave centerDist = 0.35 - 0.075 - 0.4 = -0.125 (< 0).
    const traceX = qfnPad.center.x + qfnPad.width / 2 + halfTrace + 0.15;
    const res = runPadTraceDrc(qfnPad, {
      points: [
        { x: traceX, y: 9.0 },
        { x: traceX, y: 11.0 },
      ],
      width: traceWidth,
      layer: "F.Cu",
      netId: "SIG",
      selected: false,
    });
    const errors = res.violations.filter((v) => v.rule === "copper-clearance");
    assert.equal(errors.length, 0, `Expected 0 clearance errors, got: ${JSON.stringify(errors)}`);
  });

  it("fails when a trace clears the elongated QFN pad by 0.10mm (< 0.127mm)", () => {
    const traceX = qfnPad.center.x + qfnPad.width / 2 + halfTrace + 0.1;
    const res = runPadTraceDrc(qfnPad, {
      points: [
        { x: traceX, y: 9.0 },
        { x: traceX, y: 11.0 },
      ],
      width: traceWidth,
      layer: "F.Cu",
      netId: "SIG",
      selected: false,
    });
    const errors = res.violations.filter((v) => v.rule === "copper-clearance");
    assert.ok(errors.length >= 1, "Expected copper-clearance violation at 0.10mm clearance");
  });

  it("fails when a trace is completely enclosed inside the QFN pad rectangle", () => {
    const res = runPadTraceDrc(qfnPad, {
      points: [
        { x: 10.0, y: 9.7 },
        { x: 10.0, y: 10.3 },
      ],
      width: traceWidth,
      layer: "F.Cu",
      netId: "SIG",
      selected: false,
    });
    const errors = res.violations.filter((v) => v.rule === "copper-clearance");
    assert.ok(errors.length >= 1, "Expected copper-clearance violation for trace enclosed inside QFN pad");
  });

  it("passes when a trace runs parallel to a single-row USB-C pad narrow edge clearing it by 0.15mm", () => {
    // Pad half-width hx = 0.15 (right edge x = 20.15), half-height hy = 0.5.
    // Trace centerline at x = 20.15 + halfTrace + 0.15 = 20.375.
    // Old isotropic check gave centerDist = 0.375 - 0.075 - 0.5 = -0.20 (< 0).
    const traceX = usbcPad.center.x + usbcPad.width / 2 + halfTrace + 0.15;
    const res = runPadTraceDrc(usbcPad, {
      points: [
        { x: traceX, y: 9.0 },
        { x: traceX, y: 11.0 },
      ],
      width: traceWidth,
      layer: "F.Cu",
      netId: "SIG",
      selected: false,
    });
    const errors = res.violations.filter((v) => v.rule === "copper-clearance");
    assert.equal(errors.length, 0, `Expected 0 clearance errors, got: ${JSON.stringify(errors)}`);
  });

  it("fails when a trace clears the USB-C pad by 0.10mm (< 0.127mm)", () => {
    const traceX = usbcPad.center.x + usbcPad.width / 2 + halfTrace + 0.1;
    const res = runPadTraceDrc(usbcPad, {
      points: [
        { x: traceX, y: 9.0 },
        { x: traceX, y: 11.0 },
      ],
      width: traceWidth,
      layer: "F.Cu",
      netId: "SIG",
      selected: false,
    });
    const errors = res.violations.filter((v) => v.rule === "copper-clearance");
    assert.ok(errors.length >= 1, "Expected copper-clearance violation at 0.10mm clearance on USB-C pad");
  });

  it("fails when a trace is completely enclosed inside the USB-C pad rectangle", () => {
    const res = runPadTraceDrc(usbcPad, {
      points: [
        { x: 20.0, y: 9.65 },
        { x: 20.0, y: 10.35 },
      ],
      width: traceWidth,
      layer: "F.Cu",
      netId: "SIG",
      selected: false,
    });
    const errors = res.violations.filter((v) => v.rule === "copper-clearance");
    assert.ok(errors.length >= 1, "Expected copper-clearance violation for trace enclosed inside USB-C pad");
  });
});
