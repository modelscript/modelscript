// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectLinearLines,
  collectLinearSyntaxErrors,
  createLinearCstView,
  getLinearNodeText,
  parseJsonFromLinearCst,
  parseSExprFromLinearCst,
  visitVisibleChildren,
} from "../src/dsl/linear-cst.js";
import { parseXmlWithWasmParser } from "../src/xml/parser.js";
import { createWasmParserSync } from "../src/xml/src-gen/bindings.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const xmlWasmPath = path.resolve(__dirname, "../dist/xml/parser.wasm");

describe("Zero-allocation Linear CST Reader", () => {
  it("reads XML WASM CST via createLinearCstView without populating tree._rootNode", () => {
    if (!fs.existsSync(xmlWasmPath)) return;
    const { parser } = createWasmParserSync(xmlWasmPath);
    const xml = '<root id="1">\n  <child name="a">hello</child>\n</root>';
    const tree = parser.parse(xml);

    const view = createLinearCstView(tree);
    assert.ok(view, "Expected LinearCstView from WASM Tree");

    const topTypes: string[] = [];
    visitVisibleChildren(view, view.rootPtr, 0, (_cp, _coff, typeName) => {
      topTypes.push(typeName);
    });
    assert.deepEqual(topTypes, ["Element"]);

    const lines = collectLinearLines(tree);
    assert.equal(lines.length, 3);
    assert.equal(lines[0]?.row, 0);
    assert.equal(lines[1]?.row, 1);
    assert.equal(lines[2]?.row, 2);
    assert.ok(lines[1]?.tokens.some((t) => t.text === "hello"));

    // Verify parseXmlWithWasmParser converts without creating SyntaxNode root
    const doc = parseXmlWithWasmParser(xml, null, tree as never);
    assert.equal(doc.root?.name, "root");
    assert.equal(doc.root?.children[0]?.name, "child");
    assert.equal(doc.root?.children[0]?.text, "hello");
    assert.equal((tree as unknown as { _rootNode: unknown })._rootNode, null);
  });

  it("extracts syntax errors via collectLinearSyntaxErrors without allocating SyntaxNode", () => {
    if (!fs.existsSync(xmlWasmPath)) return;
    const { parser } = createWasmParserSync(xmlWasmPath);
    const badXml = "<root><<<</root>";
    const tree = parser.parse(badXml);
    const errors = collectLinearSyntaxErrors(tree);
    assert.ok(errors.length >= 1, "Expected at least one linear syntax error");
    assert.equal(errors[0]?.startLine, 1);
    assert.equal(errors[0]?.startOffset, 6);

    const missingXml = "<root><broken a=></root>";
    const missingTree = parser.parse(missingXml);
    const missingErrors = collectLinearSyntaxErrors(missingTree);
    assert.ok(
      missingErrors.some((e) => e.message.includes("AttrValue")),
      "Expected missing AttrValue diagnostic",
    );

    assert.equal((tree as unknown as { _rootNode: unknown })._rootNode, null);
    assert.equal((missingTree as unknown as { _rootNode: unknown })._rootNode, null);
  });

  it("evaluates JSON and S-Expression trees from linear memory", () => {
    // Build a synthetic linear memory Tree matching WASM CST node layout (24-byte internal / 16-byte leaf)
    // Header word0: typeId | (flags << 16); word1: len; word2: pad (or nextSib for leaf); word3: firstChild; word4: nextSib
    const AST_LEAF = 8192 << 16;
    const buf = new Uint32Array(256);
    const writeInternal = (
      ptrBytes: number,
      typeId: number,
      len: number,
      pad: number,
      firstChild: number,
      nextSib: number,
    ) => {
      const i = ptrBytes >>> 2;
      buf[i] = typeId;
      buf[i + 1] = len;
      buf[i + 2] = pad;
      buf[i + 3] = firstChild;
      buf[i + 4] = nextSib;
    };
    const writeLeaf = (ptrBytes: number, typeId: number, len: number, pad: number, nextSib: number) => {
      const i = ptrBytes >>> 2;
      buf[i] = typeId | AST_LEAF;
      buf[i + 1] = (len & 0xfff) | ((pad & 0xfff) << 12);
      buf[i + 2] = nextSib;
    };

    const jsonSrc = '{"a": 42, "b": [true, null]}';
    // syntaxNames: 1=Document, 2=JsonObject, 3=JsonPair, 4=JsonString, 5=JsonValue, 6=JsonNumber, 7=JsonArray, 8=JsonBoolean, 9=JsonNull
    const jsonNames = [
      "ERROR",
      "Document",
      "JsonObject",
      "JsonPair",
      "JsonString",
      "JsonValue",
      "JsonNumber",
      "JsonArray",
      "JsonBoolean",
      "JsonNull",
    ];
    // Layout: root@32 (Document, len=28) -> obj@64 (JsonObject, len=28) -> pair1@96 + pair2@192
    writeInternal(32, 1, 28, 0, 64, 0);
    writeInternal(64, 2, 28, 0, 96, 0);
    // pair1: key "a" (1..4) -> val 42 (6..8)
    writeInternal(96, 3, 7, 1, 128, 192);
    writeLeaf(128, 4, 3, 0, 160); // "a" at 1..4
    writeLeaf(160, 6, 2, 2, 0); // 42 at 6..8 (pad=2 for ": ")
    // pair2: key "b" (10..13) -> arr (15..27)
    writeInternal(192, 3, 17, 2, 224, 0); // pad=2 for ", " -> starts at 10
    writeLeaf(224, 4, 3, 0, 256); // "b" at 10..13
    writeInternal(256, 7, 12, 2, 288, 0); // [true, null] at 15..27
    writeLeaf(288, 8, 4, 1, 320); // true at 16..20
    writeLeaf(320, 9, 4, 2, 0); // null at 22..26

    const jsonTree = {
      rootPtr: 32,
      mem32: buf,
      sourceCode: jsonSrc,
      _encMult: 1,
      _encoding: 1,
      lineStarts: [0],
      facade: { syntaxNames: jsonNames, isCharOffsetKernel: () => true },
    };
    const jsonRes = parseJsonFromLinearCst(jsonTree);
    assert.equal(jsonRes.errors.length, 0);
    assert.deepEqual(jsonRes.value, { a: 42, b: [true, null] });

    // SExpr synthetic tree: "(foo 12 \"hi\")"
    const sBuf = new Uint32Array(128);
    const writeSInt = (p: number, tid: number, len: number, pad: number, fc: number, ns: number) => {
      const i = p >>> 2;
      sBuf[i] = tid;
      sBuf[i + 1] = len;
      sBuf[i + 2] = pad;
      sBuf[i + 3] = fc;
      sBuf[i + 4] = ns;
    };
    const writeSLeaf = (p: number, tid: number, len: number, pad: number, ns: number) => {
      const i = p >>> 2;
      sBuf[i] = tid | AST_LEAF;
      sBuf[i + 1] = (len & 0xfff) | ((pad & 0xfff) << 12);
      sBuf[i + 2] = ns;
    };
    const sSrc = '(foo 12 "hi")';
    const sNames = ["ERROR", "Document", "SExpr", "HeadSymbol", "NumberLiteral", "StringLiteral"];
    writeSInt(32, 1, 13, 0, 64, 0);
    writeSInt(64, 2, 13, 0, 96, 0);
    writeSLeaf(96, 3, 3, 1, 128); // foo at 1..4
    writeSLeaf(128, 4, 2, 1, 160); // 12 at 5..7
    writeSLeaf(160, 5, 4, 1, 0); // "hi" at 8..12

    const sTree = {
      rootPtr: 32,
      mem32: sBuf,
      sourceCode: sSrc,
      _encMult: 1,
      _encoding: 1,
      lineStarts: [0],
      facade: { syntaxNames: sNames, isCharOffsetKernel: () => true },
    };
    const sRes = parseSExprFromLinearCst(sTree);
    assert.equal(sRes.errors.length, 0);
    assert.equal(sRes.roots.length, 1);
    const root = sRes.roots[0]!;
    assert.equal(root.kind, "list");
    if (root.kind === "list") {
      assert.equal(root.head, "foo");
      assert.equal(root.items.length, 2);
      assert.equal(root.items[0]?.kind === "atom" ? root.items[0].rawText : "", "12");
      assert.equal(root.items[1]?.kind === "atom" ? root.items[1].rawText : "", '"hi"');
    }
    assert.equal(getLinearNodeText(createLinearCstView(sTree)!, 96, 0), "foo");
  });
});
