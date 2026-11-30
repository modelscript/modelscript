// SPDX-License-Identifier: AGPL-3.0-or-later

import { CstDocumentSession } from "@modelscript/dsl/unparser";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SysML2DiagramBackend } from "../src/diagram-backend.js";
import {
  computeSysML2ConnectionInsert,
  computeSysML2ElementInsert,
  computeSysML2NameEdit,
  computeSysML2ParameterEdit,
  planSysml2EditsOnSession,
} from "../src/diagram/edits.js";
import { createEmptyLayout, serializeLayout, updateConnectionVertices } from "../src/diagram/layout.js";
import { buildSysML2DiagramData } from "../src/factory.js";
import { sysml2TypingRules, sysml2Views } from "../src/views.js";

function applyEdits(
  text: string,
  edits: {
    range: { start: { line: number; character: number }; end: { line: number; character: number } };
    newText: string;
  }[],
): string {
  const lines = text.split("\n");
  const toOffset = (pos: { line: number; character: number }) =>
    lines.slice(0, pos.line).reduce((acc, l) => acc + l.length + 1, 0) + pos.character;
  let out = text;
  const sorted = [...edits].sort((a, b) => toOffset(b.range.start) - toOffset(a.range.start));
  for (const e of sorted) {
    out = out.slice(0, toOffset(e.range.start)) + e.newText + out.slice(toOffset(e.range.end));
  }
  return out;
}

describe("SysML v2 Diagram Views, Edits & Sidecar Hardening", () => {
  it("configures updated rule names in sysml2Views and sysml2TypingRules", () => {
    assert.ok(sysml2Views.BDD!.excludeRules!.includes("FlowUsage"));
    assert.ok(!sysml2Views.BDD!.excludeRules!.includes("FlowConnectionUsage"));
    assert.ok(sysml2Views.Sequence!.includeRules!.includes("FlowUsage"));
    assert.ok(!sysml2Views.Sequence!.includeRules!.includes("FlowConnectionUsage"));
    assert.ok(sysml2Views.Activity!.includeRules!.includes("IfActionUsage"));
    assert.ok(sysml2Views.Activity!.includeRules!.includes("WhileLoopActionUsage"));
    assert.ok(sysml2Views.Activity!.includeRules!.includes("ForLoopActionUsage"));
    assert.ok(sysml2Views.Activity!.includeRules!.includes("FlowUsage"));
    assert.ok(sysml2Views.Requirement!.includeRules!.includes("RequirementVerificationUsage"));
    assert.ok(sysml2Views.Requirement!.includeRules!.includes("VerificationCaseDefinition"));
    assert.ok(sysml2Views.Requirement!.includeRules!.includes("VerificationCaseUsage"));
    assert.ok(sysml2Views.Requirement!.includeRules!.includes("PartDefinition"));
    assert.ok(sysml2Views.Requirement!.includeRules!.includes("PartUsage"));
    assert.ok(sysml2TypingRules.includes("ConjugatedPortTyping"));
  });

  it("builds FlowUsage in Sequence view and RequirementVerificationUsage in Requirement view via buildSysML2DiagramData", () => {
    const fakeIndex = {
      symbols: new Map([
        ["pkg", { id: "pkg", ruleName: "Package", name: "System", parentId: null, metadata: {} }],
        ["a", { id: "a", ruleName: "PartUsage", name: "sender", parentId: "pkg", metadata: {} }],
        ["b", { id: "b", ruleName: "PartUsage", name: "receiver", parentId: "pkg", metadata: {} }],
        [
          "flow1",
          {
            id: "flow1",
            ruleName: "FlowUsage",
            name: "msg",
            parentId: "pkg",
            metadata: { source: "sender", target: "receiver" },
          },
        ],
        ["req1", { id: "req1", ruleName: "RequirementUsage", name: "R1", parentId: "pkg", metadata: {} }],
        ["vc1", { id: "vc1", ruleName: "VerificationCaseUsage", name: "V1", parentId: "pkg", metadata: {} }],
        ["ver1", { id: "ver1", ruleName: "VerifyRequirementUsage", name: "R1", parentId: "vc1", metadata: {} }],
        ["verRef", { id: "verRef", ruleName: "OwnedReferenceSubsetting", name: "V1", parentId: "ver1", metadata: {} }],
      ]),
      childrenOf: new Map([
        ["pkg", ["a", "b", "flow1", "req1", "vc1"]],
        ["vc1", ["ver1"]],
        ["ver1", ["verRef"]],
      ]),
    };

    const seqData = buildSysML2DiagramData(fakeIndex as any, "file:///sys.sysml", undefined, "Sequence");
    assert.ok(
      seqData.edges.some((e) => e.id.includes("flow1")),
      "Sequence view must emit FlowUsage edge",
    );

    const reqData = buildSysML2DiagramData(fakeIndex as any, "file:///sys.sysml", undefined, "Requirement");
    assert.ok(reqData.nodes.some((n) => n.id === "n_req1"));
    assert.ok(reqData.nodes.some((n) => n.id === "n_vc1"));
    assert.ok(
      reqData.edges.some((e) => e.id.includes("ver1")),
      "Requirement view must emit RequirementVerificationUsage edge",
    );
  });

  it("sanitizes dotted port names in computeSysML2ConnectionInsert and omits invalid : Connect", () => {
    const doc = `package P {\n  part engine;\n  part wheels;\n}\n`;
    const edits = computeSysML2ConnectionInsert(doc, "engine.torqueOut", "wheels.torqueIn", null);
    assert.strictEqual(edits.length, 1);
    const result = applyEdits(doc, edits);
    assert.ok(
      result.includes("connection engine_torqueOut_to_wheels_torqueIn connect engine.torqueOut to wheels.torqueIn;"),
    );
    assert.ok(!result.includes(": Connect"));
  });

  it("inserts drilled-down components into target className container and uses valid templates", () => {
    const doc = `package VehicleModel {\n  part def Engine {\n  }\n  part def Chassis {\n  }\n}\n`;
    const session = new CstDocumentSession({ uri: "file:///v.sysml", text: doc, version: 1 });
    const planned = planSysml2EditsOnSession(
      session,
      [
        { type: "addComponent", className: "PartUsage", name: "piston" },
        { type: "addComponent", className: "AnalysisCaseDefinition", name: "ThermalAnalysis" },
        { type: "addComponent", className: "ActorDefinition", name: "Driver" },
      ],
      "Engine",
    );
    const updated = applyEdits(doc, planned.edits);
    const engineIdx = updated.indexOf("part def Engine");
    const chassisIdx = updated.indexOf("part def Chassis");
    const pistonIdx = updated.indexOf("part piston;");
    assert.ok(pistonIdx > engineIdx && pistonIdx < chassisIdx, "piston must be inserted inside Engine");
    assert.ok(updated.includes("analysis def ThermalAnalysis {"));
    assert.ok(updated.includes("part def Driver {"));

    const elemEdits = computeSysML2ElementInsert(doc, "AnalysisCaseUsage", "thermalCheck", undefined, null, {
      containerName: "Engine",
    });
    const updatedUsage = applyEdits(doc, elemEdits);
    assert.ok(updatedUsage.includes("analysis thermalCheck;"));
  });

  it("edits attribute parameters while preserving trailing [unit] suffixes", () => {
    const doc = `package P {\n  part def Vehicle {\n    attribute mass = 1500 [kg];\n    attribute ratio : Real = 3.5;\n    attribute gears : Integer;\n  }\n}\n`;
    const e1 = computeSysML2ParameterEdit(null, doc, "Vehicle", "mass", "1850");
    assert.strictEqual(e1.length, 1);
    const d1 = applyEdits(doc, e1);
    assert.ok(d1.includes("attribute mass = 1850 [kg];"), `Expected preserved unit, got:\n${d1}`);

    const e2 = computeSysML2ParameterEdit(null, d1, "Vehicle", "ratio", "4.1");
    assert.strictEqual(e2.length, 1);
    const d2 = applyEdits(d1, e2);
    assert.ok(d2.includes("attribute ratio : Real = 4.1;"), `Expected updated ratio, got:\n${d2}`);

    const e3 = computeSysML2ParameterEdit(null, d2, "Vehicle", "gears", "6");
    assert.strictEqual(e3.length, 1);
    const d3 = applyEdits(d2, e3);
    assert.ok(d3.includes("attribute gears : Integer = 6;"), `Expected inserted value, got:\n${d3}`);
  });

  it("renames element and its references cleanly within enclosing scope without touching sibling scopes", () => {
    const doc = `package P {
  part def Vehicle {
    part engine : Engine;
    part wheels : Wheel;
    connection engine_to_wheels connect engine.out to wheels.in;
  }
  part def Drone {
    part engine : Motor;
  }
}`;
    const edits = computeSysML2NameEdit(null, doc, "engine", "powertrain");
    const updated = applyEdits(doc, edits);
    assert.ok(updated.includes("part powertrain : Engine;"), `Expected renamed declaration, got:\n${updated}`);
    assert.ok(
      updated.includes("connect powertrain.out to wheels.in;"),
      `Expected renamed connection reference, got:\n${updated}`,
    );
    assert.ok(
      updated.includes("part def Drone {\n    part engine : Motor;"),
      `Sibling Drone.engine must remain untouched, got:\n${updated}`,
    );
  });

  it("normalizes n_<id> endpoints to symbol names when saving .sysml.layout connection waypoints", () => {
    let layout = createEmptyLayout();
    const backend = new SysML2DiagramBackend({
      getDocumentText: () => "package P { part a; part b; connection c connect a to b; }",
      getLayout: () => layout,
      setLayout: (_uri, l) => {
        layout = l as typeof layout;
      },
      createEmptyLayout: () => createEmptyLayout(),
      updateElementPositions: (l) => l,
      updateConnectionVertices: (l, updates) => updateConnectionVertices(l as typeof layout, updates),
      removeElements: (l) => l,
      serializeLayout: (l) => serializeLayout(l as typeof layout),
      buildDiagramData: () => null,
      getSysML2Parser: () => null,
      computeConnectionInsert: () => [],
      computeConnectionDelete: () => [],
      computeElementInsert: () => [],
      computeElementDelete: () => [],
      generateUniqueName: () => "x",
      computeNameEdit: () => [],
      computeDescriptionEdit: () => [],
      computeParameterEdit: () => [],
      getUnifiedIndex: () => ({
        symbols: new Map([
          ["s1", { id: "s1", name: "a" }],
          ["s2", { id: "s2", name: "b" }],
        ]),
      }),
    });

    const res = backend.applyEdits({
      uri: "file:///P.sysml",
      seq: 1,
      actions: [
        {
          type: "moveEdge",
          edges: [{ source: "n_s1.out", target: "n_s2.in", points: [{ x: 100, y: 200 }] }],
        },
      ],
    });
    const parsed = JSON.parse(res.sidecarContent!);
    assert.ok(parsed.connections["a.out→b.in"], "Saved layout key should resolve n_s1.out->n_s2.in to a.out→b.in");
  });

  it("deletes SysML2 elements and connections without substring collisions (p1 vs p10) or wiping shared-line braces", async () => {
    const { computeSysML2ElementDelete, computeSysML2ConnectionDelete } = await import("../src/diagram/edits.js");

    const applyEdits = (
      text: string,
      edits: Array<{
        range: { start: { line: number; character: number }; end: { line: number; character: number } };
        newText: string;
      }>,
    ) => {
      const lines = text.split("\n");
      const sorted = [...edits].sort((a, b) =>
        b.range.start.line !== a.range.start.line
          ? b.range.start.line - a.range.start.line
          : b.range.start.character - a.range.start.character,
      );
      for (const e of sorted) {
        const before = (lines[e.range.start.line] ?? "").slice(0, e.range.start.character);
        const after = (lines[e.range.end.line] ?? "").slice(e.range.end.character);
        const rep = e.newText.split("\n");
        rep[0] = before + rep[0];
        rep[rep.length - 1] += after;
        lines.splice(e.range.start.line, Math.max(0, e.range.end.line - e.range.start.line + 1), ...rep);
      }
      return lines.join("\n");
    };

    // 1. Substring safety: deleting `p1` must NOT delete connection referencing `p10`
    const subDoc = `package SubTest {
  part p1 : A;
  part p10 : A;
  part b : B;
  connection c1 connect p1.out to b.in;
  connection c10 connect p10.out to b.in;
}`;
    const afterDelP1 = applyEdits(subDoc, computeSysML2ElementDelete(subDoc, ["p1"], null));
    assert.ok(!afterDelP1.includes("part p1 : A;"), "p1 must be removed");
    assert.ok(!afterDelP1.includes("connection c1 "), "connection c1 referencing p1 must be removed");
    assert.ok(afterDelP1.includes("part p10 : A;"), "p10 must remain");
    assert.ok(
      afterDelP1.includes("connection c10 connect p10.out to b.in;"),
      "connection c10 referencing p10 must NOT be deleted",
    );

    const afterDelConn = applyEdits(subDoc, computeSysML2ConnectionDelete(subDoc, "p1", "b", null));
    assert.ok(!afterDelConn.includes("connection c1 "), "c1 must be removed");
    assert.ok(afterDelConn.includes("connection c10 connect p10.out to b.in;"), "c10 must remain untouched");

    // 2. Shared-line block safety: deleting `a` in `package P { part a : A; part b : B; }` preserves `{`, `}`, and `b`
    const oneLineDoc = `package P { part a : A; part b : B; }`;
    const afterInlineDel = applyEdits(oneLineDoc, computeSysML2ElementDelete(oneLineDoc, ["a"], null));
    assert.ok(afterInlineDel.includes("package P {"), `opening brace must be preserved: ${afterInlineDel}`);
    assert.ok(afterInlineDel.includes("part b : B;"), `sibling part b must be preserved: ${afterInlineDel}`);
    assert.ok(afterInlineDel.includes("}"), `closing brace must be preserved: ${afterInlineDel}`);
    assert.ok(!afterInlineDel.includes("part a : A;"), `part a must be deleted: ${afterInlineDel}`);
  });
});
