#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// JSON-RPC 2.0 Stdio Language Server for SysML v2 / KerML wrapping `dist/sysml2_lsp.wasm`.
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const wasmEnv = process.env.MSX_SYSML_LSP_WASM;
const wasmArg = process.argv[2];
const absWasm = wasmEnv
  ? path.resolve(process.cwd(), wasmEnv)
  : wasmArg
    ? path.resolve(process.cwd(), wasmArg)
    : path.join(pkgDir, "dist", "sysml2_lsp.wasm");

if (!fs.existsSync(absWasm)) {
  console.error(`SysML v2 LSP WASM not found: ${absWasm}`);
  process.exit(1);
}

const enc = new TextEncoder();
const dec = new TextDecoder();

let inst = null;

function readUtf8(ptr, len) {
  const mem = inst.exports.memory;
  return dec.decode(new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0));
}

function writeBytes(ptr, buf, maxLen) {
  const mem = inst.exports.memory;
  const n = Math.min(buf.length, maxLen >>> 0);
  new Uint8Array(mem.buffer, ptr >>> 0, n).set(buf.subarray(0, n));
  return n;
}

const mod = await WebAssembly.compile(fs.readFileSync(absWasm));
inst = await WebAssembly.instantiate(mod, {
  env: {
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
      process.stderr.write(`SysML2 LSP WASM abort at ${line}:${col}\n`);
    },
  },
});

const docs = new Map(); // uri -> text
let wsDirty = false;
let wsUris = [];
const wsUriToIdx = new Map(); // uri -> docIdx
let shuttingDown = false;

function hasWsExports() {
  return (
    typeof inst.exports.lsp_ws_reset === "function" &&
    typeof inst.exports.lsp_ws_add_doc === "function" &&
    typeof inst.exports.lsp_ws_finalize === "function"
  );
}

function ensureWsSynced() {
  if (!hasWsExports()) return false;
  if (wsDirty) {
    inst.exports.lsp_ws_reset();
    wsUris = [];
    wsUriToIdx.clear();
    for (const [docUri, docText] of docs.entries()) {
      const [uPtr, uLen] = writeWasmUtf8(docUri);
      const [sPtr, sLen] = writeWasmUtf8(docText);
      const docIdx = inst.exports.lsp_ws_add_doc(uPtr, uLen, sPtr, sLen);
      if (docIdx >= 0) {
        wsUris[docIdx] = docUri;
        wsUriToIdx.set(docUri, docIdx);
      }
    }
    inst.exports.lsp_ws_finalize();
    wsDirty = false;
  }
  return true;
}

const COMP_KIND_MAP = {
  type: 7, // CompletionItemKind.Class
  field: 5, // CompletionItemKind.Field
  module: 9, // CompletionItemKind.Module
  keyword: 14, // CompletionItemKind.Keyword
  variable: 6, // CompletionItemKind.Variable
};

function sendMsg(obj) {
  const json = JSON.stringify(obj);
  const body = enc.encode(json);
  const hdr = enc.encode(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(hdr);
  process.stdout.write(body);
}

function utf8ByteLen(cp) {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function byteOffsetToPos(text, byteOffset) {
  const target = Math.max(0, byteOffset | 0);
  let line = 0;
  let character = 0;
  let bytePos = 0;
  for (let i = 0; i < text.length;) {
    if (bytePos >= target) break;
    const cp = text.codePointAt(i);
    const u16 = cp > 0xffff ? 2 : 1;
    const u8 = utf8ByteLen(cp);
    if (cp === 10) {
      line++;
      character = 0;
    } else {
      character += u16;
    }
    bytePos += u8;
    i += u16;
  }
  return { line, character };
}

function posToByteOffset(text, pos) {
  const targetLine = Math.max(0, pos?.line ?? 0);
  const targetChar = Math.max(0, pos?.character ?? 0);
  let line = 0;
  let character = 0;
  let bytePos = 0;
  for (let i = 0; i < text.length;) {
    if (line > targetLine) return bytePos;
    if (line === targetLine && character >= targetChar) return bytePos;
    const cp = text.codePointAt(i);
    const u16 = cp > 0xffff ? 2 : 1;
    const u8 = utf8ByteLen(cp);
    if (cp === 10) {
      if (line === targetLine) return bytePos;
      line++;
      character = 0;
    } else {
      character += u16;
    }
    bytePos += u8;
    i += u16;
  }
  return bytePos;
}

function applyContentChanges(prevText, changes) {
  let text = prevText;
  for (const ch of changes) {
    if (!ch.range) {
      text = ch.text ?? "";
    } else {
      const startPos = ch.range.start;
      const endPos = ch.range.end;
      const sOff = posToCharIndex(text, startPos);
      const eOff = posToCharIndex(text, endPos);
      text = text.slice(0, sOff) + (ch.text ?? "") + text.slice(eOff);
    }
  }
  return text;
}

function posToCharIndex(text, pos) {
  const targetLine = Math.max(0, pos?.line ?? 0);
  const targetChar = Math.max(0, pos?.character ?? 0);
  let line = 0;
  let character = 0;
  for (let i = 0; i < text.length;) {
    if (line > targetLine) return i;
    if (line === targetLine && character >= targetChar) return i;
    const cp = text.codePointAt(i);
    const u16 = cp > 0xffff ? 2 : 1;
    if (cp === 10) {
      if (line === targetLine) return i;
      line++;
      character = 0;
    } else {
      character += u16;
    }
    i += u16;
  }
  return text.length;
}

function writeWasmUtf8(text) {
  const bytes = enc.encode(text);
  const ptr = inst.exports.lsp_alloc(bytes.length + 1);
  new Uint8Array(inst.exports.memory.buffer, ptr >>> 0, bytes.length).set(bytes);
  new Uint8Array(inst.exports.memory.buffer, (ptr >>> 0) + bytes.length, 1)[0] = 0;
  return [ptr, bytes.length];
}

function readResStr(len) {
  const actualLen = len !== undefined ? len : inst.exports.lsp_res_len();
  if (actualLen <= 0) return "";
  const ptr = inst.exports.lsp_res_ptr();
  return dec.decode(new Uint8Array(inst.exports.memory.buffer, ptr >>> 0, actualLen));
}

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(raw.replaceAll(':\\"decl\\"', ':"decl"').replaceAll(':\\"ref\\"', ':"ref"'));
    } catch {
      return fallback;
    }
  }
}

function publishDiagnostics(uri, text) {
  const [srcPtr, srcLen] = writeWasmUtf8(text);
  const len = inst.exports.lsp_diagnostics(srcPtr, srcLen);
  const rawErrs = parseJsonSafe(readResStr(len), []);
  const diagnostics = (Array.isArray(rawErrs) ? rawErrs : []).map((d) => ({
    range: {
      start: byteOffsetToPos(text, d.start ?? 0),
      end: byteOffsetToPos(text, Math.max(d.start ?? 0, d.end ?? d.start ?? 0)),
    },
    severity: d.severity || 1,
    code: d.code,
    source: "sysml2",
    message: d.message || "SysML v2 diagnostic",
  }));
  sendMsg({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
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
          hoverProvider: true,
          definitionProvider: true,
          completionProvider: { triggerCharacters: [".", ":", ">"] },
          referencesProvider: true,
          renameProvider: true,
          codeLensProvider: { resolveProvider: false },
          documentFormattingProvider: true,
          inlayHintProvider: true,
          workspaceSymbolProvider: true,
          semanticTokensProvider: {
            legend: {
              tokenTypes: [
                "namespace",
                "type",
                "class",
                "property",
                "variable",
                "function",
                "keyword",
                "number",
                "string",
                "comment",
              ],
              tokenModifiers: ["declaration", "definition", "readonly", "abstract"],
            },
            full: true,
          },
        },
        serverInfo: { name: "modelscript-sysml2-lsp", version: "0.1.0" },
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
    const uri = params.textDocument.uri;
    const text = params.textDocument.text ?? "";
    docs.set(uri, text);
    wsDirty = true;
    publishDiagnostics(uri, text);
    return;
  }

  if (method === "textDocument/didChange" && params?.textDocument && Array.isArray(params.contentChanges)) {
    const uri = params.textDocument.uri;
    const prev = docs.get(uri) ?? "";
    const text = applyContentChanges(prev, params.contentChanges);
    docs.set(uri, text);
    wsDirty = true;
    publishDiagnostics(uri, text);
    return;
  }

  if (method === "textDocument/didClose" && params?.textDocument) {
    const uri = params.textDocument.uri;
    docs.delete(uri);
    wsDirty = true;
    sendMsg({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } });
    return;
  }

  if (method === "textDocument/hover") {
    const uri = params?.textDocument?.uri;
    const text = docs.get(uri);
    let result = null;
    if (text !== undefined && params?.position) {
      const offset = posToByteOffset(text, params.position);
      const [srcPtr, srcLen] = writeWasmUtf8(text);
      const len = inst.exports.lsp_hover(srcPtr, srcLen, offset);
      const md = readResStr(len);
      if (md) {
        result = { contents: { kind: "markdown", value: md } };
      }
    }
    sendMsg({ jsonrpc: "2.0", id, result });
    return;
  }

  if (method === "textDocument/definition") {
    const uri = params?.textDocument?.uri;
    const text = docs.get(uri);
    let result = null;
    if (text !== undefined && params?.position) {
      const offset = posToByteOffset(text, params.position);
      if (
        docs.size > 1 &&
        typeof inst.exports.lsp_ws_definition === "function" &&
        ensureWsSynced() &&
        wsUriToIdx.has(uri)
      ) {
        const docIdx = wsUriToIdx.get(uri);
        const len = inst.exports.lsp_ws_definition(docIdx, offset);
        const r = len > 0 ? parseJsonSafe(readResStr(len), null) : null;
        if (r && r.docIdx !== undefined && wsUris[r.docIdx]) {
          const targetUri = wsUris[r.docIdx];
          const targetText = docs.get(targetUri);
          if (targetText !== undefined) {
            result = {
              uri: targetUri,
              range: {
                start: byteOffsetToPos(targetText, r.start ?? 0),
                end: byteOffsetToPos(targetText, Math.max(r.start ?? 0, r.end ?? r.start ?? 0)),
              },
            };
          }
        }
      }
      if (!result) {
        const [srcPtr, srcLen] = writeWasmUtf8(text);
        const defOff = inst.exports.lsp_definition(srcPtr, srcLen, offset);
        if (defOff >= 0) {
          const byteLen = enc.encode(text).length;
          const start = byteOffsetToPos(text, defOff);
          const end = byteOffsetToPos(text, Math.min(byteLen, defOff + 1));
          result = { uri, range: { start, end } };
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id, result });
    return;
  }

  if (method === "textDocument/completion") {
    const uri = params?.textDocument?.uri;
    const text = docs.get(uri);
    let items = [];
    if (text !== undefined && params?.position) {
      const offset = posToByteOffset(text, params.position);
      const [srcPtr, srcLen] = writeWasmUtf8(text);
      const len = inst.exports.lsp_completions(srcPtr, srcLen, offset);
      const raw = parseJsonSafe(readResStr(len), []);
      if (Array.isArray(raw)) {
        items = raw.map((it) => {
          const item = {
            label: it.label || "",
            kind: COMP_KIND_MAP[it.kind] ?? 1,
          };
          if (it.detail) item.detail = it.detail;
          return item;
        });
      }
    }
    sendMsg({ jsonrpc: "2.0", id, result: items });
    return;
  }

  if (method === "textDocument/references") {
    const uri = params?.textDocument?.uri;
    const text = docs.get(uri);
    const includeDecl = params?.context?.includeDeclaration !== false;
    let locs = [];
    if (text !== undefined && params?.position) {
      const offset = posToByteOffset(text, params.position);
      if (
        docs.size > 1 &&
        typeof inst.exports.lsp_ws_references === "function" &&
        ensureWsSynced() &&
        wsUriToIdx.has(uri)
      ) {
        const docIdx = wsUriToIdx.get(uri);
        const len = inst.exports.lsp_ws_references(docIdx, offset);
        const raw = parseJsonSafe(readResStr(len), []);
        if (Array.isArray(raw)) {
          for (const r of raw) {
            if (!includeDecl && r.kind === "decl") continue;
            const targetUri = wsUris[r.docIdx];
            const targetText = targetUri ? docs.get(targetUri) : undefined;
            if (!targetUri || targetText === undefined) continue;
            locs.push({
              uri: targetUri,
              range: {
                start: byteOffsetToPos(targetText, r.start ?? 0),
                end: byteOffsetToPos(targetText, Math.max(r.start ?? 0, r.end ?? r.start ?? 0)),
              },
            });
          }
        }
      } else {
        const [srcPtr, srcLen] = writeWasmUtf8(text);
        const len = inst.exports.lsp_references(srcPtr, srcLen, offset);
        const raw = parseJsonSafe(readResStr(len), []);
        if (Array.isArray(raw)) {
          locs = raw
            .filter((r) => includeDecl || r.kind !== "decl")
            .map((r) => ({
              uri,
              range: {
                start: byteOffsetToPos(text, r.start ?? 0),
                end: byteOffsetToPos(text, Math.max(r.start ?? 0, r.end ?? r.start ?? 0)),
              },
            }));
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id, result: locs });
    return;
  }

  if (method === "textDocument/rename") {
    const uri = params?.textDocument?.uri;
    const text = docs.get(uri);
    const newName = params?.newName ?? "";
    let result = null;
    if (text !== undefined && params?.position && newName) {
      const offset = posToByteOffset(text, params.position);
      if (
        docs.size > 1 &&
        typeof inst.exports.lsp_ws_rename === "function" &&
        ensureWsSynced() &&
        wsUriToIdx.has(uri)
      ) {
        const docIdx = wsUriToIdx.get(uri);
        const [namePtr, nameLen] = writeWasmUtf8(newName);
        const len = inst.exports.lsp_ws_rename(docIdx, offset, namePtr, nameLen);
        const raw = parseJsonSafe(readResStr(len), []);
        if (Array.isArray(raw) && raw.length > 0) {
          const changes = {};
          for (const e of raw) {
            const targetUri = wsUris[e.docIdx];
            const targetText = targetUri ? docs.get(targetUri) : undefined;
            if (!targetUri || targetText === undefined) continue;
            if (!changes[targetUri]) changes[targetUri] = [];
            changes[targetUri].push({
              range: {
                start: byteOffsetToPos(targetText, e.start ?? 0),
                end: byteOffsetToPos(targetText, Math.max(e.start ?? 0, e.end ?? e.start ?? 0)),
              },
              newText: e.newText ?? newName,
            });
          }
          if (Object.keys(changes).length > 0) {
            result = { changes };
          }
        }
      } else {
        const [srcPtr, srcLen] = writeWasmUtf8(text);
        const [namePtr, nameLen] = writeWasmUtf8(newName);
        const len = inst.exports.lsp_rename(srcPtr, srcLen, offset, namePtr, nameLen);
        const raw = parseJsonSafe(readResStr(len), []);
        if (Array.isArray(raw) && raw.length > 0) {
          const edits = raw.map((e) => ({
            range: {
              start: byteOffsetToPos(text, e.start ?? 0),
              end: byteOffsetToPos(text, Math.max(e.start ?? 0, e.end ?? e.start ?? 0)),
            },
            newText: e.newText ?? newName,
          }));
          result = { changes: { [uri]: edits } };
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id, result });
    return;
  }

  if (method === "textDocument/codeLens") {
    const uri = params?.textDocument?.uri;
    const text = docs.get(uri);
    let lenses = [];
    if (text !== undefined) {
      const [srcPtr, srcLen] = writeWasmUtf8(text);
      const len = inst.exports.lsp_code_lenses(srcPtr, srcLen);
      const raw = parseJsonSafe(readResStr(len), []);
      if (Array.isArray(raw)) {
        lenses = raw.map((l) => {
          const line = Math.max(0, l.line ?? 0);
          return {
            range: { start: { line, character: 0 }, end: { line, character: 0 } },
            command: {
              title: l.title || "",
              command: "sysml2.inspectSymbol",
              arguments: [uri, l.symId],
            },
          };
        });
      }
    }
    sendMsg({ jsonrpc: "2.0", id, result: lenses });
    return;
  }

  if (method === "textDocument/formatting") {
    const uri = params?.textDocument?.uri;
    const text = docs.get(uri);
    let edits = [];
    if (text !== undefined && text.length > 0) {
      const [srcPtr, srcLen] = writeWasmUtf8(text);
      const len = inst.exports.lsp_format(srcPtr, srcLen);
      const formatted = readResStr(len);
      if (formatted) {
        const endPos = byteOffsetToPos(text, srcLen);
        edits = [
          {
            range: { start: { line: 0, character: 0 }, end: endPos },
            newText: formatted,
          },
        ];
      }
    }
    sendMsg({ jsonrpc: "2.0", id, result: edits });
    return;
  }

  if (method === "textDocument/inlayHint") {
    const uri = params?.textDocument?.uri;
    const text = docs.get(uri);
    let hints = [];
    if (text !== undefined && typeof inst.exports.lsp_inlay_hints === "function") {
      const [srcPtr, srcLen] = writeWasmUtf8(text);
      const len = inst.exports.lsp_inlay_hints(srcPtr, srcLen);
      const raw = parseJsonSafe(readResStr(len), []);
      if (Array.isArray(raw)) {
        const reqRange = params?.range;
        hints = raw
          .map((h) => {
            const pos =
              h.position ??
              (h.offset !== undefined
                ? byteOffsetToPos(text, h.offset)
                : { line: Math.max(0, h.line ?? 0), character: Math.max(0, h.character ?? 0) });
            return {
              position: pos,
              label: h.label ?? "",
              kind: h.kind ?? 1,
            };
          })
          .filter((h) => {
            if (!reqRange) return true;
            return h.position.line >= reqRange.start.line && h.position.line <= reqRange.end.line;
          });
      }
    }
    sendMsg({ jsonrpc: "2.0", id, result: hints });
    return;
  }

  if (method === "workspace/symbol") {
    let symbols = [];
    if (typeof inst.exports.lsp_ws_symbols === "function" && ensureWsSynced()) {
      const query = params?.query ?? "";
      const [qPtr, qLen] = writeWasmUtf8(query);
      const len = inst.exports.lsp_ws_symbols(qPtr, qLen);
      const raw = parseJsonSafe(readResStr(len), []);
      if (Array.isArray(raw)) {
        for (const r of raw) {
          const targetUri = wsUris[r.docIdx];
          const docText = targetUri ? docs.get(targetUri) : undefined;
          if (!targetUri || docText === undefined) continue;
          const sName = r.name || r.qname || "";
          const qName = r.qname || sName;
          const item = {
            name: sName,
            kind: r.kind || 13,
            location: {
              uri: targetUri,
              range: {
                start: byteOffsetToPos(docText, r.start ?? 0),
                end: byteOffsetToPos(docText, Math.max(r.start ?? 0, r.end ?? r.start ?? 0)),
              },
            },
          };
          if (qName && sName && qName !== sName && qName.endsWith("::" + sName)) {
            item.containerName = qName.slice(0, qName.length - sName.length - 2);
          }
          symbols.push(item);
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id, result: symbols });
    return;
  }

  if (method === "textDocument/semanticTokens/full") {
    const uri = params?.textDocument?.uri;
    const text = docs.get(uri);
    let data = [];
    if (text !== undefined && text.length > 0 && typeof inst.exports.lsp_semantic_tokens === "function") {
      const [srcPtr, srcLen] = writeWasmUtf8(text);
      const len = inst.exports.lsp_semantic_tokens(srcPtr, srcLen);
      const raw = parseJsonSafe(readResStr(len), []);
      if (Array.isArray(raw)) data = raw;
    }
    sendMsg({ jsonrpc: "2.0", id, result: { data } });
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
