// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { parseAptProgram } from "../src/index.js";

test("APT Parser: parses header directives, geometry definitions, continuous-path motion, and FINI", () => {
  const source = [
    "$$ MIT APT III Sample Contour Program",
    "PARTNO BRACKET CONTOUR 1961",
    "MACHIN / MILL, 1",
    "UNITS / INCHES",
    "INTOL / 0.0005",
    "OUTTOL / 0.001",
    "CUTTER / 0.5",
    "SPINDL / 1800, CLW",
    "FEDRAT / 12.0",
    "COOLNT / FLOOD",
    "SETPT = POINT / -1.0, -1.0, 0.0",
    "P1 = POINT / 0.0, 0.0, 0.0",
    "P2 = POINT / 4.0, 0.0, 0.0",
    "P3 = POINT / 4.0, 3.0, 0.0",
    "P4 = POINT / 0.0, 3.0, 0.0",
    "L1 = LINE / P1, P2",
    "L2 = LINE / P2, P3",
    "L3 = LINE / P3, P4",
    "L4 = LINE / P4, P1",
    "PL1 = PLANE / 0, 0, 1, 0",
    "C1 = CIRCLE / CENTER, P2, $",
    "              RADIUS, 0.75",
    "PAT1 = PATERN / LINEAR, P1, P2, 4",
    "FROM / SETPT",
    "RAPID",
    "GOTO / P1",
    "GO / TO, L1, TO, PL1, TO, L4",
    "GORGT / L1, PAST, L2",
    "GOLFT / L2, PAST, L3",
    "GOLFT / L3, PAST, L4",
    "GOLFT / L4, PAST, L1",
    "GODLTA / 0.0, 0.0, 1.0",
    "COOLNT / OFF",
    "SPINDL / OFF",
    "FINI",
  ].join("\n");

  const prog = parseAptProgram(source);
  assert.equal(prog.parseErrors.length, 0);
  assert.equal(prog.partno, "BRACKET CONTOUR 1961");
  assert.equal(prog.machin, "MILL, 1");
  assert.equal(prog.units, "INCHES");
  assert.equal(prog.intol, 0.0005);
  assert.equal(prog.outtol, 0.001);
  assert.equal(prog.hasFini, true);

  // Verify geometries including multi-line `$` continuation for C1
  assert.equal(prog.geometries.size, 12);
  const c1 = prog.geometries.get("C1");
  assert.ok(c1);
  assert.equal(c1.geometryKind, "CIRCLE");
  assert.deepEqual(c1.args, ["CENTER", "P2", "RADIUS", "0.75"]);
  assert.equal(c1.endLine, c1.line + 1);

  const pat1 = prog.geometries.get("PAT1");
  assert.ok(pat1);
  assert.equal(pat1.geometryKind, "PATERN");
  assert.deepEqual(pat1.args, ["LINEAR", "P1", "P2", "4"]);

  const motionStmts = prog.statements.filter((s) => s.stmtKind === "motion");
  assert.equal(motionStmts.length, 8);
  assert.equal(motionStmts[0]?.keyword, "FROM");
  assert.equal(motionStmts[1]?.keyword, "GOTO");
  assert.equal(motionStmts[2]?.keyword, "GO");
  assert.equal(motionStmts[7]?.keyword, "GODLTA");
});

test("APT Parser: supports metric units (MM) and parenthesized nested arguments", () => {
  const source = [
    "PARTNO METRIC PLATE",
    "UNITS / MM",
    "CUTTER / 10.0",
    "FROM / 0, 0, 10",
    "GOTO / (POINT / 25, 15, 0)",
    "FINI",
  ].join("\n");

  const prog = parseAptProgram(source);
  assert.equal(prog.parseErrors.length, 0);
  assert.equal(prog.units, "MM");
  const gotoStmt = prog.statements.find((s) => s.stmtKind === "motion" && s.keyword === "GOTO");
  assert.ok(gotoStmt);
  assert.deepEqual(gotoStmt.args, ["(POINT / 25, 15, 0)"]);
});

test("APT Parser: reports structured parse errors for invalid syntax and unknown keywords", () => {
  const source = [
    "PARTNO BAD PROGRAM",
    "UNITS / FURLONGS",
    "X1 = HYPERBOLA / 1, 2, 3",
    "FOOBAR / 1, 2",
    "GARBAGE STATEMENT",
    "FINI",
  ].join("\n");

  const prog = parseAptProgram(source);
  assert.equal(prog.parseErrors.length, 4);
  assert.ok(prog.parseErrors[0]?.message.includes("Unknown UNITS"));
  assert.ok(prog.parseErrors[1]?.message.includes("Unknown geometry type"));
  assert.ok(prog.parseErrors[2]?.message.includes("Unrecognized APT keyword"));
  assert.ok(prog.parseErrors[3]?.message.includes("Unrecognized APT statement"));
});

test("APT Parser: parses APT360 scalar assignments, leading-dot decimals, MATRIX, TRACUT/INDEX/CLRSRF/COPY, and comma-prefixed motion modifiers", () => {
  const source = [
    "partno a square profile",
    "machin/dxf",
    "clprnt",
    "print/on",
    "d1=5 $$overall length",
    "d3=.75 $$width of beam",
    "d4=2.5",
    "mat1=matrix/xyrot,45",
    "l1=line/xaxis",
    "l5=line/parlel,l1,ysmall,(d4-d3/2)",
    "pl1=plane/0,0,1,-.03",
    "spt=point/-1,0,.3",
    "clrsrf/(plane/0,0,1,.1)",
    "cutter/0.5",
    "index/1",
    "tracut/mat1",
    "from/spt",
    "go/to,l5,on,pl1",
    "tllft,golft/l5,to,l1",
    "clrsrf/now",
    "rapid,goto/spt",
    "tracut/nomore",
    "index/1,nomore",
    "copy/1,transl,6,0,0,2",
    "fini",
  ].join("\n");

  const prog = parseAptProgram(source);
  assert.equal(prog.parseErrors.length, 0, `Unexpected parse errors: ${JSON.stringify(prog.parseErrors)}`);
  assert.equal(prog.partno, "a square profile");
  assert.equal(prog.hasFini, true);
  assert.equal(prog.scalars.size, 3);
  assert.equal(prog.scalars.get("D3")?.expr, ".75");
  assert.ok(prog.geometries.has("MAT1"));
  assert.equal(prog.geometries.get("MAT1")?.geometryKind, "MATRIX");

  const golft = prog.statements.find((s) => s.stmtKind === "motion" && s.keyword === "GOLFT");
  assert.ok(golft && golft.stmtKind === "motion");
  assert.deepEqual(golft.modifiers, ["TLLFT"]);

  const rapidGoto = prog.statements.find((s) => s.stmtKind === "motion" && s.keyword === "GOTO");
  assert.ok(rapidGoto && rapidGoto.stmtKind === "motion");
  assert.deepEqual(rapidGoto.modifiers, ["RAPID"]);
});
