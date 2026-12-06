// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CidocCrmErrorCode, lintCidocCrmDocument, lintCidocCrmSource, type GenericSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("CIDOC-CRM Negative Lint Diagnostics Coverage (@modelscript/cidoc-crm)", () => {
  it("reports CRM1001 PARSE_ERROR on malformed DSL syntax", () => {
    const broken = `entity bad : E21_Person { label: "unterminated`;
    const tree = parser.parse(broken);
    const diags = lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, broken);
    assert.ok(
      diags.some((d) => d.code === CidocCrmErrorCode.PARSE_ERROR.code),
      "Expected CRM1001",
    );
  });

  it("reports CRM2001 UNKNOWN_CRM_CLASS and CRM2002 UNKNOWN_CRM_PROPERTY", () => {
    const src = `
entity a : E9999_Nonexistent { label: "A"; }
entity b : E21_Person { label: "B"; }
triple b P8888_nonexistent a;
`;
    const cstDiags = lintCidocCrmDocument(parser.parse(src).rootNode as unknown as GenericSyntaxNode, src);
    const srcDiags = lintCidocCrmSource(src);
    for (const diags of [cstDiags, srcDiags]) {
      assert.ok(diags.some((d) => d.code === CidocCrmErrorCode.UNKNOWN_CRM_CLASS.code));
      assert.ok(diags.some((d) => d.code === CidocCrmErrorCode.UNKNOWN_CRM_PROPERTY.code));
    }
  });

  it("reports CRM2003 UNDEFINED_ENTITY for missing triple endpoints and missing timespan references", () => {
    const src = `
entity event1 : E12_Production { timespan: missing_ts; }
triple missing_subj P14_carried_out_by missing_obj;
`;
    const diags = lintCidocCrmSource(src);
    const undef = diags.filter((d) => d.code === CidocCrmErrorCode.UNDEFINED_ENTITY.code);
    assert.equal(undef.length, 3, "Expected CRM2003 for missing_ts, missing_subj, and missing_obj");
  });

  it("reports CRM2004 DUPLICATE_ENTITY across duplicate entity/timespan declarations", () => {
    const src = `
timespan ts1 edtf "1500";
timespan ts1 edtf "1501";
entity actor1 : E21_Person { label: "One"; }
entity actor1 : E21_Person { label: "Two"; }
entity ts1 : E52_Time-Span { label: "Colliding ID"; }
`;
    const diags = lintCidocCrmSource(src);
    const dups = diags.filter((d) => d.code === CidocCrmErrorCode.DUPLICATE_ENTITY.code);
    assert.equal(dups.length, 3, "Expected three CRM2004 duplicate-entity warnings");
    assert.ok(dups.every((d) => d.severity === "warning"));
  });

  it("reports CRM3001 DOMAIN_MISMATCH and CRM3002 RANGE_MISMATCH", () => {
    const src = `
entity place : E53_Place { label: "Florence"; }
entity obj : E22_Human-Made_Object { label: "Statue"; }
triple place P14_carried_out_by obj;
`;
    const diags = lintCidocCrmSource(src);
    assert.ok(diags.some((d) => d.code === CidocCrmErrorCode.DOMAIN_MISMATCH.code));
    assert.ok(diags.some((d) => d.code === CidocCrmErrorCode.RANGE_MISMATCH.code));
  });

  it("reports CRM4001 TEMPORAL_ANACHRONISM and CRM4002 INVALID_EDTF", () => {
    const src = `
timespan ts_bad edtf "1500-99-01";
entity p : E21_Person { label: "Artist"; }
entity b : E67_Birth { timespan: "1450"; }
entity d : E69_Death { timespan: "1510"; }
entity act_early : E12_Production { timespan: "1420"; }
entity act_bad_edtf : E12_Production { timespan: "not-edtf"; }
triple b P98_brought_into_life p;
triple d P100_was_death_of p;
triple act_early P14_carried_out_by p;
`;
    const diags = lintCidocCrmSource(src);
    const anachronisms = diags.filter((d) => d.code === CidocCrmErrorCode.TEMPORAL_ANACHRONISM.code);
    const invalidEdtf = diags.filter((d) => d.code === CidocCrmErrorCode.INVALID_EDTF.code);
    assert.equal(anachronisms.length, 1);
    assert.ok(anachronisms[0]!.message.includes("act_early"));
    assert.equal(invalidEdtf.length, 2);
  });
});
