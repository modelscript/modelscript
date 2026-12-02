// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser, choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import * as childProcess from "child_process";
import * as fs from "fs";
import assert from "node:assert";
import { after as afterAll, before as beforeAll, describe, it } from "node:test";
import * as path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const testGrammar = language({
  name: "SemanticTokensRangeDSL",
  word: ($) => $.Identifier,
  rules: {
    Program: ($) => repeat($.ModelDef),
    ModelDef: ($) =>
      seq(
        semanticToken("keyword", "model"),
        field("name", $.Identifier),
        repeat($.Decl),
        semanticToken("keyword", "end"),
        field("endName", $.Identifier),
        ";",
      ),
    Decl: ($) =>
      seq(field("type", $.Type), field("name", $.Identifier), optional(seq("=", field("value", $.Number))), ";"),
    Type: ($) => choice(semanticToken("type", "Real"), semanticToken("type", "Integer")),
    Identifier: ($) => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_]*/),
    Number: ($) => semanticToken("number", /[0-9]+(?:\.[0-9]+)?/),
    LineComment: ($) => semanticToken("comment", /\/\/[^\r\n]*/),
    BlockComment: ($) => semanticToken("comment", /\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\//),
  },
  extras: ($) => [/\s+/, $.LineComment, $.BlockComment],
});

function filterExpectedTokens(
  fullTokens: Uint32Array,
  rangeStart: number,
  rangeEnd: number,
  encStep: number,
): Uint32Array {
  const rStart = Math.max(0, Math.floor(rangeStart)) * encStep;
  const rEnd = Math.max(rStart, Math.floor(rangeEnd)) * encStep;
  const out: number[] = [];
  for (let i = 0; i + 3 < fullTokens.length; i += 4) {
    const start = fullTokens[i]!;
    const len = fullTokens[i + 1]!;
    const typeId = fullTokens[i + 2]!;
    const modMask = fullTokens[i + 3]!;
    if (start + len > rStart && start < rEnd) {
      out.push(start, len, typeId, modMask);
    }
  }
  return new Uint32Array(out);
}

describe("lsp_semanticTokens_range WASM parity", () => {
  let activeFacade: any;
  let tmpDir: string;

  beforeAll(async () => {
    const result = buildParser(testGrammar as any);
    tmpDir = path.join(__dirname, "scratch_build_semantic_tokens_range");
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    for (const file of result.assemblyScriptFiles) {
      const destPath = path.join(tmpDir, file.filename);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, file.content);
    }

    const ascPath =
      [
        path.resolve(__dirname, "../../node_modules/.bin/asc"),
        path.resolve(__dirname, "../../../node_modules/.bin/asc"),
        "npx asc",
      ].find((p) => p.startsWith("npx") || fs.existsSync(p)) || "npx asc";
    const parserTs = path.join(tmpDir, "parser.ts");
    const outWasm = path.join(tmpDir, "parser.wasm");

    const [ascBin, ...ascPrefixArgs] = ascPath.startsWith("npx") ? ["npx", "asc"] : [ascPath];
    childProcess.execFileSync(
      ascBin,
      [...ascPrefixArgs, parserTs, "-o", outWasm, "--exportRuntime", "--enable", "threads", "-O0", "--runtime", "stub"],
      { stdio: "inherit" },
    );

    const wasm = fs.readFileSync(outWasm);
    const wasmModule = await WebAssembly.compile(wasm);

    const wrapperSrc =
      result.javascriptWrapper.js.replace(/export default /g, "").replace(/export /g, "") + `\nreturn { LspFacade };`;
    const { LspFacade } = new Function(wrapperSrc)();

    const memory = new WebAssembly.Memory({ initial: 128, maximum: 1024, shared: true });
    const imports = {
      env: { memory, abort: () => {}, logNode: () => {}, debugLog: () => {} },
      JavaScript: { debugLog: () => {}, logNode: () => {} },
      engine: { debugLog: () => {} },
      parser: { logInt: () => {} },
      recovery: {},
      host: { runHostQuery: () => {} },
    };

    const instance = await WebAssembly.instantiate(wasmModule, imports);
    activeFacade = new LspFacade(instance.exports.memory, instance.exports);
  }, 120000);

  afterAll(() => {
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sampleCode = [
    "// leading file comment",
    "model First",
    "  Real a = 1.0;",
    "  /* block line 1",
    "     block line 2",
    "     block line 3 */",
    "  Integer b = 2;",
    "end First;",
    "// gap comment between models",
    "model Second",
    "  Real c = 3.5;",
    "end Second;",
    "// trailing file comment",
    "",
  ].join("\n");

  it("matches getSemanticTokens bit-for-bit across full document", () => {
    activeFacade.lastAstRoot = 0;
    const ast = activeFacade.parse(sampleCode);
    const full = activeFacade.getSemanticTokens(ast);
    const fullViaRange = activeFacade.getSemanticTokensRange(ast, 0, sampleCode.length);

    assert.ok(full.length > 0, "Expected non-empty semantic tokens");
    assert.deepStrictEqual(fullViaRange, full);
  });

  it("matches filtered full tokens for start, middle, and end sub-ranges", () => {
    activeFacade.lastAstRoot = 0;
    const ast = activeFacade.parse(sampleCode);
    const full = activeFacade.getSemanticTokens(ast);
    const encStep = activeFacade.isCharOffsetKernel() ? 1 : 2;

    const firstModelStart = sampleCode.indexOf("model First");
    const secondModelStart = sampleCode.indexOf("model Second");
    const endSecond = sampleCode.indexOf("end Second;");

    const ranges: [number, number][] = [
      [0, firstModelStart + 10],
      [firstModelStart, secondModelStart],
      [secondModelStart, sampleCode.length],
      [endSecond, sampleCode.length],
    ];

    for (const [start, end] of ranges) {
      const actual = activeFacade.getSemanticTokensRange(ast, start, end);
      const expected = filterExpectedTokens(full, start, end, encStep);
      assert.deepStrictEqual(actual, expected, `Mismatch for range [${start}, ${end})`);
    }
  });

  it("handles ranges starting inside a multi-line block comment", () => {
    activeFacade.lastAstRoot = 0;
    const ast = activeFacade.parse(sampleCode);
    const full = activeFacade.getSemanticTokens(ast);
    const encStep = activeFacade.isCharOffsetKernel() ? 1 : 2;

    const line2Start = sampleCode.indexOf("block line 2");
    const integerPos = sampleCode.indexOf("Integer b");

    const actual = activeFacade.getSemanticTokensRange(ast, line2Start, integerPos + 4);
    const expected = filterExpectedTokens(full, line2Start, integerPos + 4, encStep);
    assert.ok(actual.length > 0, "Expected overlapping block comment lines and Integer token");
    assert.deepStrictEqual(actual, expected);
  });

  it("emits gap comment before a pruned sibling when range ends inside the gap", () => {
    activeFacade.lastAstRoot = 0;
    const ast = activeFacade.parse(sampleCode);
    const full = activeFacade.getSemanticTokens(ast);
    const encStep = activeFacade.isCharOffsetKernel() ? 1 : 2;

    const gapCommentStart = sampleCode.indexOf("// gap comment");
    const secondModelStart = sampleCode.indexOf("model Second");

    const actual = activeFacade.getSemanticTokensRange(ast, gapCommentStart, secondModelStart);
    const expected = filterExpectedTokens(full, gapCommentStart, secondModelStart, encStep);
    assert.ok(actual.length > 0, "Expected gap comment token before pruned model Second");
    assert.deepStrictEqual(actual, expected);
  });

  it("returns empty Uint32Array for empty or inverted ranges", () => {
    activeFacade.lastAstRoot = 0;
    const ast = activeFacade.parse(sampleCode);

    assert.deepStrictEqual(activeFacade.getSemanticTokensRange(ast, 10, 10), new Uint32Array());
    assert.deepStrictEqual(activeFacade.getSemanticTokensRange(ast, 25, 10), new Uint32Array());
  });
});
