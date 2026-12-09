// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { prepareDiagramRenderModel } from "../src/canvas-render-normalize.js";
import { buildPolyglotDiagram } from "../src/polyglot-diagram-builder.js";
import { evaluateModelScriptPortCompatibility } from "../src/port-compatibility.js";
import { portOrthogonalRouter } from "../src/port-router.js";

describe("SysML v2 Diagram Hardening (Ports, Conjugation & Views)", () => {
  it("allows symmetric undirected SysML v2 ports and enforces conjugation on directed or conjugated ports", () => {
    // Undirected symmetric port def Flange (no direction, neither side conjugated) -> allowed
    const undirected = evaluateModelScriptPortCompatibility(
      { nodeId: "a", portId: "flange", connectorType: "Flange", isConjugated: false },
      { nodeId: "b", portId: "flange", connectorType: "Flange", isConjugated: false },
      { languageId: "sysml2" },
    );
    assert.strictEqual(undirected.compatible, true);

    // Complementary Port <-> ~Port -> allowed
    const complementary = evaluateModelScriptPortCompatibility(
      { nodeId: "a", portId: "pwr", connectorType: "PowerPort", isConjugated: false },
      { nodeId: "b", portId: "pwr", connectorType: "PowerPort", isConjugated: true },
      { languageId: "sysml2" },
    );
    assert.strictEqual(complementary.compatible, true);

    // Incompatible ~Port <-> ~Port -> rejected
    const bothConj = evaluateModelScriptPortCompatibility(
      { nodeId: "a", portId: "pwr", connectorType: "PowerPort", isConjugated: true },
      { nodeId: "b", portId: "pwr", connectorType: "PowerPort", isConjugated: true },
      { languageId: "sysml2" },
    );
    assert.strictEqual(bothConj.compatible, false);
    assert.strictEqual(bothConj.rule, "sysml2-conjugation-mismatch");

    // Incompatible directed Port <-> Port -> rejected
    const bothDirected = evaluateModelScriptPortCompatibility(
      { nodeId: "a", portId: "pwr", connectorType: "PowerPort", direction: "out", isConjugated: false },
      { nodeId: "b", portId: "pwr", connectorType: "PowerPort", direction: "out", isConjugated: false },
      { languageId: "sysml2" },
    );
    assert.strictEqual(bothDirected.compatible, false);
    assert.strictEqual(bothDirected.rule, "sysml2-conjugation-mismatch");
  });

  it("detects isConjugated on PortUsage from ConjugatedPortTyping child symbols", () => {
    const fakeIndex = {
      symbols: new Map([
        ["pdef", { id: "pdef", ruleName: "PartDefinition", name: "Motor", parentId: null, metadata: {} }],
        ["port1", { id: "port1", ruleName: "PortUsage", name: "pwrIn", parentId: "pdef", metadata: {} }],
        [
          "typing1",
          { id: "typing1", ruleName: "ConjugatedPortTyping", name: "PowerPort", parentId: "port1", metadata: {} },
        ],
        ["port2", { id: "port2", ruleName: "PortUsage", name: "pwrOut", parentId: "pdef", metadata: {} }],
        [
          "typing2",
          { id: "typing2", ruleName: "OwnedFeatureTyping", name: "PowerPort", parentId: "port2", metadata: {} },
        ],
      ]),
      childrenOf: new Map([
        ["pdef", ["port1", "port2"]],
        ["port1", ["typing1"]],
        ["port2", ["typing2"]],
      ]),
    };

    const gfxConfig: any = {
      PartDefinition: { role: "node", node: { shape: "rect", size: { width: 140, height: 80 } } },
      PortUsage: { role: "port" },
    };

    const data = buildPolyglotDiagram(fakeIndex as any, gfxConfig, "file:///test.sysml", undefined, "All");
    const motorNode = data.nodes.find((n) => n.id === "n_pdef");
    assert.ok(motorNode);
    const pIn = motorNode.ports?.items?.find((p) => p.id === "pwrIn");
    const pOut = motorNode.ports?.items?.find((p) => p.id === "pwrOut");
    assert.ok(pIn);
    assert.ok(pOut);
    assert.strictEqual(pIn.isConjugated, true);
    assert.strictEqual(pOut.isConjugated, false);
  });

  it("renders FlowUsage in Sequence view and resolves endpoints via Strategy 0.5", () => {
    const fakeIndex = {
      symbols: new Map([
        ["pkg", { id: "pkg", ruleName: "Package", name: "SeqPkg", parentId: null, metadata: {} }],
        ["p1", { id: "p1", ruleName: "PartUsage", name: "client", parentId: "pkg", metadata: {} }],
        ["p2", { id: "p2", ruleName: "PartUsage", name: "server", parentId: "pkg", metadata: {} }],
        ["f1", { id: "f1", ruleName: "FlowUsage", name: "request", parentId: "pkg", metadata: {} }],
        ["fe1", { id: "fe1", ruleName: "FlowEndMember", name: "client", parentId: "f1", metadata: {} }],
        ["fe2", { id: "fe2", ruleName: "FlowEndMember", name: "server", parentId: "f1", metadata: {} }],
      ]),
      childrenOf: new Map([
        ["pkg", ["p1", "p2", "f1"]],
        ["f1", ["fe1", "fe2"]],
      ]),
    };

    const gfxConfig: any = {
      Package: { role: "group", node: { shape: "rect", size: { width: 200, height: 100 } } },
      PartUsage: { role: "node", node: { shape: "rect", size: { width: 120, height: 60 } } },
      FlowUsage: { role: "edge", edge: { attrs: { line: { stroke: "#01579b" } } } },
    };

    const data = buildPolyglotDiagram(fakeIndex as any, gfxConfig, "file:///seq.sysml", undefined, "Sequence");
    const flowEdge = data.edges.find((e) => e.id.includes("f1"));
    assert.ok(flowEdge, "FlowUsage should produce an edge in Sequence view");
    assert.strictEqual(flowEdge.source, "n_p1");
    assert.strictEqual(flowEdge.target, "n_p2");
  });

  it("renders RequirementVerificationUsage and verification/part targets in Requirement view", () => {
    const fakeIndex = {
      symbols: new Map([
        ["pkg", { id: "pkg", ruleName: "Package", name: "ReqPkg", parentId: null, metadata: {} }],
        ["req1", { id: "req1", ruleName: "RequirementUsage", name: "MassReq", parentId: "pkg", metadata: {} }],
        [
          "vcase",
          { id: "vcase", ruleName: "VerificationCaseDefinition", name: "WeighTest", parentId: "pkg", metadata: {} },
        ],
        [
          "ver1",
          { id: "ver1", ruleName: "RequirementVerificationUsage", name: "MassReq", parentId: "vcase", metadata: {} },
        ],
        [
          "verRef",
          { id: "verRef", ruleName: "OwnedReferenceSubsetting", name: "WeighTest", parentId: "ver1", metadata: {} },
        ],
      ]),
      childrenOf: new Map([
        ["pkg", ["req1", "vcase"]],
        ["vcase", ["ver1"]],
        ["ver1", ["verRef"]],
      ]),
    };

    const gfxConfig: any = {
      Package: { role: "group", node: { shape: "rect", size: { width: 200, height: 100 } } },
      RequirementUsage: { role: "node", node: { shape: "rect", size: { width: 140, height: 60 } } },
      VerificationCaseDefinition: { role: "node", node: { shape: "rect", size: { width: 140, height: 60 } } },
      RequirementVerificationUsage: { role: "edge", edge: { attrs: { line: { stroke: "#3f51b5" } } } },
    };

    const data = buildPolyglotDiagram(fakeIndex as any, gfxConfig, "file:///req.sysml", undefined, "Requirement");
    assert.ok(
      data.nodes.some((n) => n.id === "n_req1"),
      "RequirementUsage node should be present",
    );
    assert.ok(
      data.nodes.some((n) => n.id === "n_vcase"),
      "VerificationCaseDefinition node should be present",
    );
    const verEdge = data.edges.find((e) => e.id.includes("ver1"));
    assert.ok(verEdge, "RequirementVerificationUsage edge should connect verification case to requirement");
    assert.strictEqual(verEdge.source, "n_vcase");
    assert.strictEqual(verEdge.target, "n_req1");
  });

  it("preserves autoLayout when ancestor group is excluded and places children below parent compartments without overlap", () => {
    const fakeIndex = {
      symbols: new Map([
        ["pkg", { id: "pkg", ruleName: "Package", name: "ElectricPowertrain", parentId: null, metadata: {} }],
        ["ev", { id: "ev", ruleName: "PartDefinition", name: "ElectricVehicle", parentId: "pkg", metadata: {} }],
        ["pack", { id: "pack", ruleName: "PartUsage", name: "pack", parentId: "ev", metadata: {} }],
        ["inv", { id: "inv", ruleName: "PartUsage", name: "inverter", parentId: "ev", metadata: {} }],
        ["attr1", { id: "attr1", ruleName: "AttributeUsage", name: "cellTempK", parentId: "ev", metadata: {} }],
        ["attr2", { id: "attr2", ruleName: "AttributeUsage", name: "soc", parentId: "ev", metadata: {} }],
        [
          "vcase",
          {
            id: "vcase",
            ruleName: "VerificationCaseDefinition",
            name: "PowertrainQualificationTest",
            parentId: "pkg",
            metadata: {},
          },
        ],
      ]),
      childrenOf: new Map([
        ["pkg", ["ev", "vcase"]],
        ["ev", ["pack", "inv", "attr1", "attr2"]],
      ]),
    };

    const gfxConfig: any = {
      Package: { role: "group", node: { shape: "rect", size: { width: 200, height: 100 } } },
      PartDefinition: { role: "node", node: { shape: "rect", size: { width: 180, height: 80 } } },
      PartUsage: { role: "node", node: { shape: "rect", size: { width: 140, height: 60 } } },
      VerificationCaseDefinition: { role: "node", node: { shape: "rect", size: { width: 200, height: 80 } } },
      AttributeUsage: { role: "node", node: { shape: "rect", size: { width: 120, height: 40 } } },
    };

    const data = buildPolyglotDiagram(fakeIndex as any, gfxConfig, "file:///ev.sysml", undefined, "IBD", {
      customProjections: {
        IBD: {
          label: "IBD",
          excludeRules: ["Package"],
          groupRules: ["PartDefinition"],
        },
      },
      structuralKinds: new Set(["Package", "PartDefinition", "PartUsage", "VerificationCaseDefinition"]),
      standaloneKinds: new Set(["PartUsage", "PartDefinition", "VerificationCaseDefinition"]),
    });

    const evBefore = data.nodes.find((n) => n.id === "n_ev");
    const vcaseBefore = data.nodes.find((n) => n.id === "n_vcase");
    const packBefore = data.nodes.find((n) => n.id === "n_pack");
    assert.ok(evBefore && vcaseBefore && packBefore);
    assert.strictEqual(
      evBefore.autoLayout,
      true,
      "top-level container with excluded Package ancestor should autoLayout",
    );
    assert.strictEqual(vcaseBefore.autoLayout, true, "sibling block with excluded Package ancestor should autoLayout");
    assert.strictEqual(packBefore.parent, "n_ev");
    const preExpandHeight = evBefore.height ?? 0;

    const normalized = prepareDiagramRenderModel({} as any, data as any, true);
    const ev = normalized.nodes.find((n) => n.id === "n_ev")!;
    const vcase = normalized.nodes.find((n) => n.id === "n_vcase")!;
    const pack = normalized.nodes.find((n) => n.id === "n_pack")!;
    const inv = normalized.nodes.find((n) => n.id === "n_inv")!;

    const boxesOverlap = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
    ) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

    assert.strictEqual(
      boxesOverlap(ev, vcase),
      false,
      "ElectricVehicle and PowertrainQualificationTest must not overlap",
    );
    assert.strictEqual(boxesOverlap(pack, inv), false, "Child parts pack and inverter must not overlap");
    assert.ok(
      pack.y >= ev.y + preExpandHeight,
      `Child pack.y (${pack.y}) must clear parent compartment height (${ev.y} + ${preExpandHeight})`,
    );
    assert.ok(
      inv.y >= ev.y + preExpandHeight,
      `Child inverter.y (${inv.y}) must clear parent compartment height (${ev.y} + ${preExpandHeight})`,
    );
  });

  it("places conjugated *In inherited ports on the left ('in') and *Out on the right ('out')", () => {
    const fakeIndex = {
      symbols: new Map([
        ["pkg", { id: "pkg", ruleName: "Package", name: "Pkg", parentId: null, metadata: {} }],
        ["portDef", { id: "portDef", ruleName: "PortDefinition", name: "CanFdPort", parentId: "pkg", metadata: {} }],
        ["hostDef", { id: "hostDef", ruleName: "PartDefinition", name: "Host", parentId: "pkg", metadata: {} }],
        ["hostOut", { id: "hostOut", ruleName: "PortUsage", name: "canOut", parentId: "hostDef", metadata: {} }],
        [
          "hostOutType",
          { id: "hostOutType", ruleName: "OwnedFeatureTyping", name: "CanFdPort", parentId: "hostOut", metadata: {} },
        ],
        ["ctrlDef", { id: "ctrlDef", ruleName: "PartDefinition", name: "Controller", parentId: "pkg", metadata: {} }],
        ["ctrlIn", { id: "ctrlIn", ruleName: "PortUsage", name: "canIn", parentId: "ctrlDef", metadata: {} }],
        [
          "ctrlInType",
          { id: "ctrlInType", ruleName: "ConjugatedPortTyping", name: "CanFdPort", parentId: "ctrlIn", metadata: {} },
        ],
        ["sys", { id: "sys", ruleName: "PartDefinition", name: "System", parentId: "pkg", metadata: {} }],
        ["uHost", { id: "uHost", ruleName: "PartUsage", name: "host", parentId: "sys", metadata: {} }],
        [
          "uHostType",
          { id: "uHostType", ruleName: "OwnedFeatureTyping", name: "Host", parentId: "uHost", metadata: {} },
        ],
        ["uCtrl", { id: "uCtrl", ruleName: "PartUsage", name: "ctrl", parentId: "sys", metadata: {} }],
        [
          "uCtrlType",
          { id: "uCtrlType", ruleName: "OwnedFeatureTyping", name: "Controller", parentId: "uCtrl", metadata: {} },
        ],
      ]),
      childrenOf: new Map([
        ["pkg", ["portDef", "hostDef", "ctrlDef", "sys"]],
        ["hostDef", ["hostOut"]],
        ["hostOut", ["hostOutType"]],
        ["ctrlDef", ["ctrlIn"]],
        ["ctrlIn", ["ctrlInType"]],
        ["sys", ["uHost", "uCtrl"]],
        ["uHost", ["uHostType"]],
        ["uCtrl", ["uCtrlType"]],
      ]),
    };

    const gfxConfig: any = {
      Package: { role: "group", node: { shape: "rect", size: { width: 200, height: 100 } } },
      PartDefinition: { role: "node", node: { shape: "rect", size: { width: 180, height: 80 } } },
      PartUsage: { role: "node", node: { shape: "rect", size: { width: 160, height: 70 } } },
      PortUsage: { role: "port" },
    };

    const data = buildPolyglotDiagram(fakeIndex as any, gfxConfig, "file:///ports.sysml", undefined, "IBD", {
      customProjections: {
        IBD: {
          label: "IBD",
          excludeRules: ["Package", "PortDefinition"],
          groupRules: ["PartDefinition"],
        },
      },
      structuralKinds: new Set(["Package", "PartDefinition", "PartUsage"]),
      standaloneKinds: new Set(["PartUsage", "PartDefinition", "PortUsage"]),
    });

    const hostNode = data.nodes.find((n) => n.id === "n_uHost");
    const ctrlNode = data.nodes.find((n) => n.id === "n_uCtrl");
    assert.ok(hostNode && ctrlNode);
    const outPort = hostNode.ports?.items?.find((p) => p.id === "canOut");
    const inPort = ctrlNode.ports?.items?.find((p) => p.id === "canIn");
    assert.ok(outPort && inPort);
    assert.strictEqual(outPort.group, "out");
    assert.strictEqual(inPort.group, "in");
    assert.strictEqual(inPort.isConjugated, true);
  });

  it("lays out port-connected container children horizontally and adapts light-authored edge labels in dark mode", () => {
    const diagramData: any = {
      nodes: [
        {
          id: "sys",
          shape: "rect",
          width: 240,
          height: 120,
          autoLayout: true,
          attrs: { body: { fill: "#ffffff", stroke: "#059669" }, label: { text: "System" } },
          data: { sections: [{ header: "attributes", entries: ["a : Real"] }] },
        },
        {
          id: "p1",
          parent: "sys",
          shape: "rect",
          width: 140,
          height: 60,
          autoLayout: true,
          ports: {
            groups: { in: { position: "left" }, out: { position: "right" } },
            items: [{ id: "out1", group: "out" }],
          },
          attrs: { body: { fill: "#ffffff", stroke: "#0284c7" }, label: { text: "p1" } },
        },
        {
          id: "p2",
          parent: "sys",
          shape: "rect",
          width: 140,
          height: 60,
          autoLayout: true,
          ports: {
            groups: { in: { position: "left" }, out: { position: "right" } },
            items: [{ id: "in1", group: "in" }],
          },
          attrs: { body: { fill: "#ffffff", stroke: "#0284c7" }, label: { text: "p2" } },
        },
      ],
      edges: [
        {
          id: "e1",
          shape: "edge",
          source: { cell: "p1", port: "out1" },
          target: { cell: "p2", port: "in1" },
          labels: [
            {
              attrs: {
                text: { text: "«connect»", fill: "#334155", fontSize: 10 },
                rect: { fill: "#ffffff", stroke: "#cbd5e1", strokeWidth: 1, rx: 4, ry: 4 },
              },
              position: { distance: 0.5, offset: -8 },
            },
          ],
        },
      ],
    };

    const normalized = prepareDiagramRenderModel({} as any, diagramData, true);
    const p1 = normalized.nodes.find((n) => n.id === "p1")!;
    const p2 = normalized.nodes.find((n) => n.id === "p2")!;
    assert.ok(p2.x > p1.x, `Expected p2.x (${p2.x}) > p1.x (${p1.x}) for horizontal LR container flow`);
    assert.strictEqual(Math.round(p1.y), Math.round(p2.y), "Expected p1 and p2 to align on the same horizontal rank");

    const edge = normalized.edges[0]!;
    const labelRect = edge.labels?.[0]?.attrs?.["rect"] as Record<string, unknown> | undefined;
    const labelText = edge.labels?.[0]?.attrs?.["text"] as Record<string, unknown> | undefined;
    assert.strictEqual(labelRect?.["fill"], "#0f172a");
    assert.strictEqual(labelRect?.["stroke"], "#334155");
    assert.strictEqual(labelText?.["fill"], "#cbd5e1");
  });

  it("marks Package as container, raises ConnectionUsage zIndex, aligns undirected target ports, and routes inside Package bounds", () => {
    const fakeIndex = {
      symbols: new Map([
        ["pkg", { id: "pkg", ruleName: "Package", name: "CubeSatPowerSystem", parentId: null, metadata: {} }],
        ["solarDef", { id: "solarDef", ruleName: "PartDefinition", name: "SolarArray", parentId: "pkg", metadata: {} }],
        ["dcOut", { id: "dcOut", ruleName: "PortUsage", name: "dcOut", parentId: "solarDef", metadata: {} }],
        ["batDef", { id: "batDef", ruleName: "PartDefinition", name: "BatteryPack", parentId: "pkg", metadata: {} }],
        ["powerBus", { id: "powerBus", ruleName: "PortUsage", name: "powerBus", parentId: "batDef", metadata: {} }],
        [
          "payDef",
          { id: "payDef", ruleName: "PartDefinition", name: "AvionicsPayload", parentId: "pkg", metadata: {} },
        ],
        ["powerIn", { id: "powerIn", ruleName: "PortUsage", name: "powerIn", parentId: "payDef", metadata: {} }],
        ["cubeSat", { id: "cubeSat", ruleName: "PartUsage", name: "cubeSat", parentId: "pkg", metadata: {} }],
        ["solar", { id: "solar", ruleName: "PartUsage", name: "solar", parentId: "cubeSat", metadata: {} }],
        [
          "solarRef",
          { id: "solarRef", ruleName: "OwnedFeatureTyping", name: "SolarArray", parentId: "solar", metadata: {} },
        ],
        ["battery", { id: "battery", ruleName: "PartUsage", name: "battery", parentId: "cubeSat", metadata: {} }],
        [
          "batRef",
          { id: "batRef", ruleName: "OwnedFeatureTyping", name: "BatteryPack", parentId: "battery", metadata: {} },
        ],
        ["payload", { id: "payload", ruleName: "PartUsage", name: "payload", parentId: "cubeSat", metadata: {} }],
        [
          "payRef",
          { id: "payRef", ruleName: "OwnedFeatureTyping", name: "AvionicsPayload", parentId: "payload", metadata: {} },
        ],
        [
          "conn1",
          {
            id: "conn1",
            ruleName: "ConnectionUsage",
            name: "c1",
            parentId: "cubeSat",
            metadata: { source: "solar.dcOut", target: "battery.powerBus" },
          },
        ],
        [
          "conn2",
          {
            id: "conn2",
            ruleName: "ConnectionUsage",
            name: "c2",
            parentId: "cubeSat",
            metadata: { source: "battery.powerBus", target: "payload.powerIn" },
          },
        ],
      ]),
      childrenOf: new Map([
        ["pkg", ["solarDef", "batDef", "payDef", "cubeSat"]],
        ["solarDef", ["dcOut"]],
        ["batDef", ["powerBus"]],
        ["payDef", ["powerIn"]],
        ["cubeSat", ["solar", "battery", "payload", "conn1", "conn2"]],
        ["solar", ["solarRef"]],
        ["battery", ["batRef"]],
        ["payload", ["payRef"]],
      ]),
    };

    const gfxConfig: any = {
      Package: { role: "group", node: { shape: "rect", size: { width: 300, height: 200 } } },
      PartDefinition: { role: "node", node: { shape: "rect", size: { width: 180, height: 60 } } },
      PartUsage: { role: "node", node: { shape: "rect", size: { width: 140, height: 40 } } },
      PortUsage: { role: "port" },
      ConnectionUsage: {
        role: "edge",
        edge: {
          shape: "edge",
          router: "port-orthogonal-astar",
          connector: "jumpover",
          labels: [{ attrs: { text: { text: "«connect»", fill: "#334155" }, rect: { fill: "#ffffff" } } }],
        },
      },
    };

    const data = buildPolyglotDiagram(fakeIndex as any, gfxConfig, "file:///cubesat.sysml", undefined, "All");
    const pkgNode = data.nodes.find((n) => n.id === "n_pkg")!;
    assert.strictEqual(pkgNode.data?.["isContainer"], true, "Package group node must be marked as container");

    const connEdges = data.edges.filter((e) => e.id.startsWith("ConnectionUsage_"));
    assert.ok(connEdges.length >= 1);
    for (const ce of connEdges) {
      assert.ok(
        (ce.zIndex ?? 0) > (pkgNode.zIndex ?? 0),
        `Connection edge zIndex (${ce.zIndex}) must exceed Package zIndex (${pkgNode.zIndex})`,
      );
    }

    const batteryNode = data.nodes.find((n) => n.id === "n_battery")!;
    const powerBusPort = batteryNode.ports?.items?.find((p) => p.id === "powerBus");
    assert.strictEqual(powerBusPort?.group, "in", "Undirected powerBus targeted by solar.dcOut should align on left");

    const normalized = prepareDiagramRenderModel({} as any, data as any, true);
    const normPkg = normalized.nodes.find((n) => n.id === "n_pkg")!;
    const normSolar = normalized.nodes.find((n) => n.id === "n_solar")!;
    const normBattery = normalized.nodes.find((n) => n.id === "n_battery")!;

    const mockNodes = normalized.nodes.map((n) => ({
      id: n.id,
      getData: () => n.data,
      getPosition: () => ({ x: n.x, y: n.y }),
      getSize: () => ({ width: n.width, height: n.height }),
      getPorts: () => (n.ports as { items?: any[] } | undefined)?.items ?? [],
    }));
    const mockGraph = {
      getNodes: () => mockNodes,
      getEdges: () => [],
      getCellById: (id: string) => mockNodes.find((n) => n.id === id) ?? null,
    };
    const edgeView = {
      graph: mockGraph,
      cell: {
        id: "ConnectionUsage_conn1",
        source: { cell: "n_solar", port: "dcOut" },
        target: { cell: "n_battery", port: "powerBus" },
      },
    };
    const srcPt = { x: normSolar.x + normSolar.width, y: normSolar.y + normSolar.height / 2 };
    const tgtPt = { x: normBattery.x, y: normBattery.y + normBattery.height / 2 };
    const vertices = portOrthogonalRouter([srcPt, tgtPt], {}, edgeView);
    const allPts = [srcPt, ...vertices, tgtPt];
    for (const pt of allPts) {
      assert.ok(
        pt.y >= normPkg.y,
        `Route point y (${pt.y}) must stay inside Package top (${normPkg.y}) rather than detouring above it`,
      );
    }
  });

  it("lays out nested containers bottom-up with label-aware horizontal spacing and adapts dark-mode port labels", () => {
    const diagramData: any = {
      nodes: [
        {
          id: "pkg",
          shape: "rect",
          width: 300,
          height: 200,
          autoLayout: true,
          data: { isContainer: true },
        },
        {
          id: "cubeSat",
          parent: "pkg",
          shape: "rect",
          width: 200,
          height: 120,
          autoLayout: true,
          data: { isContainer: true },
        },
        {
          id: "solar",
          parent: "cubeSat",
          shape: "rect",
          width: 140,
          height: 50,
          autoLayout: true,
          ports: {
            groups: { in: { position: "left" }, out: { position: "right" } },
            items: [
              {
                id: "dcOut",
                group: "out",
                label: { position: { name: "right" }, attrs: { text: { text: "dcOut", fill: "#334155" } } },
              },
            ],
          },
        },
        {
          id: "battery",
          parent: "cubeSat",
          shape: "rect",
          width: 140,
          height: 50,
          autoLayout: true,
          ports: {
            groups: { in: { position: "left" }, out: { position: "right" } },
            items: [
              {
                id: "powerBus",
                group: "in",
                label: { position: { name: "left" }, attrs: { text: { text: "powerBus", fill: "#334155" } } },
              },
            ],
          },
        },
        {
          id: "payload",
          parent: "cubeSat",
          shape: "rect",
          width: 140,
          height: 50,
          autoLayout: true,
          ports: {
            groups: { in: { position: "left" }, out: { position: "right" } },
            items: [
              {
                id: "powerIn",
                group: "in",
                label: { position: { name: "left" }, attrs: { text: { text: "powerIn", fill: "#334155" } } },
              },
            ],
          },
        },
      ],
      edges: [
        {
          id: "e1",
          shape: "edge",
          source: { cell: "solar", port: "dcOut" },
          target: { cell: "battery", port: "powerBus" },
          labels: [{ attrs: { text: { text: "«connect»", fill: "#334155" }, rect: { fill: "#ffffff" } } }],
        },
        {
          id: "e2",
          shape: "edge",
          source: { cell: "battery", port: "powerBus" },
          target: { cell: "payload", port: "powerIn" },
          labels: [{ attrs: { text: { text: "«connect»", fill: "#334155" }, rect: { fill: "#ffffff" } } }],
        },
      ],
    };

    const normalized = prepareDiagramRenderModel({} as any, diagramData, true);
    const pkg = normalized.nodes.find((n) => n.id === "pkg")!;
    const cubeSat = normalized.nodes.find((n) => n.id === "cubeSat")!;
    const solar = normalized.nodes.find((n) => n.id === "solar")!;
    const battery = normalized.nodes.find((n) => n.id === "battery")!;
    const payload = normalized.nodes.find((n) => n.id === "payload")!;

    assert.ok(
      cubeSat.x >= pkg.x && cubeSat.x + cubeSat.width <= pkg.x + pkg.width,
      "cubeSat must fit inside pkg width",
    );
    assert.ok(
      cubeSat.y >= pkg.y && cubeSat.y + cubeSat.height <= pkg.y + pkg.height,
      "cubeSat must fit inside pkg height",
    );
    for (const child of [solar, battery, payload]) {
      assert.ok(
        child.x >= cubeSat.x && child.x + child.width <= cubeSat.x + cubeSat.width,
        `${child.id} must fit inside cubeSat width`,
      );
      assert.ok(
        child.y >= cubeSat.y && child.y + child.height <= cubeSat.y + cubeSat.height,
        `${child.id} must fit inside cubeSat height`,
      );
    }

    const gapSolarBattery = battery.x - (solar.x + solar.width);
    const gapBatteryPayload = payload.x - (battery.x + battery.width);
    assert.ok(
      gapSolarBattery >= 100,
      `Expected label-aware gap >= 100 between solar and battery, got ${gapSolarBattery}`,
    );
    assert.ok(
      gapBatteryPayload >= 100,
      `Expected label-aware gap >= 100 between battery and payload, got ${gapBatteryPayload}`,
    );

    const dcOutPort = (solar.ports as { items?: any[] })?.items?.[0];
    assert.strictEqual(dcOutPort?.label?.attrs?.text?.fill, "#cbd5e1", "Dark-mode port label must adapt to light text");
  });
});
