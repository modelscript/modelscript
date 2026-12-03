// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PolyglotDiagramData } from "@modelscript/diagram/builder";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  renderSysML2DiagramText,
  toD2,
  toGraphvizDot,
  toMermaid,
  toPlantUml,
  type SysML2TextDiagramFormat,
} from "../src/diagram/index.js";
import { buildSysML2DiagramData, createSysML2WorkspaceIndex, getSysmlParser } from "../src/factory.js";

async function parseAndBuildDiagram(source: string, uri: string, view: string): Promise<PolyglotDiagramData> {
  const parser = getSysmlParser();
  assert.ok(parser, "SysML v2 WASM parser must be loaded");

  const ws = createSysML2WorkspaceIndex();
  ws.register(uri, () => {
    const tree = parser.parse(source);
    assert.ok(tree?.rootNode, `Parser must return rootNode for ${uri}`);
    const hasErr =
      typeof tree.rootNode.hasError === "function"
        ? tree.rootNode.hasError()
        : Boolean((tree.rootNode as { hasError?: boolean }).hasError);
    assert.equal(hasErr, false, `Expected syntax-error-free parse for ${uri}`);
    return tree.rootNode;
  });

  const unified = await ws.getIndexAsync();
  return buildSysML2DiagramData(
    unified as unknown as Parameters<typeof buildSysML2DiagramData>[0],
    uri,
    undefined,
    view,
  );
}

describe("SysML v2 Text-Diagram Exporters (Mermaid, DOT, PlantUML, D2)", () => {
  it("exports a real parsed SysML v2 BDD model across all 4 formats deterministically", async () => {
    const source = `
      package VehicleTaxonomy {
        port def DrivePort {
          attribute torque : Real;
        }
        part def Vehicle {
          attribute mass : Real = 1500.0;
          port drive : DrivePort;
        }
        part def ElectricCar :> Vehicle {
          attribute batteryCapacity : Real = 85.0;
        }
      }
    `;

    const diagram = await parseAndBuildDiagram(source, "sysml2://test/bdd.sysml", "BDD");
    assert.ok(diagram.nodes.length >= 3, "BDD diagram should contain VehicleTaxonomy, Vehicle, and ElectricCar");

    const mermaid = toMermaid(diagram, "BDD");
    assert.ok(mermaid.startsWith("classDiagram\n"), `Expected classDiagram header, got:\n${mermaid}`);
    assert.ok(mermaid.includes("Vehicle"), "Mermaid BDD should include Vehicle");
    assert.ok(mermaid.includes("ElectricCar"), "Mermaid BDD should include ElectricCar");
    assert.ok(mermaid.includes("--|>"), "Mermaid BDD should include specialization arrow --|>");
    assert.ok(mermaid.includes("mass"), "Mermaid BDD should include mass attribute compartment");

    const dot = toGraphvizDot(diagram);
    assert.ok(dot.startsWith("digraph SysML2Diagram {\n"), `Expected digraph header, got:\n${dot}`);
    assert.ok(dot.includes("subgraph cluster_"), "DOT BDD should emit subgraph cluster_ for package");
    assert.ok(dot.includes("Vehicle"), "DOT BDD should include Vehicle");
    assert.ok(dot.includes("ElectricCar"), "DOT BDD should include ElectricCar");
    assert.ok(dot.includes("arrowhead=empty"), "DOT BDD should emit hollow arrowhead for specialization");

    const plantuml = toPlantUml(diagram);
    assert.ok(plantuml.startsWith("@startuml\n"), `Expected @startuml header, got:\n${plantuml}`);
    assert.ok(plantuml.trimEnd().endsWith("@enduml"), "PlantUML BDD should end with @enduml");
    assert.ok(plantuml.includes('package "VehicleTaxonomy"'), "PlantUML BDD should emit package container");
    assert.ok(plantuml.includes("--|>"), "PlantUML BDD should emit specialization arrow --|>");

    const d2 = toD2(diagram);
    assert.ok(d2.includes('"VehicleTaxonomy"'), "D2 BDD should emit VehicleTaxonomy container");
    assert.ok(d2.includes("Vehicle"), "D2 BDD should include Vehicle");
    assert.ok(d2.includes("ElectricCar"), "D2 BDD should include ElectricCar");
    assert.ok(d2.includes("->"), "D2 BDD should emit directed specialization edge");

    // Determinism check
    const formats: SysML2TextDiagramFormat[] = ["mermaid", "dot", "plantuml", "d2"];
    for (const fmt of formats) {
      const first = renderSysML2DiagramText(diagram, fmt, "BDD");
      const second = renderSysML2DiagramText(diagram, fmt, "BDD");
      assert.strictEqual(first, second, `Output for format ${fmt} must be deterministic`);
    }
  });

  it("exports a real parsed SysML v2 IBD model with nested parts, ports, and connections", async () => {
    const source = `
      package PowertrainModel {
        port def PowerPort;
        part def Engine {
          port powerOut : PowerPort;
        }
        part def Transmission {
          port torqueIn : PowerPort;
        }
        part def Powertrain {
          port externalFeed : PowerPort;
          part engine : Engine;
          part transmission : Transmission;
          connection c_del connect externalFeed to engine.powerOut;
          connection c_asm connect engine.powerOut to transmission.torqueIn;
        }
      }
    `;

    const diagram = await parseAndBuildDiagram(source, "sysml2://test/ibd.sysml", "IBD");
    assert.ok(diagram.nodes.length >= 3, "IBD diagram should contain Powertrain, engine, transmission");
    assert.ok(diagram.edges.length >= 1, "IBD diagram should contain connection edges");

    const mermaid = toMermaid(diagram, "IBD");
    assert.ok(mermaid.startsWith("flowchart LR\n"), `Expected flowchart LR header, got:\n${mermaid}`);
    assert.ok(mermaid.includes("subgraph "), "Mermaid IBD should emit subgraph for Powertrain container");
    assert.ok(mermaid.includes("engine"), "Mermaid IBD should include engine");
    assert.ok(mermaid.includes("transmission"), "Mermaid IBD should include transmission");
    assert.ok(
      mermaid.includes("powerOut") || mermaid.includes("torqueIn"),
      "Mermaid IBD should include connected port names",
    );

    const dot = toGraphvizDot(diagram);
    assert.ok(dot.includes("subgraph cluster_"), "DOT IBD should emit subgraph cluster_ for Powertrain");
    assert.ok(dot.includes("engine"), "DOT IBD should include engine");
    assert.ok(dot.includes("transmission"), "DOT IBD should include transmission");
    assert.ok(dot.includes("->"), "DOT IBD should emit connection edges");

    const plantuml = toPlantUml(diagram);
    assert.ok(plantuml.startsWith("@startuml\n"));
    assert.ok(plantuml.trimEnd().endsWith("@enduml"));
    assert.ok(plantuml.includes("Powertrain"), "PlantUML IBD should include Powertrain");
    assert.ok(plantuml.includes("engine"), "PlantUML IBD should include engine");
    assert.ok(plantuml.includes("transmission"), "PlantUML IBD should include transmission");

    const d2 = toD2(diagram);
    assert.ok(d2.includes("Powertrain"), "D2 IBD should include Powertrain container");
    assert.ok(d2.includes("engine"), "D2 IBD should include engine");
    assert.ok(d2.includes("transmission"), "D2 IBD should include transmission");
    assert.ok(d2.includes("."), "D2 IBD should reference nested nodes with dot paths");
    assert.ok(d2.includes("->"), "D2 IBD should emit directed connections");
  });

  it("exports a real parsed SysML v2 StateMachine model with pseudostates and guarded transitions", async () => {
    const source = `
      state def ThermalController {
        state Idle;
        state Cooling;
        state Heating;

        transition coolOn first Idle if temp > 25 then Cooling;
        transition heatOn first Idle if temp <= 25 then Heating;
      }
    `;

    const diagram = await parseAndBuildDiagram(source, "sysml2://test/sm.sysml", "StateMachine");
    assert.ok(
      diagram.nodes.some((n) => n.id === "__pseudo_initial__"),
      "Should synthesize initial pseudostate",
    );
    assert.ok(
      diagram.nodes.some((n) => n.id === "__pseudo_final__"),
      "Should synthesize final pseudostate",
    );
    assert.ok(diagram.edges.length >= 2, "Should contain transitions");

    const mermaid = toMermaid(diagram, "StateMachine");
    assert.ok(mermaid.startsWith("stateDiagram-v2\n"), `Expected stateDiagram-v2 header, got:\n${mermaid}`);
    assert.ok(
      mermaid.includes("[*] -->"),
      `Mermaid StateMachine should emit initial pseudostate transition:\n${mermaid}`,
    );
    assert.ok(
      mermaid.includes("--> [*]"),
      `Mermaid StateMachine should emit final pseudostate transition:\n${mermaid}`,
    );
    assert.ok(mermaid.includes("Idle"), `Mermaid StateMachine should include Idle state:\n${mermaid}`);
    assert.ok(mermaid.includes("Cooling"), `Mermaid StateMachine should include Cooling state:\n${mermaid}`);
    assert.ok(
      mermaid.includes("transition") || mermaid.includes("coolOn") || mermaid.includes("temp > 25"),
      `Mermaid StateMachine should include transition label:\n${mermaid}`,
    );

    const dot = toGraphvizDot(diagram);
    assert.ok(dot.includes("shape=circle"), "DOT StateMachine should render initial pseudostate as circle");
    assert.ok(dot.includes("shape=doublecircle"), "DOT StateMachine should render final pseudostate as doublecircle");
    assert.ok(dot.includes("subgraph cluster_"), "DOT StateMachine should group composite state");
    assert.ok(
      dot.includes("transition") || dot.includes("coolOn") || dot.includes("temp > 25"),
      `DOT StateMachine should include transition label:\n${dot}`,
    );

    const plantuml = toPlantUml(diagram);
    assert.ok(plantuml.includes("state "), "PlantUML StateMachine should emit state declarations");
    assert.ok(plantuml.includes("[*] -->"), "PlantUML StateMachine should emit [*] initial transition");
    assert.ok(plantuml.includes("--> [*]"), "PlantUML StateMachine should emit [*] final transition");
    assert.ok(
      plantuml.includes("transition") || plantuml.includes("coolOn") || plantuml.includes("temp > 25"),
      `PlantUML StateMachine should include transition label:\n${plantuml}`,
    );

    const d2 = toD2(diagram);
    assert.ok(d2.includes("ThermalController"), "D2 StateMachine should include ThermalController container");
    assert.ok(d2.includes("Idle"), "D2 StateMachine should include Idle");
    assert.ok(d2.includes("Cooling"), "D2 StateMachine should include Cooling");
    assert.ok(
      d2.includes("transition") || d2.includes("coolOn") || d2.includes("temp > 25"),
      `D2 StateMachine should include transition label:\n${d2}`,
    );
  });

  it("exports a real parsed SysML v2 Requirement model with satisfy and verify relations", async () => {
    const source = `
      package SafetyRequirements {
        part def BrakeSystem {
          attribute stoppingDistance : Real = 32.0;
        }
        part brakes : BrakeSystem;
        requirement def StoppingDistanceReq {
          attribute maxDistance : Real = 40.0;
        }
        requirement stopReq : StoppingDistanceReq;
        satisfy stopReq by brakes;
        verification def BrakeTrackTest;
        verification trackTest : BrakeTrackTest {
          verify stopReq;
        }
      }
    `;

    const diagram = await parseAndBuildDiagram(source, "sysml2://test/req.sysml", "Requirement");
    assert.ok(
      diagram.nodes.length >= 4,
      "Requirement diagram should contain requirements, parts, and verification case",
    );

    const mermaid = toMermaid(diagram, "Requirement");
    assert.ok(mermaid.startsWith("classDiagram\n"), `Expected classDiagram header, got:\n${mermaid}`);
    assert.ok(mermaid.includes("StoppingDistanceReq"), "Mermaid Requirement should include StoppingDistanceReq");
    assert.ok(mermaid.includes("BrakeSystem"), "Mermaid Requirement should include BrakeSystem");
    assert.ok(mermaid.includes("stopReq"), "Mermaid Requirement should include stopReq");

    const dot = toGraphvizDot(diagram);
    assert.ok(dot.includes("subgraph cluster_"), "DOT Requirement should group SafetyRequirements package");
    assert.ok(dot.includes("StoppingDistanceReq"), "DOT Requirement should include StoppingDistanceReq");
    assert.ok(dot.includes("stopReq"), "DOT Requirement should include stopReq");

    const plantuml = toPlantUml(diagram);
    assert.ok(plantuml.includes('package "SafetyRequirements"'), "PlantUML Requirement should emit package");
    assert.ok(plantuml.includes("StoppingDistanceReq"), "PlantUML Requirement should include StoppingDistanceReq");
    assert.ok(plantuml.includes("stopReq"), "PlantUML Requirement should include stopReq");

    const d2 = toD2(diagram);
    assert.ok(d2.includes("SafetyRequirements"), "D2 Requirement should include SafetyRequirements container");
    assert.ok(d2.includes("StoppingDistanceReq"), "D2 Requirement should include StoppingDistanceReq");
    assert.ok(d2.includes("stopReq"), "D2 Requirement should include stopReq");
  });

  it("sanitizes reserved keywords, special characters, and empty diagrams safely across all formats", () => {
    const trickyDiagram: PolyglotDiagramData = {
      diagramType: "All",
      nodes: [
        {
          id: "end",
          x: 0,
          y: 0,
          width: 120,
          height: 60,
          angle: 0,
          opacity: 1,
          zIndex: 1,
          markup: [],
          attrs: { label: { text: 'Block "A" | {1} <tag>' } },
          compartments: [{ header: "attrs", entries: ['x : Real = "1" {kg}'] }],
          properties: { className: "PartDefinition", description: "", parameters: [], ruleName: "PartDefinition" },
          autoLayout: true,
        },
        {
          id: "class",
          x: 0,
          y: 0,
          width: 120,
          height: 60,
          angle: 0,
          opacity: 1,
          zIndex: 1,
          markup: [],
          attrs: { label: { text: "Decision > 0\nNext" } },
          properties: { className: "DecisionNode", description: "", parameters: [], ruleName: "DecisionNode" },
          autoLayout: true,
        },
      ],
      edges: [
        {
          id: "e1",
          shape: "edge",
          zIndex: 1,
          source: "end",
          target: "class",
          attrs: {},
          labels: [{ attrs: { text: { text: 'guard | [a > 0] "ok"\nnow' } } }],
        },
      ],
    };

    const mermaidFlow = toMermaid(trickyDiagram, "All");
    assert.ok(mermaidFlow.startsWith("flowchart LR\n"));
    assert.ok(!mermaidFlow.includes("\n  end["), "Reserved 'end' ID must be prefixed/sanitized in Mermaid");
    assert.ok(mermaidFlow.includes("n_end"), "Sanitized 'end' ID should be prefixed");

    const mermaidClass = toMermaid(trickyDiagram, "BDD");
    assert.ok(mermaidClass.startsWith("classDiagram\n"));
    assert.ok(!mermaidClass.includes("\n  class class["), "Reserved 'class' ID must be prefixed in Mermaid");

    const dot = toGraphvizDot(trickyDiagram);
    assert.ok(dot.startsWith("digraph SysML2Diagram {\n"));
    assert.ok(dot.includes('\\"A\\"'), "Quotes must be escaped in DOT");
    assert.ok(dot.includes("\\{1\\}"), "Braces must be escaped in DOT record labels");

    const plantuml = toPlantUml(trickyDiagram);
    assert.ok(plantuml.startsWith("@startuml\n") && plantuml.trimEnd().endsWith("@enduml"));

    const d2 = toD2(trickyDiagram);
    assert.ok(d2.includes("direction: right"));
    assert.ok(d2.includes('\\"A\\"'), "Quotes must be escaped in D2");

    // Empty diagram handling
    const empty: PolyglotDiagramData = { nodes: [], edges: [] };
    assert.strictEqual(toMermaid(empty, "BDD"), "classDiagram\n");
    assert.strictEqual(toMermaid(empty, "StateMachine"), "stateDiagram-v2\n");
    assert.strictEqual(toMermaid(empty, "IBD"), "flowchart LR\n");
    assert.ok(toGraphvizDot(empty).startsWith("digraph SysML2Diagram {"));
    assert.strictEqual(toPlantUml(empty), "@startuml\n@enduml\n");
    assert.strictEqual(toD2(empty), "direction: right\n");
  });
});
