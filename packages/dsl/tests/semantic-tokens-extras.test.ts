// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser, choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const testGrammar = language({
  name: "SemanticExtrasTestDSL",
  rules: {
    Program: ($) => seq("begin", repeat(choice($.Assignment, $.StrStmt)), "end"),
    Assignment: ($) => seq(field("lhs", $.BazIdent), "=", field("rhs", $.FooNum), ";"),
    StrStmt: ($) => seq(field("name", $.BazIdent), ":", field("val", $.BarStr), ";"),
    // Intentionally arbitrary names without semanticToken(...) to test generic structural classification
    FooNum: () => /\d+(?:\.\d+)?/,
    BarStr: () => /"(?:[^"\\]|\\.)*"/,
    BazIdent: () => /[a-zA-Z_][a-zA-Z0-9_]*/,
    // Intentionally non-"Comment" names for extras
    BangNote: () => semanticToken("comment", /![^\r\n]*/),
    BlockNote: () => semanticToken("comment", /\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\//),
    Directive: () => semanticToken("macro", /@[^\r\n]*/),
    QuxTrivia: () => /#[^\r\n]*/,
  },
  extras: ($) => [/[ \t\r\n]+/, $.BangNote, $.BlockNote, $.Directive, $.QuxTrivia],
});

interface RawWasmToken {
  start: number;
  length: number;
  type: string;
  modifiers: number;
  text: string;
}

function decodeWasmTokens(
  source: string,
  raw: Uint32Array,
  legend: { tokenTypes: string[]; tokenModifiers: string[] },
): RawWasmToken[] {
  assert.strictEqual(raw.length % 4, 0, "WASM semantic token array must be a multiple of 4");
  const out: RawWasmToken[] = [];
  for (let i = 0; i < raw.length; i += 4) {
    const start = raw[i]!;
    const length = raw[i + 1]!;
    const typeId = raw[i + 2]!;
    const modifiers = raw[i + 3]!;
    out.push({
      start,
      length,
      type: legend.tokenTypes[typeId] ?? `unknown(${typeId})`,
      modifiers,
      text: source.slice(start, start + length),
    });
  }
  return out;
}

describe("@modelscript/dsl WASM semantic tokens for extras & generic classification", () => {
  let activeFacade: { parse(src: string): number; getSemanticTokens(ast: number, src?: string): Uint32Array };
  let legend: { tokenTypes: string[]; tokenModifiers: string[] };
  let tmpDir: string;

  before(async () => {
    const result = buildParser(testGrammar);
    legend = result.javascriptWrapper.semanticLegend;
    tmpDir = path.join(__dirname, "scratch_build_semantic_extras");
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
    const getExports = new Function(wrapperSrc);
    const { LspFacade } = getExports() as {
      LspFacade: new (mem: WebAssembly.Memory, exp: WebAssembly.Exports) => typeof activeFacade;
    };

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
    activeFacade = new LspFacade(instance.exports.memory as WebAssembly.Memory, instance.exports);
  });

  after(() => {
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("emits leading, inter-token, multi-line block, and trailing extras tokens plus generic structural tokens", () => {
    const code = `! leading bang note
@pragma_start
begin
  /* multi-line
     block note */
  alpha = 42; # unannotated trivia comment
  beta : "hello";
end
! trailing note`;

    const ast = activeFacade.parse(code);
    assert.ok(ast > 0, "Expected valid AST root");

    const tokens = decodeWasmTokens(code, activeFacade.getSemanticTokens(ast, code), legend);
    const findAll = (text: string) => tokens.filter((t) => t.text === text);

    // Leading, inter-token, and trailing extras with arbitrary rule names
    assert.strictEqual(findAll("! leading bang note")[0]?.type, "comment");
    assert.strictEqual(findAll("@pragma_start")[0]?.type, "macro");
    assert.strictEqual(findAll("/* multi-line")[0]?.type, "comment");
    assert.strictEqual(findAll("     block note */")[0]?.type, "comment");
    assert.strictEqual(findAll("# unannotated trivia comment")[0]?.type, "comment");
    assert.strictEqual(findAll("! trailing note")[0]?.type, "comment");

    // Quoted keywords & generic structural classification of arbitrary rule names
    assert.strictEqual(findAll("begin")[0]?.type, "keyword");
    assert.strictEqual(findAll("end")[0]?.type, "keyword");
    assert.strictEqual(findAll("alpha")[0]?.type, "variable");
    assert.strictEqual(findAll("42")[0]?.type, "number");
    assert.strictEqual(findAll("beta")[0]?.type, "variable");
    assert.strictEqual(findAll('"hello"')[0]?.type, "string");
  });

  it("emits primitives line/nested comments and isolates multi-branch child semantics by expectedSymId", async () => {
    const primGrammar = language({
      name: "PrimSemanticTestDSL",
      primitives: {
        lineComment: "//",
        nestedComment: { open: "/*", close: "*/" },
      },
      extras: () => [
        /[ \t\r\n]+/,
        semanticToken("comment", /\/\/[^\r\n]*/),
        semanticToken("comment", /\/\*([^*]|\*+[^*/])*\*+\//),
      ],
      rules: {
        File: ($) => seq(optional(semanticToken("keyword", "final")), repeat($.Decl)),
        Decl: ($) =>
          choice(
            seq(semanticToken("class", $.Ident, ["declaration"]), $.Str, ";"),
            seq(semanticToken("keyword", "extends"), semanticToken("class", $.Ident, ["declaration"]), $.Num, ";"),
          ),
        Ident: () => /[a-zA-Z_][a-zA-Z0-9_]*/,
        Num: () => /\d+/,
        Str: () => /"(?:[^"\\]|\\.)*"/,
      },
    });

    const result = buildParser(primGrammar);
    const primLegend = result.javascriptWrapper.semanticLegend;
    const primDir = path.join(__dirname, "scratch_build_prim_semantic");
    if (fs.existsSync(primDir)) fs.rmSync(primDir, { recursive: true, force: true });
    fs.mkdirSync(primDir, { recursive: true });
    try {
      for (const file of result.assemblyScriptFiles) {
        const destPath = path.join(primDir, file.filename);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, file.content);
      }
      const ascPath =
        [
          path.resolve(__dirname, "../../node_modules/.bin/asc"),
          path.resolve(__dirname, "../../../node_modules/.bin/asc"),
          "npx asc",
        ].find((p) => p.startsWith("npx") || fs.existsSync(p)) || "npx asc";
      const [ascBin, ...ascPrefixArgs] = ascPath.startsWith("npx") ? ["npx", "asc"] : [ascPath];
      const outWasm = path.join(primDir, "parser.wasm");
      childProcess.execFileSync(
        ascBin,
        [
          ...ascPrefixArgs,
          path.join(primDir, "parser.ts"),
          "-o",
          outWasm,
          "--exportRuntime",
          "--enable",
          "threads",
          "-O0",
          "--runtime",
          "stub",
        ],
        { stdio: "inherit" },
      );

      const wasmModule = await WebAssembly.compile(fs.readFileSync(outWasm));
      const wrapperSrc =
        result.javascriptWrapper.js.replace(/export default /g, "").replace(/export /g, "") + `\nreturn { LspFacade };`;
      const { LspFacade } = new Function(wrapperSrc)() as {
        LspFacade: new (
          mem: WebAssembly.Memory,
          exp: WebAssembly.Exports,
        ) => {
          parse(src: string): number;
          getSemanticTokens(ast: number, src?: string): Uint32Array;
          getSemanticTokensRange(ast: number, s: number, e: number, src?: string): Uint32Array;
        };
      };
      const memory = new WebAssembly.Memory({ initial: 128, maximum: 1024, shared: true });
      const instance = await WebAssembly.instantiate(wasmModule, {
        env: { memory, abort: () => {}, logNode: () => {}, debugLog: () => {} },
        JavaScript: { debugLog: () => {}, logNode: () => {} },
        engine: { debugLog: () => {} },
        parser: { logInt: () => {} },
        recovery: {},
        host: { runHostQuery: () => {} },
      });
      const facade = new LspFacade(instance.exports.memory as WebAssembly.Memory, instance.exports);

      const code = `// leading primitive comment
/* inter /* nested */ comment */
Foo "desc";
extends Bar 42;
// trailing primitive comment`;
      const ast = facade.parse(code);
      assert.ok(ast > 0, "Expected valid AST root");
      const tokens = decodeWasmTokens(code, facade.getSemanticTokens(ast, code), primLegend);
      const findAll = (text: string) => tokens.filter((t) => t.text === text);

      assert.strictEqual(findAll("// leading primitive comment")[0]?.type, "comment");
      assert.strictEqual(findAll("/* inter /* nested */ comment */")[0]?.type, "comment");
      assert.strictEqual(findAll("// trailing primitive comment")[0]?.type, "comment");
      assert.strictEqual(findAll("Foo")[0]?.type, "class");
      assert.strictEqual(findAll('"desc"')[0]?.type, "string");
      assert.strictEqual(findAll("extends")[0]?.type, "keyword");
      assert.strictEqual(findAll("Bar")[0]?.type, "class");
      assert.strictEqual(findAll("42")[0]?.type, "number");

      const rangeStart = code.indexOf("/* inter");
      const rangeEnd = code.indexOf("Foo");
      const rangeTokens = decodeWasmTokens(
        code,
        facade.getSemanticTokensRange(ast, rangeStart, rangeEnd, code),
        primLegend,
      );
      assert.ok(rangeTokens.some((t) => t.text === "/* inter /* nested */ comment */" && t.type === "comment"));
    } finally {
      if (fs.existsSync(primDir)) fs.rmSync(primDir, { recursive: true, force: true });
    }
  });
});
