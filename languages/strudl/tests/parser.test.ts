// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseStrudl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/strudl — Parser", () => {
  it("parses 01-portal-frame/portal.strudl with joints, members, constants, loading, and analysis commands", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-portal-frame", "portal.strudl"), "utf-8");
    const program = parseStrudl(source, "portal.strudl");

    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.projectId, "PORTAL");
    assert.equal(program.title, "2D STEEL PORTAL FRAME");
    assert.equal(program.units?.force, "KIPS");
    assert.equal(program.units?.length, "FEET");
    assert.equal(program.structureType?.geometry, "PLANE FRAME");

    assert.equal(program.joints.length, 4);
    assert.equal(program.joints[0]?.id, "1");
    assert.equal(program.joints[0]?.isSupport, true);
    assert.equal(program.joints[1]?.x, 0.0);
    assert.equal(program.joints[1]?.y, 12.0);
    assert.equal(program.joints[1]?.isSupport, false);
    assert.equal(program.joints[3]?.isSupport, true);

    assert.equal(program.members.length, 3);
    assert.deepEqual(
      program.members.map((m) => [m.id, m.startJoint, m.endJoint]),
      [
        ["1", "1", "2"],
        ["2", "2", "3"],
        ["3", "3", "4"],
      ],
    );

    assert.equal(program.constants.length, 1);
    assert.equal(program.constants[0]?.name, "E");
    assert.equal(program.constants[0]?.value, 29000.0);
    assert.equal(program.constants[0]?.target, "ALL");

    assert.equal(program.loadings.length, 1);
    assert.equal(program.loadings[0]?.id, "1");
    assert.equal(program.loadings[0]?.title, "WIND LOAD");
    assert.equal(program.loadings[0]?.jointLoads.length, 1);
    assert.equal(program.loadings[0]?.jointLoads[0]?.jointId, "2");
    assert.equal(program.loadings[0]?.jointLoads[0]?.kind, "FORCE");
    assert.equal(program.loadings[0]?.jointLoads[0]?.axis, "X");
    assert.equal(program.loadings[0]?.jointLoads[0]?.value, 10.0);

    assert.equal(program.hasStiffnessAnalysis, true);
    assert.equal(program.hasFinish, true);
  });

  it("parses 02-warren-truss/truss.gti in SI units with scientific notation constant", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-warren-truss", "truss.gti"), "utf-8");
    const program = parseStrudl(source, "truss.gti");

    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.projectId, "TRUSS1");
    assert.equal(program.title, "WARREN TRUSS");
    assert.equal(program.units?.force, "KN");
    assert.equal(program.units?.length, "METERS");
    assert.equal(program.structureType?.geometry, "PLANE TRUSS");

    assert.equal(program.joints.length, 3);
    assert.equal(program.members.length, 3);
    assert.equal(program.constants[0]?.name, "E");
    assert.equal(program.constants[0]?.value, 2.1e8);
    assert.equal(program.hasStiffnessAnalysis, true);
    assert.equal(program.hasFinish, true);
  });

  it("handles $ full-line and inline comments as well as JOINT RELEASES and MEMBER PROPERTIES", () => {
    const deck = [
      "$ SAMPLE DECK WITH COMMENTS",
      "STRUDL 'TEST' 'FRAME WITH RELEASES'",
      "TYPE PLANE FRAME",
      "JOINT COORDINATES",
      "  1 0.0 0.0 SUPPORT $ PINNED BASE",
      "  2 0.0 10.0",
      "JOINT RELEASES",
      "  1 MOMENT Z",
      "MEMBER INCIDENCES",
      "  1 1 2",
      "MEMBER PROPERTIES",
      "  1 PRISMATIC AX 12.5 IZ 240.0",
      "CONSTANTS",
      "  E 29000.0 ALL",
      "STIFFNESS ANALYSIS",
      "FINISH",
    ].join("\n");

    const program = parseStrudl(deck);
    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.comments.length, 2);
    assert.equal(program.jointReleases.length, 1);
    assert.deepEqual(program.jointReleases[0]?.releases, ["MOMENT", "Z"]);
    assert.equal(program.memberProperties.length, 1);
    assert.equal(program.memberProperties[0]?.sectionType, "PRISMATIC");
    assert.equal(program.memberProperties[0]?.properties["AX"], 12.5);
    assert.equal(program.memberProperties[0]?.properties["IZ"], 240.0);
  });
});
