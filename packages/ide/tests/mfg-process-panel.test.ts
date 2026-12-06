// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseModelScriptYaml } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { renderMfgProcessPlanPanelHtml } from "../src/mfg-process-panel.js";
import { renderPackageHubHtml } from "../src/package-hub-webview.js";

describe("Manufacturing Process Plan & 3D GD&T Panel", () => {
  it("renders process plan SVG diagram, summary metrics, and QIF GD&T PASS/MARGINAL/FAIL callouts", () => {
    const html = renderMfgProcessPlanPanelHtml({
      planId: "ti64-bracket-lpbf-ht-cnc",
      planName: "Ti-6Al-4V Bracket LPBF + HT + CNC",
      partName: "BRK-200 Rev B",
      residualStressMpa: 142.5,
      nodes: [
        {
          id: "op-10-lpbf",
          kind: "ump",
          label: "LPBF Additive Build",
          umpPackage: "@mfg-process/lpbf-additive",
          materialPackage: "@mfg-material/ti-6al-4v",
          cycleTimeSec: 1850,
          energyKwh: 4.2,
        },
        {
          id: "op-30-cnc",
          kind: "ump",
          label: "3-Axis Finish CNC",
          umpPackage: "@mfg-process/cnc-3axis-milling",
          toolPackage: "@mfg-tool/haas-vf2-carbide-10mm",
          cycleTimeSec: 312,
          energyKwh: 0.48,
        },
        {
          id: "op-40-qif",
          kind: "inspect",
          label: "QIF CMM Inspection",
          inSpec: true,
        },
      ],
      edges: [
        { fromId: "op-10-lpbf", toId: "op-30-cnc", kind: "flow", label: "Stress-Relieved" },
        { fromId: "op-30-cnc", toId: "op-40-qif", kind: "flow" },
        { fromId: "op-40-qif", toId: "op-30-cnc", kind: "rework", label: "Rework" },
      ],
      features: [
        {
          featureId: "bore_main",
          qifCharacteristicId: "QIF-201",
          nominalMm: 16.0,
          tolerancePlusMm: 0.025,
          toleranceMinusMm: 0.025,
          measuredValueMm: 16.008,
        },
        {
          featureId: "datum_pad_a",
          qifCharacteristicId: "QIF-202",
          nominalMm: 40.0,
          tolerancePlusMm: 0.05,
          toleranceMinusMm: 0.05,
          predictedValueMm: 40.042,
        },
        {
          featureId: "flange_slot_w",
          qifCharacteristicId: "QIF-203",
          nominalMm: 8.0,
          tolerancePlusMm: 0.02,
          toleranceMinusMm: 0.02,
          measuredValueMm: 8.035,
        },
      ],
    });

    assert.ok(html.includes("<svg "), "Must embed Process Plan SVG diagram");
    assert.ok(html.includes("Ti-6Al-4V Bracket LPBF + HT + CNC"), "Must include planName");
    assert.ok(html.includes("142.5 MPa"), "Must include residualStressMpa metric");
    assert.ok(html.includes("bore_main"), "Must include feature label");
    assert.ok(html.includes("QIF-201"), "Must include QIF characteristic ID");
    assert.ok(html.includes("16.000 ± 0.025 mm"), "Must format nominal ± tolerance");
    assert.ok(html.includes("16.008 mm [measured]"), "Must include measured value");
    assert.ok(html.includes("40.042 mm [predicted]"), "Must include predicted value");
    assert.ok(html.includes("status-pass") && html.includes(">PASS<"), "Must render PASS badge");
    assert.ok(html.includes("status-marginal") && html.includes(">MARGINAL<"), "Must render MARGINAL badge");
    assert.ok(html.includes("status-fail") && html.includes(">FAIL<"), "Must render FAIL badge");
    assert.equal(/\bon(?:click|input|change)\s*=/i.test(html), false, "Must not contain inline event handlers");
  });

  it("omits residual stress card when residualStressMpa is absent and handles light theme", () => {
    const html = renderMfgProcessPlanPanelHtml({
      planId: "plan-minimal",
      planName: "Minimal Plan",
      nodes: [{ id: "n1", kind: "ump", label: "Milling" }],
      edges: [],
      features: [],
      theme: "light",
    });

    assert.ok(html.includes("<svg "), "Must still render SVG diagram");
    assert.equal(html.includes("Peak Residual Stress"), false, "Must omit residual stress card when undefined");
    assert.ok(html.includes("No QIF 3D GD&amp;T features attached"), "Must render empty-table fallback");
  });

  it("renders manufacturing sub-filters in Package Hub HTML with zero inline event handlers", () => {
    const html = renderPackageHubHtml([], [], {});
    assert.ok(html.includes('id="mfg-subfilters"'), "Must include mfg-subfilters bar");
    assert.ok(html.includes('id="mfg-kind-select"'), "Must include mfg-kind-select dropdown");
    assert.ok(html.includes('id="mfg-certified-only"'), "Must include mfg-certified-only checkbox");
    assert.ok(html.includes("p.manufacturing?.kind"), "Must filter by manufacturing kind");
    assert.ok(html.includes("p.manufacturing?.certified !== true"), "Must filter by manufacturing certified");
    assert.equal(/\bon(?:click|input|change)\s*=/i.test(html), false, "HTML must not contain inline on* handlers");
  });

  it("validates ti64-bracket-mfg example modelscript.yaml manifest", () => {
    const yamlPath = resolve(import.meta.dirname, "../../examples/ti64-bracket-mfg/modelscript.yaml");
    const raw = readFileSync(yamlPath, "utf-8");
    const manifest = parseModelScriptYaml(raw, yamlPath);
    assert.equal(manifest.name, "@examples/ti64-bracket-mfg");
    assert.equal(manifest.manufacturing?.kind, "process-plan");
    assert.equal(manifest.manufacturing?.fidelities?.["L0-dae"], "./models/cnc_milling_l0.mo");
    assert.deepEqual(manifest.manufacturing?.targets, ["gcode", "plcopen", "ros2", "qif", "aasx"]);
    assert.deepEqual(manifest.manufacturing?.qualification, { standards: ["AS9100"], certified: true });
  });
});
