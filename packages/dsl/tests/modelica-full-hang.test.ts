// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import * as childProcess from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe("Full Modelica Grammar Hang Reproduction", () => {
  let activeFacade: any;
  let tmpDir: string;
  let buildResult: any;

  beforeAll(async () => {
    const precompiledWasm = path.resolve(__dirname, "../../../languages/modelica/dist/parser.tables.bin");
    const precompiledBindings = path.resolve(__dirname, "../../../languages/modelica/src-gen/bindings.js");

    if (fs.existsSync(precompiledWasm) && fs.existsSync(precompiledBindings)) {
      const { createWasmParser } = await import("file://" + precompiledBindings);
      const wasmBytes = fs.readFileSync(precompiledWasm);
      const { facade } = await createWasmParser(wasmBytes);
      activeFacade = facade;
      return;
    }

    const target = path.join(__dirname, "..", "..", "..", "languages", "modelica", "src", "language.ts");
    const mod = await import("file://" + target);
    const result = buildParser({
      ...mod.modelicaLanguage,
      classes: [],
      lints: [],
      runtimeFiles: [],
      runtimeDir: undefined,
    } as any);
    buildResult = result;
    tmpDir = path.join(__dirname, "scratch_build_full_modelica_hang");
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    for (const file of result.assemblyScriptFiles) {
      const destPath = path.join(tmpDir, file.filename);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, file.content);
      if (file.filename === "tables.ts") {
        const lines = file.content.split("\n");
        const actOffsetLine = lines.find((l) => l.includes("action_offsets ="));
        const actDataLine = lines.find((l) => l.includes("action_data ="));
        console.log("DEBUG actOffsetLine:", actOffsetLine?.slice(0, 100));
        console.log("DEBUG actDataLine (first 100):", actDataLine?.slice(0, 200));
      }
    }

    const repoRoot = path.resolve(__dirname, "../../..");
    const ascJs = [
      path.resolve(__dirname, "../node_modules/assemblyscript/bin/asc.js"),
      path.resolve(__dirname, "../../node_modules/assemblyscript/bin/asc.js"),
      path.resolve(__dirname, "../../../node_modules/assemblyscript/bin/asc.js"),
      path.resolve(repoRoot, "node_modules", "assemblyscript", "bin", "asc.js"),
      path.resolve(repoRoot, "node_modules", ".bin", "asc"),
    ].find((p) => fs.existsSync(p));
    const [ascBin, ascPrefixArgs] = ascJs
      ? ascJs.endsWith(".js")
        ? [process.execPath, [ascJs]]
        : [ascJs, []]
      : ["npx", ["--yes", "assemblyscript", "asc"]];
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
      try {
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
          { stdio: "inherit", timeout: 120000 },
        );
      } catch (e: any) {
        console.error("ASC ERROR:\n", e.stdout?.toString(), e.stderr?.toString());
        throw e;
      }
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
      result.javascriptWrapper.js
        .replace(/export default /g, "")
        .replace(/export default /g, "")
        .replace(/export /g, "") + `\nreturn { LspFacade };`;
    const getFacade = new Function(wrapperSrc);
    const { LspFacade } = getFacade();

    const memory = new WebAssembly.Memory({ initial: 128, maximum: 1024, shared: true });

    const imports = {
      env: {
        memory: memory,
        abort: (msg: any) => console.log("ABORT!", msg),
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
      parser: { logInt: (x: any) => console.log("WASM logInt:", x) },
      recovery: {},
      host: { runHostQuery: () => {} },
    };

    const instance = await WebAssembly.instantiate(wasmModule, imports);
    activeFacade = new LspFacade(instance.exports.memory, instance.exports);
    activeFacade.syntaxNames = result.syntaxNames;
  }, 600000);

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  it("should incrementally parse mo del -> model -> model ElectricalCircuit ERROR", () => {
    let currentCode = `model ElectricalCircuit
  Pin p, n;
  parameter Real R = 100.0;
  parameter Real L = 0.001;
  Real v, i;
equation
  v = p.v - n.v;
  0 = p.i + n.i;
  i = p.i;
  v = R * i;
end ElectricalCircuit;

model ChuaCircuit
  Pin p, n;
  Real vC1, vC2, iL;
  parameter Real C1 = 10.0;
  parameter Real C2 = 100.0;
  parameter Real L = 18.0;
  parameter Real G = 0.7;
equation
  C1 * der(vC1) = G * (vC2 - vC1);
  C2 * der(vC2) = G * (vC1 - vC2) + iL;
  L * der(iL) = -vC2;
end ChuaCircuit;
`;

    let prevRoot = 0;
    const diffOps: any[] = [];
    const listener = {
      onFullReset: (root: number) => diffOps.push({ op: "reset", root }),
      onNodeInserted: (ptr: number) => diffOps.push({ op: "insert", ptr }),
      onNodeDeleted: (ptr: number) => diffOps.push({ op: "delete", ptr }),
      onNodeRetained: (ptr: number) => diffOps.push({ op: "retain", ptr }),
      onNodeUpdated: (newPtr: number, oldPtr: number) => diffOps.push({ op: "update", newPtr, oldPtr }),
    };

    // Test fresh full parse directly on "mo del ..."
    const freshFullCode = currentCode.slice(0, 2) + " " + currentCode.slice(2);
    console.log(
      "symToInt model:",
      buildResult?.symToInt?.get('"model"'),
      "within:",
      buildResult?.symToInt?.get('"within"'),
    );
    const freshAst = activeFacade.parse(freshFullCode);
    console.log("FRESH FULL PARSE AST:\n", activeFacade.getAstSExpr(freshAst, true));
    console.log("FRESH FULL PARSE DIAGNOSTICS:\n", activeFacade.getDiagnostics(freshAst));

    // 1. Initial parse
    activeFacade.lastAstRoot = 0;
    let ast = activeFacade.parseIncremental(currentCode, 0, 0, currentCode.length);
    console.log("Step 1 (Initial) astRoot:", ast, "diags:", activeFacade.getDiagnostics(ast).length);
    activeFacade.walkAstDiff(prevRoot, ast, listener);
    prevRoot = ast;

    // 2. "model" -> "mo del"
    currentCode = currentCode.slice(0, 2) + " " + currentCode.slice(2);
    ast = activeFacade.parseIncremental(" ", 2, 0, currentCode.length);
    console.log("Step 2 (mo del) astRoot:", ast, "diags:", activeFacade.getDiagnostics(ast).length);
    console.log("Step 2 AST S-Expr:\n", activeFacade.getAstSExpr(ast, true));
    console.log("Step 2 Diagnostics:\n", activeFacade.getDiagnostics(ast));
    activeFacade.walkAstDiff(prevRoot, ast, listener);
    prevRoot = ast;

    // 3. "mo del" -> "model"
    currentCode = currentCode.slice(0, 2) + currentCode.slice(3);
    ast = activeFacade.parseIncremental("", 2, 1, currentCode.length);
    console.log("Step 3 (Repaired) astRoot:", ast, "diags:", activeFacade.getDiagnostics(ast).length);
    activeFacade.walkAstDiff(prevRoot, ast, listener);
    prevRoot = ast;

    // 4. "model ElectricalCircuit" -> "model ElectricalCircuit ERROR"
    const ecOffset = currentCode.indexOf("ElectricalCircuit") + "ElectricalCircuit".length;
    console.log("ecOffset:", ecOffset);
    currentCode = currentCode.slice(0, ecOffset) + " ERROR" + currentCode.slice(ecOffset);
    console.log("Calling parseIncremental Step 4...");
    const t0 = Date.now();
    ast = activeFacade.parseIncremental(" ERROR", ecOffset, 0, currentCode.length);
    const t1 = Date.now();
    console.log(`Step 4 (ERROR) astRoot: ${ast} in ${t1 - t0}ms, diags:`, activeFacade.getDiagnostics(ast).length);
    activeFacade.walkAstDiff(prevRoot, ast, listener);
    console.log("All steps completed successfully!");
  });
});
