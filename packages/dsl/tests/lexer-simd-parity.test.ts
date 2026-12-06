// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { buildParser, choice, createWasmParser, language, repeat, seq, token } from "../src/index.js";

const coreWasmPath = path.resolve(import.meta.dirname, "../dist/modelscript-core.wasm");

describe("SIMD128 (i16x8) Lexer Parity & Edge Boundaries", () => {
  const testGrammar = language({
    name: "SimdLexerParityLang",
    primitives: {
      nestedComment: { open: "/*", close: "*/" },
      lineComment: "//",
    },
    extras: () => [/\s/],
    word: ($: Record<string, unknown>) => $.ident,
    rules: {
      source: ($: Record<string, unknown>) => repeat($.stmt),
      stmt: ($: Record<string, unknown>) =>
        seq(choice("let", "part", "def"), $.ident, "=", choice($.strLit, $.num, $.ident), ";"),
      ident: () => token(/[a-zA-Z_][a-zA-Z0-9_\u00B2\u00B3\u00B9\u2070-\u2079]*/),
      num: () => token(/[0-9]+/),
      strLit: () => token(/"([^"\\]|\\.)*"/),
    },
  } as any);

  it("handles whitespace, line comment, nested block comment, string, and identifier edge lengths 0..64", async () => {
    const built = buildParser(testGrammar as never, { emitTablesBlob: true, tablesOnly: true });
    const { parser } = await createWasmParser(coreWasmPath, {
      tablesBlob: built.tablesBlob,
      syntaxNames: built.javascriptWrapper.syntaxNames,
      fieldNames: built.javascriptWrapper.fieldNames,
    });

    // Length 0..64 across identifiers, whitespace, line comments, nested comments, and strings
    for (let n = 0; n <= 64; n++) {
      const ws = n === 0 ? " " : " \t\n\r".repeat(Math.ceil(n / 4)).slice(0, n);
      const id = "x" + "Ab9_".repeat(Math.ceil(n / 4)).slice(0, n);
      const lineCmt = `// ${"c".repeat(n)}\n`;
      const nestedBody = n === 0 ? "" : "/* inner / * */ " + "b".repeat(n);
      const nestedCmt = `/* ${nestedBody} */`;
      const strBody = "a".repeat(n) + (n > 0 ? '\\"\\\\z' : "");
      const src = `\uFEFF${lineCmt}${ws}part ${id} = "${strBody}"; ${nestedCmt}\nlet k${n} = 123;`;

      const tree = parser.parse(src);
      assert.strictEqual(tree.rootNode.hasError, false, `Failed clean parse at length n=${n}`);
      assert.strictEqual(tree.rootNode.childCount, 2, `Expected 2 statements at length n=${n}`);
      const stmt0 = tree.rootNode.child(0)!;
      assert.strictEqual(stmt0.namedChildren[0]?.text, id, `Identifier mismatch at n=${n}`);
      assert.strictEqual(stmt0.namedChildren[1]?.text, `"${strBody}"`, `String literal mismatch at n=${n}`);
    }
  });

  it("preserves exact spans across UTF-16 surrogate pairs, superscripts, and SIMD chunk boundaries", async () => {
    const built = buildParser(testGrammar as never, { emitTablesBlob: true, tablesOnly: true });
    const { parser } = await createWasmParser(coreWasmPath, {
      tablesBlob: built.tablesBlob,
      syntaxNames: built.javascriptWrapper.syntaxNames,
      fieldNames: built.javascriptWrapper.fieldNames,
    });

    const src = [
      "// 🚀 surrogate comment 𐍈 end",
      "/* nested 🚀 /* deep 𐍈 / * */ tail 🚀 */",
      'def v123456\u00B2\u2070 = "hello🚀world\\"\\\\𐍈";',
      '\uFEFF   \t  part a01234567 = "0123456\\"789";',
      "let _abcdefghijklmnop = _0123456789ABCDEF;",
    ].join("\n");

    const tree = parser.parse(src);
    assert.strictEqual(tree.rootNode.hasError, false, "Expected clean parse with surrogates & superscripts");
    assert.strictEqual(tree.rootNode.childCount, 3);
    assert.strictEqual(tree.rootNode.child(0)!.namedChildren[0]?.text, "v123456\u00B2\u2070");
    assert.strictEqual(tree.rootNode.child(0)!.namedChildren[1]?.text, '"hello🚀world\\"\\\\𐍈"');
    assert.strictEqual(tree.rootNode.child(1)!.namedChildren[0]?.text, "a01234567");
    assert.strictEqual(tree.rootNode.child(1)!.namedChildren[1]?.text, '"0123456\\"789"');
    assert.strictEqual(tree.rootNode.child(2)!.namedChildren[0]?.text, "_abcdefghijklmnop");
    assert.strictEqual(tree.rootNode.child(2)!.namedChildren[1]?.text, "_0123456789ABCDEF");
  });

  it("parses SysML2 sample with BOM, nested comments, long identifiers, and strings cleanly", async () => {
    const sysmlTables = path.resolve(import.meta.dirname, "../../../languages/sysml2/dist/parser.tables.bin");
    if (!fs.existsSync(sysmlTables)) return;
    const { parser } = await createWasmParser(sysmlTables);
    const src = `\uFEFFpackage TestSimd {
      /* multi-line /* nested 🚀 */ comment with / and * inside */
      // trailing single line comment 0123456789abcdef
      part def VeryLongIdentifierNameAcrossMultipleSimdLanes_0123456789 {
        attribute label = "escaped \\"quote\\" and 🚀 surrogate";
      }
    }`;
    const tree = parser.parse(src);
    assert.strictEqual(tree.rootNode.hasError, false);
  });
});
