// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findDiagramNodeForCadPart } from "../src/workbench/util/cad-part-matching.js";
import type { DiagramNode } from "../src/workbench/util/lsp-bridge.js";

function makeNode(id: string, overrides?: Partial<NonNullable<DiagramNode["properties"]>>): DiagramNode {
  return {
    id,
    properties: {
      name: id,
      className: "Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape",
      classKind: "model",
      ...overrides,
    },
  };
}

describe("findDiagramNodeForCadPart", () => {
  it("matches exact node id (e.g. Modelica MultiBody visualizer)", () => {
    const iconSvg = '<svg viewBox="0 0 100 100"><rect width="100" height="100"/></svg>';
    const nodes: DiagramNode[] = [
      makeNode("shoulderJoint", { className: "Modelica.Mechanics.Rotational.Components.Inertia" }),
      makeNode("basePedestal", { iconSvg }),
    ];

    const matched = findDiagramNodeForCadPart("basePedestal", nodes);
    assert.equal(matched?.id, "basePedestal");
    assert.equal(matched?.properties?.iconSvg, iconSvg);
  });

  it("matches by properties.name when node id differs", () => {
    const nodes: DiagramNode[] = [
      makeNode("node_42", { name: "upperArm", className: "Modelica.Mechanics.MultiBody.Parts.BodyBox" }),
    ];

    const matched = findDiagramNodeForCadPart("upperArm", nodes);
    assert.equal(matched?.id, "node_42");
  });

  it("matches hierarchical dot-separated prefixes from longest to shortest", () => {
    const nodes: DiagramNode[] = [
      makeNode("arm", { className: "Robot.Arm" }),
      makeNode("arm.upperLink", { className: "Robot.UpperLink" }),
    ];

    assert.equal(findDiagramNodeForCadPart("arm.upperLink.shape", nodes)?.id, "arm.upperLink");
    assert.equal(findDiagramNodeForCadPart("arm.base.cylinder", nodes)?.id, "arm");
  });

  it("matches slash-separated and colon-separated path segments (URDF / USD)", () => {
    const nodes: DiagramNode[] = [
      makeNode("link_1", { className: "urdf.link" }),
      makeNode("UpperArm", { className: "usd.Xform" }),
    ];

    assert.equal(findDiagramNodeForCadPart("link_1/visual_0", nodes)?.id, "link_1");
    assert.equal(findDiagramNodeForCadPart("/World/Arm/UpperArm", nodes)?.id, "UpperArm");
  });

  it("falls back to case-insensitive matching and displayName matching", () => {
    const nodes: DiagramNode[] = [makeNode("EndEffector", { className: "Modelica.Mechanics.MultiBody.Parts.Body" })];

    assert.equal(findDiagramNodeForCadPart("endeffector", nodes)?.id, "EndEffector");
    assert.equal(findDiagramNodeForCadPart("raw_part_id", nodes, "EndEffector")?.id, "EndEffector");
  });

  it("skips synthetic diagram nodes and handles null or empty node lists", () => {
    const nodes: DiagramNode[] = [makeNode("__diagram_root"), makeNode("solder_dot_1"), makeNode("wire_crossing_2")];

    assert.equal(findDiagramNodeForCadPart("__diagram_root", nodes), undefined);
    assert.equal(findDiagramNodeForCadPart("solder_dot_1", nodes), undefined);
    assert.equal(findDiagramNodeForCadPart("wire_crossing_2", nodes), undefined);
    assert.equal(findDiagramNodeForCadPart("basePedestal", null), undefined);
    assert.equal(findDiagramNodeForCadPart("basePedestal", []), undefined);
  });
});
