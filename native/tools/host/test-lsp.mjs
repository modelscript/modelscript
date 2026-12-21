#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end integration test for the native ModelScript LSP JSON-RPC server (`msc --lsp`).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const forceRebuild = args.includes("--rebuild");
const binArg = args.find((a) => a.startsWith("--bin="));
const defaultNativeBin = binArg
  ? path.resolve(nativeRoot, binArg.slice(6))
  : path.join(nativeRoot, "dist", "msc_native");
const compilerWasm = process.env.MSC_WASM
  ? path.resolve(nativeRoot, process.env.MSC_WASM)
  : path.join(nativeRoot, "dist", "msc.wasm");
const forceWasmBuild = forceRebuild || Boolean(process.env.MSC_WASM);
const runWasmScript = path.join(nativeRoot, "tools", "host", "run-wasm.mjs");
const tmpCPath = path.join(nativeRoot, "dist", `.lsp-test-${process.pid}.c`);
const tmpBinPath = path.join(nativeRoot, "dist", ".lsp-test-bin");

function pickCCompiler() {
  for (const cc of ["clang", "gcc"]) {
    const probe = spawnSync(cc, ["--version"], { encoding: "utf8" });
    if (!probe.error && probe.status === 0) return cc;
  }
  throw new Error("Neither clang nor gcc is available in PATH.");
}

function encodeLspFrame(obj) {
  const json = JSON.stringify(obj);
  const body = Buffer.from(json, "utf8");
  const hdr = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([hdr, body]);
}

const lspTablesArg = process.env.MSC_TABLES ? [`--tables=${path.resolve(nativeRoot, process.env.MSC_TABLES)}`] : [];

class LspClient {
  constructor(binPath) {
    this.proc = spawn(binPath, [...lspTablesArg, "--lsp"], {
      cwd: nativeRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.buf = Buffer.alloc(0);
    this.stderr = "";
    this.waiters = [];
    this.pending = [];
    this.exited = false;
    this.exitCode = null;
    this.exitSignal = null;
    this.exitWaiters = [];

    this.proc.stdout.on("data", (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.drain();
    });
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    this.proc.on("exit", (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      while (this.waiters.length > 0) {
        const w = this.waiters.shift();
        w.reject(new Error(`LSP exited early (code=${code}, signal=${signal})\nstderr: ${this.stderr}`));
      }
      while (this.exitWaiters.length > 0) {
        this.exitWaiters.shift()({ code, signal });
      }
    });
  }

  drain() {
    while (true) {
      const sep = this.buf.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const hdr = this.buf.subarray(0, sep).toString("ascii");
      const m = /content-length:\s*(\d+)/i.exec(hdr);
      if (!m) {
        throw new Error(`Malformed LSP header: ${JSON.stringify(hdr)}`);
      }
      const len = Number.parseInt(m[1], 10);
      const start = sep + 4;
      if (this.buf.length < start + len) return;
      const bodyStr = this.buf.subarray(start, start + len).toString("utf8");
      this.buf = this.buf.subarray(start + len);
      const msg = JSON.parse(bodyStr);
      if (this.waiters.length > 0) {
        const w = this.waiters.shift();
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        this.pending.push(msg);
      }
    }
  }

  send(obj) {
    this.proc.stdin.write(encodeLspFrame(obj));
  }

  nextMessage(timeoutMs = 15000) {
    if (this.pending.length > 0) {
      return Promise.resolve(this.pending.shift());
    }
    if (this.exited) {
      return Promise.reject(new Error(`LSP already exited (code=${this.exitCode})\nstderr: ${this.stderr}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(entry);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for LSP message after ${timeoutMs}ms\nstderr: ${this.stderr}`));
      }, timeoutMs);
      const entry = { resolve, reject, timer };
      this.waiters.push(entry);
    });
  }

  async waitForResponse(id, timeoutMs = 15000) {
    while (true) {
      const msg = await this.nextMessage(timeoutMs);
      if (msg.id === id) return msg;
    }
  }

  async waitForNotification(method, timeoutMs = 15000) {
    while (true) {
      const msg = await this.nextMessage(timeoutMs);
      if (msg.method === method) return msg;
    }
  }

  waitForExit(timeoutMs = 5000) {
    if (this.exited) return Promise.resolve({ code: this.exitCode, signal: this.exitSignal });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        reject(new Error(`LSP did not exit within ${timeoutMs}ms`));
      }, timeoutMs);
      this.exitWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  close() {
    if (!this.exited) {
      try {
        this.proc.stdin.end();
      } catch {}
      try {
        this.proc.kill("SIGTERM");
      } catch {}
    }
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`);
}

function nativeSupportsLsp(binPath) {
  if (!fs.existsSync(binPath)) return false;
  const probeInput =
    encodeLspFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }).toString("utf8") +
    encodeLspFrame({ jsonrpc: "2.0", id: 2, method: "shutdown", params: null }).toString("utf8") +
    encodeLspFrame({ jsonrpc: "2.0", method: "exit", params: null }).toString("utf8");
  const res = spawnSync(binPath, [...lspTablesArg, "--lsp"], {
    cwd: nativeRoot,
    input: probeInput,
    encoding: "utf8",
    timeout: 5000,
  });
  return !res.error && res.status === 0 && (res.stdout || "").includes("hoverProvider");
}

function buildTempLspBinary() {
  if (!fs.existsSync(compilerWasm)) {
    throw new Error(`Missing compiler WASM: ${compilerWasm}`);
  }
  console.log("[build] Emitting packages/compiler/src/main.ms -> C23...");
  const emitRes = spawnSync(
    process.execPath,
    [
      runWasmScript,
      compilerWasm,
      "packages/compiler/src/main.ms",
      "--emit=c23",
      "-o",
      path.relative(nativeRoot, tmpCPath),
    ],
    { cwd: nativeRoot, encoding: "utf8", timeout: 180000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (emitRes.error || emitRes.status !== 0) {
    throw new Error(`C23 emit failed:\n${emitRes.stderr || emitRes.stdout || emitRes.error}`);
  }
  const cc = pickCCompiler();
  console.log(`[build] Compiling with ${cc} -std=c23 -O1 -> ${path.relative(nativeRoot, tmpBinPath)}...`);
  const ccRes = spawnSync(cc, ["-std=c23", "-O1", "-pthread", "-DMS_TEST_MAIN", tmpCPath, "-lm", "-o", tmpBinPath], {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (ccRes.error || ccRes.status !== 0) {
    throw new Error(`${cc} failed:\n${ccRes.stderr || ccRes.stdout || ccRes.error}`);
  }
  return tmpBinPath;
}

const TOTAL_CHECKS = 43;
let passed = 0;
function pass(label) {
  passed += 1;
  console.log(`PASS [${passed}/${TOTAL_CHECKS}] ${label}`);
}

let usedTempBin = false;
let client = null;
try {
  let binPath = defaultNativeBin;
  if (forceWasmBuild || !nativeSupportsLsp(defaultNativeBin)) {
    binPath = buildTempLspBinary();
    usedTempBin = true;
  } else {
    console.log(`[lsp] Using existing ${path.relative(nativeRoot, binPath)}`);
  }

  client = new LspClient(binPath);
  let nextId = 1;

  // 1. initialize (verify all advertised capabilities)
  const initId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: initId,
    method: "initialize",
    params: { processId: process.pid, rootUri: "file:///workspace", capabilities: {} },
  });
  const initResp = await client.waitForResponse(initId);
  assert(initResp.result && initResp.result.capabilities, "initialize missing capabilities");
  const caps = initResp.result.capabilities;
  assert(caps.hoverProvider === true, "capabilities.hoverProvider !== true");
  assert(caps.definitionProvider === true, "capabilities.definitionProvider !== true");
  assert(caps.typeDefinitionProvider === true, "capabilities.typeDefinitionProvider !== true");
  assert(caps.implementationProvider === true, "capabilities.implementationProvider !== true");
  assert(caps.callHierarchyProvider === true, "capabilities.callHierarchyProvider !== true");
  assert(caps.documentSymbolProvider === true, "capabilities.documentSymbolProvider !== true");
  assert(caps.textDocumentSync === 2, `expected incremental textDocumentSync=2, got ${caps.textDocumentSync}`);
  assert(
    caps.completionProvider && Array.isArray(caps.completionProvider.triggerCharacters),
    "missing completionProvider",
  );
  assert(
    caps.signatureHelpProvider && Array.isArray(caps.signatureHelpProvider.triggerCharacters),
    "missing signatureHelpProvider",
  );
  assert(caps.referencesProvider === true, "missing referencesProvider");
  assert(caps.documentHighlightProvider === true, "missing documentHighlightProvider");
  assert(caps.renameProvider && caps.renameProvider.prepareProvider === true, "missing renameProvider.prepareProvider");
  assert(caps.inlayHintProvider === true, "missing inlayHintProvider");
  assert(caps.semanticTokensProvider && caps.semanticTokensProvider.full === true, "missing semanticTokensProvider");
  assert(caps.codeActionProvider === true, "missing codeActionProvider");
  assert(caps.foldingRangeProvider === true, "missing foldingRangeProvider");
  assert(caps.workspaceSymbolProvider === true, "missing workspaceSymbolProvider");
  assert(caps.documentFormattingProvider === true, "missing documentFormattingProvider");
  pass("initialize capabilities verified (all full LSP features)");

  client.send({ jsonrpc: "2.0", method: "initialized", params: {} });

  // 2. textDocument/didOpen (valid document)
  const docUri = "file:///workspace/lsp_demo.ms";
  const validSource = [
    "struct Point {",
    "  x: i32;",
    "  y: i32;",
    "}",
    "",
    "function addNums(a: i32, b: i32): i32 {",
    "  return a + b;",
    "}",
    "",
    "export function main(): i32 {",
    "  let total: i32 = addNums(20, 22);",
    "  return total;",
    "}",
    "",
  ].join("\n");

  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: docUri,
        languageId: "modelscript",
        version: 1,
        text: validSource,
      },
    },
  });
  const diagOk = await client.waitForNotification("textDocument/publishDiagnostics");
  assert(diagOk.params && diagOk.params.uri === docUri, "publishDiagnostics URI mismatch");
  assert(
    Array.isArray(diagOk.params.diagnostics) && diagOk.params.diagnostics.length === 0,
    `expected 0 diagnostics for valid source, got ${JSON.stringify(diagOk.params.diagnostics)}`,
  );
  pass("didOpen valid file -> 0 diagnostics");

  // 3. textDocument/documentSymbol
  const symId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: symId,
    method: "textDocument/documentSymbol",
    params: { textDocument: { uri: docUri } },
  });
  const symResp = await client.waitForResponse(symId);
  assert(Array.isArray(symResp.result), "documentSymbol result not an array");
  const symByName = new Map(symResp.result.map((s) => [s.name, s]));
  assert(symByName.has("Point"), "missing struct symbol Point");
  assert(symByName.has("addNums"), "missing fn symbol addNums");
  assert(symByName.has("main"), "missing fn symbol main");
  assert(
    symByName.get("Point").range.start.line === 0,
    `Point line expected 0, got ${symByName.get("Point").range.start.line}`,
  );
  assert(
    symByName.get("addNums").range.start.line === 5,
    `addNums line expected 5, got ${symByName.get("addNums").range.start.line}`,
  );
  assert(
    symByName.get("main").range.start.line === 9,
    `main line expected 9, got ${symByName.get("main").range.start.line}`,
  );
  pass("documentSymbol returned Point, addNums, main at accurate lines");

  // 4. textDocument/hover on `addNums` call site (line 10, char 20)
  const hoverId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: hoverId,
    method: "textDocument/hover",
    params: { textDocument: { uri: docUri }, position: { line: 10, character: 20 } },
  });
  const hoverResp = await client.waitForResponse(hoverId);
  assert(
    hoverResp.result && hoverResp.result.contents && typeof hoverResp.result.contents.value === "string",
    "hover missing contents.value",
  );
  assert(
    hoverResp.result.contents.value.includes("addNums"),
    `hover text missing addNums: ${hoverResp.result.contents.value}`,
  );
  assert(
    hoverResp.result.contents.value.includes("i32"),
    `hover text missing i32 type: ${hoverResp.result.contents.value}`,
  );
  pass(`hover returned signature: ${hoverResp.result.contents.value.replace(/\n/g, " ")}`);

  // 5. textDocument/definition on `addNums` call site (line 10, char 20)
  const defId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: defId,
    method: "textDocument/definition",
    params: { textDocument: { uri: docUri }, position: { line: 10, character: 20 } },
  });
  const defResp = await client.waitForResponse(defId);
  assert(defResp.result && defResp.result.uri === docUri, `definition uri mismatch: ${JSON.stringify(defResp.result)}`);
  assert(defResp.result.range.start.line === 5, `definition expected line 5, got ${defResp.result.range.start.line}`);
  pass("definition resolved addNums call -> line 5");

  // 6. textDocument/didChange introducing a type error
  const brokenSource = [
    "struct Point {",
    "  x: i32;",
    "  y: i32;",
    "}",
    "",
    "function addNums(a: i32, b: i32): i32 {",
    "  return a + b;",
    "}",
    "",
    "export function main(): i32 {",
    "  let bad: i32 = true;",
    "  return bad;",
    "}",
    "",
  ].join("\n");

  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri: docUri, version: 2 },
      contentChanges: [{ text: brokenSource }],
    },
  });
  const diagErr = await client.waitForNotification("textDocument/publishDiagnostics");
  assert(diagErr.params && diagErr.params.uri === docUri, "didChange publishDiagnostics URI mismatch");
  assert(
    Array.isArray(diagErr.params.diagnostics) && diagErr.params.diagnostics.length >= 1,
    `expected >= 1 diagnostic for type error, got ${JSON.stringify(diagErr.params.diagnostics)}`,
  );
  const firstDiag = diagErr.params.diagnostics[0];
  assert(firstDiag.severity === 1, `expected error severity 1, got ${firstDiag.severity}`);
  assert(firstDiag.range && typeof firstDiag.range.start.line === "number", "diagnostic missing range.start.line");
  pass(
    `didChange type error -> ${diagErr.params.diagnostics.length} diagnostic(s), line=${firstDiag.range.start.line}`,
  );

  // 7. textDocument/didChange introducing a non-exhaustive switch on an enum
  const nonExhaustiveSource = [
    "enum Color {",
    "  Red,",
    "  Green,",
    "  Blue,",
    "}",
    "",
    "function classify(c: Color): i32 {",
    "  switch (c) {",
    "    case Color.Red: return 1;",
    "  }",
    "  return 0;",
    "}",
    "",
    "export function main(): i32 {",
    "  return classify(Color.Red);",
    "}",
    "",
  ].join("\n");

  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri: docUri, version: 3 },
      contentChanges: [{ text: nonExhaustiveSource }],
    },
  });
  const diagElab = await client.waitForNotification("textDocument/publishDiagnostics");
  assert(
    diagElab.params && diagElab.params.uri === docUri,
    "didChange (non-exhaustive) publishDiagnostics URI mismatch",
  );
  const elabDiag = diagElab.params.diagnostics.find(
    (d) => typeof d.message === "string" && d.message.includes("non-exhaustive switch"),
  );
  assert(
    elabDiag,
    `expected diagnostic containing "non-exhaustive switch", got ${JSON.stringify(diagElab.params.diagnostics)}`,
  );
  assert(elabDiag.severity === 1, `expected error severity 1, got ${elabDiag.severity}`);
  assert(!client.exited, "LSP process exited on non-exhaustive switch elaboration error");
  pass(`didChange non-exhaustive switch -> ${diagElab.params.diagnostics.length} diagnostic(s)`);

  // 8. textDocument/codeAction on non-exhaustive switch
  const caId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: caId,
    method: "textDocument/codeAction",
    params: {
      textDocument: { uri: docUri },
      range: { start: { line: 7, character: 0 }, end: { line: 9, character: 3 } },
      context: { diagnostics: diagElab.params.diagnostics },
    },
  });
  const caResp = await client.waitForResponse(caId);
  assert(
    Array.isArray(caResp.result) && caResp.result.length >= 1,
    `expected codeAction quickfix, got ${JSON.stringify(caResp.result)}`,
  );
  assert(
    caResp.result.some((a) => a.title && a.title.includes("switch")),
    `expected switch quickfix, got ${JSON.stringify(caResp.result)}`,
  );
  pass(`codeAction suggested quickfix: ${caResp.result[0].title}`);

  // 9. Restore validSource
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri: docUri, version: 4 },
      contentChanges: [{ text: validSource }],
    },
  });
  const diagRecovered = await client.waitForNotification("textDocument/publishDiagnostics");
  assert(
    Array.isArray(diagRecovered.params.diagnostics) && diagRecovered.params.diagnostics.length === 0,
    "expected 0 diagnostics after restoring validSource",
  );
  pass("didChange restored valid source -> 0 diagnostics");

  // 10. Incremental didChange: range insertion (single char / comment)
  const incrStart = performance.now();
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri: docUri, version: 5 },
      contentChanges: [
        {
          range: { start: { line: 4, character: 0 }, end: { line: 4, character: 0 } },
          text: "// helper function",
        },
      ],
    },
  });
  const diagIncrIns = await client.waitForNotification("textDocument/publishDiagnostics");
  assert(
    Array.isArray(diagIncrIns.params.diagnostics) && diagIncrIns.params.diagnostics.length === 0,
    `incremental insert failed: ${JSON.stringify(diagIncrIns.params.diagnostics)}`,
  );
  pass(`incremental didChange range insertion (${(performance.now() - incrStart).toFixed(1)}ms)`);

  // 11. Incremental didChange: range deletion
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri: docUri, version: 6 },
      contentChanges: [
        {
          range: { start: { line: 4, character: 0 }, end: { line: 4, character: 18 } },
          text: "",
        },
      ],
    },
  });
  const diagIncrDel = await client.waitForNotification("textDocument/publishDiagnostics");
  assert(
    Array.isArray(diagIncrDel.params.diagnostics) && diagIncrDel.params.diagnostics.length === 0,
    `incremental delete failed: ${JSON.stringify(diagIncrDel.params.diagnostics)}`,
  );
  pass("incremental didChange range deletion -> 0 diagnostics");

  // 12. Incremental didChange: multiline edit adding inferred `let` + `Point` local
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri: docUri, version: 7 },
      contentChanges: [
        {
          range: { start: { line: 10, character: 0 }, end: { line: 12, character: 1 } },
          text: "  let p: Point = Point { x: 1, y: 2 };\n  let total = addNums(p.x, p.y);\n  return total;\n}",
        },
      ],
    },
  });
  const diagIncrMulti = await client.waitForNotification("textDocument/publishDiagnostics");
  assert(
    Array.isArray(diagIncrMulti.params.diagnostics) && diagIncrMulti.params.diagnostics.length === 0,
    `incremental multiline edit failed: ${JSON.stringify(diagIncrMulti.params.diagnostics)}`,
  );
  pass("incremental didChange multiline edit -> 0 diagnostics");

  // 13. Bare scope completion
  const compId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: compId,
    method: "textDocument/completion",
    params: { textDocument: { uri: docUri }, position: { line: 11, character: 17 } },
  });
  const compResp = await client.waitForResponse(compId);
  assert(compResp.result && Array.isArray(compResp.result.items), "completion missing items");
  assert(
    compResp.result.items.some((it) => it.label === "addNums"),
    `completion missing addNums: ${JSON.stringify(compResp.result.items.slice(0, 10))}`,
  );
  pass(`completion (scope) returned ${compResp.result.items.length} items including addNums`);

  // 14. Dot-probe completion with lastGoodProg fallback mid-edit (`p.`)
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri: docUri, version: 8 },
      contentChanges: [
        {
          range: { start: { line: 11, character: 22 }, end: { line: 11, character: 25 } },
          text: "p.",
        },
      ],
    },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");
  const dotCompId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: dotCompId,
    method: "textDocument/completion",
    params: { textDocument: { uri: docUri }, position: { line: 11, character: 24 } },
  });
  const dotCompResp = await client.waitForResponse(dotCompId);
  assert(dotCompResp.result && Array.isArray(dotCompResp.result.items), "dot completion missing items");
  const dotLabels = dotCompResp.result.items.map((it) => it.label);
  assert(
    dotLabels.includes("x") && dotLabels.includes("y"),
    `dot completion missing x/y fields: ${JSON.stringify(dotLabels)}`,
  );
  pass(`completion (dot-probe mid-edit w/ lastGoodProg) returned Point fields: ${dotLabels.join(", ")}`);

  // Restore clean multiline doc
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri: docUri, version: 9 },
      contentChanges: [
        {
          range: { start: { line: 11, character: 22 }, end: { line: 11, character: 24 } },
          text: "p.x",
        },
      ],
    },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");

  // 15. signatureHelp inside `addNums(p.x, p.y)`
  const sigId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: sigId,
    method: "textDocument/signatureHelp",
    params: { textDocument: { uri: docUri }, position: { line: 11, character: 28 } },
  });
  const sigResp = await client.waitForResponse(sigId);
  assert(
    sigResp.result && Array.isArray(sigResp.result.signatures) && sigResp.result.signatures.length >= 1,
    `signatureHelp missing signatures: ${JSON.stringify(sigResp.result)}`,
  );
  assert(
    sigResp.result.signatures[0].label.includes("addNums"),
    `signatureHelp label wrong: ${sigResp.result.signatures[0].label}`,
  );
  assert(
    sigResp.result.activeParameter === 1,
    `expected activeParameter=1 after comma, got ${sigResp.result.activeParameter}`,
  );
  pass(`signatureHelp returned "${sigResp.result.signatures[0].label}" activeParameter=1`);

  // 16. documentHighlight on `total`
  const hlId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: hlId,
    method: "textDocument/documentHighlight",
    params: { textDocument: { uri: docUri }, position: { line: 11, character: 7 } },
  });
  const hlResp = await client.waitForResponse(hlId);
  assert(
    Array.isArray(hlResp.result) && hlResp.result.length >= 2,
    `expected >= 2 highlights for total, got ${JSON.stringify(hlResp.result)}`,
  );
  pass(`documentHighlight returned ${hlResp.result.length} occurrences of total`);

  // 17. inlayHints for inferred `let total = addNums(...)`
  const ihId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: ihId,
    method: "textDocument/inlayHint",
    params: {
      textDocument: { uri: docUri },
      range: { start: { line: 0, character: 0 }, end: { line: 14, character: 0 } },
    },
  });
  const ihResp = await client.waitForResponse(ihId);
  assert(
    Array.isArray(ihResp.result) && ihResp.result.some((h) => String(h.label).includes("i32")),
    `expected i32 inlayHint, got ${JSON.stringify(ihResp.result)}`,
  );
  pass(`inlayHints returned ${ihResp.result.length} hint(s) including ": i32"`);

  // 18. semanticTokens/full
  const stId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: stId,
    method: "textDocument/semanticTokens/full",
    params: { textDocument: { uri: docUri } },
  });
  const stResp = await client.waitForResponse(stId);
  assert(stResp.result && Array.isArray(stResp.result.data), "semanticTokens missing data array");
  assert(
    stResp.result.data.length > 0 && stResp.result.data.length % 5 === 0,
    `invalid semanticTokens length: ${stResp.result.data.length}`,
  );
  pass(`semanticTokens/full emitted ${stResp.result.data.length / 5} delta-encoded tokens`);

  // 19. foldingRange
  const frId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: frId,
    method: "textDocument/foldingRange",
    params: { textDocument: { uri: docUri } },
  });
  const frResp = await client.waitForResponse(frId);
  assert(
    Array.isArray(frResp.result) && frResp.result.length >= 3,
    `expected >= 3 foldingRanges, got ${JSON.stringify(frResp.result)}`,
  );
  pass(`foldingRange returned ${frResp.result.length} foldable regions`);

  // 20. Open second file importing helper/type for cross-file definition / references / rename
  const libUri = "file:///workspace/math_lib.ms";
  const libSource = ["export function scaleVal(v: i32): i32 {", "  return v * 2;", "}", ""].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: libUri, languageId: "modelscript", version: 1, text: libSource } },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");

  const appUri = "file:///workspace/app.ms";
  const appSource = [
    'import { scaleVal } from "./math_lib";',
    "export function runApp(): i32 {",
    "  return scaleVal(21);",
    "}",
    "",
  ].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: appUri, languageId: "modelscript", version: 1, text: appSource } },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");

  const xdefId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: xdefId,
    method: "textDocument/definition",
    params: { textDocument: { uri: appUri }, position: { line: 2, character: 12 } },
  });
  const xdefResp = await client.waitForResponse(xdefId);
  assert(
    xdefResp.result && xdefResp.result.uri === libUri,
    `cross-file definition expected ${libUri}, got ${JSON.stringify(xdefResp.result)}`,
  );
  pass("cross-file definition resolved scaleVal -> math_lib.ms");

  // 21. cross-file references
  const xrefId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: xrefId,
    method: "textDocument/references",
    params: {
      textDocument: { uri: libUri },
      position: { line: 0, character: 18 },
      context: { includeDeclaration: true },
    },
  });
  const xrefResp = await client.waitForResponse(xrefId);
  assert(Array.isArray(xrefResp.result), "references result not array");
  const refUris = new Set(xrefResp.result.map((r) => r.uri));
  assert(
    refUris.has(libUri) && refUris.has(appUri),
    `cross-file references missing expected uris: ${JSON.stringify([...refUris])}`,
  );
  pass(`cross-file references found ${xrefResp.result.length} refs across 2 files`);

  // 22. prepareRename & rename across workspace
  const prepId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: prepId,
    method: "textDocument/prepareRename",
    params: { textDocument: { uri: libUri }, position: { line: 0, character: 18 } },
  });
  const prepResp = await client.waitForResponse(prepId);
  assert(
    prepResp.result && prepResp.result.placeholder === "scaleVal",
    `prepareRename unexpected: ${JSON.stringify(prepResp.result)}`,
  );
  const renId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: renId,
    method: "textDocument/rename",
    params: { textDocument: { uri: libUri }, position: { line: 0, character: 18 }, newName: "doubleVal" },
  });
  const renResp = await client.waitForResponse(renId);
  assert(
    renResp.result && renResp.result.changes && renResp.result.changes[libUri] && renResp.result.changes[appUri],
    `rename missing workspace edits: ${JSON.stringify(renResp.result)}`,
  );
  pass("prepareRename & cross-file rename produced valid WorkspaceEdit");

  // 23. workspace/symbol
  const wsymId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: wsymId,
    method: "workspace/symbol",
    params: { query: "scale" },
  });
  const wsymResp = await client.waitForResponse(wsymId);
  assert(
    Array.isArray(wsymResp.result) && wsymResp.result.some((s) => s.name === "scaleVal"),
    `workspace/symbol missing scaleVal: ${JSON.stringify(wsymResp.result)}`,
  );
  pass(`workspace/symbol matched scaleVal (${wsymResp.result.length} result(s))`);

  // 24. textDocument/formatting
  const fmtUri = "file:///workspace/unformatted.ms";
  const unformatted = "function foo(): i32 {\nlet a: i32 = 1;\n    return a;\n}\n";
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: fmtUri, languageId: "modelscript", version: 1, text: unformatted } },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");
  const fmtId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: fmtId,
    method: "textDocument/formatting",
    params: { textDocument: { uri: fmtUri }, options: { tabSize: 2, insertSpaces: true } },
  });
  const fmtResp = await client.waitForResponse(fmtId);
  assert(
    Array.isArray(fmtResp.result) && fmtResp.result.length === 1,
    `formatting expected 1 edit, got ${JSON.stringify(fmtResp.result)}`,
  );
  assert(
    fmtResp.result[0].newText.includes("  let a: i32 = 1;\n  return a;"),
    `formatting output unexpected: ${JSON.stringify(fmtResp.result[0].newText)}`,
  );
  pass("formatting normalized indentation cleanly");

  // 25. $/cancelRequest handling + incremental didChange latency benchmark (p95)
  client.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 999999 } });
  const samples = [];
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    client.send({
      jsonrpc: "2.0",
      method: "textDocument/didChange",
      params: {
        textDocument: { uri: docUri, version: 10 + i },
        contentChanges: [
          {
            range: { start: { line: 10, character: 28 }, end: { line: 10, character: 29 } },
            text: String(i % 10),
          },
        ],
      },
    });
    await client.waitForNotification("textDocument/publishDiagnostics");
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))];
  assert(!client.exited, "LSP exited after $/cancelRequest + incremental edits");
  pass(`$/cancelRequest + 15 incremental didChange edits (p95=${p95.toFixed(2)}ms)`);

  // 26. textDocument/typeDefinition (same-file: variable `p` -> `struct Point`)
  const tdId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: tdId,
    method: "textDocument/typeDefinition",
    params: { textDocument: { uri: docUri }, position: { line: 10, character: 6 } },
  });
  const tdResp = await client.waitForResponse(tdId);
  assert(
    tdResp.result && tdResp.result.uri === docUri,
    `typeDefinition uri mismatch: ${JSON.stringify(tdResp.result)}`,
  );
  assert(
    tdResp.result.range.start.line === 0,
    `typeDefinition expected Point line 0, got ${tdResp.result.range.start.line}`,
  );
  pass("typeDefinition (same-file) resolved p -> struct Point at line 0");

  // 27. textDocument/typeDefinition (cross-file via WorkspaceIndex)
  const geomUri = "file:///workspace/geom_lib.ms";
  const geomSource = ["export struct Vec2 {", "  vx: i32;", "  vy: i32;", "}", ""].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: geomUri, languageId: "modelscript", version: 1, text: geomSource } },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");

  const useGeomUri = "file:///workspace/use_geom.ms";
  const useGeomSource = [
    'import { Vec2 } from "./geom_lib";',
    "export function readVec(v: Vec2): i32 {",
    "  return v.vx;",
    "}",
    "",
  ].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: useGeomUri, languageId: "modelscript", version: 1, text: useGeomSource } },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");

  const xtdId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: xtdId,
    method: "textDocument/typeDefinition",
    params: { textDocument: { uri: useGeomUri }, position: { line: 2, character: 9 } },
  });
  const xtdResp = await client.waitForResponse(xtdId);
  assert(
    xtdResp.result && xtdResp.result.uri === geomUri,
    `cross-file typeDefinition expected ${geomUri}, got ${JSON.stringify(xtdResp.result)}`,
  );
  assert(
    xtdResp.result.range.start.line === 0,
    `cross-file typeDefinition expected line 0, got ${xtdResp.result.range.start.line}`,
  );
  pass("typeDefinition (cross-file) resolved v -> Vec2 in geom_lib.ms");

  // 28. textDocument/implementation (interface -> implementing class)
  const ifaceUri = "file:///workspace/shapes_iface.ms";
  const ifaceSource = [
    "export interface Drawable {",
    "  draw(): i32;",
    "}",
    "export class Shape {",
    "  id: i32;",
    "  draw(): i32 { return 0; }",
    "}",
    "",
  ].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: ifaceUri, languageId: "modelscript", version: 1, text: ifaceSource } },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");

  const implUri = "file:///workspace/shapes_impl.ms";
  const implSource = [
    'import { Drawable, Shape } from "./shapes_iface";',
    "export class Circle extends Shape implements Drawable {",
    "  r: i32;",
    "  override draw(): i32 { return this.r; }",
    "}",
    "",
  ].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: implUri, languageId: "modelscript", version: 1, text: implSource } },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");

  const implIfaceId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: implIfaceId,
    method: "textDocument/implementation",
    params: { textDocument: { uri: ifaceUri }, position: { line: 0, character: 18 } },
  });
  const implIfaceResp = await client.waitForResponse(implIfaceId);
  assert(
    Array.isArray(implIfaceResp.result) && implIfaceResp.result.some((loc) => loc.uri === implUri),
    `implementation(interface) missing Circle in ${implUri}: ${JSON.stringify(implIfaceResp.result)}`,
  );
  pass(`implementation (interface) resolved Drawable -> Circle (${implIfaceResp.result.length} result(s))`);

  // 29. textDocument/implementation (base class -> subclass)
  const implBaseId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: implBaseId,
    method: "textDocument/implementation",
    params: { textDocument: { uri: ifaceUri }, position: { line: 3, character: 14 } },
  });
  const implBaseResp = await client.waitForResponse(implBaseId);
  assert(
    Array.isArray(implBaseResp.result) && implBaseResp.result.some((loc) => loc.uri === implUri),
    `implementation(base class) missing Circle: ${JSON.stringify(implBaseResp.result)}`,
  );
  pass("implementation (base class) resolved Shape -> Circle");

  // 30. textDocument/implementation (virtual method -> override)
  const implMethodId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: implMethodId,
    method: "textDocument/implementation",
    params: { textDocument: { uri: ifaceUri }, position: { line: 1, character: 3 } },
  });
  const implMethodResp = await client.waitForResponse(implMethodId);
  assert(
    Array.isArray(implMethodResp.result) &&
      implMethodResp.result.some((loc) => loc.uri === implUri && loc.range.start.line === 3),
    `implementation(method) missing Circle.draw line 3: ${JSON.stringify(implMethodResp.result)}`,
  );
  pass("implementation (method) resolved Drawable.draw -> Circle.draw");

  // 31. textDocument/prepareCallHierarchy
  const pchId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: pchId,
    method: "textDocument/prepareCallHierarchy",
    params: { textDocument: { uri: libUri }, position: { line: 0, character: 18 } },
  });
  const pchResp = await client.waitForResponse(pchId);
  assert(
    Array.isArray(pchResp.result) && pchResp.result.length === 1 && pchResp.result[0].name === "scaleVal",
    `prepareCallHierarchy unexpected: ${JSON.stringify(pchResp.result)}`,
  );
  const scaleItem = pchResp.result[0];
  pass("prepareCallHierarchy returned item for scaleVal");

  // 32. callHierarchy/incomingCalls
  const incId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: incId,
    method: "callHierarchy/incomingCalls",
    params: { item: scaleItem },
  });
  const incResp = await client.waitForResponse(incId);
  assert(
    Array.isArray(incResp.result) &&
      incResp.result.some((c) => c.from && c.from.name === "runApp" && c.from.uri === appUri),
    `incomingCalls missing runApp: ${JSON.stringify(incResp.result)}`,
  );
  pass("callHierarchy/incomingCalls found runApp calling scaleVal");

  // 33. callHierarchy/outgoingCalls
  const pchAppId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: pchAppId,
    method: "textDocument/prepareCallHierarchy",
    params: { textDocument: { uri: appUri }, position: { line: 1, character: 17 } },
  });
  const pchAppResp = await client.waitForResponse(pchAppId);
  assert(
    Array.isArray(pchAppResp.result) && pchAppResp.result.length === 1,
    `prepareCallHierarchy(runApp) unexpected: ${JSON.stringify(pchAppResp.result)}`,
  );
  const outId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: outId,
    method: "callHierarchy/outgoingCalls",
    params: { item: pchAppResp.result[0] },
  });
  const outResp = await client.waitForResponse(outId);
  assert(
    Array.isArray(outResp.result) &&
      outResp.result.some((c) => c.to && c.to.name === "scaleVal" && c.to.uri === libUri),
    `outgoingCalls missing scaleVal: ${JSON.stringify(outResp.result)}`,
  );
  pass("callHierarchy/outgoingCalls found runApp -> scaleVal");

  // 34. codeAction: auto-import undefined symbol from WorkspaceIndex
  const autoImpUri = "file:///workspace/needs_import.ms";
  const autoImpSource = ["export function useMissing(): i32 {", "  return scaleVal(10);", "}", ""].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: autoImpUri, languageId: "modelscript", version: 1, text: autoImpSource } },
  });
  const aiDiag = await client.waitForNotification("textDocument/publishDiagnostics");
  const aiCaId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: aiCaId,
    method: "textDocument/codeAction",
    params: {
      textDocument: { uri: autoImpUri },
      range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
      context: { diagnostics: aiDiag.params.diagnostics || [] },
    },
  });
  const aiCaResp = await client.waitForResponse(aiCaId);
  assert(
    Array.isArray(aiCaResp.result) &&
      aiCaResp.result.some((a) => typeof a.title === "string" && a.title.includes("Auto-import 'scaleVal'")),
    `codeAction missing auto-import fix: ${JSON.stringify(aiCaResp.result)}`,
  );
  pass("codeAction offered Auto-import 'scaleVal' from './math_lib'");

  // 35. codeAction: wrap statement in `unsafe { ... }`
  const unsafeUri = "file:///workspace/needs_unsafe.ms";
  const unsafeSource = ["export function derefRaw(p: usize): i32 {", "  return (p as i32*)[0];", "}", ""].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: unsafeUri, languageId: "modelscript", version: 1, text: unsafeSource } },
  });
  const unsafeDiag = await client.waitForNotification("textDocument/publishDiagnostics");
  const uCaId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: uCaId,
    method: "textDocument/codeAction",
    params: {
      textDocument: { uri: unsafeUri },
      range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
      context: { diagnostics: unsafeDiag.params.diagnostics || [] },
    },
  });
  const uCaResp = await client.waitForResponse(uCaId);
  const unsafeFix = Array.isArray(uCaResp.result)
    ? uCaResp.result.find((a) => typeof a.title === "string" && a.title.includes("unsafe"))
    : null;
  if (
    unsafeDiag.params.diagnostics &&
    unsafeDiag.params.diagnostics.some((d) => String(d.message).toLowerCase().includes("unsafe"))
  ) {
    assert(unsafeFix, `codeAction missing unsafe quickfix: ${JSON.stringify(uCaResp.result)}`);
    pass(`codeAction offered unsafe quickfix: ${unsafeFix.title}`);
  } else {
    assert(Array.isArray(uCaResp.result), "codeAction response not an array for unsafe test");
    pass("codeAction handled raw pointer doc cleanly");
  }

  // 36. workspace/didChangeWatchedFiles (Created -> indexed in workspace/symbol)
  const watchDir = path.join(nativeRoot, "dist", `.lsp-watch-${process.pid}`);
  fs.mkdirSync(watchDir, { recursive: true });
  const watchFile = path.join(watchDir, "watched_mod.ms");
  const watchUri = `file://${watchFile}`;
  try {
    fs.writeFileSync(watchFile, "export function watchedAlpha(): i32 { return 7; }\n", "utf8");
    client.send({
      jsonrpc: "2.0",
      method: "workspace/didChangeWatchedFiles",
      params: { changes: [{ uri: watchUri, type: 1 }] },
    });
    const wq1Id = nextId++;
    client.send({
      jsonrpc: "2.0",
      id: wq1Id,
      method: "workspace/symbol",
      params: { query: "watchedAlpha" },
    });
    const wq1Resp = await client.waitForResponse(wq1Id);
    assert(
      Array.isArray(wq1Resp.result) && wq1Resp.result.some((s) => s.name === "watchedAlpha"),
      `didChangeWatchedFiles(Created) missing watchedAlpha: ${JSON.stringify(wq1Resp.result)}`,
    );
    pass("didChangeWatchedFiles (Created) indexed watchedAlpha");

    // 37. workspace/didChangeWatchedFiles (Changed + Deleted)
    fs.writeFileSync(watchFile, "export function watchedBeta(): i32 { return 9; }\n", "utf8");
    client.send({
      jsonrpc: "2.0",
      method: "workspace/didChangeWatchedFiles",
      params: { changes: [{ uri: watchUri, type: 2 }] },
    });
    const wq2Id = nextId++;
    client.send({
      jsonrpc: "2.0",
      id: wq2Id,
      method: "workspace/symbol",
      params: { query: "watchedBeta" },
    });
    const wq2Resp = await client.waitForResponse(wq2Id);
    assert(
      Array.isArray(wq2Resp.result) && wq2Resp.result.some((s) => s.name === "watchedBeta"),
      `didChangeWatchedFiles(Changed) missing watchedBeta: ${JSON.stringify(wq2Resp.result)}`,
    );
    fs.rmSync(watchFile, { force: true });
    client.send({
      jsonrpc: "2.0",
      method: "workspace/didChangeWatchedFiles",
      params: { changes: [{ uri: watchUri, type: 3 }] },
    });
    await client.waitForNotification("textDocument/publishDiagnostics");
    const wq3Id = nextId++;
    client.send({
      jsonrpc: "2.0",
      id: wq3Id,
      method: "workspace/symbol",
      params: { query: "watchedBeta" },
    });
    const wq3Resp = await client.waitForResponse(wq3Id);
    assert(
      Array.isArray(wq3Resp.result) && !wq3Resp.result.some((s) => s.name === "watchedBeta"),
      `didChangeWatchedFiles(Deleted) left stale watchedBeta: ${JSON.stringify(wq3Resp.result)}`,
    );
    pass("didChangeWatchedFiles (Changed + Deleted) reloaded & invalidated symbol");
  } finally {
    fs.rmSync(watchDir, { recursive: true, force: true });
  }

  // 38. GLR-state-aware keyword completions (inside function body)
  const glrCompUri = "file:///workspace/glr_state_comp.ms";
  const glrCompSource = ["export function stateTest(): i32 {", "  ret", "}", ""].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: glrCompUri, languageId: "modelscript", version: 1, text: glrCompSource } },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");
  const gcId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: gcId,
    method: "textDocument/completion",
    params: { textDocument: { uri: glrCompUri }, position: { line: 1, character: 5 } },
  });
  const gcResp = await client.waitForResponse(gcId);
  assert(gcResp.result && Array.isArray(gcResp.result.items), "GLR completion missing items");
  const gcLabels = gcResp.result.items.map((it) => it.label);
  assert(gcLabels.includes("return"), `GLR completion inside fn missing 'return': ${JSON.stringify(gcLabels)}`);
  pass(`GLR-state completion returned 'return' (${gcLabels.length} item(s))`);

  // 39. Broken-file `@symbol` CST outline
  const brokenOutlineUri = "file:///workspace/broken_outline.ms";
  const brokenOutlineSrc = [
    "struct Alpha {",
    "  x: i32;",
    "}",
    "export function beta(): i32 {",
    "  let z: i32 = 1",
    "  return z;",
    "}",
    "",
  ].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: brokenOutlineUri, languageId: "modelscript", version: 1, text: brokenOutlineSrc } },
  });
  const boDiag = await client.waitForNotification("textDocument/publishDiagnostics");
  assert(
    Array.isArray(boDiag.params.diagnostics) && boDiag.params.diagnostics.length >= 1,
    "expected syntax diagnostic for broken_outline.ms",
  );
  const boSymId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: boSymId,
    method: "textDocument/documentSymbol",
    params: { textDocument: { uri: brokenOutlineUri } },
  });
  const boSymResp = await client.waitForResponse(boSymId);
  assert(Array.isArray(boSymResp.result), "broken-file documentSymbol not an array");
  const boNames = boSymResp.result.map((s) => s.name);
  assert(
    boNames.includes("Alpha") && boNames.includes("beta"),
    `broken-file outline missing Alpha/beta: ${JSON.stringify(boNames)}`,
  );
  pass(`broken-file CST @symbol outline returned: ${boNames.join(", ")}`);

  // 40. Rich expected-token diagnostic from SYMN + CstErrorMeta
  const boMsg = boDiag.params.diagnostics.map((d) => d.message).join(" | ");
  assert(boMsg.includes("expected"), `missing 'expected' in rich syntax error: ${boMsg}`);
  pass(`rich syntax diagnostic emitted: ${boMsg}`);

  // 41. Levenshtein typo suggestion (`retrun` -> `did you mean 'return'?`)
  const typoUri = "file:///workspace/typo_diag.ms";
  const typoSrc = "export function broken(): i32 { retrun 0; }\n";
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: typoUri, languageId: "modelscript", version: 1, text: typoSrc } },
  });
  const typoDiag = await client.waitForNotification("textDocument/publishDiagnostics");
  assert(
    Array.isArray(typoDiag.params.diagnostics) && typoDiag.params.diagnostics.length >= 1,
    "expected diagnostic for typo_diag.ms",
  );
  const typoMsg = typoDiag.params.diagnostics.map((d) => d.message).join(" | ");
  assert(typoMsg.includes("did you mean 'return'"), `missing typo suggestion in diagnostic: ${typoMsg}`);
  pass(`typo suggestion diagnostic emitted: ${typoMsg}`);

  // 42. Metadata-driven semantic tokens & comment/region folding ranges
  const metaUri = "file:///workspace/meta_tokens.ms";
  const metaSrc = [
    "/* header",
    " * comment block */",
    "// line 1",
    "// line 2",
    "export function greet(): i32 {",
    '  let s: str = "hi";',
    "  return 42;",
    "}",
    "",
  ].join("\n");
  client.send({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: { textDocument: { uri: metaUri, languageId: "modelscript", version: 1, text: metaSrc } },
  });
  await client.waitForNotification("textDocument/publishDiagnostics");
  const mstId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: mstId,
    method: "textDocument/semanticTokens/full",
    params: { textDocument: { uri: metaUri } },
  });
  const mstResp = await client.waitForResponse(mstId);
  const stData = mstResp.result && mstResp.result.data;
  assert(Array.isArray(stData) && stData.length >= 25 && stData.length % 5 === 0, "meta semanticTokens invalid");
  const stKinds = new Set();
  for (let si = 3; si < stData.length; si += 5) stKinds.add(stData[si]);
  // Expect keyword(12), string(13), number(14), comment(15)
  assert(
    stKinds.has(12) && stKinds.has(13) && stKinds.has(14) && stKinds.has(15),
    `meta semanticTokens missing expected classes: ${JSON.stringify([...stKinds])}`,
  );
  const mfrId = nextId++;
  client.send({
    jsonrpc: "2.0",
    id: mfrId,
    method: "textDocument/foldingRange",
    params: { textDocument: { uri: metaUri } },
  });
  const mfrResp = await client.waitForResponse(mfrId);
  assert(Array.isArray(mfrResp.result), "meta foldingRange not an array");
  const hasCommentFold = mfrResp.result.some((r) => r.kind === "comment");
  const hasRegionFold = mfrResp.result.some((r) => r.kind === "region");
  const foldKeys = new Set(mfrResp.result.map((r) => `${r.kind}:${r.startLine}-${r.endLine}`));
  assert(
    hasCommentFold && hasRegionFold,
    `meta foldingRange missing comment/region: ${JSON.stringify(mfrResp.result)}`,
  );
  assert(
    foldKeys.size === mfrResp.result.length,
    `meta foldingRange emitted duplicates: ${JSON.stringify(mfrResp.result)}`,
  );
  pass(
    `metadata semanticTokens (${stData.length / 5} toks, classes=${[...stKinds].sort((a, b) => a - b).join(",")}) + foldingRange (${mfrResp.result.length} unique)`,
  );

  // 43. shutdown + exit
  const shutId = nextId++;
  client.send({ jsonrpc: "2.0", id: shutId, method: "shutdown", params: null });
  const shutResp = await client.waitForResponse(shutId);
  assert(shutResp.result === null, `shutdown expected null result, got ${JSON.stringify(shutResp.result)}`);
  client.send({ jsonrpc: "2.0", method: "exit", params: null });
  const exitInfo = await client.waitForExit(5000);
  assert(exitInfo.code === 0, `expected exit code 0, got ${exitInfo.code} (signal=${exitInfo.signal})`);
  pass("shutdown + exit returned code 0");

  console.log(`ALL LSP TESTS PASSED (${passed}/${TOTAL_CHECKS})`);
} finally {
  if (client) client.close();
  if (usedTempBin) {
    fs.rmSync(tmpCPath, { force: true });
    fs.rmSync(tmpBinPath, { force: true });
  }
}
