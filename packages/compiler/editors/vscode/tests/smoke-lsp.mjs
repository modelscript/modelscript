// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(__dirname, "..");
const serverScript = path.resolve(extDir, "..", "..", "host", "lsp-stdio.mjs");
const sampleUri = pathToFileURL(path.join(extDir, "sample.ms")).href;

function encodeMsg(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

const proc = spawn(process.execPath, [serverScript], {
  stdio: ["pipe", "pipe", "pipe"],
});

let stdoutBuf = Buffer.alloc(0);
const pending = new Map();
const notifications = [];

proc.stdout.on("data", (chunk) => {
  stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
  while (true) {
    const sep = stdoutBuf.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const hdr = stdoutBuf.subarray(0, sep).toString("ascii");
    const m = hdr.match(/Content-Length:\s*(\d+)/i);
    if (!m) {
      stdoutBuf = stdoutBuf.subarray(sep + 4);
      continue;
    }
    const len = parseInt(m[1], 10);
    if (stdoutBuf.length < sep + 4 + len) break;
    const msg = JSON.parse(stdoutBuf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    stdoutBuf = stdoutBuf.subarray(sep + 4 + len);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    } else {
      notifications.push(msg);
    }
  }
});

let nextId = 1;
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 10000);
    pending.set(id, {
      resolve: (msg) => {
        clearTimeout(timer);
        resolve(msg);
      },
    });
    proc.stdin.write(encodeMsg({ jsonrpc: "2.0", id, method, params }));
  });
}

function notify(method, params) {
  proc.stdin.write(encodeMsg({ jsonrpc: "2.0", method, params }));
}

try {
  const init = await request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(extDir).href,
    capabilities: {},
  });
  assert.equal(init.result.serverInfo.name, "modelscript-lsp");
  assert.equal(init.result.capabilities.hoverProvider, true);
  assert.equal(init.result.capabilities.documentSymbolProvider, true);

  notify("initialized", {});
  notify("textDocument/didOpen", {
    textDocument: {
      uri: sampleUri,
      languageId: "modelscript",
      version: 1,
      text: "fn add(a: i32, b: i32): i32 {\n  return a + b;\n}\n",
    },
  });

  const syms = await request("textDocument/documentSymbol", {
    textDocument: { uri: sampleUri },
  });
  assert.ok(Array.isArray(syms.result) && syms.result.some((s) => s.name === "add"), "Expected symbol `add`");

  const hover = await request("textDocument/hover", {
    textDocument: { uri: sampleUri },
    position: { line: 0, character: 4 },
  });
  assert.ok(hover.result !== undefined, "Expected hover response");

  await request("shutdown", null);
  notify("exit", null);
  console.log("LSP smoke test passed (initialize, documentSymbol, hover, shutdown).");
} finally {
  proc.kill();
}
