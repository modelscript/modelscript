#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// JSON-RPC 2.0 Stdio MCP Server wrapping `dist/msx_mcp.wasm`.
// Supports MCP 2024-11-05 newline-delimited JSON-RPC and auto-detects Content-Length headers.

import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const wasmEnv = process.env.MSX_MCP_WASM;
const wasmArg = process.argv[2];
const absWasm = wasmEnv
  ? path.resolve(process.cwd(), wasmEnv)
  : wasmArg
    ? path.resolve(process.cwd(), wasmArg)
    : path.join(pkgDir, "dist", "msx_mcp.wasm");

if (!fs.existsSync(absWasm)) {
  process.stderr.write(`MCP WASM not found: ${absWasm}\n`);
  process.exit(1);
}

const enc = new TextEncoder();
const dec = new TextDecoder();

let inst = null;
let wasmMemory = null;

function getMem() {
  return inst?.exports?.memory || wasmMemory;
}

function readUtf8(ptr, len) {
  const mem = getMem();
  return dec.decode(new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0));
}

function writeBytes(ptr, buf, maxLen) {
  const mem = getMem();
  const n = Math.min(buf.length, maxLen >>> 0);
  new Uint8Array(mem.buffer, ptr >>> 0, n).set(buf.subarray(0, n));
  return n;
}

const wasmBytes = fs.readFileSync(absWasm);
const mod = await WebAssembly.compile(wasmBytes);
const modImports = WebAssembly.Module.imports(mod);
const env = {
  host_print() {},
  host_eprint(ptr, len) {
    try {
      process.stderr.write(readUtf8(ptr, len));
    } catch {}
  },
  host_read_file(pathPtr, pathLen, outPtr, maxLen) {
    try {
      const filePath = readUtf8(pathPtr, pathLen);
      const data = fs.readFileSync(filePath);
      if (data.length > maxLen >>> 0) return -2;
      return writeBytes(outPtr, data, maxLen);
    } catch {
      return -1;
    }
  },
  host_write_file() {
    return 0;
  },
  host_list_dir() {
    return -1;
  },
  host_exec() {
    return -1;
  },
  host_arg_count() {
    return 0;
  },
  host_arg_get() {
    return -1;
  },
  host_exit() {},
  host_thread_id() {
    return 0;
  },
  host_thread_spawn() {
    return -1;
  },
  host_http_post() {
    return -1;
  },
  dom_query: () => 0,
  dom_create_elem: () => 0,
  dom_create_text: () => 0,
  dom_set_attr() {},
  dom_append() {},
  dom_on() {},
  abort(_m, _f, line, col) {
    process.stderr.write(`MCP WASM abort at ${line}:${col}\n`);
  },
};

if (modImports.some((im) => im.module === "env" && im.name === "memory" && im.kind === "memory")) {
  wasmMemory = new WebAssembly.Memory({ initial: 64, maximum: 2048 });
  env.memory = wasmMemory;
}

inst = await WebAssembly.instantiate(mod, { env });
if (typeof inst.exports.main === "function") {
  inst.exports.main();
}

function writeWasmUtf8(text) {
  const bytes = enc.encode(text);
  const ptr = inst.exports.mcp_alloc(bytes.length + 1);
  const mem = getMem();
  new Uint8Array(mem.buffer, ptr >>> 0, bytes.length).set(bytes);
  new Uint8Array(mem.buffer, (ptr >>> 0) + bytes.length, 1)[0] = 0;
  return [ptr, bytes.length];
}

function readResStr(len) {
  const actualLen = len !== undefined ? len : inst.exports.mcp_res_len();
  if (actualLen <= 0) return "";
  const ptr = inst.exports.mcp_res_ptr();
  return dec.decode(new Uint8Array(getMem().buffer, ptr >>> 0, actualLen));
}

let framingMode = "ndjson";
let shuttingDown = false;

function sendMsg(obj) {
  const json = JSON.stringify(obj);
  if (framingMode === "content-length") {
    const body = enc.encode(json);
    const hdr = enc.encode(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(hdr);
    process.stdout.write(body);
  } else {
    process.stdout.write(json + "\n");
  }
}

function sendResult(id, result) {
  if (id === undefined || id === null) return;
  sendMsg({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  if (id === undefined || id === null) return;
  sendMsg({ jsonrpc: "2.0", id, error: { code, message } });
}

function callTool(name, args) {
  const source = String(args?.source ?? "");
  const [srcPtr, srcLen] = writeWasmUtf8(source);
  switch (name) {
    case "sysml_check": {
      const len = inst.exports.mcp_call_sysml_check(srcPtr, srcLen);
      return { content: [{ type: "text", text: readResStr(len) }] };
    }
    case "sysml_prove": {
      const len = inst.exports.mcp_call_sysml_prove(srcPtr, srcLen);
      return { content: [{ type: "text", text: readResStr(len) }] };
    }
    case "sysml_eval": {
      const len = inst.exports.mcp_call_sysml_eval(srcPtr, srcLen);
      return { content: [{ type: "text", text: readResStr(len) }] };
    }
    case "sysml_svg": {
      const len = inst.exports.mcp_call_sysml_svg(srcPtr, srcLen);
      return { content: [{ type: "text", text: readResStr(len) }] };
    }
    case "sysml_quickfix": {
      const diagCode = (args?.diagCode ?? 0) | 0;
      const startOff = (args?.startOff ?? 0) | 0;
      const endOff = (args?.endOff ?? 0) | 0;
      const len = inst.exports.mcp_call_quickfix(srcPtr, srcLen, diagCode, startOff, endOff);
      return { content: [{ type: "text", text: readResStr(len) }] };
    }
    default:
      return null;
  }
}

function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "modelscript-mcp", version: "0.1.0" },
    });
    return;
  }

  if (method === "notifications/initialized" || method === "initialized") {
    return;
  }

  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    const len = inst.exports.mcp_tools_list();
    let tools = [];
    try {
      const parsed = JSON.parse(readResStr(len));
      if (Array.isArray(parsed)) tools = parsed;
    } catch {}
    sendResult(id, { tools });
    return;
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    if (typeof toolName !== "string" || !toolName) {
      sendError(id, -32602, "Missing tool name");
      return;
    }
    try {
      const res = callTool(toolName, params?.arguments ?? {});
      if (!res) {
        sendError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      sendResult(id, res);
    } catch (err) {
      sendResult(id, {
        isError: true,
        content: [{ type: "text", text: String(err?.message || err) }],
      });
    }
    return;
  }

  if (method === "shutdown") {
    shuttingDown = true;
    sendResult(id, null);
    return;
  }

  if (method === "exit") {
    process.exit(shuttingDown ? 0 : 1);
  }

  if (id !== undefined) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

let inBuf = Buffer.alloc(0);

function drainBuffer(flushEof) {
  while (inBuf.length > 0) {
    // Skip leading CR/LF/whitespace between frames
    let skip = 0;
    while (
      skip < inBuf.length &&
      (inBuf[skip] === 10 || inBuf[skip] === 13 || inBuf[skip] === 32 || inBuf[skip] === 9)
    ) {
      skip += 1;
    }
    if (skip > 0) {
      inBuf = inBuf.subarray(skip);
      if (inBuf.length === 0) break;
    }

    // Auto-detect Content-Length framing vs newline-delimited JSON
    const headPreview = inBuf.subarray(0, Math.min(inBuf.length, 32)).toString("utf8");
    if (/^Content-Length:/i.test(headPreview)) {
      framingMode = "content-length";
      let sepIdx = inBuf.indexOf("\r\n\r\n");
      let sepLen = 4;
      if (sepIdx < 0) {
        sepIdx = inBuf.indexOf("\n\n");
        sepLen = 2;
      }
      if (sepIdx < 0) break;
      const hdr = inBuf.subarray(0, sepIdx).toString("utf8");
      const m = hdr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        inBuf = inBuf.subarray(sepIdx + sepLen);
        continue;
      }
      const len = Number(m[1]);
      if (inBuf.length < sepIdx + sepLen + len) break;
      const body = inBuf.subarray(sepIdx + sepLen, sepIdx + sepLen + len).toString("utf8");
      inBuf = inBuf.subarray(sepIdx + sepLen + len);
      try {
        handleMessage(JSON.parse(body));
      } catch (err) {
        process.stderr.write(`Invalid JSON-RPC frame: ${err?.message || err}\n`);
      }
      continue;
    }

    const nlIdx = inBuf.indexOf(10);
    if (nlIdx < 0) {
      if (!flushEof) break;
      const tail = inBuf.toString("utf8").trim();
      inBuf = Buffer.alloc(0);
      if (tail.length > 0) {
        try {
          handleMessage(JSON.parse(tail));
        } catch (err) {
          process.stderr.write(`Invalid JSON-RPC line: ${err?.message || err}\n`);
        }
      }
      break;
    }

    const line = inBuf.subarray(0, nlIdx).toString("utf8").trim();
    inBuf = inBuf.subarray(nlIdx + 1);
    if (line.length === 0) continue;
    try {
      handleMessage(JSON.parse(line));
    } catch (err) {
      process.stderr.write(`Invalid JSON-RPC line: ${err?.message || err}\n`);
    }
  }
}

process.stdin.on("data", (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  drainBuffer(false);
});

process.stdin.on("end", () => {
  drainBuffer(true);
});
