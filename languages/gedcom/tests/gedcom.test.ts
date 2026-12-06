// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  GedcomErrorCode,
  gedcomLanguage,
  type GedcomSyntaxNode,
  lintGedcomDocument,
  lintGedcomSource,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("@modelscript/gedcom", () => {
  it("compiles gedcomLanguage with 0 unresolved GLR conflicts", () => {
    const built = buildParser(gedcomLanguage, {
      sourcePath: path.resolve(__dirname, "../src/language.ts"),
      emitTablesBlob: true,
      tablesOnly: true,
    });
    assert.ok(built.tablesBlob && built.tablesBlob.length > 0);
    assert.equal(built.conflicts?.length ?? 0, 0);
  });

  it("parses and lints a valid GEDCOM 5.5.1 family file cleanly", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/pendelton-family.ged"), "utf-8");
    const tree = parser.parse(sample);
    const hasErr =
      typeof (tree.rootNode as unknown as GedcomSyntaxNode).hasError === "function"
        ? (tree.rootNode as unknown as { hasError: () => boolean }).hasError()
        : Boolean(tree.rootNode.hasError);
    assert.equal(hasErr, false);
    const diags = lintGedcomDocument(tree.rootNode as unknown as GedcomSyntaxNode, sample);
    assert.deepEqual(diags, []);
  });

  it("detects missing HEAD/TRLR (G2001) and broken @XREF@ pointers (G3001)", () => {
    const broken = [
      "0 @I1@ INDI",
      "1 NAME Alice /Smith/",
      "1 FAMS @F99@",
      "0 @F1@ FAM",
      "1 HUSB @I404@",
      "1 WIFE @I1@",
    ].join("\n");
    const tree = parser.parse(broken);
    const diags = lintGedcomDocument(tree.rootNode as unknown as GedcomSyntaxNode, broken);
    assert.equal(diags.filter((d) => d.code === GedcomErrorCode.MISSING_HEADER_OR_TRAILER.code).length, 2);
    assert.equal(diags.filter((d) => d.code === GedcomErrorCode.BROKEN_XREF.code).length, 2);
  });

  it("detects parent-child ancestor cycles (G4001) and child-born-before-parent anachronism (G4002)", () => {
    const paradoxical = [
      "0 HEAD",
      "1 GEDC",
      "2 VERS 7.0",
      "0 @I1@ INDI",
      "1 NAME Parent /Alpha/",
      "1 BIRT",
      "2 DATE 10 MAY 1980",
      "0 @I2@ INDI",
      "1 NAME Child /Alpha/",
      "1 BIRT",
      "2 DATE 14 JUN 1955",
      "0 @F1@ FAM",
      "1 HUSB @I1@",
      "1 CHIL @I2@",
      "0 @F2@ FAM",
      "1 HUSB @I2@",
      "1 CHIL @I1@",
      "0 TRLR",
    ].join("\n");
    const tree = parser.parse(paradoxical);
    const diags = lintGedcomDocument(tree.rootNode as unknown as GedcomSyntaxNode, paradoxical);
    assert.ok(diags.some((d) => d.code === GedcomErrorCode.ANCESTOR_CYCLE.code));
    assert.ok(diags.some((d) => d.code === GedcomErrorCode.CHRONOLOGICAL_ANACHRONISM.code));

    const pure = lintGedcomSource(paradoxical);
    assert.equal(pure.length, diags.length);
  });
});
