#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic Plug-and-Play JSON-RPC 2.0 Stdio Language Server wrapping any `<name>.wasm` built by `msx build-lang`.
import fs from "node:fs";
import path from "node:path";
import { applyProjectionEdits, buildProjection, handleRuntimeCommand } from "./lsp-projection.mjs";

const wasmArg = process.argv[2];
if (!wasmArg) {
  console.error("Usage: msx lsp-lang <language.wasm>");
  process.exit(1);
}

const absWasm = path.resolve(process.cwd(), wasmArg);
if (!fs.existsSync(absWasm)) {
  console.error(`Language WASM not found: ${absWasm}`);
  process.exit(1);
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const mod = await WebAssembly.compile(fs.readFileSync(absWasm));
const inst = await WebAssembly.instantiate(mod, {
  env: {
    host_print() {},
    host_eprint() {},
    host_read_file() {
      return -1;
    },
    host_write_file() {
      return 0;
    },
    host_list_dir() {
      return 0;
    },
    host_exec() {
      return -1;
    },
    host_arg_count() {
      return 0;
    },
    host_arg_get() {
      return 0;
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
  },
});

const uriIds = new Map();
const docs = new Map();
let nextId = 1;
let shuttingDown = false;

function getFileId(uri) {
  let id = uriIds.get(uri);
  if (!id) {
    id = nextId++;
    uriIds.set(uri, id);
  }
  return id;
}

function sendMsg(obj) {
  const json = JSON.stringify(obj);
  const body = enc.encode(json);
  const hdr = enc.encode(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(hdr);
  process.stdout.write(body);
}

function offsetToPos(text, offset) {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let col = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      col = 0;
    } else {
      col++;
    }
  }
  return { line, character: col };
}

function readWasmJson(fn, ...args) {
  const cap = 131072;
  const ptr = inst.exports.langAlloc(cap);
  const len = fn(...args, ptr, cap);
  if (len <= 0) return "";
  return dec.decode(new Uint8Array(inst.exports.memory.buffer, ptr, len));
}

function openOrUpdate(uri, text) {
  docs.set(uri, text);
  const fileId = getFileId(uri);
  const bytes = enc.encode(text);
  const ptr = inst.exports.langAlloc(bytes.length + 1);
  new Uint8Array(inst.exports.memory.buffer, ptr, bytes.length).set(bytes);
  inst.exports.langOpenFile(fileId, ptr, bytes.length);

  const errJson = readWasmJson(inst.exports.langGetErrorsJson, fileId);
  const rawErrs = errJson ? JSON.parse(errJson) : [];
  const diagnostics = rawErrs.map((e) => ({
    range: {
      start: offsetToPos(text, e.start ?? 0),
      end: offsetToPos(text, Math.max(e.start ?? 0, e.end ?? e.start ?? 0)),
    },
    severity: 1,
    source: path.basename(absWasm, ".wasm"),
    message: e.message || "Syntax error",
  }));
  sendMsg({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
  sendMsg({ jsonrpc: "2.0", method: "modelscript/projectionInvalidated", params: { uri } });
}

function handleMessage(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    sendMsg({
      jsonrpc: "2.0",
      id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          documentFormattingProvider: true,
          workspaceSymbolProvider: true,
          experimental: {
            modelscriptProjectionProvider: true,
          },
        },
        serverInfo: { name: `modelscript-lsp-${path.basename(absWasm, ".wasm")}`, version: "0.1.0" },
      },
    });
    return;
  }
  if (method === "initialized") return;
  if (method === "shutdown") {
    shuttingDown = true;
    sendMsg({ jsonrpc: "2.0", id, result: null });
    return;
  }
  if (method === "exit") {
    process.exit(shuttingDown ? 0 : 1);
  }
  if (method === "textDocument/didOpen" && params?.textDocument) {
    openOrUpdate(params.textDocument.uri, params.textDocument.text ?? "");
    return;
  }
  if (method === "textDocument/didChange" && params?.textDocument && Array.isArray(params.contentChanges)) {
    const uri = params.textDocument.uri;
    const text = params.contentChanges[params.contentChanges.length - 1]?.text ?? "";
    openOrUpdate(uri, text);
    return;
  }
  if (method === "textDocument/didClose" && params?.textDocument) {
    const uri = params.textDocument.uri;
    const fileId = getFileId(uri);
    docs.delete(uri);
    inst.exports.langCloseFile(fileId);
    sendMsg({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } });
    return;
  }
  if (method === "textDocument/formatting" && params?.textDocument) {
    const uri = params.textDocument.uri;
    const text = docs.get(uri) ?? "";
    const fileId = getFileId(uri);
    const formatted = readWasmJson(inst.exports.langFormatFile, fileId);
    const endPos = offsetToPos(text, text.length);
    const edits = formatted ? [{ range: { start: { line: 0, character: 0 }, end: endPos }, newText: formatted }] : [];
    sendMsg({ jsonrpc: "2.0", id, result: edits });
    return;
  }
  if (method === "workspace/symbol") {
    const query = String(params?.query ?? "").toLowerCase();
    const symJson = readWasmJson(inst.exports.langGetSymbolsJson);
    const syms = symJson ? JSON.parse(symJson) : [];
    const filtered = syms.filter(
      (s) =>
        !query ||
        String(s.name || "")
          .toLowerCase()
          .includes(query),
    );
    const result = filtered.map((s) => ({
      name: s.name,
      kind: 12,
      location: {
        uri: [...uriIds.entries()].find(([, fid]) => Math.floor((s.id ?? 0) / 4096) === fid)?.[0] || "",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    }));
    sendMsg({ jsonrpc: "2.0", id, result });
    return;
  }
  if (method === "modelscript/getProjection") {
    const uri = params?.uri || params?.textDocument?.uri;
    const text = docs.get(uri);
    const result =
      text !== undefined
        ? buildProjection({
            uri,
            text,
            languageId: params?.languageId || path.basename(absWasm, ".wasm"),
            views: params?.views,
            params: params?.params,
            sidecarLayout: params?.sidecarLayout,
          })
        : null;
    sendMsg({ jsonrpc: "2.0", id, result });
    return;
  }
  if (method === "modelscript/applyProjectionEdits") {
    const uri = params?.uri || params?.textDocument?.uri;
    const text = docs.get(uri);
    const result =
      text !== undefined
        ? applyProjectionEdits({
            uri,
            text,
            seq: params?.seq ?? 0,
            ops: params?.ops || [],
            languageId: params?.languageId || path.basename(absWasm, ".wasm"),
            targetMode: params?.targetMode,
            sidecarLayout: params?.sidecarLayout,
          })
        : { seq: params?.seq ?? 0, changes: {}, rejected: [{ opIndex: 0, code: "DOC_NOT_OPEN", uri }] };
    sendMsg({ jsonrpc: "2.0", id, result });
    return;
  }
  if (method === "modelscript/runtimeCommand") {
    const result = handleRuntimeCommand({
      uri: params?.uri || params?.textDocument?.uri,
      command: params?.command,
      payload: params?.payload,
    });
    sendMsg({ jsonrpc: "2.0", id, result });
    return;
  }
  if (id !== undefined) {
    sendMsg({ jsonrpc: "2.0", id, result: null });
  }
}

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const hdr = buf.subarray(0, sep).toString("utf8");
    const m = hdr.match(/Content-Length:\s*(\d+)/i);
    if (!m) {
      buf = buf.subarray(sep + 4);
      continue;
    }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
    buf = buf.subarray(sep + 4 + len);
    try {
      handleMessage(JSON.parse(body));
    } catch {
      // Ignore malformed JSON-RPC frame
    }
  }
});
