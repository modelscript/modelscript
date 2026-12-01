// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser, choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";
import * as childProcess from "child_process";
import crypto from "crypto";
import expect from "expect";
import * as fs from "fs";
import { after as afterAll, before as beforeAll, beforeEach, describe, it } from "node:test";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const dsl = language({
  name: "LspTestLang",
  rules: {
    Program: ($: any) => repeat($.Block),
    Block: ($: any) => seq("scope", "{", repeat(choice($.Decl, $.Usage)), "}"),
    Decl: ($: any) => seq(semanticToken("keyword", "let"), field("name", $.Identifier), "=", $.Number, ";"),
    Usage: ($: any) => seq(semanticToken("keyword", "print"), field("target", $.Identifier), ";"),
    Identifier: ($: any) => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_]*/),
    Number: ($: any) => semanticToken("number", /[0-9]+/),
  },
  extras: ($: any) => [/\s+/],
  lsp: {},
  recovery: {
    sync: ["}", ";", "print", "let"],
  },
});

describe("LSP Endpoints Integration Tests", () => {
  let activeFacade: any;
  let exports: any;
  let tmpDir: string;

  beforeAll(
    async () => {
      const result = buildParser(dsl as any);
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-lsp-endpoints-"));

      for (const file of result.assemblyScriptFiles) {
        const filePath = path.join(tmpDir, file.filename);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, file.content);
      }

      const ascPath = path.resolve(__dirname, "../../../node_modules/.bin/asc");
      const parserTs = path.join(tmpDir, "parser.ts");
      const outWasm = path.join(tmpDir, "parser.wasm");

      const cacheDir = path.resolve(__dirname, "../../../.cache/asc-tests");
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
      } catch {}

      const hash = crypto.createHash("sha256");
      for (const file of result.assemblyScriptFiles) {
        hash.update(file.filename);
        hash.update(file.content);
      }
      const digest = hash.digest("hex");
      const cachedWasm = path.join(cacheDir, `${digest}.wasm`);

      if (fs.existsSync(cachedWasm) && fs.statSync(cachedWasm).size > 0) {
        fs.copyFileSync(cachedWasm, outWasm);
      } else if (!fs.existsSync(outWasm) || fs.statSync(outWasm).size === 0) {
        const [ascBin, ...ascPrefixArgs] = ascPath.startsWith("npx") ? ["npx", "asc"] : [ascPath];
        childProcess.execFileSync(
          ascBin,
          [
            ...ascPrefixArgs,
            parserTs,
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
        try {
          fs.copyFileSync(outWasm, cachedWasm);
        } catch {}
      } else {
        try {
          fs.copyFileSync(outWasm, cachedWasm);
        } catch {}
      }

      const wasm = fs.readFileSync(outWasm);
      const wasmModule = await WebAssembly.compile(wasm);

      const wrapperSrc =
        result.javascriptWrapper.js.replace(/export default /g, "").replace(/export /g, "") + `\nreturn { LspFacade };`;
      const getFacade = new Function(wrapperSrc);
      const { LspFacade } = getFacade();

      const memory = new WebAssembly.Memory({ initial: 128, maximum: 1024, shared: true });

      const imports = {
        env: {
          memory: memory,
          abort: () => console.log("ABORT!"),
          logNode: () => {},
          debugLog: () => {},
        },
        JavaScript: {
          debugLog: () => {},
          logNode: () => {},
        },
        engine: {
          debugLog: () => {},
        },
        parser: { logInt: () => {} },
        recovery: {},
        host: { runHostQuery: () => {} },
      };

      const instance = await WebAssembly.instantiate(wasmModule, imports);
      exports = instance.exports;
      activeFacade = new LspFacade(exports.memory, exports);
    },
    { timeout: 120000 },
  );

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    if (typeof exports.lsp_clearDocuments === "function") {
      exports.lsp_clearDocuments();
    }
  });

  it("should handle null astRoot (0) safely for all LSP endpoints without crash or state leakage", () => {
    expect(activeFacade.getFoldingRanges(0)).toEqual([]);
    expect(activeFacade.getDocumentSymbols(0)).toEqual([]);
    expect(activeFacade.getDefinition(0, 5)).toBeNull();
    expect(activeFacade.getReferences(0, 5)).toEqual([]);
    expect(exports.lsp_getNodeAtByteOffset(0, 5)).toBe(0);
  });

  it("should extract folding ranges for block nodes", () => {
    const code = `scope {
  let velocity = 100;
  print velocity;
}`;
    activeFacade.lastAstRoot = 0;
    const ast = activeFacade.parse(code);
    expect(ast).toBeGreaterThan(0);

    const foldingRanges = activeFacade.getFoldingRanges(ast);
    expect(Array.isArray(foldingRanges)).toBe(true);
  });

  it("should extract document outline symbols for grammar definitions", () => {
    const code = `scope {
  let velocity = 100;
  let mass = 50;
  print velocity;
}`;
    activeFacade.lastAstRoot = 0;
    const ast = activeFacade.parse(code);
    expect(ast).toBeGreaterThan(0);

    const symbols = activeFacade.getDocumentSymbols(ast);
    expect(Array.isArray(symbols)).toBe(true);
  });

  it("should locate node at byte offset using lsp_getNodeAtByteOffset", () => {
    const code = `scope {
  let velocity = 100;
  print velocity;
}`;
    activeFacade.lastAstRoot = 0;
    const ast = activeFacade.parse(code);
    expect(ast).toBeGreaterThan(0);

    // "velocity" starts at index 14
    const nodePtr = exports.lsp_getNodeAtByteOffset(ast, 15);
    expect(nodePtr).toBeGreaterThan(0);

    // Offset out of bounds should return 0
    const oobNodePtr = exports.lsp_getNodeAtByteOffset(ast, 99999);
    expect(oobNodePtr).toBe(0);
  });

  it("should manage multi-file document registry correctly", () => {
    const fileId1 = 101;
    const fileId2 = 102;

    const code1 = `scope { let a = 1; }`;
    const code2 = `scope { let b = 2; }`;

    const ast1 = activeFacade.parse(code1);
    const ast2 = activeFacade.parse(code2);

    expect(ast1).toBeGreaterThan(0);
    expect(ast2).toBeGreaterThan(0);

    exports.lsp_registerDocument(fileId1, ast1);
    exports.lsp_registerDocument(fileId2, ast2);

    expect(exports.lsp_getDocumentRoot(fileId1)).toBe(ast1);
    expect(exports.lsp_getDocumentRoot(fileId2)).toBe(ast2);

    exports.lsp_unregisterDocument(fileId1);
    const expectedFallback =
      typeof exports.globalAstRoot === "object" ? exports.globalAstRoot.value : exports.globalAstRoot;
    expect(exports.lsp_getDocumentRoot(fileId1)).toBe(expectedFallback);
  });

  it("should extract 2D diagram data and apply diagram edits via WASM LSP endpoints", () => {
    const code = `scope {
  let velocity = 100;
  let mass = 50;
  print velocity;
}`;
    activeFacade.lastAstRoot = 0;
    const ast = activeFacade.parse(code);
    expect(ast).toBeGreaterThan(0);

    expect(exports.lsp_getDiagramData(0)).toBe(0);

    const numRecords = exports.lsp_getDiagramData(ast);
    expect(numRecords).toBeGreaterThan(0);

    const diagram = activeFacade.getDiagramData(ast);
    expect(diagram).toBeDefined();
    expect(Array.isArray(diagram.nodes)).toBe(true);
    expect(diagram.nodes.length).toBeGreaterThan(0);

    // Verify first node structure
    const firstNode = diagram.nodes[0];
    expect(firstNode.id).toMatch(/^node_\d+$/);
    expect(firstNode.width).toBe(100);
    expect(firstNode.height).toBe(60);

    // Test applying visual edits
    const editResult = activeFacade.applyDiagramEdits([
      { type: "move", nodePtr: firstNode.nodePtr, x: 150, y: 200, width: 120, height: 80, rotation: 0 },
    ]);
    expect(editResult).toBeDefined();
    expect(typeof editResult.text).toBe("string");
  });
});
