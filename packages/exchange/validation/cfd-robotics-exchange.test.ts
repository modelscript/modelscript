// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cgnsToGmsh,
  computeGmshQuality,
  gmshToCgns,
  parseCgnsJsonTree,
  parseGmshGeo,
  parseGmshMsh,
  serializeGmshMsh,
  validateCgnsTree,
} from "../src/index.js";
import {
  mjcfToSdf,
  parseMjcf,
  parseSdf,
  sdfToMjcf,
  serializeMjcf,
  serializeSdf,
  validateMultibodyModel,
} from "../src/ros2/index.js";

describe("Mechanical & Robotics Exchange: Gmsh, CGNS, SDF & MJCF", () => {
  it("parses/serializes Gmsh v2.2 & v4.1 meshes, .geo scripts, checks quality, and converts to/from CGNS", () => {
    const geo = `
      lc = 0.5;
      Point(1) = {0, 0, 0, lc};
      Point(2) = {1, 0, 0, lc};
      Point(3) = {0, 1, 0, lc};
      Line(1) = {1, 2};
      Curve Loop(1) = {1, 2, 3};
      Plane Surface(1) = {1};
      Physical Surface("Fluid") = {1};
    `;
    const geoModel = parseGmshGeo(geo);
    assert.equal(geoModel.variables["lc"], 0.5);
    assert.equal(geoModel.points.length, 3);
    assert.equal(geoModel.physicalGroups[0]!.nameOrTag, "Fluid");

    const msh22 = `$MeshFormat
2.2 0 8
$EndMeshFormat
$PhysicalNames
1
2 10 "Domain"
$EndPhysicalNames
$Nodes
4
1 0 0 0
2 1 0 0
3 1 1 0
4 0 1 0
$EndNodes
$Elements
2
1 2 2 10 1 1 2 3
2 2 2 10 1 1 3 4
$EndElements
`;
    const parsed22 = parseGmshMsh(msh22);
    assert.equal(parsed22.nodes.length, 4);
    assert.equal(parsed22.elements.length, 2);

    // v4.1 roundtrip
    const msh41Text = serializeGmshMsh(parsed22, "4.1");
    const parsed41 = parseGmshMsh(msh41Text);
    assert.equal(parsed41.nodes.length, 4);
    assert.equal(parsed41.elements.length, 2);
    assert.equal(parsed41.elements[0]!.physicalTag, 10);

    const quality = computeGmshQuality(parsed41);
    assert.equal(quality.invertedElementTags.length, 0);
    assert.ok(quality.meanAspectRatio < 2.0);

    // Inverted triangle detection
    const inverted = parseGmshMsh(
      serializeGmshMsh(
        {
          version: "2.2",
          physicalNames: [],
          nodes: parsed22.nodes,
          elements: [{ tag: 1, type: 2, physicalTag: 1, entityTag: 1, nodeTags: [1, 3, 2] }],
        },
        "2.2",
      ),
    );
    assert.deepEqual(computeGmshQuality(inverted).invertedElementTags, [1]);

    // Bidirectional Gmsh <-> CGNS
    const cgnsTree = gmshToCgns(parsed41, { baseName: "AirfoilBase", zoneName: "TriZone" });
    assert.equal(validateCgnsTree(cgnsTree).valid, true);
    const parsedCgns = parseCgnsJsonTree(cgnsTree);
    assert.equal(parsedCgns.zones[0]!.coordinates.x.length, 4);
    assert.equal(parsedCgns.zones[0]!.elements[0]!.elementType, "TRI_3");

    const backToGmsh = cgnsToGmsh(cgnsTree);
    assert.equal(backToGmsh.nodes.length, 4);
    assert.equal(backToGmsh.elements.length, 2);
  });

  it("parses/validates SDF & MJCF, detects closed loops and bad inertias, and converts bidirectionally", () => {
    const sdfXml = `<?xml version="1.0"?>
    <sdf version="1.9">
      <world name="lab">
        <gravity>0 0 -9.81</gravity>
        <model name="four_bar">
          <link name="base">
            <pose>0 0 0 0 0 0</pose>
            <inertial><mass>5</mass><inertia><ixx>0.1</ixx><iyy>0.1</iyy><izz>0.1</izz><ixy>0</ixy><ixz>0</ixz><iyz>0</iyz></inertia></inertial>
            <collision name="base_col"><geometry><box><size>1 0.2 0.2</size></box></geometry></collision>
          </link>
          <link name="crank">
            <pose>0 0 0.5 0 0 0</pose>
            <inertial><mass>1</mass><inertia><ixx>0.02</ixx><iyy>0.02</iyy><izz>0.01</izz><ixy>0</ixy><ixz>0</ixz><iyz>0</iyz></inertia></inertial>
            <collision name="crank_col"><geometry><cylinder><radius>0.05</radius><length>0.4</length></cylinder></geometry></collision>
          </link>
          <link name="coupler">
            <pose>0.5 0 0.5 0 0 0</pose>
            <inertial><mass>1</mass><inertia><ixx>0.02</ixx><iyy>0.02</iyy><izz>0.01</izz><ixy>0</ixy><ixz>0</ixz><iyz>0</iyz></inertia></inertial>
          </link>
          <joint name="j_base_crank" type="revolute"><parent>base</parent><child>crank</child><axis><xyz>0 1 0</xyz><limit><lower>-3.14</lower><upper>3.14</upper></limit></axis></joint>
          <joint name="j_crank_coupler" type="revolute"><parent>crank</parent><child>coupler</child><axis><xyz>0 1 0</xyz></axis></joint>
          <joint name="j_loop_close" type="revolute"><parent>base</parent><child>coupler</child><axis><xyz>0 1 0</xyz></axis></joint>
        </model>
      </world>
    </sdf>`;

    const sdf = parseSdf(sdfXml);
    const sdfVal = validateMultibodyModel(sdf.models[0]!);
    assert.equal(sdfVal.valid, true);
    assert.equal(sdfVal.hasClosedLoops, true);
    assert.deepEqual(sdfVal.loopJoints, ["j_loop_close"]);

    // Convert SDF -> MJCF: loop-closing joint becomes <equality><connect .../></equality>
    const mjcf = sdfToMjcf(sdf);
    assert.equal(mjcf.equalities.length, 1);
    assert.equal(mjcf.equalities[0]!.kind, "connect");
    const mjcfRoundtrip = parseMjcf(serializeMjcf(mjcf));
    assert.equal(mjcfRoundtrip.equalities.length, 1);
    assert.equal(validateMultibodyModel(mjcfRoundtrip).valid, true);

    // Convert MJCF -> SDF roundtrip
    const backSdf = parseSdf(serializeSdf(mjcfToSdf(mjcfRoundtrip)));
    assert.equal(backSdf.models[0]!.links.length, 3);
    assert.equal(backSdf.models[0]!.joints.length, 3);

    // Detect inertia triangle inequality violation
    const badSdf = parseSdf(
      `<sdf version="1.9"><model name="bad"><link name="l1"><inertial><mass>1</mass><inertia><ixx>0.01</ixx><iyy>0.01</iyy><izz>0.5</izz><ixy>0</ixy><ixz>0</ixz><iyz>0</iyz></inertia></inertial></link></model></sdf>`,
    );
    const badVal = validateMultibodyModel(badSdf.models[0]!);
    assert.equal(badVal.valid, false);
    assert.ok(badVal.issues.some((i) => i.code === "MB_INERTIA_TRIANGLE_INEQ"));
  });
});
