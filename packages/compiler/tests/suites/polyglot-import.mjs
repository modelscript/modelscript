// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function rpcFrame(obj) {
  const body = JSON.stringify(obj);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function parseRpcFrames(stdout) {
  const msgs = [];
  let buf = Buffer.from(stdout, "utf8");
  while (buf.length > 0) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const hdr = buf.subarray(0, sep).toString("ascii");
    const m = hdr.match(/Content-Length:\s*(\d+)/i);
    if (!m) break;
    const len = parseInt(m[1], 10);
    const bodyStart = sep + 4;
    if (buf.length < bodyStart + len) break;
    msgs.push(JSON.parse(buf.subarray(bodyStart, bodyStart + len).toString("utf8")));
    buf = buf.subarray(bodyStart + len);
  }
  return msgs;
}

export async function runPolyglotImportSuite({ pkgDir, run, runExpectExit, runWasm, shouldRun }) {
  if (!shouldRun(994)) return;

  console.log("994. Testing polyglot static & dynamic imports (Modelica, SysML v2, PSS/E .raw+.dyr, PSCAD)...");

  // 1. Ensure polyglot compiler binary builds cleanly
  run("node", [runWasm, "dist/msx.wasm", "src/main-polyglot.ms", "-o", "dist/msx-polyglot.wasm"]);
  assert.ok(fs.statSync(path.join(pkgDir, "dist/msx-polyglot.wasm")).size > 1024, "msx-polyglot.wasm must exist");

  // 2. Dynamic runtime import (`msImportFile`, `msComposeFromFile`, `ontoComposeFromResult`)
  run("node", [runWasm, "dist/msx.wasm", "tests/polyglot-dynamic-test.ms", "-o", "dist/polyglot_dynamic_test.wasm"]);
  const dynOut = run("node", [runWasm, "dist/polyglot_dynamic_test.wasm"]);
  assert.ok(dynOut.includes("OK polyglot-dynamic"), `Expected OK polyglot-dynamic, got:\n${dynOut}`);

  // 3. Static `import` + `.rodata` zero-copy `daeFromEntity`/`ontoFromEntity` + compile-time `verifyOntologyProgram`
  run("node", [runWasm, "dist/msx-polyglot.wasm", "tests/polyglot-static-test.ms", "-o", "dist/polyglot_static_test.wasm"]);
  const statOut = run("node", [runWasm, "dist/polyglot_static_test.wasm"]);
  assert.ok(statOut.includes("OK polyglot-static"), `Expected OK polyglot-static, got:\n${statOut}`);

  // 4. Negative compile-time ontology verification against imported PSS/E model
  const badPath = path.join(pkgDir, "tests", "tmp_polyglot_bad_onto.ms");
  const badWasm = path.join(pkgDir, "dist", "tmp_polyglot_bad_onto.wasm");
  try {
    fs.writeFileSync(
      badPath,
      [
        'import { Grid } from "./sample-3bus.raw";',
        "entity BadContract {",
        "  require {",
        "    subClass(SlackBus, Generator);",
        "  }",
        "}",
        "export function main(): i32 { return 0; }",
        "",
      ].join("\n")
    );
    runExpectExit("node", [runWasm, "dist/msx-polyglot.wasm", "tests/tmp_polyglot_bad_onto.ms", "-o", "dist/tmp_polyglot_bad_onto.wasm"], 1);
  } finally {
    if (fs.existsSync(badPath)) fs.unlinkSync(badPath);
    if (fs.existsSync(badWasm)) fs.unlinkSync(badWasm);
  }

  // 5. Seamless CLI auto-routing (`node host/ms.mjs` detects polyglot imports)
  const cliWasm = path.join(pkgDir, "dist/polyglot_ms_cli_test.wasm");
  try {
    run("node", ["host/ms.mjs", "tests/polyglot-static-test.ms", "-o", "dist/polyglot_ms_cli_test.wasm"]);
    const cliOut = run("node", [runWasm, "dist/polyglot_ms_cli_test.wasm"]);
    assert.ok(cliOut.includes("OK polyglot-static"), `Expected OK polyglot-static via ms.mjs, got:\n${cliOut}`);
  } finally {
    if (fs.existsSync(cliWasm)) fs.unlinkSync(cliWasm);
  }

  // 6. Stdio LSP polyglot hover & definition smoke test
  const lspUri = pathToFileURL(path.join(pkgDir, "tests", "tmp_polyglot_lsp_smoke.ms")).href;
  const plantUri = pathToFileURL(path.join(pkgDir, "tests", "sample-plant.mo")).href;
  const gridUri = pathToFileURL(path.join(pkgDir, "tests", "sample-3bus.raw")).href;
  const lspSrc = [
    'import { Plant } from "./sample-plant.mo";',
    'import { Grid } from "./sample-3bus.raw";',
    "export function main(): i32 {",
    "  let p: Plant;",
    "  let g: Grid;",
    "  return 0;",
    "}",
    "",
  ].join("\n");
  const rpcIn =
    rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
    rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: lspUri, version: 1, text: lspSrc } } }) +
    rpcFrame({ jsonrpc: "2.0", id: 2, method: "textDocument/definition", params: { textDocument: { uri: lspUri }, position: { line: 3, character: 10 } } }) +
    rpcFrame({ jsonrpc: "2.0", id: 3, method: "textDocument/definition", params: { textDocument: { uri: lspUri }, position: { line: 4, character: 10 } } }) +
    rpcFrame({ jsonrpc: "2.0", id: 4, method: "textDocument/hover", params: { textDocument: { uri: lspUri }, position: { line: 3, character: 10 } } }) +
    rpcFrame({ jsonrpc: "2.0", id: 5, method: "textDocument/hover", params: { textDocument: { uri: lspUri }, position: { line: 4, character: 10 } } }) +
    rpcFrame({ jsonrpc: "2.0", id: 6, method: "shutdown" }) +
    rpcFrame({ jsonrpc: "2.0", method: "exit" });
  const lspProc = spawnSync(process.execPath, [path.join(pkgDir, "host/lsp-stdio.mjs")], {
    cwd: pkgDir,
    input: rpcIn,
    encoding: "utf8",
  });
  assert.equal(lspProc.status, 0, `lsp-stdio exited ${lspProc.status}: ${lspProc.stderr}`);
  const lspMsgs = parseRpcFrames(lspProc.stdout);
  const byId = new Map(lspMsgs.filter((m) => m.id !== undefined).map((m) => [m.id, m]));
  assert.equal(byId.get(2)?.result?.uri, plantUri, `Expected Plant definition -> ${plantUri}, got ${JSON.stringify(byId.get(2))}`);
  assert.equal(byId.get(3)?.result?.uri, gridUri, `Expected Grid definition -> ${gridUri}, got ${JSON.stringify(byId.get(3))}`);
  assert.ok((byId.get(4)?.result?.contents?.value || "").includes("sample-plant.mo"), `Expected Plant hover to mention sample-plant.mo: ${JSON.stringify(byId.get(4))}`);
  assert.ok((byId.get(5)?.result?.contents?.value || "").includes("sample-3bus.raw"), `Expected Grid hover to mention sample-3bus.raw: ${JSON.stringify(byId.get(5))}`);
}
