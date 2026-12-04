// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParserSync, semanticLegend } from "../src-gen/bindings.js";
import { getCplexLpSemanticTokens } from "../src/index.js";

const TOKEN_TYPES = [
  "keyword",
  "type",
  "class",
  "variable",
  "parameter",
  "function",
  "string",
  "number",
  "operator",
  "comment",
  "namespace",
  "enumMember",
  "property",
  "macro",
] as const;

interface DecodedToken {
  line: number;
  char: number;
  length: number;
  type: string;
  modifiers: number;
  text: string;
}

function decodeSemanticTokens(source: string, data: number[]): DecodedToken[] {
  assert.strictEqual(data.length % 5, 0, "Semantic token payload length must be a multiple of 5");
  const lines = source.split(/\r?\n/);
  const out: DecodedToken[] = [];
  let line = 0;
  let char = 0;

  for (let i = 0; i < data.length; i += 5) {
    const deltaLine = data[i]!;
    const deltaChar = data[i + 1]!;
    const length = data[i + 2]!;
    const typeIdx = data[i + 3]!;
    const modifiers = data[i + 4]!;

    assert.ok(deltaLine >= 0, `deltaLine must be non-negative (got ${deltaLine})`);
    assert.ok(deltaChar >= 0, `deltaChar must be non-negative (got ${deltaChar})`);
    assert.ok(length > 0, `token length must be positive (got ${length})`);

    line += deltaLine;
    char = deltaLine === 0 ? char + deltaChar : deltaChar;
    const text = (lines[line] ?? "").slice(char, char + length);
    const type = TOKEN_TYPES[typeIdx] ?? `unknown(${typeIdx})`;

    out.push({ line, char, length, type, modifiers, text });
  }

  return out;
}

describe("@modelscript/cplex-lp Semantic Tokens", () => {
  it("tokenizes the LINDO ProductionMix.lp example with comments, keywords, row labels, variables, numbers, and operators", () => {
    const lindo = `! Classic LINDO production-mix LP
MAX 20 ASTRO + 30 COSMO
SUBJECT TO
  ASTRO_CAP: ASTRO <= 60
  COSMO_CAP: COSMO <= 50
  LABOR:     ASTRO + 2 COSMO <= 120
BOUNDS
  ASTRO >= 0
  COSMO >= 0
END`;

    const tokens = decodeSemanticTokens(lindo, getCplexLpSemanticTokens(lindo));
    const find = (text: string) => tokens.find((t) => t.text === text);

    assert.strictEqual(find("! Classic LINDO production-mix LP")?.type, "comment");
    assert.strictEqual(find("MAX")?.type, "keyword");
    assert.strictEqual(find("SUBJECT TO")?.type, "keyword");
    assert.strictEqual(find("BOUNDS")?.type, "keyword");
    assert.strictEqual(find("END")?.type, "keyword");

    const astroCap = find("ASTRO_CAP");
    assert.strictEqual(astroCap?.type, "property");
    assert.strictEqual(astroCap?.modifiers, 1);

    const labor = find("LABOR");
    assert.strictEqual(labor?.type, "property");
    assert.strictEqual(labor?.modifiers, 1);

    assert.strictEqual(find("ASTRO")?.type, "variable");
    assert.strictEqual(find("COSMO")?.type, "variable");
    assert.strictEqual(find("20")?.type, "number");
    assert.strictEqual(find("120")?.type, "number");
    assert.strictEqual(find("<=")?.type, "operator");
    assert.strictEqual(find("+")?.type, "operator");
  });

  it("tokenizes CPLEX LP backslash comments, section keywords, inf/infinity, and SOS types", () => {
    const cplex = `\\ CPLEX LP comment
Minimize
  obj: 3 x1 - 1.5e1 x2
Subject To
  c1: x1 + x2 >= 4
Bounds
  -inf <= x1 <= +infinity
  x2 free
Generals
  x1
Binaries
  y1 y2
SOS
  sos1: S1:: y1:1 y2:2
End`;

    const tokens = decodeSemanticTokens(cplex, getCplexLpSemanticTokens(cplex));
    const find = (text: string) => tokens.find((t) => t.text === text);

    assert.strictEqual(find("\\ CPLEX LP comment")?.type, "comment");
    assert.strictEqual(find("Minimize")?.type, "keyword");
    assert.strictEqual(find("Subject To")?.type, "keyword");
    assert.strictEqual(find("Bounds")?.type, "keyword");
    assert.strictEqual(find("free")?.type, "keyword");
    assert.strictEqual(find("Generals")?.type, "keyword");
    assert.strictEqual(find("Binaries")?.type, "keyword");
    assert.strictEqual(find("SOS")?.type, "keyword");
    assert.strictEqual(find("End")?.type, "keyword");

    assert.strictEqual(find("obj")?.type, "property");
    assert.strictEqual(find("obj")?.modifiers, 1);
    assert.strictEqual(find("sos1")?.type, "property");
    assert.strictEqual(find("sos1")?.modifiers, 1);

    assert.strictEqual(find("S1")?.type, "type");
    assert.strictEqual(find("::")?.type, "operator");
    assert.strictEqual(find("inf")?.type, "number");
    assert.strictEqual(find("infinity")?.type, "number");
    assert.strictEqual(find("1.5e1")?.type, "number");
    assert.strictEqual(find("y1")?.type, "variable");
    assert.strictEqual(find("x1")?.type, "variable");
  });

  it("emits semantic tokens directly from the compiled WASM GLR parser for LINDO ProductionMix.lp", () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const _tables_wasmPath = path.resolve(testDir, "..", "dist", "parser.tables.bin");
    const wasmPath = fs.existsSync(_tables_wasmPath)
      ? _tables_wasmPath
      : path.resolve(testDir, "..", "dist", "parser.wasm");
    const wasmBytes = fs.readFileSync(wasmPath);
    const { facade, parser } = createWasmParserSync(wasmBytes);

    const lindo = `! Classic LINDO production-mix LP
MAX 20 ASTRO + 30 COSMO
SUBJECT TO
  ASTRO_CAP: ASTRO <= 60
  COSMO_CAP: COSMO <= 50
  LABOR:     ASTRO + 2 COSMO <= 120
BOUNDS
  ASTRO >= 0
  COSMO >= 0
END`;

    const tree = parser.parse(lindo);
    assert.ok(tree?.rootNode, "WASM parser should produce a root CST node");
    const rootPtr = (tree.rootNode as { ptr: number }).ptr;
    const raw = facade.getSemanticTokens(rootPtr, lindo);
    assert.ok(raw.length > 0 && raw.length % 4 === 0, "Expected non-empty [start, len, type, mod] tuples");

    const decoded: Array<{ text: string; type: string; modifiers: number }> = [];
    for (let i = 0; i < raw.length; i += 4) {
      const start = raw[i]!;
      const len = raw[i + 1]!;
      const typeId = raw[i + 2]!;
      const modifiers = raw[i + 3]!;
      decoded.push({
        text: lindo.slice(start, start + len),
        type: semanticLegend.tokenTypes[typeId] ?? `unknown(${typeId})`,
        modifiers,
      });
    }

    const find = (text: string) => decoded.find((t) => t.text === text);
    assert.strictEqual(find("! Classic LINDO production-mix LP")?.type, "comment");
    assert.strictEqual(find("MAX")?.type, "keyword");
    assert.strictEqual(find("SUBJECT TO")?.type, "keyword");
    assert.strictEqual(find("BOUNDS")?.type, "keyword");
    assert.strictEqual(find("END")?.type, "keyword");

    const astroCap = find("ASTRO_CAP");
    assert.strictEqual(astroCap?.type, "property");
    assert.strictEqual(astroCap?.modifiers, 1);

    const labor = find("LABOR");
    assert.strictEqual(labor?.type, "property");
    assert.strictEqual(labor?.modifiers, 1);

    assert.strictEqual(find("ASTRO")?.type, "variable");
    assert.strictEqual(find("COSMO")?.type, "variable");
    assert.strictEqual(find("20")?.type, "number");
    assert.strictEqual(find("120")?.type, "number");
    assert.strictEqual(find("+")?.type, "operator");
  });
});
