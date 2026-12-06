// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ConlluErrorCode, lintConlluDocument, lintConlluSource, type ConlluSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("CoNLL-U Negative Lint Diagnostics Coverage (@modelscript/conllu)", () => {
  it("reports C1001 PARSE_ERROR on syntactically malformed non-tab token lines", () => {
    const malformed = "not_a_valid_token_line_without_tabs\n";
    const tree = parser.parse(malformed);
    const cstDiags = lintConlluDocument(tree.rootNode as unknown as ConlluSyntaxNode, malformed);
    assert.ok(
      cstDiags.some(
        (d) => d.code === ConlluErrorCode.PARSE_ERROR.code || d.code === ConlluErrorCode.WRONG_COLUMN_COUNT.code,
      ),
      "Expected C1001 or C2001 on malformed line",
    );

    const syntheticErrorRoot: ConlluSyntaxNode = {
      type: "Document",
      startOffset: 0,
      endOffset: 5,
      hasError: true,
      children: [{ type: "ERROR", text: "bad", startOffset: 0, endOffset: 3, isError: true }],
    };
    const errDiags = lintConlluDocument(syntheticErrorRoot, "bad");
    assert.ok(
      errDiags.some((d) => d.code === ConlluErrorCode.PARSE_ERROR.code),
      "Expected C1001 PARSE_ERROR",
    );
  });

  it("reports C2001 WRONG_COLUMN_COUNT when a token line has fewer or more than 10 tab columns", () => {
    const tooFew = "1\tWord\tword\tNOUN\tNN\t_\t0\troot\t_\n";
    const tooMany = "1\tWord\tword\tNOUN\tNN\t_\t0\troot\t_\t_\textra\n";

    for (const bad of [tooFew, tooMany]) {
      const cstDiags = lintConlluDocument(parser.parse(bad).rootNode as unknown as ConlluSyntaxNode, bad);
      const srcDiags = lintConlluSource(bad);
      assert.ok(cstDiags.some((d) => d.code === ConlluErrorCode.WRONG_COLUMN_COUNT.code));
      assert.ok(srcDiags.some((d) => d.code === ConlluErrorCode.WRONG_COLUMN_COUNT.code));
    }
  });

  it("reports C2002 INVALID_UPOS for regular tokens, non-'_' MWT rows, and invalid empty nodes", () => {
    const badUpos = [
      "1-2\tcan't\t_\tVERB\t_\t_\t_\t_\t_\t_",
      "1\tcan\tcan\tMODAL\tMD\t_\t0\troot\t_\t_",
      "2\tn't\tnot\tPART\tRB\t_\t1\tadvmod\t_\t_",
      "2.1\tempty\tempty\tBADPOS\t_\t_\t_\t_\t_\t_",
    ].join("\n");
    const diags = lintConlluSource(badUpos);
    const uposErrs = diags.filter((d) => d.code === ConlluErrorCode.INVALID_UPOS.code);
    assert.equal(uposErrs.length, 3, "Expected C2002 on MWT (VERB != _), token 1 (MODAL), and empty node 2.1 (BADPOS)");
  });

  it("reports C3001 HEAD_OUT_OF_RANGE for non-numeric, negative, or out-of-range HEAD", () => {
    const badHeads = [
      "1\tAlpha\talpha\tNOUN\t_\t_\t0\troot\t_\t_",
      "2\tBeta\tbeta\tNOUN\t_\t_\t5\tnmod\t_\t_",
      "3\tGamma\tgamma\tNOUN\t_\t_\tfoo\tnmod\t_\t_",
    ].join("\n");
    const diags = lintConlluSource(badHeads);
    const headErrs = diags.filter((d) => d.code === ConlluErrorCode.HEAD_OUT_OF_RANGE.code);
    assert.equal(headErrs.length, 2, "Expected two C3001 errors (HEAD=5 and HEAD=foo)");
  });

  it("reports C3002 DEPENDENCY_CYCLE for self-loops and multi-node cycles", () => {
    const selfLoop = ["1\tRoot\troot\tVERB\t_\t_\t0\troot\t_\t_", "2\tSelf\tself\tNOUN\t_\t_\t2\tdep\t_\t_"].join("\n");
    assert.ok(lintConlluSource(selfLoop).some((d) => d.code === ConlluErrorCode.DEPENDENCY_CYCLE.code));

    const threeCycle = [
      "1\tRoot\troot\tVERB\t_\t_\t0\troot\t_\t_",
      "2\tA\ta\tNOUN\t_\t_\t3\tdep\t_\t_",
      "3\tB\tb\tNOUN\t_\t_\t4\tdep\t_\t_",
      "4\tC\tc\tNOUN\t_\t_\t2\tdep\t_\t_",
    ].join("\n");
    const cycleDiags = lintConlluSource(threeCycle);
    assert.ok(cycleDiags.some((d) => d.code === ConlluErrorCode.DEPENDENCY_CYCLE.code));
  });

  it("reports C3003 MISSING_ROOT and C3004 MULTIPLE_ROOTS accurately per sentence", () => {
    const missingAndMultiple = [
      "# sent_id = no-root",
      "1\tA\ta\tNOUN\t_\t_\t2\tdep\t_\t_",
      "2\tB\tb\tNOUN\t_\t_\t1\tdep\t_\t_",
      "",
      "# sent_id = two-roots",
      "1\tFirst\tfirst\tVERB\t_\t_\t0\troot\t_\t_",
      "2\tSecond\tsecond\tVERB\t_\t_\t0\troot\t_\t_",
    ].join("\n");

    const cstDiags = lintConlluDocument(
      parser.parse(missingAndMultiple).rootNode as unknown as ConlluSyntaxNode,
      missingAndMultiple,
    );
    const srcDiags = lintConlluSource(missingAndMultiple);

    for (const diags of [cstDiags, srcDiags]) {
      assert.ok(
        diags.some((d) => d.code === ConlluErrorCode.MISSING_ROOT.code),
        "Expected C3003",
      );
      assert.ok(
        diags.some((d) => d.code === ConlluErrorCode.MULTIPLE_ROOTS.code),
        "Expected C3004",
      );
    }
  });
});
