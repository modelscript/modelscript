// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeUrdfSemanticTokensData,
  formatUrdfDocument,
  getUrdfCodeActions,
  getUrdfCompletions,
  getUrdfDefinition,
  getUrdfDocumentSymbols,
  getUrdfHover,
  getUrdfInlayHints,
  getUrdfReferences,
  type LspTextEdit,
  parseUrdf,
  validateUrdf,
} from "../src/index.js";

const ROBOT_XML = `<?xml version="1.0"?>
<!-- 2-link arm with mimic gripper -->
<robot name="robot_arm">
  <link name="base_link">
    <inertial>
      <mass value="5.0"/>
      <inertia ixx="0.1" iyy="0.1" izz="0.1"/>
    </inertial>
  </link>
  <link name="link_1"/>
  <link name="gripper_finger"/>
  <joint name="shoulder_pan" type="revolute">
    <parent link="base_link"/>
    <child link="link_1"/>
    <axis xyz="0 0 1"/>
    <limit lower="-3.14" upper="3.14" effort="100" velocity="2"/>
  </joint>
  <joint name="finger_joint" type="revolute">
    <parent link="link_1"/>
    <child link="gripper_finger"/>
    <axis xyz="0 1 0"/>
    <limit lower="0.0" upper="0.8" effort="20" velocity="1"/>
    <mimic joint="shoulder_pan" multiplier="0.5" offset="0.0"/>
  </joint>
</robot>`;

function applyTextEdits(text: string, edits: LspTextEdit[]): string {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const offsetOf = (line: number, character: number) => (lineStarts[line] ?? text.length) + character;
  const sorted = [...edits].sort(
    (a, b) =>
      offsetOf(b.range.start.line, b.range.start.character) - offsetOf(a.range.start.line, a.range.start.character),
  );
  let out = text;
  for (const edit of sorted) {
    const s = offsetOf(edit.range.start.line, edit.range.start.character);
    const e = offsetOf(edit.range.end.line, edit.range.end.character);
    out = out.slice(0, s) + edit.newText + out.slice(e);
  }
  return out;
}

describe("URDF LSP Services (@modelscript/urdf)", () => {
  it("should validate clean URDF document without errors", () => {
    const diags = validateUrdf(ROBOT_XML);
    const errors = diags.filter((d) => d.severity === 1);
    assert.equal(errors.length, 0);
  });

  it("should extract document symbol hierarchy for links and joints", () => {
    const symbols = getUrdfDocumentSymbols(ROBOT_XML);
    assert.equal(symbols.length, 5);
    assert.ok(symbols.some((s) => s.name.includes("base_link")));
    assert.ok(symbols.some((s) => s.name.includes("link_1")));
    assert.ok(symbols.some((s) => s.name.includes("shoulder_pan")));
  });

  it("should generate markdown hover for element under offset", () => {
    const offset = ROBOT_XML.indexOf("shoulder_pan");
    const hover = getUrdfHover(ROBOT_XML, offset);
    assert.ok(hover);
    assert.ok(hover.contents.value.includes("shoulder_pan"));
  });

  it("should provide XML tag, joint type, and existing link/joint completions", () => {
    // 1. XML tags after '<'
    const tagSnippet = `<robot name="r"><`;
    const tagItems = getUrdfCompletions(tagSnippet, tagSnippet.length);
    const tagLabels = new Set(tagItems.map((i) => i.label));
    for (const expected of [
      "robot",
      "link",
      "joint",
      "inertial",
      "visual",
      "collision",
      "geometry",
      "origin",
      "limit",
      "axis",
      "dynamics",
      "mimic",
    ]) {
      assert.ok(tagLabels.has(expected), `Expected tag completion '${expected}'`);
    }

    // 2. Joint types inside type="..."
    const typeSnippet = `<robot name="r"><joint name="j1" type="`;
    const typeItems = getUrdfCompletions(typeSnippet, typeSnippet.length);
    const typeLabels = new Set(typeItems.map((i) => i.label));
    for (const jt of ["revolute", "continuous", "prismatic", "fixed", "floating", "planar"]) {
      assert.ok(typeLabels.has(jt), `Expected joint type completion '${jt}'`);
    }

    // 3. Existing link names inside link="..."
    const linkSnippet = `${ROBOT_XML.replace("</robot>", '  <joint name="j_new" type="fixed"><parent link="')}`;
    const linkItems = getUrdfCompletions(linkSnippet, linkSnippet.length);
    const linkLabels = new Set(linkItems.map((i) => i.label));
    assert.ok(linkLabels.has("base_link"));
    assert.ok(linkLabels.has("link_1"));
    assert.ok(linkLabels.has("gripper_finger"));

    // 4. Existing joint names inside mimic joint="..."
    const mimicSnippet = `${ROBOT_XML.replace("</robot>", '  <joint name="j_new" type="revolute"><mimic joint="')}`;
    const mimicItems = getUrdfCompletions(mimicSnippet, mimicSnippet.length);
    const mimicLabels = new Set(mimicItems.map((i) => i.label));
    assert.ok(mimicLabels.has("shoulder_pan"));
    assert.ok(mimicLabels.has("finger_joint"));
  });

  it("should resolve go-to-definition for parent/child links and mimic joints", () => {
    const uri = "file:///arm.urdf";

    // Jump from <parent link="base_link"/> to <link name="base_link">
    const parentRefOffset = ROBOT_XML.indexOf('link="base_link"') + 6;
    const parentDef = getUrdfDefinition(ROBOT_XML, parentRefOffset, uri);
    assert.ok(parentDef);
    assert.equal(parentDef.uri, uri);
    assert.equal(parentDef.range.start.line, 3); // 0-indexed line of <link name="base_link">

    // Jump from <child link="link_1"/> to <link name="link_1">
    const childRefOffset = ROBOT_XML.indexOf('link="link_1"') + 6;
    const childDef = getUrdfDefinition(ROBOT_XML, childRefOffset, uri);
    assert.ok(childDef);
    assert.equal(childDef.range.start.line, 9);

    // Jump from <mimic joint="shoulder_pan"/> to <joint name="shoulder_pan" ...>
    const mimicRefOffset = ROBOT_XML.indexOf('joint="shoulder_pan"') + 7;
    const mimicDef = getUrdfDefinition(ROBOT_XML, mimicRefOffset, uri);
    assert.ok(mimicDef);
    assert.equal(mimicDef.range.start.line, 11);
  });

  it("should find all references to link and joint names", () => {
    const uri = "file:///arm.urdf";

    // link_1 appears in <link name="link_1"/>, <child link="link_1"/>, and <parent link="link_1"/>
    const link1Offset = ROBOT_XML.indexOf('name="link_1"') + 6;
    const link1Refs = getUrdfReferences(ROBOT_XML, link1Offset, uri);
    assert.equal(link1Refs.length, 3);
    assert.ok(link1Refs.every((r) => r.uri === uri));

    // shoulder_pan appears in <joint name="shoulder_pan"> and <mimic joint="shoulder_pan">
    const jointOffset = ROBOT_XML.indexOf('joint="shoulder_pan"') + 7;
    const jointRefs = getUrdfReferences(ROBOT_XML, jointOffset, uri);
    assert.equal(jointRefs.length, 2);
  });

  it("should format messy URDF XML with 2-space indentation while preserving comments and attributes", () => {
    const messy = `<?xml version="1.0"?><!-- top comment --><robot   name="ugly_bot"><link name="base_link"><inertial><mass   value="2.5"/><inertia ixx="0.1"   iyy="0.1" izz="0.1"/></inertial></link><joint name="j1" type="revolute"><parent link="base_link"/><child link="tip"/></joint><link name="tip"/></robot>`;
    const formatted = formatUrdfDocument(messy);

    assert.ok(formatted.includes("<!-- top comment -->"), "Comment should be preserved");
    assert.ok(formatted.includes('<?xml version="1.0"?>'), "XML declaration should be preserved");
    assert.ok(formatted.includes('  <link name="base_link">'), "2-space indentation for link");
    assert.ok(formatted.includes("    <inertial>"), "4-space indentation for inertial");
    assert.ok(formatted.includes('      <mass value="2.5"/>'), "6-space indentation and normalized attrs");

    // Idempotence and lossless parse round-trip
    assert.equal(formatUrdfDocument(formatted), formatted);
    const parsed = parseUrdf(formatted);
    assert.equal(parsed.name, "ugly_bot");
    assert.equal(parsed.links.size, 2);
    assert.equal(parsed.joints.size, 1);
  });

  it("should provide quickfix code actions for zero-norm axis and invalid inertia", () => {
    const brokenXml = `<?xml version="1.0"?>
<robot name="broken_bot">
  <link name="base_link">
    <inertial>
      <mass value="2.0"/>
      <inertia ixx="0.0" ixy="0" ixz="0" iyy="-1.0" iyz="0" izz="0.0"/>
    </inertial>
  </link>
  <link name="arm_link">
    <inertial>
      <mass value="1.0"/>
      <inertia ixx="0.01" ixy="0" ixz="0" iyy="0.01" iyz="0" izz="0.5"/>
    </inertial>
  </link>
  <joint name="bad_axis_joint" type="revolute">
    <parent link="base_link"/>
    <child link="arm_link"/>
    <axis xyz="0 0 0"/>
    <limit lower="-1.5" upper="1.5" effort="50" velocity="2"/>
  </joint>
</robot>`;

    const uri = "file:///broken.urdf";
    const diags = validateUrdf(brokenXml);
    const actions = getUrdfCodeActions(brokenXml, diags, uri);

    const axisFix = actions.find((a) => a.title.includes("axis") && a.title.includes("0 0 1"));
    assert.ok(axisFix, "Expected quickfix for zero-norm joint axis");

    const baseInertiaFix = actions.find(
      (a) => a.title.includes("base_link") && a.title.toLowerCase().includes("inertia"),
    );
    assert.ok(baseInertiaFix, "Expected quickfix for non-positive inertia on base_link");

    const armInertiaFix = actions.find(
      (a) => a.title.includes("arm_link") && a.title.toLowerCase().includes("inertia"),
    );
    assert.ok(armInertiaFix, "Expected quickfix for triangle-inequality inertia on arm_link");

    // Apply all edits and confirm errors are eliminated
    const allEdits = [
      ...(axisFix.edit.changes[uri] ?? []),
      ...(baseInertiaFix.edit.changes[uri] ?? []),
      ...(armInertiaFix.edit.changes[uri] ?? []),
    ];
    const fixedXml = applyTextEdits(brokenXml, allEdits);
    assert.ok(fixedXml.includes('xyz="0 0 1"'));

    const postDiags = validateUrdf(fixedXml).filter((d) => d.severity === 1);
    assert.equal(postDiags.length, 0, `Expected 0 errors after applying quickfixes, got: ${JSON.stringify(postDiags)}`);
  });

  it("should compute valid delta-encoded semantic tokens data", () => {
    const data = computeUrdfSemanticTokensData(ROBOT_XML);
    assert.ok(data.length > 0, "Expected non-empty semantic tokens");
    assert.equal(data.length % 5, 0, "Semantic tokens data must be multiples of 5");

    const tokenTypeIds = new Set<number>();
    let hasDeclarationMod = false;
    for (let i = 0; i < data.length; i += 5) {
      const deltaLine = data[i]!;
      const deltaChar = data[i + 1]!;
      const length = data[i + 2]!;
      const tokenType = data[i + 3]!;
      const tokenMod = data[i + 4]!;
      assert.ok(deltaLine >= 0);
      assert.ok(deltaChar >= 0);
      assert.ok(length > 0);
      tokenTypeIds.add(tokenType);
      if ((tokenMod & 1) !== 0) hasDeclarationMod = true;
    }

    assert.ok(tokenTypeIds.has(0), "Expected keyword tokens for XML tags");
    assert.ok(tokenTypeIds.has(1), "Expected type tokens for joint types");
    assert.ok(tokenTypeIds.has(2), "Expected class tokens for link names");
    assert.ok(tokenTypeIds.has(3), "Expected variable tokens for joint names");
    assert.ok(tokenTypeIds.has(4), "Expected parameter tokens for attribute names");
    assert.ok(tokenTypeIds.has(7), "Expected number tokens for numeric values");
    assert.ok(tokenTypeIds.has(9), "Expected comment tokens for XML comments");
    assert.ok(hasDeclarationMod, "Expected declaration modifier on link/joint declarations");
  });

  it("should provide inlay hints for joint DOF/axis summaries and limit degree conversions", () => {
    const inlayXml = `<?xml version="1.0"?>
<robot name="inlay_bot">
  <link name="base_link"/>
  <link name="link_1"/>
  <link name="link_2"/>
  <link name="slider"/>
  <joint name="shoulder_pitch" type="revolute">
    <parent link="base_link"/>
    <child link="link_1"/>
    <axis xyz="0 1 0"/>
    <limit lower="-1.57079632679" upper="1.57079632679" effort="50" velocity="2"/>
  </joint>
  <joint name="elbow_slide" type="prismatic">
    <parent link="link_1"/>
    <child link="slider"/>
    <limit lower="-0.25" upper="0.75" effort="20" velocity="1"/>
  </joint>
  <joint name="mount_fixed" type="fixed">
    <parent link="slider"/>
    <child link="link_2"/>
  </joint>
</robot>`;

    const allHints = getUrdfInlayHints(inlayXml);
    assert.equal(allHints.length, 5);

    const shoulderJointHint = allHints.find((h) => h.position.line === 6);
    assert.ok(shoulderJointHint, "Expected inlay hint on <joint name='shoulder_pitch'> line");
    assert.ok(shoulderJointHint.label.includes("1-DOF revolute"));
    assert.ok(shoulderJointHint.label.includes("(0, 1, 0)"));

    const shoulderLimitHint = allHints.find((h) => h.position.line === 10);
    assert.ok(shoulderLimitHint, "Expected inlay hint on <limit> line");
    assert.equal(shoulderLimitHint.label, "[-90.0°, +90.0°]");

    const slideJointHint = allHints.find((h) => h.position.line === 12);
    assert.ok(slideJointHint, "Expected inlay hint on <joint name='elbow_slide'> line");
    assert.ok(slideJointHint.label.includes("1-DOF prismatic"));
    assert.ok(slideJointHint.label.includes("(1, 0, 0)"));

    const slideLimitHint = allHints.find((h) => h.position.line === 15);
    assert.ok(slideLimitHint, "Expected inlay hint on prismatic <limit> line");
    assert.equal(slideLimitHint.label, "[-0.25 m, 0.75 m]");

    const fixedJointHint = allHints.find((h) => h.position.line === 17);
    assert.ok(fixedJointHint, "Expected inlay hint on <joint name='mount_fixed'> line");
    assert.equal(fixedJointHint.label, "0-DOF fixed");

    // Range filtering
    const rangedHints = getUrdfInlayHints(inlayXml, { start: { line: 10 }, end: { line: 12 } });
    assert.equal(rangedHints.length, 2);
    assert.ok(rangedHints.every((h) => h.position.line >= 10 && h.position.line <= 12));
  });
});
