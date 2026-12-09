// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelicaPanel } from "../../../languages/modelica/src/ui/ModelicaPanel.js";
import { PscadPanel } from "../../../languages/pscad/src/ui/PscadPanel.js";
import { PssePanel } from "../../../languages/psse/src/ui/PssePanel.js";
import { SysmlPanel } from "../../../languages/sysml2/src/ui/SysmlPanel.js";
import {
  PanelDataGrid,
  PanelKpiStrip,
  PanelShell,
  PanelSvgStage,
  type PanelDataGridColumn,
} from "../../../packages/design-tokens/src/components/LanguagePanelPrimitives.js";
import {
  InspectorErrorBoundary,
  InspectorLoadingSkeleton,
} from "../../../packages/editor/src/workbench/panels/InspectorErrorBoundary.js";
import { computeInspectorSubTabs } from "../../../packages/editor/src/workbench/panels/PolyglotDomainPanel.js";
import {
  analyzeModelBlt,
  buildBltAnalysisFromLsp,
} from "../../../packages/editor/src/workbench/panels/blt-analysis.js";

describe("Inspector View Hardening & UI Primitives", () => {
  it("PanelSvgStage v2 renders Fit, Map, Zoom HUD, and optional theme toggle", () => {
    const html = renderToStaticMarkup(
      React.createElement(PanelSvgStage, {
        svg: '<svg viewBox="0 0 100 100"><rect width="100" height="100"/></svg>',
        canvasTheme: "light",
        onToggleCanvasTheme: () => {},
      }),
    );
    assert.match(html, /role="region"/);
    assert.match(html, /Fit/);
    assert.match(html, /Map/);
    assert.match(html, /100%/);
    assert.match(html, /Scroll to zoom/);
    assert.match(html, /background:#f8fafc/);
  });

  it("PanelDataGrid renders search bar, sortable headers, and pagination without silent truncation", () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ id: i + 1, name: `Bus_${i + 1}` }));
    const columns: PanelDataGridColumn<(typeof rows)[number]>[] = [
      { key: "id", label: "ID", mono: true, sortValue: (r) => r.id, render: (r) => r.id },
      { key: "name", label: "Name", sortValue: (r) => r.name, render: (r) => r.name },
    ];
    const html = renderToStaticMarkup(
      React.createElement(PanelDataGrid, {
        rows,
        columns,
        rowKey: (r) => String(r.id),
        pageSize: 100,
      }),
    );
    assert.match(html, /1–100 of 250/);
    assert.match(html, /Prev/);
    assert.match(html, /Next/);
    assert.match(html, /position:sticky/);
  });

  it("PanelShell and PanelKpiStrip respect light/dark fallback theme and tabular-nums", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        PanelShell,
        { mode: "inspector", colorMode: "light" },
        React.createElement(PanelKpiStrip, {
          items: [
            { label: "Buses", value: 10, tone: "info" },
            { label: "AC Power Flow", value: "OK (3 it)", tone: "success" },
          ],
        }),
      ),
    );
    assert.match(html, /data-theme="light"/);
    assert.match(html, /tabular-nums/);
    assert.match(html, /OK \(3 it\)/);
  });

  it("InspectorLoadingSkeleton renders accessible status indicator", () => {
    const html = renderToStaticMarkup(React.createElement(InspectorLoadingSkeleton, { label: "Loading PSS/E…" }));
    assert.match(html, /role="status"/);
    assert.match(html, /Loading PSS\/E…/);
  });

  it("InspectorErrorBoundary renders children cleanly when healthy", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        InspectorErrorBoundary,
        { panelName: "PSS/E Inspector" },
        React.createElement("div", null, "Healthy panel content"),
      ),
    );
    assert.match(html, /Healthy panel content/);
  });

  it("PssePanel renders consolidated workbench tabs including Studies and solver selector", () => {
    const html = renderToStaticMarkup(
      React.createElement(PssePanel, {
        code: "",
        dialect: "psse",
        colorMode: "light",
        mode: "workbench",
        host: {},
      }),
    );
    assert.match(html, /Single-Line Diagram/);
    assert.match(html, /Branches &amp; Xfmrs/);
    assert.match(html, /Studies/);
    assert.match(html, /Newton-Raphson/);
    assert.match(html, /Fast Decoupled/);
  });

  it("PscadPanel renders EMT Schematic, EMT Netlist tab, and light theme parity", () => {
    const html = renderToStaticMarkup(
      React.createElement(PscadPanel, {
        code: "",
        dialect: "pscad",
        colorMode: "light",
        mode: "inspector",
        host: {},
      }),
    );
    assert.match(html, /data-theme="light"/);
    assert.match(html, /EMT Schematic/);
    assert.match(html, /EMT Netlist/);
    assert.match(html, /Components/);
  });

  it("SysmlPanel renders Architecture Graph SVG with satisfy edges, light theme, and data-line attributes", () => {
    const sysmlCode = [
      "package Powertrain {",
      "  requirement <'REQ-1'> ThermalLimit {",
      "    doc /* Keep battery under 60 C */",
      "  }",
      "  part def BatteryPack;",
      "  part battery : BatteryPack;",
      "  satisfy ThermalLimit by battery;",
      "}",
    ].join("\n");
    const html = renderToStaticMarkup(
      React.createElement(SysmlPanel, {
        code: sysmlCode,
        dialect: "sysml2",
        colorMode: "light",
        mode: "workbench",
        host: {},
      }),
    );
    assert.match(html, /Architecture Graph/);
    assert.match(html, /Requirements &amp; Margins/);
    assert.match(html, /BOM &amp; Budgets/);
    assert.match(html, /Trade Study/);
    assert.match(html, /State Replay/);
    assert.match(html, /background:#f8fafc/);
    assert.match(html, /data-line="2"/);
    assert.match(html, /«requirement»/);
    assert.match(html, /marker-end="url\(#sysml-sat\)"/);
  });

  it("SysmlPanel renders Requirements & Margins, BOM, Trade Study, and State Replay in light and dark themes", () => {
    const richSysml = [
      "package DroneWorkbench {",
      "  part def Rotor {",
      "    attribute mass = 0.5 [kg];",
      "    attribute power = 50 [W];",
      "    attribute cost = 100 [USD];",
      "  }",
      "  part drone {",
      "    part chassis {",
      "      attribute mass = 2.0 [kg];",
      "      attribute power = 10 [W];",
      "      attribute cost = 300 [USD];",
      "    }",
      "    part rotors : Rotor[4];",
      "  }",
      "  attribute temp = 25;",
      "  requirement <'R1'> MassBudget {",
      "    doc /* Total mass <= 5 kg */",
      "    require constraint { mass <= 5 [kg] }",
      "  }",
      "  requirement <'R2'> PowerBudget {",
      "    require constraint { power <= 100 [W] }",
      "  }",
      "  requirement <'R3'> UnboundSensor {",
      "    require constraint { sensorTemp <= 60 }",
      "  }",
      "  satisfy MassBudget by drone;",
      "  satisfy PowerBudget by drone;",
      "  analysis def DroneTrade {",
      "    attribute span = [1.0..2.0];",
      "    attribute bat = [0.5..1.5];",
      "    attribute totalMass = 1.0 + 0.5 * span + bat;",
      "    attribute range = 20 * bat + 5 * span;",
      "    objective minMass { minimize totalMass; }",
      "    objective maxRange { maximize range; }",
      "  }",
      "  state def FlightModes {",
      "    entry; then Standby;",
      "    state Standby { entry { temp = 25; } }",
      "    state Cruise { entry { temp = 42; } }",
      "    transition takeoff first Standby accept launch then Cruise;",
      "  }",
      "}",
    ].join("\n");

    for (const colorMode of ["light", "dark"] as const) {
      const reqHtml = renderToStaticMarkup(
        React.createElement(SysmlPanel, {
          code: richSysml,
          dialect: "sysml2",
          colorMode,
          mode: "inspector",
          host: {},
        }),
      );
      assert.match(reqHtml, new RegExp(`data-theme="${colorMode}"`));
      assert.match(reqHtml, /SATISFIED/);
      assert.match(reqHtml, /VIOLATED/);
      assert.match(reqHtml, /INDETERMINATE/);
      assert.match(reqHtml, /Missing inputs: sensorTemp/);

      const bomHtml = renderToStaticMarkup(
        React.createElement(SysmlPanel, {
          code: richSysml,
          dialect: "sysml2",
          colorMode,
          mode: "workbench",
          viewConfig: { initialTab: "bom" },
          host: { exportFile: () => {} },
        }),
      );
      assert.match(bomHtml, new RegExp(`data-theme="${colorMode}"`));
      assert.match(bomHtml, /Export BOM CSV/);
      assert.match(bomHtml, /Total Mass:/);
      assert.match(bomHtml, /rotors/);

      const tradeHtml = renderToStaticMarkup(
        React.createElement(SysmlPanel, {
          code: richSysml,
          dialect: "sysml2",
          colorMode,
          mode: "workbench",
          viewConfig: { initialTab: "trade-study" },
          host: {},
        }),
      );
      assert.match(tradeHtml, /Trade Study Pareto Scatter Plot/);
      assert.match(tradeHtml, /TOPSIS #1/);

      const replayHtml = renderToStaticMarkup(
        React.createElement(SysmlPanel, {
          code: richSysml,
          dialect: "sysml2",
          colorMode,
          mode: "workbench",
          viewConfig: { initialTab: "replay" },
          host: {},
        }),
      );
      assert.match(replayHtml, /Active State: Standby/);
      assert.match(replayHtml, /Standby → Cruise/);
      assert.match(replayHtml, /Prev/);
      assert.match(replayHtml, /Next/);
    }
  });

  it("ModelicaPanel renders diagram stage in artifact mode and omits duplicate diagram/library tabs in inspector mode", () => {
    const moCode = [
      "model SimpleRC",
      "  parameter Real R = 100;",
      "  Real v(start = 1);",
      "equation",
      "  der(v) = -v / R;",
      "end SimpleRC;",
    ].join("\n");
    const artifactHtml = renderToStaticMarkup(
      React.createElement(ModelicaPanel, {
        code: moCode,
        dialect: "modelica",
        colorMode: "light",
        mode: "artifact",
        host: {},
      }),
    );
    assert.match(artifactHtml, /data-theme="light"/);
    assert.match(artifactHtml, /Edit Properties/);
    assert.match(artifactHtml, /Toggle schematic canvas theme/);

    const inspectorHtml = renderToStaticMarkup(
      React.createElement(ModelicaPanel, {
        code: moCode,
        dialect: "modelica",
        colorMode: "light",
        mode: "inspector",
        host: {},
      }),
    );
    assert.doesNotMatch(inspectorHtml, /Toggle schematic canvas theme/);
    assert.match(inspectorHtml, /Properties/);
    assert.match(inspectorHtml, /Components/);
    assert.match(inspectorHtml, /BLT/);
  });

  it("vite plugins match decentralized 'editor' panel targets in addition to 'modelscript'", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const webVite = fs.readFileSync(path.join(repoRoot, "apps/web/vite.config.ts"), "utf-8");
    const docsVite = fs.readFileSync(path.join(repoRoot, "apps/docs/vite.editor.config.ts"), "utf-8");
    assert.match(webVite, /panel\.targets\.includes\("editor"\)/);
    assert.match(docsVite, /panel\.targets\.includes\("editor"\)/);
  });

  it("analyzeModelBlt marks connect-only or empty models as 'empty' rather than falsely 'balanced'", () => {
    const connectOnly = [
      "model ConnectOnly",
      "  Resistor R1(R=10);",
      "  Ground gnd;",
      "equation",
      "  connect(R1.n, gnd.p);",
      "end ConnectOnly;",
    ].join("\n");
    const analysis = analyzeModelBlt(connectOnly, connectOnly.split("\n"), "ConnectOnly");
    assert.equal(analysis.equations.length, 0);
    assert.equal(analysis.variables.length, 0);
    assert.equal(analysis.diagnostics.status, "empty");
  });

  it("buildBltAnalysisFromLsp transforms compiler modelscript/analyzeBlt payload into BltModelAnalysis", () => {
    assert.equal(
      buildBltAnalysisFromLsp({
        className: "Empty",
        variables: [],
        equations: [],
      }),
      null,
    );
    assert.equal(
      buildBltAnalysisFromLsp({
        className: "Empty",
        variables: ["x"],
        equations: ["x = 1"],
        blocks: [],
      }),
      null,
    );

    const localLineMap = new Map<string, number>([
      ["x", 3],
      ["y", 4],
      ["z", 5],
    ]);

    const analysis = buildBltAnalysisFromLsp(
      {
        className: "CoupledSystem",
        states: ["x"],
        variables: ["der(x)", "y", "z"],
        equations: ["y = 2 * z", "z = y - 3", "der(x) = -x + y"],
        blocks: [
          {
            index: 0,
            isLoop: true,
            variables: ["y", "z"],
            equations: ["y = 2 * z", "z = y - 3"],
          },
          {
            index: 1,
            isLoop: false,
            variables: ["der(x)"],
            equations: ["der(x) = -x + y"],
          },
        ],
      },
      { localLineMap },
    );

    assert.ok(analysis !== null);
    assert.equal(analysis.className, "CoupledSystem");
    assert.equal(analysis.diagnostics.status, "balanced");
    assert.equal(analysis.diagnostics.loopCount, 1);
    assert.equal(analysis.diagnostics.odeCount, 1);
    assert.equal(analysis.blocks.length, 2);
    assert.equal(analysis.blocks[0]?.isLoop, true);
    assert.equal(analysis.blocks[1]?.blockType, "ode");
    assert.ok(analysis.stateVariables.some((v) => v.name === "x"));
    assert.equal(analysis.stateVariables.find((v) => v.name === "x")?.line, 3);
    assert.equal(analysis.variables.find((v) => v.name === "y")?.line, 4);
    assert.equal(analysis.variables.find((v) => v.name === "z")?.line, 5);
    assert.equal(analysis.variables.find((v) => v.name === "der(x)")?.line, 3);
    assert.ok(analysis.dagEdges.some((e) => e.fromBlock === 0 && e.toBlock === 1 && e.sharedVar === "y"));
  });

  it("routes spice, verilog-a, gtfs, and sbml cleanly without Modelica BLT or wrong-domain leakage", () => {
    const spiceTabs = computeInspectorSubTabs("spice", "R1 1 2 100\nV1 1 0 DC 5\n.param R=10", true).map((t) => t.id);
    assert.ok(spiceTabs.includes("power_grid"));
    assert.ok(!spiceTabs.includes("blt"));
    assert.ok(!spiceTabs.includes("dae_physics"));

    const verilogATabs = computeInspectorSubTabs("verilog-a", "analog begin I(p,n) <+ V(p,n)/R; end", true).map(
      (t) => t.id,
    );
    assert.ok(verilogATabs.includes("power_grid"));
    assert.ok(!verilogATabs.includes("blt"));

    const gtfsTabs = computeInspectorSubTabs("gtfs", "stop_id,stop_name\nS1,Central", false).map((t) => t.id);
    assert.ok(gtfsTabs.includes("transit_cockpit"));
    assert.ok(!gtfsTabs.includes("multibody"));

    const sbmlTabs = computeInspectorSubTabs("sbml", "<sbml><model/></sbml>", false).map((t) => t.id);
    assert.ok(sbmlTabs.includes("biochem"));
    assert.ok(!sbmlTabs.includes("thermo_fluid"));
  });
});
