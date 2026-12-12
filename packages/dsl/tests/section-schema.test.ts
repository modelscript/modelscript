// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSectionTabularConfigs,
  defineSections,
  keywordRow,
  opaqueSection,
  positionalRow,
  sectionField,
  TableArena,
  validateSectionReferences,
  variadicRow,
} from "../src/dsl/index.js";

const EPANET_LIKE_SECTIONS = defineSections({
  TITLE: opaqueSection({ affectsTopology: false }),
  RESERVOIRS: positionalRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("head", "f64"),
      sectionField("patternId", "identifier", { optional: true, refSections: ["PATTERNS"] }),
    ],
    { affectsTopology: true },
  ),
  JUNCTIONS: positionalRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("elevation", "f64"),
      sectionField("demand", "f64", { optional: true, default: 0 }),
      sectionField("patternId", "identifier", { optional: true, refSections: ["PATTERNS"] }),
    ],
    { affectsTopology: true },
  ),
  PIPES: positionalRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("node1", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS"] }),
      sectionField("node2", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS"] }),
      sectionField("length", "f64"),
      sectionField("diameter", "f64"),
      sectionField("roughness", "f64"),
      sectionField("minorLoss", "f64", { optional: true, default: 0 }),
      sectionField("status", "enum", {
        optional: true,
        default: "OPEN",
        enumValues: ["OPEN", "CLOSED", "CV"],
        affectsTopology: true,
      }),
    ],
    { affectsTopology: true },
  ),
  PUMPS: keywordRow(
    [
      sectionField("id", "identifier", { affectsTopology: true }),
      sectionField("node1", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS"] }),
      sectionField("node2", "identifier", { affectsTopology: true, refSections: ["JUNCTIONS", "RESERVOIRS"] }),
    ],
    {
      HEAD: sectionField("headCurveId", "identifier"),
      POWER: sectionField("power", "f64"),
      SPEED: sectionField("speed", "f64"),
      PATTERN: sectionField("patternId", "identifier", { refSections: ["PATTERNS"] }),
    },
    { affectsTopology: true },
  ),
  PATTERNS: variadicRow([sectionField("id", "identifier")], sectionField("multiplier", "f64"), {
    affectsTopology: false,
  }),
});

describe("DSL SectionSchema & TableArena", () => {
  it("decodes columnar slabs, validates cross-references, and generates TabularConfigs", () => {
    const src = `[TITLE]
Municipal Test Network

[RESERVOIRS]
R1 100.0

[JUNCTIONS]
J1 50.0 10.0 PAT1
J2 45.0 15.0

[PIPES]
P1 R1 J1 500 200 120 0 OPEN
P2 J1 J_MISSING 400 150 120

[PUMPS]
PU1 R1 J1 POWER 25.0 SPEED 1.1

[PATTERNS]
PAT1 1.0 1.2 0.8
`;
    const arena = TableArena.fromSource(src, EPANET_LIKE_SECTIONS);
    assert.strictEqual(arena.getAllDiagnostics().length, 0);

    const jSlab = arena.slabs.get("JUNCTIONS")!;
    assert.strictEqual(jSlab.rowCount, 2);
    assert.strictEqual(jSlab.f64Cols.get("demand")![0], 10.0);
    assert.strictEqual(jSlab.f64Cols.get("demand")![1], 15.0);

    const puSlab = arena.slabs.get("PUMPS")!;
    assert.strictEqual(puSlab.keywordBags[0]?.power, 25.0);
    assert.strictEqual(puSlab.keywordBags[0]?.speed, 1.1);

    const patSlab = arena.slabs.get("PATTERNS")!;
    assert.deepStrictEqual(patSlab.restRows[0], [1.0, 1.2, 0.8]);

    const refDiags = validateSectionReferences(arena);
    assert.strictEqual(refDiags.length, 1);
    assert.strictEqual(refDiags[0]!.code, "DSL_SECTION_UNRESOLVED_REF");
    assert(refDiags[0]!.message.includes("J_MISSING"));

    const tabular = buildSectionTabularConfigs(EPANET_LIKE_SECTIONS);
    assert.strictEqual(tabular.sheets["junctions"]?.columns.length, 4);
  });

  it("recovers cleanly from unclosed headers, bad numbers, missing fields, and extra tokens", () => {
    const broken = `[RESERVOIRS
R1 100.0

[JUNCTIONS]
J1 not_a_num 12.0
J2
J3 40.0 5.0 PAT1 extra_junk

[PIPES]
P1 R1 J1 500 200 120 0 BOGUS_STATUS
`;
    const arena = TableArena.fromSource(broken, EPANET_LIKE_SECTIONS);
    const diags = arena.getAllDiagnostics();

    assert(diags.some((d) => d.code === "DSL_SECTION_UNCLOSED_HEADER"));
    assert(diags.some((d) => d.code === "DSL_SECTION_INVALID_NUMBER" && d.row === 4));
    assert(diags.some((d) => d.code === "DSL_SECTION_MISSING_FIELD" && d.row === 5));
    assert(diags.some((d) => d.code === "DSL_SECTION_EXTRA_TOKENS" && d.row === 6));
    assert(diags.some((d) => d.code === "DSL_SECTION_INVALID_ENUM" && d.row === 9));

    // Despite all errors, all 3 junctions and 1 pipe still decoded into TableArena
    assert.strictEqual(arena.slabs.get("JUNCTIONS")?.rowCount, 3);
    assert.strictEqual(arena.slabs.get("JUNCTIONS")?.f64Cols.get("demand")?.[0], 12.0);
    assert.strictEqual(arena.slabs.get("PIPES")?.rowCount, 1);
  });

  it("patches TableArena incrementally in O(changed lines) without touching topologyGeneration on value edits", () => {
    const lines: string[] = ["[RESERVOIRS]", "R1 100.0", "", "[JUNCTIONS]"];
    for (let i = 0; i < 5000; i++) {
      lines.push(`J${i} 50.0 10.0`);
    }
    lines.push("", "[PIPES]", "P1 R1 J0 500 200 120 0 OPEN");
    const src = lines.join("\n");

    const arena = TableArena.fromSource(src, EPANET_LIKE_SECTIONS);
    const topoGen0 = arena.topologyGeneration;
    const valGen0 = arena.valueGeneration;

    // 1. Value-only edit on line 104 (J100 demand 10.0 -> 42.5)
    lines[104] = "J100 50.0 42.5";
    const edited1 = lines.join("\n");
    const t0 = performance.now();
    const res1 = arena.patchEdit(edited1, 104, 104, 104);
    const dtMs = performance.now() - t0;

    assert.strictEqual(res1.mode, "value-patch");
    assert.strictEqual(arena.slabs.get("JUNCTIONS")!.f64Cols.get("demand")![100], 42.5);
    assert.strictEqual(arena.valueGeneration, valGen0 + 1);
    assert.strictEqual(arena.topologyGeneration, topoGen0); // Topology unchanged!
    assert(dtMs < 15, `Expected value-patch < 15ms, took ${dtMs.toFixed(2)}ms`);

    // 2. Section-local row insertion inside [JUNCTIONS]
    lines.splice(105, 0, "J_NEW 55.0 7.0");
    const edited2 = lines.join("\n");
    const res2 = arena.patchEdit(edited2, 105, 105, 106);

    assert.strictEqual(res2.mode, "section-rebuild");
    assert.strictEqual(arena.slabs.get("JUNCTIONS")!.rowCount, 5001);
    assert.strictEqual(arena.topologyGeneration, topoGen0 + 1);
    // Downstream [PIPES] slab line index shifted by +1
    assert.strictEqual(arena.slabs.get("PIPES")!.rowLines[0], 5007);
  });

  it("supports custom sectionHeaderPattern for BEGIN/END or card-deck headers", () => {
    const modflowLike = `BEGIN JUNCTIONS
J1 10.0 2.5
J2 12.0 3.5
END JUNCTIONS

BEGIN PIPES
P1 J1 J2 100 150 110
`;
    const arena = TableArena.fromSource(modflowLike, EPANET_LIKE_SECTIONS, null, {
      sectionHeaderPattern: /^BEGIN\s+([A-Z0-9_]+)/i,
    });
    // Note: `END JUNCTIONS` is treated as a row if not skipped, or we can use sectionHeaderMatcher;
    // verify `BEGIN JUNCTIONS` and `BEGIN PIPES` matched cleanly
    assert.strictEqual(arena.slabs.get("PIPES")?.rowCount, 1);
    assert.strictEqual(arena.slabs.get("PIPES")?.f64Cols.get("length")?.[0], 100);
    // Incremental value patch on BEGIN-delimited section
    const updated = modflowLike.replace("P1 J1 J2 100 150 110", "P1 J1 J2 250 150 110");
    const patch = arena.patchEdit(updated, 6, 6, 6);
    assert.strictEqual(patch.mode, "value-patch");
    assert.strictEqual(arena.slabs.get("PIPES")?.f64Cols.get("length")?.[0], 250);
  });

  it("parses CSV directly into columnar TableArena via TableArena.fromCsv", () => {
    const csv = `id,elevation,demand
J1,50.0,10.5
J2,45.0,"22.5"
`;
    const arena = TableArena.fromCsv(csv, EPANET_LIKE_SECTIONS.JUNCTIONS);
    const slab = arena.slabs.get("CSV")!;
    assert.strictEqual(slab.rowCount, 2);
    assert.strictEqual(slab.strCols.get("id")![1], "J2");
    assert.strictEqual(slab.f64Cols.get("demand")![1], 22.5);
  });
});
