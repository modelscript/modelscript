#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end stdio JSON-RPC test suite for the built-in `msc mcp` server.
// Verifies MCP 2024-11-05 handshake (`initialize`, `notifications/initialized`, `ping`),
// `tools/list` (all 7 semantic tools), and `tools/call` across all 7 tools against
// temporary fixture files (cleaned up in `finally`).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(here, "../..");

const args = process.argv.slice(2);
const compilerArg = args.find((a) => a.startsWith("--compiler="));
const compilerBin = compilerArg
  ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
  : process.env.MSC_BIN
    ? path.resolve(process.env.MSC_BIN)
    : path.join(nativeRoot, "dist", "msc_native");

const EXPECTED_TOOLS = [
  "ms_check",
  "ms_outline",
  "ms_search_stdlib",
  "ms_inspect_symbol",
  "ms_apply_fixes",
  "ms_refactor_rename",
  "ms_test",
];

function startMcpClient(binPath, cwd) {
  const proc = spawn(binPath, ["mcp"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderrBuf = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    stderrBuf += chunk;
  });

  const rl = readline.createInterface({ input: proc.stdout });
  let nextId = 1;
  const pending = new Map();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      for (const [, p] of pending) {
        p.reject(new Error(`Invalid JSON line from msc mcp: ${trimmed}\n${err.message}`));
      }
      pending.clear();
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
      } else {
        p.resolve(msg.result);
      }
    }
  });

  proc.on("exit", (code, signal) => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`msc mcp exited early (code=${code}, signal=${signal})\nstderr:\n${stderrBuf}`));
    }
    pending.clear();
  });

  function request(method, params = {}, timeoutMs = 60000) {
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for '${method}' response (id=${id})`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(payload);
    });
  }

  function notify(method, params = {}) {
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    proc.stdin.write(payload);
  }

  async function callTool(name, toolArgs = {}) {
    const res = await request("tools/call", { name, arguments: toolArgs });
    assert.ok(res && Array.isArray(res.content), `${name}: missing content array`);
    assert.ok(res.content.length >= 1, `${name}: empty content array`);
    assert.equal(res.content[0].type, "text", `${name}: expected text content`);
    const parsed = JSON.parse(res.content[0].text);
    return { raw: res, data: parsed };
  }

  async function close() {
    rl.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.stdin.end();
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve();
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  return { request, notify, callTool, close, getStderr: () => stderrBuf };
}

async function main() {
  if (!fs.existsSync(compilerBin)) {
    console.error(`Missing compiler binary: ${compilerBin}`);
    process.exit(1);
  }

  const tmpDir = path.join(nativeRoot, "dist", `.tmp-mcp-test-${process.pid}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const rel = (p) => path.relative(nativeRoot, p);

  const client = startMcpClient(compilerBin, nativeRoot);
  try {
    // 1. Handshake: initialize, notifications/initialized, ping
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-mcp", version: "1.0.0" },
    });
    assert.equal(init.protocolVersion, "2024-11-05");
    assert.ok(init.capabilities && init.capabilities.tools, "missing tools capability");
    assert.equal(init.serverInfo.name, "msc-mcp");
    client.notify("notifications/initialized", {});
    const pingRes = await client.request("ping", {});
    assert.deepEqual(pingRes, {});
    console.log("PASS initialize / notifications/initialized / ping");

    // 2. tools/list: verify all 7 tools are advertised
    const listRes = await client.request("tools/list", {});
    assert.ok(Array.isArray(listRes.tools), "tools/list must return tools array");
    const toolNames = listRes.tools.map((t) => t.name);
    for (const expected of EXPECTED_TOOLS) {
      assert.ok(toolNames.includes(expected), `missing tool '${expected}' in: ${toolNames.join(", ")}`);
    }
    assert.equal(listRes.tools.length, EXPECTED_TOOLS.length, `expected ${EXPECTED_TOOLS.length} tools`);
    console.log(`PASS tools/list (${toolNames.join(", ")})`);

    // 3. Tool: ms_check (clean + failing)
    const cleanFile = path.join(tmpDir, "clean.ms");
    fs.writeFileSync(
      cleanFile,
      [
        "export function add(a: i32, b: i32): i32 {",
        "  return a + b;",
        "}",
        "export function caller(x: i32): i32 {",
        "  return add(x, 1);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const checkOk = await client.callTool("ms_check", { path: rel(cleanFile) });
    assert.equal(checkOk.raw.isError, false);
    assert.equal(checkOk.data.ok, true);
    assert.equal(checkOk.data.exitCode, 0);
    assert.ok(Array.isArray(checkOk.data.diagnostics));
    assert.equal(checkOk.data.diagnostics.length, 0);

    const badFile = path.join(tmpDir, "bad.ms");
    fs.writeFileSync(
      badFile,
      ["export function broken(): i32 {", '  return "not an int";', "}", ""].join("\n"),
      "utf8",
    );
    const checkBad = await client.callTool("ms_check", { path: rel(badFile) });
    assert.equal(checkBad.raw.isError, false);
    assert.equal(checkBad.data.ok, false);
    assert.notEqual(checkBad.data.exitCode, 0);
    console.log("PASS ms_check (clean & error fixtures)");

    // 4. Tool: ms_outline
    const outlineFile = path.join(tmpDir, "outline.ms");
    fs.writeFileSync(
      outlineFile,
      [
        "export struct Sensor {",
        '  @unit("m")',
        "  distance: f64;",
        "}",
        "",
        "export function clampPositive(x: i32): i32 throws i32 {",
        "  require x >= 0;",
        "  ensure result >= 0;",
        "  let secretBodyMarker = 123456;",
        "  if (x > 100) return 100 + secretBodyMarker - secretBodyMarker;",
        "  return x;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const outlineRes = await client.callTool("ms_outline", { path: rel(outlineFile) });
    assert.equal(outlineRes.raw.isError, false);
    assert.equal(outlineRes.data.exportedOnly, true);
    assert.ok(outlineRes.data.declarations >= 2);
    const skel = outlineRes.data.skeleton;
    assert.ok(skel.includes("export struct Sensor"), `missing struct in outline:\n${skel}`);
    assert.ok(skel.includes('@unit("m")'), `missing @unit in outline:\n${skel}`);
    assert.ok(skel.includes("throws i32"), `missing throws in outline:\n${skel}`);
    assert.ok(skel.includes("require"), `missing require in outline:\n${skel}`);
    assert.ok(skel.includes("ensure"), `missing ensure in outline:\n${skel}`);
    assert.ok(!skel.includes("secretBodyMarker"), `body leaked into outline:\n${skel}`);
    console.log("PASS ms_outline");

    // 5. Tool: ms_search_stdlib
    const searchRes = await client.callTool("ms_search_stdlib", { query: "ByteBuffer" });
    assert.equal(searchRes.raw.isError, false);
    assert.ok(searchRes.data.count >= 1, `expected ByteBuffer stdlib matches, got:\n${JSON.stringify(searchRes.data)}`);
    assert.ok(
      searchRes.data.matches.some((m) => m.namespace.startsWith("@modelscript/std/")),
      "expected @modelscript/std/ namespace in matches",
    );
    console.log(`PASS ms_search_stdlib (${searchRes.data.count} match(es))`);

    // 6. Tool: ms_inspect_symbol (line 4 col 9 is `add` in `return add(x, 1);`)
    const inspectRes = await client.callTool("ms_inspect_symbol", {
      file: rel(cleanFile),
      line: 4,
      col: 9,
    });
    assert.equal(inspectRes.raw.isError, false);
    assert.equal(inspectRes.data.symbol, "add");
    assert.ok(
      inspectRes.data.signature && inspectRes.data.signature.includes("add"),
      `bad signature: ${inspectRes.data.signature}`,
    );
    assert.ok(
      inspectRes.data.definition && inspectRes.data.definition.range.start.line === 0,
      `bad definition: ${JSON.stringify(inspectRes.data.definition)}`,
    );
    assert.ok(
      Array.isArray(inspectRes.data.references) && inspectRes.data.references.length >= 2,
      `expected >=2 references, got: ${JSON.stringify(inspectRes.data.references)}`,
    );
    assert.ok(Array.isArray(inspectRes.data.implementations));
    console.log("PASS ms_inspect_symbol");

    // 7. Tool: ms_apply_fixes
    const fixFile = path.join(tmpDir, "fixable.ms");
    fs.writeFileSync(
      fixFile,
      [
        "export function checkFlag(flag: bool): bool {",
        "  if (flag == true) {",
        "    return !!flag;",
        "  }",
        "  return false;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const fixDry = await client.callTool("ms_apply_fixes", { path: rel(fixFile), dryRun: true });
    assert.equal(fixDry.raw.isError, false);
    assert.equal(fixDry.data.dryRun, true);
    assert.equal(fixDry.data.applied, false);
    assert.ok(fixDry.data.editCount >= 1, `expected >=1 fix edit, got: ${JSON.stringify(fixDry.data)}`);

    const fixApply = await client.callTool("ms_apply_fixes", { path: rel(fixFile) });
    assert.equal(fixApply.raw.isError, false);
    assert.equal(fixApply.data.applied, true);
    assert.ok(fixApply.data.editCount >= 1);
    const updatedSrc = fs.readFileSync(fixFile, "utf8");
    assert.ok(
      !updatedSrc.includes("flag == true") || !updatedSrc.includes("!!flag"),
      `expected file modified:\n${updatedSrc}`,
    );
    console.log(`PASS ms_apply_fixes (applied ${fixApply.data.editCount} edit(s))`);

    // 8. Tool: ms_refactor_rename (rename `add` -> `sumTwo`)
    const renameRes = await client.callTool("ms_refactor_rename", {
      file: rel(cleanFile),
      line: 0,
      col: 16,
      newName: "sumTwo",
    });
    assert.equal(renameRes.raw.isError, false);
    assert.equal(renameRes.data.newName, "sumTwo");
    assert.ok(
      renameRes.data.workspaceEdit && renameRes.data.workspaceEdit.changes,
      `bad workspaceEdit: ${JSON.stringify(renameRes.data)}`,
    );
    const changeEntries = Object.values(renameRes.data.workspaceEdit.changes).flat();
    assert.ok(
      changeEntries.length >= 2,
      `expected >=2 rename edits, got: ${JSON.stringify(renameRes.data.workspaceEdit)}`,
    );
    assert.ok(
      changeEntries.every((e) => e.newText === "sumTwo"),
      "expected all rename edits to use newName 'sumTwo'",
    );
    console.log(`PASS ms_refactor_rename (${changeEntries.length} edit(s))`);

    // 9. Tool: ms_test
    const testFile = path.join(tmpDir, "sample.test.ms");
    fs.writeFileSync(
      testFile,
      ["export function main(): i32 {", "  if (2 + 2 != 4) return 1;", "  return 0;", "}", ""].join("\n"),
      "utf8",
    );
    const testRes = await client.callTool("ms_test", { path: rel(testFile) });
    assert.equal(testRes.raw.isError, false);
    assert.equal(testRes.data.ok, true, `ms_test failed: ${JSON.stringify(testRes.data)}`);
    assert.equal(testRes.data.exitCode, 0);
    assert.ok(
      testRes.data.report && testRes.data.report.summary,
      `missing report.summary: ${JSON.stringify(testRes.data)}`,
    );
    assert.equal(testRes.data.report.summary.passed, 1);
    assert.equal(testRes.data.report.summary.failed, 0);
    console.log("PASS ms_test");

    console.log("ALL 7 MCP TOOLS PASSED");
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("FAIL:", err.message || err);
  process.exit(1);
});
