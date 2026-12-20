#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end integration test for the native ModelScript LSP JSON-RPC server (`msc --lsp`).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const forceRebuild = args.includes("--rebuild");
const defaultNativeBin = path.join(nativeRoot, "dist", "msc_native");
const compilerWasm = path.join(nativeRoot, "dist", "msc.wasm");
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

class LspClient {
  constructor(binPath) {
    this.proc = spawn(binPath, ["--lsp"], {
      cwd: nativeRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.buf = Buffer.alloc(0);
    this.stderr = "";
    this.waiters = [];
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
        this.pending = this.pending || [];
        this.pending.push(msg);
      }
    }
  }

  send(obj) {
    this.proc.stdin.write(encodeLspFrame(obj));
  }

  nextMessage(timeoutMs = 15000) {
    if (this.pending && this.pending.length > 0) {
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
  const res = spawnSync(binPath, ["--lsp"], {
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

let usedTempBin = false;
let client = null;
try {
  let binPath = defaultNativeBin;
  if (forceRebuild || !nativeSupportsLsp(defaultNativeBin)) {
    binPath = buildTempLspBinary();
    usedTempBin = true;
  } else {
    console.log(`[lsp] Using existing ${path.relative(nativeRoot, binPath)}`);
  }

  client = new LspClient(binPath);

  // 1. initialize
  client.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { processId: process.pid, rootUri: null, capabilities: {} },
  });
  const initResp = await client.waitForResponse(1);
  assert(initResp.result && initResp.result.capabilities, "initialize missing capabilities");
  const caps = initResp.result.capabilities;
  assert(caps.hoverProvider === true, "capabilities.hoverProvider !== true");
  assert(caps.definitionProvider === true, "capabilities.definitionProvider !== true");
  assert(caps.documentSymbolProvider === true, "capabilities.documentSymbolProvider !== true");
  console.log("PASS [1/9] initialize capabilities verified");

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
  console.log("PASS [2/9] didOpen valid file -> 0 diagnostics");

  // 3. textDocument/documentSymbol
  client.send({
    jsonrpc: "2.0",
    id: 2,
    method: "textDocument/documentSymbol",
    params: { textDocument: { uri: docUri } },
  });
  const symResp = await client.waitForResponse(2);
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
  console.log("PASS [3/9] documentSymbol returned Point, addNums, main at accurate lines");

  // 4. textDocument/hover on `addNums` call site (line 10, char 20)
  client.send({
    jsonrpc: "2.0",
    id: 3,
    method: "textDocument/hover",
    params: { textDocument: { uri: docUri }, position: { line: 10, character: 20 } },
  });
  const hoverResp = await client.waitForResponse(3);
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
  console.log(`PASS [4/9] hover returned signature: ${hoverResp.result.contents.value.replace(/\n/g, " ")}`);

  // 5. textDocument/definition on `addNums` call site (line 10, char 20)
  client.send({
    jsonrpc: "2.0",
    id: 4,
    method: "textDocument/definition",
    params: { textDocument: { uri: docUri }, position: { line: 10, character: 20 } },
  });
  const defResp = await client.waitForResponse(4);
  assert(defResp.result && defResp.result.uri === docUri, `definition uri mismatch: ${JSON.stringify(defResp.result)}`);
  assert(defResp.result.range.start.line === 5, `definition expected line 5, got ${defResp.result.range.start.line}`);
  console.log("PASS [5/9] definition resolved addNums call -> line 5");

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
  console.log(
    `PASS [6/9] didChange type error -> ${diagErr.params.diagnostics.length} diagnostic(s), line=${firstDiag.range.start.line}, msg=${JSON.stringify(firstDiag.message)}`,
  );

  // 7. textDocument/didChange introducing a non-exhaustive switch on an enum (elaboration error must not exit LSP)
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
  assert(
    Array.isArray(diagElab.params.diagnostics) && diagElab.params.diagnostics.length >= 1,
    `expected >= 1 diagnostic for non-exhaustive switch, got ${JSON.stringify(diagElab.params.diagnostics)}`,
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
  console.log(
    `PASS [7/9] didChange non-exhaustive switch -> ${diagElab.params.diagnostics.length} diagnostic(s), msg=${JSON.stringify(elabDiag.message)}`,
  );

  // 8. textDocument/didChange restoring validSource (must recover cleanly with 0 diagnostics)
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
    diagRecovered.params && diagRecovered.params.uri === docUri,
    "didChange (recovery) publishDiagnostics URI mismatch",
  );
  assert(
    Array.isArray(diagRecovered.params.diagnostics) && diagRecovered.params.diagnostics.length === 0,
    `expected 0 diagnostics after restoring validSource, got ${JSON.stringify(diagRecovered.params.diagnostics)}`,
  );
  console.log("PASS [8/9] didChange restored valid source -> 0 diagnostics");

  // 9. shutdown + exit
  client.send({ jsonrpc: "2.0", id: 5, method: "shutdown", params: null });
  const shutResp = await client.waitForResponse(5);
  assert(shutResp.result === null, `shutdown expected null result, got ${JSON.stringify(shutResp.result)}`);
  client.send({ jsonrpc: "2.0", method: "exit", params: null });
  const exitInfo = await client.waitForExit(5000);
  assert(exitInfo.code === 0, `expected exit code 0, got ${exitInfo.code} (signal=${exitInfo.signal})`);
  console.log("PASS [9/9] shutdown + exit returned code 0");

  console.log("ALL LSP TESTS PASSED (9/9)");
} finally {
  if (client) client.close();
  if (usedTempBin) {
    fs.rmSync(tmpCPath, { force: true });
    fs.rmSync(tmpBinPath, { force: true });
  }
}
