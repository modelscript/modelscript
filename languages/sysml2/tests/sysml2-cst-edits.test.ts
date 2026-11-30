// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeSysML2ConnectionDelete,
  computeSysML2ConnectionInsert,
  computeSysML2DescriptionEdit,
  computeSysML2ElementDelete,
  findCstEnclosingBlock,
  findCstNodeByName,
} from "../src/diagram/edits.js";
import {
  createEmptyLayout,
  findElementLayout,
  updateElementPositions,
  type SysML2Layout,
} from "../src/diagram/layout.js";

describe("SysML v2 CST-Guided Concrete Syntax Rewriting", () => {
  it("should find declaration nodes by name in CST tree", () => {
    const mockTree = {
      rootNode: {
        type: "Package",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 10, column: 1 },
        namedChildCount: 2,
        namedChild(i: number) {
          if (i === 0) {
            return {
              type: "PartDefinition",
              startPosition: { row: 1, column: 2 },
              endPosition: { row: 4, column: 3 },
              namedChildCount: 1,
              namedChild(ci: number) {
                return { type: "Identification", text: "Vehicle", namedChildCount: 0 };
              },
            };
          }
          return {
            type: "PartUsage",
            startPosition: { row: 5, column: 2 },
            endPosition: { row: 5, column: 18 },
            namedChildCount: 1,
            namedChild(ci: number) {
              return { type: "Name", text: "engine", namedChildCount: 0 };
            },
          };
        },
      },
    };

    const node1 = findCstNodeByName(mockTree.rootNode, "Vehicle");
    assert.ok(node1);
    assert.strictEqual(node1.type, "PartDefinition");

    const node2 = findCstNodeByName(mockTree.rootNode, "engine");
    assert.ok(node2);
    assert.strictEqual(node2.type, "PartUsage");

    const nodeMissing = findCstNodeByName(mockTree.rootNode, "nonExistent");
    assert.strictEqual(nodeMissing, null);
  });

  it("should find enclosing block line for insertion using CST", () => {
    const mockTree = {
      rootNode: {
        type: "Package",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 12, column: 1 },
        namedChildCount: 0,
      },
    };

    const block = findCstEnclosingBlock(mockTree);
    assert.ok(block);
    assert.strictEqual(block.line, 12);
  });

  it("should compute exact CST-based element deletion without string heuristics", () => {
    const docText = `package TestPkg {
  part def Engine {
  }
  part wheel;
}`;
    const mockTree = {
      rootNode: {
        type: "Package",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 5, column: 1 },
        namedChildCount: 2,
        namedChild(i: number) {
          if (i === 0) {
            return {
              type: "PartDefinition",
              startPosition: { row: 1, column: 2 },
              endPosition: { row: 2, column: 3 },
              namedChildCount: 1,
              namedChild() {
                return { type: "Identification", text: "Engine" };
              },
            };
          }
          return {
            type: "PartUsage",
            startPosition: { row: 3, column: 2 },
            endPosition: { row: 3, column: 13 },
            namedChildCount: 1,
            namedChild() {
              return { type: "Name", text: "wheel" };
            },
          };
        },
      },
    };

    const edits = computeSysML2ElementDelete(docText, ["Engine"], mockTree);
    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0].range.start.line, 1);
    assert.strictEqual(edits[0].range.end.line, 3); // deletes through endLine + 1
  });

  it("should compute exact CST-based connection deletion", () => {
    const docText = `package ConnPkg {
  connection c1 : Connect connect a to b;
}`;
    const mockTree = {
      rootNode: {
        type: "Package",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 2, column: 1 },
        namedChildCount: 1,
        namedChild() {
          return {
            type: "ConnectionUsage",
            text: "connection c1 : Connect connect a to b;",
            startPosition: { row: 1, column: 2 },
            endPosition: { row: 1, column: 41 },
            namedChildCount: 0,
          };
        },
      },
    };

    const edits = computeSysML2ConnectionDelete(docText, "a", "b", mockTree);
    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0].range.start.line, 1);
    assert.strictEqual(edits[0].range.end.line, 2);
  });

  it("should generate connection (not transition) when connecting parts even if document declares an unrelated state", () => {
    const docText = `package MixedPkg {
  part def Battery;
  part def Inverter;
  state def UnrelatedOperatingState;
}`;
    const edits = computeSysML2ConnectionInsert(docText, "Battery", "Inverter", null);
    assert.strictEqual(edits.length, 1);
    assert.ok(edits[0].newText.includes("connection Battery_to_Inverter connect Battery to Inverter;"));
    assert.ok(!edits[0].newText.includes(": Connect"));
    assert.ok(!edits[0].newText.includes("transition first"));
  });

  it("should generate transition when connecting state definitions", () => {
    const docText = `package StatePkg {
  state def Standby;
  state def Running;
}`;
    const edits = computeSysML2ConnectionInsert(docText, "Standby", "Running", null);
    assert.strictEqual(edits.length, 1);
    assert.ok(edits[0].newText.includes("transition first Standby then Running;"));
  });

  it("should preserve symbolId in layout and resolve coordinates by symbolId even after external rename", () => {
    let layout: SysML2Layout = createEmptyLayout();
    layout = updateElementPositions(layout, [
      {
        name: "chassis",
        x: 100,
        y: 200,
        width: 180,
        height: 80,
        symbolId: "sym_sysml_42",
      },
    ]);

    assert.strictEqual(layout.elements["chassis"]?.symbolId, "sym_sysml_42");
    assert.strictEqual(layout.elements["chassis"]?.x, 100);

    // Update position without passing symbolId — should preserve existing symbolId
    layout = updateElementPositions(layout, [
      {
        name: "chassis",
        x: 120,
        y: 240,
        width: 180,
        height: 80,
      },
    ]);
    assert.strictEqual(layout.elements["chassis"]?.symbolId, "sym_sysml_42");
    assert.strictEqual(layout.elements["chassis"]?.x, 120);

    // Look up by original name
    const foundByName = findElementLayout(layout, "chassis", "sym_sysml_42");
    assert.ok(foundByName);
    assert.strictEqual(foundByName?.x, 120);

    // Look up by new name following an external textual rename to "chassisFrame" using symbolId fallback
    const foundBySymbolIdAfterRename = findElementLayout(layout, "chassisFrame", "sym_sysml_42");
    assert.ok(
      foundBySymbolIdAfterRename,
      "Coordinates must not be orphaned after external rename when symbolId matches",
    );
    assert.strictEqual(foundBySymbolIdAfterRename?.x, 120);
    assert.strictEqual(foundBySymbolIdAfterRename?.y, 240);
  });

  it("should compute description edit using CST tree and ignore braces inside strings/comments", () => {
    const docText = `package TestPkg {
  part def Vehicle {
    attribute desc = "ignore {braces} in strings"; // and line comment {
    /* and block comment {with braces} */
  }
}`;

    const mockTree = {
      rootNode: {
        type: "Package",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 5, column: 1 },
        namedChildCount: 1,
        namedChild(i: number) {
          return {
            type: "PartDefinition",
            startPosition: { row: 1, column: 2 },
            endPosition: { row: 4, column: 3 },
            namedChildCount: 1,
            namedChild(ci: number) {
              return { type: "Name", text: "Vehicle", namedChildCount: 0 };
            },
          };
        },
      },
    };

    const edits = computeSysML2DescriptionEdit(mockTree, docText, "Vehicle", "Ground transportation unit");
    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0]!.range.start.line, 1);
    assert.ok(edits[0]!.newText.includes("doc /* Ground transportation unit */"));
  });

  it("scaffolds package on blank .sysml files and closes unclosed blocks on broken files", async () => {
    const { SysML2DiagramBackend } = await import("../src/diagram-backend.js");
    const { computeSysML2ElementInsert } = await import("../src/diagram/edits.js");

    const blankEdits = computeSysML2ElementInsert("", "PartUsage", "engine");
    assert.strictEqual(blankEdits.length, 1);
    assert.ok(blankEdits[0]!.newText.includes("package Model {"), "blank insert should scaffold package Model");
    assert.ok(blankEdits[0]!.newText.includes("part engine"), "blank insert should include part engine");

    const brokenText = "package Broken {\n";
    const brokenEdits = computeSysML2ElementInsert(brokenText, "PartUsage", "wheel");
    assert.strictEqual(brokenEdits.length, 1);
    assert.ok(brokenEdits[0]!.newText.includes("}"), "broken unclosed package should be closed with }");

    const uri = "file:///tmp/blank.sysml";
    const backend = new SysML2DiagramBackend({
      getDocumentText: (u) => (u === uri ? "" : undefined),
      getLayout: () => null,
      setLayout: () => {},
      createEmptyLayout: () => ({ version: 1, positions: {} }),
      updateElementPositions: (l) => l,
      buildDiagramData: () => null,
      computeConnectionInsert: () => [],
      computeConnectionDelete: () => [],
      computeElementInsert: computeSysML2ElementInsert,
      computeElementDelete: () => [],
      generateUniqueName: (_t, base) => `${base}1`,
      computeNameEdit: () => [],
      computeDescriptionEdit: () => [],
      computeParameterEdit: () => [],
    });
    const res = backend.applyEdits({
      uri,
      seq: 1,
      actions: [{ type: "addComponent", className: "PartUsage", x: 100, y: 100 }],
    });
    assert.strictEqual(res.renderHint, "immediate");
    assert.ok(res.edits.length >= 1, "SysML2DiagramBackend.applyEdits must not bail out on empty string");
  });

  it("deletes SysML2 elements without substring collisions (p1 vs p10), ERROR nodes, or wiping single-line braces", async () => {
    const { computeSysML2ElementDelete, computeSysML2ConnectionDelete } = await import("../src/diagram/edits.js");

    const applySysmlEdits = (
      base: string,
      edits: Array<{
        range: { start: { line: number; character: number }; end: { line: number; character: number } };
        newText: string;
      }>,
    ) => {
      const lines = base.split("\n");
      const sorted = [...edits].sort((a, b) =>
        b.range.start.line !== a.range.start.line
          ? b.range.start.line - a.range.start.line
          : b.range.start.character - a.range.start.character,
      );
      for (const e of sorted) {
        const before = (lines[e.range.start.line] ?? "").slice(0, e.range.start.character);
        const after = (lines[e.range.end.line] ?? "").slice(e.range.end.character);
        const repl = (before + e.newText + after).split("\n");
        lines.splice(e.range.start.line, e.range.end.line - e.range.start.line + 1, ...repl);
      }
      return lines.join("\n");
    };

    const doc = [
      "package Net {",
      "  part p1 : PortBlock;",
      "  part p10 : PortBlock;",
      "  part load : Load;",
      "  connection c1 connect p1.out to load.in;",
      "  connection c10 connect p10.out to load.in;",
      "}",
    ].join("\n");

    const delEdits = computeSysML2ElementDelete(doc, ["p1"], null);
    const afterDel = applySysmlEdits(doc, delEdits);
    assert.ok(!afterDel.includes("part p1 :"), `p1 should be deleted:\n${afterDel}`);
    assert.ok(!afterDel.includes("connect p1.out"), `p1 connection should be deleted:\n${afterDel}`);
    assert.ok(afterDel.includes("part p10 : PortBlock;"), `p10 must remain intact:\n${afterDel}`);
    assert.ok(
      afterDel.includes("connection c10 connect p10.out to load.in;"),
      `p10 connection must remain intact:\n${afterDel}`,
    );

    const connDelEdits = computeSysML2ConnectionDelete(doc, "p1", "load", null);
    const afterConnDel = applySysmlEdits(doc, connDelEdits);
    assert.ok(!afterConnDel.includes("connect p1.out"));
    assert.ok(afterConnDel.includes("connect p10.out to load.in;"));

    // Single-line package with shared braces + ERROR sibling node in CST
    const singleLine = "package Compact { part a : A; part b : B; }";
    const mockTree = {
      rootNode: {
        type: "Package",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 0, column: singleLine.length },
        children: [
          {
            type: "ERROR",
            text: "part a : A;",
            startPosition: { row: 0, column: 0 },
            endPosition: { row: 0, column: singleLine.length },
            children: [{ type: "Name", text: "a" }],
          },
          {
            type: "PartUsage",
            startPosition: { row: 0, column: 18 },
            endPosition: { row: 0, column: 29 },
            children: [{ type: "Name", text: "a" }],
          },
          {
            type: "PartUsage",
            startPosition: { row: 0, column: 30 },
            endPosition: { row: 0, column: 41 },
            children: [{ type: "Name", text: "b" }],
          },
        ],
      },
    };
    const singleEdits = computeSysML2ElementDelete(singleLine, ["a"], mockTree);
    const afterSingle = applySysmlEdits(singleLine, singleEdits);
    assert.strictEqual(afterSingle, "package Compact { part b : B; }");
  });
});
