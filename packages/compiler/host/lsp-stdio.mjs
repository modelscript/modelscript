#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Persistent Incremental JSON-RPC 2.0 Stdio Language Server (LSP) wrapping `dist/msx-lsp-tblb.wasm`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyProjectionEdits, buildProjection, handleRuntimeCommand } from "./lsp-projection.mjs";
import { analyzeFilesParallel, createCancelToken } from "./query-pool.mjs";

const pkgDir = path.resolve(import.meta.dirname, "..");
const tblbWasmPath = path.join(pkgDir, "dist", "msx-lsp-tblb.wasm");
const lspWasmPath = fs.existsSync(tblbWasmPath) ? tblbWasmPath : path.join(pkgDir, "dist", "msx-lsp.wasm");
const fmtWasmPath = path.join(pkgDir, "dist", "dsl_unparser.wasm");
const enc = new TextEncoder();
const dec = new TextDecoder();

const SEMANTIC_TOKEN_TYPES = [
  "keyword",
  "type",
  "function",
  "variable",
  "struct",
  "number",
  "string",
  "comment",
  "operator",
];

let cachedLspMod = null;
let cachedFmtMod = null;
let persistentInst = null;
let persistentMem = null;
let curStdout = "";
let curStderr = "";
let suppressExit = false;
let currentBaseDir = pkgDir;
let virtualReadText = null;

const docs = new Map(); // uri -> { text, version, analysis, diagnostics }
const importedCache = new Map(); // absPath -> { mtimeMs, text, analysis, diagnostics }
const uriFileIds = new Map();
let nextFileId = 1;
let cacheFilePath = process.env.MSX_LSP_CACHE ? path.resolve(pkgDir, process.env.MSX_LSP_CACHE) : null;
let snapshotHydrated = false;
let activePrewarmCancel = null;

function getFileId(key) {
  let id = uriFileIds.get(key);
  if (!id) {
    id = nextFileId++;
    uriFileIds.set(key, id);
  }
  return id;
}

class ExitSignal {
  constructor(code) {
    this.code = code;
  }
}

async function ensurePersistentLsp() {
  if (!cachedLspMod) {
    cachedLspMod = await WebAssembly.compile(fs.readFileSync(lspWasmPath));
  }
  const tooLarge = persistentMem && persistentMem.buffer.byteLength > 32 * 1024 * 1024;
  if (!persistentInst || tooLarge) {
    persistentInst = await WebAssembly.instantiate(cachedLspMod, {
      env: {
        host_print(p, l) {
          curStdout += dec.decode(new Uint8Array(persistentMem.buffer, p, l));
        },
        host_eprint(p, l) {
          curStderr += dec.decode(new Uint8Array(persistentMem.buffer, p, l));
        },
        host_read_file(pp, pl, op, ml) {
          const reqPath = dec.decode(new Uint8Array(persistentMem.buffer, pp, pl));
          let data = reqPath === "__lsp_mem__.ms" && virtualReadText ? enc.encode(virtualReadText) : null;
          if (!data) {
            const p1 = path.resolve(currentBaseDir, reqPath);
            const p2 = path.join(pkgDir, reqPath);
            if (fs.existsSync(p1)) data = fs.readFileSync(p1);
            else if (fs.existsSync(p2)) data = fs.readFileSync(p2);
          }
          if (!data) return -1;
          const n = Math.min(data.length, ml);
          new Uint8Array(persistentMem.buffer, op, n).set(data.subarray(0, n));
          return n;
        },
        host_write_file() {
          return 0;
        },
        host_arg_count() {
          return 1;
        },
        host_arg_get(i, op, ml) {
          if (i !== 0) return -1;
          const b = enc.encode("__lsp_mem__.ms");
          const n = Math.min(b.length, ml);
          new Uint8Array(persistentMem.buffer, op, n).set(b.subarray(0, n));
          return n;
        },
        host_exit(c) {
          if (suppressExit) return;
          throw new ExitSignal(c);
        },
      },
    });
    persistentMem = persistentInst.exports.memory;
    snapshotHydrated = false;
  }
  if (
    !snapshotHydrated &&
    cacheFilePath &&
    fs.existsSync(cacheFilePath) &&
    typeof persistentInst.exports.lspLoadSnapshot === "function"
  ) {
    try {
      const snap = fs.readFileSync(cacheFilePath);
      if (snap.length >= 40) {
        const sp = persistentInst.exports.lspAlloc(snap.length + 16);
        new Uint8Array(persistentMem.buffer).set(snap, sp);
        persistentInst.exports.lspLoadSnapshot(sp, snap.length);
      }
    } catch {}
    snapshotHydrated = true;
  }
  return persistentInst;
}

function parseStderrDiagnostics(stderrText) {
  const diagnostics = [];
  for (const line of stderrText.split(/\r?\n/)) {
    const m = line.match(/^(\d+):(\d+)(?:-(\d+):(\d+))?:\s*(error|warning):\s*(.*)$/);
    if (m) {
      const sl = Math.max(0, parseInt(m[1], 10) - 1);
      const sc = Math.max(0, parseInt(m[2], 10) - 1);
      const el = m[3] ? Math.max(0, parseInt(m[3], 10) - 1) : sl;
      const ec = m[4] ? Math.max(0, parseInt(m[4], 10) - 1) : sc + 1;
      diagnostics.push({
        range: { start: { line: sl, character: sc }, end: { line: el, character: ec } },
        severity: m[5] === "warning" ? 2 : 1,
        source: "modelscript-lsp",
        message: m[6] || "Syntax or type error",
      });
    }
  }
  return diagnostics;
}

async function runAnalysisRaw(text, baseDir = pkgDir, fileId = 1, durability = 0) {
  const inst = await ensurePersistentLsp();
  curStdout = "";
  curStderr = "";
  currentBaseDir = baseDir || pkgDir;
  virtualReadText = text;
  const srcBytes = enc.encode(text);

  suppressExit = true;
  try {
    if (typeof inst.exports.lspAlloc === "function" && typeof inst.exports.lspAnalyzeFile === "function") {
      const ptr = inst.exports.lspAlloc(srcBytes.length + 1);
      new Uint8Array(persistentMem.buffer, ptr, srcBytes.length).set(srcBytes);
      new Uint8Array(persistentMem.buffer, ptr + srcBytes.length, 1)[0] = 0;
      inst.exports.lspAnalyzeFile(fileId, ptr, srcBytes.length, durability);
    } else if (typeof inst.exports.lspAlloc === "function" && typeof inst.exports.lspAnalyzeBuf === "function") {
      const ptr = inst.exports.lspAlloc(srcBytes.length + 1);
      new Uint8Array(persistentMem.buffer, ptr, srcBytes.length).set(srcBytes);
      new Uint8Array(persistentMem.buffer, ptr + srcBytes.length, 1)[0] = 0;
      inst.exports.lspAnalyzeBuf(ptr, srcBytes.length);
    } else if (typeof inst.exports.main === "function") {
      inst.exports.main();
    }
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  } finally {
    suppressExit = false;
    virtualReadText = null;
  }

  let analysis = {
    symbols: [],
    locals: [],
    imports: [],
    foldingRanges: [],
    references: {},
    inlayHints: [],
    semanticTokens: [],
    completions: [],
  };
  try {
    const parsed = JSON.parse(curStdout || "{}");
    analysis = { ...analysis, ...parsed };
  } catch {}

  const diagnostics = parseStderrDiagnostics(curStderr);
  return { analysis, diagnostics };
}

async function analyzeWithWasm(uri, text, version = 0) {
  let baseDir = pkgDir;
  try {
    if (uri.startsWith("file://")) baseDir = path.dirname(fileURLToPath(uri));
  } catch {}
  const prevDoc = docs.get(uri);
  if (prevDoc && prevDoc.text === text) {
    prevDoc.version = version;
    return prevDoc.diagnostics;
  }
  const fileId = getFileId(uri);
  const { analysis, diagnostics } = await runAnalysisRaw(text, baseDir, fileId, 0);
  docs.set(uri, { text, version, analysis, diagnostics });
  return diagnostics;
}

async function analyzeImportedFile(absPath) {
  if (!fs.existsSync(absPath)) return null;
  const stat = fs.statSync(absPath);
  const fileUri = pathToFileURL(absPath).href;
  const openDoc = docs.get(fileUri);
  if (openDoc) return openDoc.analysis;
  const cached = importedCache.get(absPath);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.analysis;
  const text = fs.readFileSync(absPath, "utf8");
  const { analysis, diagnostics } = await runAnalysisRaw(text, path.dirname(absPath), getFileId(fileUri), 2);
  importedCache.set(absPath, { mtimeMs: stat.mtimeMs, text, analysis, diagnostics });
  return analysis;
}

function offsetAt(text, pos) {
  let ln = 0;
  let i = 0;
  while (i < text.length && ln < pos.line) {
    if (text.charCodeAt(i) === 10) ln += 1;
    i += 1;
  }
  return Math.min(text.length, i + Math.max(0, pos.character));
}

function applyContentChanges(text, contentChanges) {
  let cur = text ?? "";
  for (const chg of contentChanges || []) {
    if (chg.range && chg.range.start && chg.range.end) {
      const s = offsetAt(cur, chg.range.start);
      const e = offsetAt(cur, chg.range.end);
      cur = cur.slice(0, s) + (chg.text ?? "") + cur.slice(e);
    } else if (typeof chg.text === "string") {
      cur = chg.text;
    }
  }
  return cur;
}

const IDENT_CHAR_RE = /[\p{L}\p{N}_\u064B-\u065F\u0670\u200C\u200D]/u;
const DOT_RECV_RE = /([\p{L}_][\p{L}\p{N}_\u064B-\u065F\u0670\u200C\u200D]*)\.$/u;
const DOT_PREFIX_RE =
  /([\p{L}_][\p{L}\p{N}_\u064B-\u065F\u0670\u200C\u200D]*)\.([\p{L}\p{N}_\u064B-\u065F\u0670\u200C\u200D]*)$/u;

function wordInfoAt(text, line, char) {
  const lines = text.split(/\r?\n/);
  const ln = lines[line] || "";
  let s = Math.min(char, ln.length);
  while (s > 0 && IDENT_CHAR_RE.test(ln[s - 1])) s--;
  let e = Math.min(char, ln.length);
  while (e < ln.length && IDENT_CHAR_RE.test(ln[e])) e++;
  const word = ln.slice(s, e);
  const beforeWord = ln.slice(0, s);
  const dotMatch = beforeWord.match(DOT_RECV_RE);
  const dotPrefix = ln.slice(0, Math.min(char, ln.length)).match(DOT_PREFIX_RE);
  return {
    word,
    lineText: ln,
    receiver: dotMatch ? dotMatch[1] : null,
    dotCompletionReceiver: dotPrefix ? dotPrefix[1] : null,
    dotCompletionPrefix: dotPrefix ? dotPrefix[2] : "",
  };
}

function unwrapTypeName(ty) {
  if (!ty || typeof ty !== "string") return "";
  const m = ty.match(/^ptr<(.+)>$/);
  return m ? m[1] : ty;
}

function findLocalInScope(analysis, name, line1) {
  const locals = (analysis?.locals || []).filter((l) => l.name === name && line1 >= l.startLine && line1 <= l.endLine);
  if (locals.length === 0) return null;
  locals.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine));
  return locals[0];
}

function resolveTypeOfIdent(analysis, name, line1) {
  const loc = findLocalInScope(analysis, name, line1);
  if (loc) return loc.type;
  const sym = (analysis?.symbols || []).find((s) => s.name === name);
  return sym ? sym.returnType || sym.detail || "" : "";
}

function findStructSym(analysis, typeName) {
  const clean = unwrapTypeName(typeName);
  if (!clean) return null;
  return (
    (analysis?.symbols || []).find(
      (s) => (s.kind === "struct" || s.kind === "entity" || s.kind === "meta") && s.name === clean,
    ) || null
  );
}

function range1To0(line1, col1, len) {
  const l = Math.max(0, (line1 || 1) - 1);
  const c = Math.max(0, (col1 || 1) - 1);
  return { start: { line: l, character: c }, end: { line: l, character: c + Math.max(1, len || 1) } };
}

function signatureCallAt(lineText, char) {
  const prefix = lineText.slice(0, Math.min(char, lineText.length));
  let depth = 0;
  let commas = 0;
  for (let i = prefix.length - 1; i >= 0; i--) {
    const ch = prefix[i];
    if (ch === ")") depth += 1;
    else if (ch === "(") {
      if (depth === 0) {
        const m = prefix.slice(0, i).match(/([a-zA-Z_][a-zA-Z0-9_]*)\s*$/);
        if (!m) return null;
        return { callee: m[1], activeParameter: commas };
      }
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      commas += 1;
    }
  }
  return null;
}

async function formatWithUnparser(text) {
  if (!fs.existsSync(fmtWasmPath)) return null;
  if (!cachedFmtMod) {
    cachedFmtMod = await WebAssembly.compile(fs.readFileSync(fmtWasmPath));
  }
  const srcBytes = enc.encode(text);
  let fMem = null;
  let out = "";
  const inst = await WebAssembly.instantiate(cachedFmtMod, {
    env: {
      host_print(p, l) {
        out += dec.decode(new Uint8Array(fMem.buffer, p, l));
      },
      host_eprint() {},
      host_read_file(pp, pl, op, ml) {
        const reqPath = dec.decode(new Uint8Array(fMem.buffer, pp, pl));
        if (reqPath !== "main.ms") return -1;
        const n = Math.min(srcBytes.length, ml);
        new Uint8Array(fMem.buffer, op, n).set(srcBytes.subarray(0, n));
        return n;
      },
      host_write_file() {
        return 0;
      },
      host_arg_count() {
        return 1;
      },
      host_arg_get(i, op, ml) {
        if (i !== 0) return -1;
        const b = enc.encode("main.ms");
        const n = Math.min(b.length, ml);
        new Uint8Array(fMem.buffer, op, n).set(b.subarray(0, n));
        return n;
      },
      host_exit(c) {
        throw new ExitSignal(c);
      },
    },
  });
  fMem = inst.exports.memory;
  try {
    if (typeof inst.exports.main === "function") inst.exports.main();
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  }
  return out || null;
}

async function resolveImportedSymbol(uri, analysis, name) {
  if (!uri.startsWith("file://") || !name) return null;
  let docDir;
  try {
    docDir = path.dirname(fileURLToPath(uri));
  } catch {
    return null;
  }
  for (const imp of analysis?.imports || []) {
    if (!imp.path) continue;
    const raw = imp.path.endsWith(".ms") ? imp.path : `${imp.path}.ms`;
    const candidate = path.resolve(docDir, raw);
    const impAnalysis = await analyzeImportedFile(candidate);
    if (!impAnalysis) continue;
    const targetSym = (impAnalysis.symbols || []).find((s) => s.name === name);
    if (targetSym) {
      return { uri: pathToFileURL(candidate).href, sym: targetSym };
    }
  }
  return null;
}

function findIdentRangesInText(text, word) {
  if (!text || !word) return [];
  const ranges = [];
  const lines = text.split(/\r?\n/);
  const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b`, "g");
  for (let li = 0; li < lines.length; li++) {
    const ln = lines[li];
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(ln)) !== null) {
      ranges.push({
        start: { line: li, character: m.index },
        end: { line: li, character: m.index + word.length },
      });
    }
  }
  return ranges;
}

function collectWorkspaceEntries() {
  const map = new Map();
  for (const [absPath, c] of importedCache.entries()) {
    const u = pathToFileURL(absPath).href;
    map.set(u, { text: c.text, analysis: c.analysis });
  }
  for (const [u, d] of docs.entries()) {
    map.set(u, { text: d.text, analysis: d.analysis });
  }
  return map;
}

function dedupRanges(ranges) {
  const seen = new Set();
  const out = [];
  for (const r of ranges) {
    const key = `${r.start.line}:${r.start.character}:${r.end.character}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

function sendMsg(obj) {
  const body = JSON.stringify(obj);
  const len = Buffer.byteLength(body, "utf8");
  process.stdout.write(`Content-Length: ${len}\r\n\r\n${body}`);
}

async function prewarmFilesParallel(fileList, maxWorkers = 2) {
  const inst = await ensurePersistentLsp();
  if (!Array.isArray(fileList) || fileList.length === 0) return { warmed: 0, cancelled: false };
  const tasks = [];
  for (const raw of fileList) {
    const absPath = raw.startsWith("file://") ? fileURLToPath(raw) : path.resolve(pkgDir, raw);
    if (!fs.existsSync(absPath)) continue;
    const uri = pathToFileURL(absPath).href;
    if (docs.has(uri)) continue;
    const text = fs.readFileSync(absPath, "utf8");
    tasks.push({ fileId: getFileId(uri), uri, absPath, text, durability: 0, mtimeMs: fs.statSync(absPath).mtimeMs });
  }
  if (tasks.length === 0) return { warmed: 0, cancelled: false };

  let curSnap = null;
  if (typeof inst.exports.lspSaveSnapshot === "function") {
    const cap = 524288;
    const sp = inst.exports.lspAlloc(cap);
    const n = inst.exports.lspSaveSnapshot(sp, cap);
    if (n > 40) curSnap = Buffer.from(new Uint8Array(persistentMem.buffer, sp, n));
  }
  if (activePrewarmCancel) activePrewarmCancel.cancel();
  const cancelToken = createCancelToken();
  activePrewarmCancel = cancelToken;

  const batches = await analyzeFilesParallel(lspWasmPath, curSnap, tasks, maxWorkers, cancelToken.sab);
  let warmed = 0;
  let cancelled = false;
  for (const b of batches) {
    if (b.cancelled) {
      cancelled = true;
      continue;
    }
    if (b.snapshotBytes && typeof inst.exports.lspMergeSnapshot === "function") {
      const sb = Buffer.from(b.snapshotBytes);
      const sp = inst.exports.lspAlloc(sb.length + 16);
      new Uint8Array(persistentMem.buffer).set(sb, sp);
      inst.exports.lspMergeSnapshot(sp, sb.length);
    }
    for (const r of b.results || []) {
      const task = tasks.find((t) => t.fileId === r.fileId);
      if (!task || !r.json) continue;
      const diags = parseStderrDiagnostics(r.stderr || "");
      importedCache.set(task.absPath, { mtimeMs: task.mtimeMs, text: task.text, analysis: r.json, diagnostics: diags });
      warmed += 1;
    }
  }
  if (activePrewarmCancel === cancelToken) activePrewarmCancel = null;
  return { warmed, cancelled };
}

async function handleRpc(msg) {
  if (msg.method === "initialize") {
    const initCache = msg.params?.initializationOptions?.cacheFile;
    if (typeof initCache === "string" && initCache.length > 0) {
      cacheFilePath = path.resolve(pkgDir, initCache);
    }
    const prewarmFiles = msg.params?.initializationOptions?.prewarmFiles;
    if (Array.isArray(prewarmFiles) && prewarmFiles.length > 0) {
      await prewarmFilesParallel(prewarmFiles, msg.params?.initializationOptions?.prewarmWorkers ?? 2);
    }
    sendMsg({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 2,
          documentSymbolProvider: true,
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          foldingRangeProvider: true,
          inlayHintProvider: true,
          completionProvider: { triggerCharacters: ["."] },
          signatureHelpProvider: { triggerCharacters: ["(", ","] },
          renameProvider: true,
          workspaceSymbolProvider: true,
          documentFormattingProvider: true,
          semanticTokensProvider: {
            legend: { tokenTypes: SEMANTIC_TOKEN_TYPES, tokenModifiers: [] },
            full: true,
          },
          experimental: {
            modelscriptProjectionProvider: true,
          },
        },
        serverInfo: { name: "modelscript-lsp", version: "0.2.0" },
      },
    });
  } else if (msg.method === "shutdown") {
    if (cacheFilePath && persistentInst && typeof persistentInst.exports.lspSaveSnapshot === "function") {
      try {
        const cap = 262144;
        const sp = persistentInst.exports.lspAlloc(cap);
        const written = persistentInst.exports.lspSaveSnapshot(sp, cap);
        if (written > 40) {
          fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
          fs.writeFileSync(cacheFilePath, Buffer.from(new Uint8Array(persistentMem.buffer, sp, written)));
        }
      } catch {}
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: null });
  } else if (msg.method === "exit") {
    process.exit(0);
  } else if (msg.method === "textDocument/didOpen") {
    const { uri, text, version } = msg.params.textDocument;
    const diagnostics = await analyzeWithWasm(uri, text, version ?? 0);
    sendMsg({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
  } else if (msg.method === "textDocument/didChange") {
    if (activePrewarmCancel) activePrewarmCancel.cancel();
    const uri = msg.params.textDocument.uri;
    const prevDoc = docs.get(uri);
    const prevSigAt = prevDoc?.analysis?.query?.sigChangedAt ?? 0;
    const text = applyContentChanges(prevDoc?.text ?? "", msg.params.contentChanges);
    const version = msg.params.textDocument.version ?? 0;
    const diagnostics = await analyzeWithWasm(uri, text, version);
    sendMsg({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
    // If exported signatures changed (not backdated), re-publish diagnostics for importing open docs
    const newSigAt = docs.get(uri)?.analysis?.query?.sigChangedAt ?? 0;
    sendMsg({
      jsonrpc: "2.0",
      method: "modelscript/projectionInvalidated",
      params: { uri, version, backdatedSemantic: newSigAt === prevSigAt },
    });
    if (newSigAt > prevSigAt && uri.startsWith("file://")) {
      const changedPath = fileURLToPath(uri);
      for (const [otherUri, otherDoc] of docs.entries()) {
        if (otherUri === uri || !otherUri.startsWith("file://")) continue;
        const otherDir = path.dirname(fileURLToPath(otherUri));
        const depends = (otherDoc.analysis?.imports || []).some((imp) => {
          const raw = imp.path?.endsWith(".ms") ? imp.path : `${imp.path}.ms`;
          return imp.path && path.resolve(otherDir, raw) === changedPath;
        });
        if (depends) {
          const depDiags = await analyzeWithWasm(otherUri, otherDoc.text, otherDoc.version);
          sendMsg({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: { uri: otherUri, diagnostics: depDiags },
          });
        }
      }
    }
  } else if (msg.method === "textDocument/didClose") {
    const closeUri = msg.params.textDocument.uri;
    const closeId = uriFileIds.get(closeUri);
    if (closeId && persistentInst && typeof persistentInst.exports.lspDisposeFile === "function") {
      persistentInst.exports.lspDisposeFile(closeId);
    }
    docs.delete(closeUri);
    uriFileIds.delete(closeUri);
  } else if (msg.method === "textDocument/documentSymbol") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const syms = (doc?.analysis?.symbols || []).map((s) => ({
      name: s.name,
      detail: s.signature || s.detail,
      kind: s.kind === "fn" ? 12 : s.kind === "struct" || s.kind === "entity" ? 23 : 13,
      location: { uri, range: range1To0(s.line, s.col, s.name.length) },
    }));
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: syms });
  } else if (msg.method === "textDocument/hover") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    let result = null;
    if (doc) {
      const { word, receiver } = wordInfoAt(doc.text, pos.line, pos.character);
      const line1 = pos.line + 1;
      if (receiver && word) {
        const recvTy = resolveTypeOfIdent(doc.analysis, receiver, line1);
        const stSym = findStructSym(doc.analysis, recvTy);
        const fld = (stSym?.fields || []).find((f) => f.name === word);
        if (fld) {
          result = {
            contents: { kind: "markdown", value: `\`\`\`modelscript\n${stSym.name}.${fld.name}: ${fld.type}\n\`\`\`` },
          };
        }
      }
      if (!result && word) {
        const loc = findLocalInScope(doc.analysis, word, line1);
        if (loc) {
          result = {
            contents: { kind: "markdown", value: `\`\`\`modelscript\n(${loc.kind}) ${loc.name}: ${loc.type}\n\`\`\`` },
          };
        }
      }
      if (!result && word) {
        const sym = (doc.analysis?.symbols || []).find((s) => s.name === word);
        if (sym) {
          const sig = sym.signature || `${sym.kind} ${sym.name}: ${sym.detail}`;
          result = { contents: { kind: "markdown", value: `\`\`\`modelscript\n${sig}\n\`\`\`` } };
        }
      }
      if (!result && word) {
        const impHit = await resolveImportedSymbol(uri, doc.analysis, word);
        if (impHit) {
          const sig = impHit.sym.signature || `${impHit.sym.kind} ${impHit.sym.name}: ${impHit.sym.detail}`;
          result = { contents: { kind: "markdown", value: `\`\`\`modelscript\n${sig}\n\`\`\`` } };
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.method === "textDocument/definition") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    let result = null;
    if (doc) {
      const { word, receiver } = wordInfoAt(doc.text, pos.line, pos.character);
      const line1 = pos.line + 1;
      if (receiver && word) {
        const recvTy = resolveTypeOfIdent(doc.analysis, receiver, line1);
        const stSym = findStructSym(doc.analysis, recvTy);
        const fld = (stSym?.fields || []).find((f) => f.name === word);
        if (fld) result = { uri, range: range1To0(fld.line, fld.col, fld.name.length) };
      }
      if (!result && word) {
        const loc = findLocalInScope(doc.analysis, word, line1);
        if (loc) result = { uri, range: range1To0(loc.line, loc.col, loc.name.length) };
      }
      if (!result && word) {
        const sym = (doc.analysis?.symbols || []).find((s) => s.name === word);
        if (sym) result = { uri, range: range1To0(sym.line, sym.col, sym.name.length) };
      }
      if (!result && word) {
        const impHit = await resolveImportedSymbol(uri, doc.analysis, word);
        if (impHit) {
          result = { uri: impHit.uri, range: range1To0(impHit.sym.line, impHit.sym.col, impHit.sym.name.length) };
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.method === "workspace/symbol") {
    const query = String(msg.params?.query || "").toLowerCase();
    const out = [];
    for (const [docUri, entry] of collectWorkspaceEntries().entries()) {
      for (const s of entry.analysis?.symbols || []) {
        if (query && !s.name.toLowerCase().includes(query)) continue;
        out.push({
          name: s.name,
          kind: s.kind === "fn" ? 12 : s.kind === "struct" || s.kind === "entity" ? 23 : 13,
          location: { uri: docUri, range: range1To0(s.line, s.col, s.name.length) },
        });
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: out });
  } else if (msg.method === "textDocument/references") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    let locs = [];
    if (doc) {
      const { word } = wordInfoAt(doc.text, pos.line, pos.character);
      const line1 = pos.line + 1;
      const loc = findLocalInScope(doc.analysis, word, line1);
      if (loc) {
        let refs = (doc.analysis?.references || {})[word] || [];
        refs = refs.filter((r) => r.line >= loc.startLine && r.line <= loc.endLine);
        locs = refs.map((r) => ({
          uri,
          range: range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + word.length) - r.col)),
        }));
      } else if (word) {
        for (const [docUri, entry] of collectWorkspaceEntries().entries()) {
          const cstRefs = (entry.analysis?.references || {})[word] || [];
          const ranges =
            cstRefs.length > 0
              ? cstRefs.map((r) => range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + word.length) - r.col)))
              : findIdentRangesInText(entry.text, word);
          for (const range of dedupRanges(ranges)) {
            locs.push({ uri: docUri, range });
          }
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: locs });
  } else if (msg.method === "textDocument/foldingRange") {
    const doc = docs.get(msg.params.textDocument.uri);
    const ranges = (doc?.analysis?.foldingRanges || []).map((r) => ({
      startLine: Math.max(0, r.startLine - 1),
      endLine: Math.max(0, r.endLine - 1),
      kind: "region",
    }));
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: ranges });
  } else if (msg.method === "textDocument/inlayHint") {
    const doc = docs.get(msg.params.textDocument.uri);
    const reqRange = msg.params.range;
    const hints = (doc?.analysis?.inlayHints || [])
      .filter((h) => {
        if (!reqRange) return true;
        const l0 = Math.max(0, h.line - 1);
        return l0 >= reqRange.start.line && l0 <= reqRange.end.line;
      })
      .map((h) => ({
        position: { line: Math.max(0, h.line - 1), character: Math.max(0, h.col - 1) },
        label: h.label,
        kind: 1,
      }));
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: hints });
  } else if (msg.method === "textDocument/completion") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    let items = [];
    if (doc) {
      const { dotCompletionReceiver, dotCompletionPrefix } = wordInfoAt(doc.text, pos.line, pos.character);
      const line1 = pos.line + 1;
      if (dotCompletionReceiver) {
        const recvTy = resolveTypeOfIdent(doc.analysis, dotCompletionReceiver, line1);
        const stSym = findStructSym(doc.analysis, recvTy);
        items = (stSym?.fields || [])
          .filter((f) => !dotCompletionPrefix || f.name.startsWith(dotCompletionPrefix))
          .map((f) => ({ label: f.name, kind: 5, detail: f.type }));
      } else {
        const inScopeLocals = (doc.analysis?.locals || []).filter((l) => line1 >= l.startLine && line1 <= l.endLine);
        items = [
          ...inScopeLocals.map((l) => ({ label: l.name, kind: 6, detail: l.type })),
          ...(doc.analysis?.symbols || []).map((s) => ({
            label: s.name,
            kind: s.kind === "fn" ? 3 : s.kind === "struct" || s.kind === "entity" ? 22 : 6,
            detail: s.signature || s.detail,
          })),
          ...(doc.analysis?.completions || []).map((c) => ({ label: c, kind: 14 })),
        ];
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: items });
  } else if (msg.method === "textDocument/signatureHelp") {
    const doc = docs.get(msg.params.textDocument.uri);
    const pos = msg.params.position;
    let result = null;
    if (doc) {
      const lines = doc.text.split(/\r?\n/);
      const callInfo = signatureCallAt(lines[pos.line] || "", pos.character);
      if (callInfo) {
        const sym = (doc.analysis?.symbols || []).find((s) => s.kind === "fn" && s.name === callInfo.callee);
        if (sym) {
          result = {
            signatures: [
              {
                label: sym.signature || `${sym.name}(...)`,
                parameters: (sym.paramDetails || []).map((p) => ({ label: `${p.name}: ${p.type}` })),
              },
            ],
            activeSignature: 0,
            activeParameter: callInfo.activeParameter,
          };
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.method === "textDocument/rename") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    const newName = msg.params.newName;
    let result = null;
    if (doc && typeof newName === "string") {
      const { word } = wordInfoAt(doc.text, pos.line, pos.character);
      const line1 = pos.line + 1;
      const loc = findLocalInScope(doc.analysis, word, line1);
      const changes = {};
      if (loc) {
        let refs = (doc.analysis?.references || {})[word] || [];
        refs = refs.filter((r) => r.line >= loc.startLine && r.line <= loc.endLine);
        const edits = dedupRanges(
          refs.map((r) => range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + word.length) - r.col))),
        ).map((range) => ({ range, newText: newName }));
        if (edits.length > 0) changes[uri] = edits;
      } else if (word) {
        for (const [docUri, entry] of collectWorkspaceEntries().entries()) {
          const cstRefs = (entry.analysis?.references || {})[word] || [];
          const ranges =
            cstRefs.length > 0
              ? cstRefs.map((r) => range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + word.length) - r.col)))
              : findIdentRangesInText(entry.text, word);
          const edits = dedupRanges(ranges).map((range) => ({ range, newText: newName }));
          if (edits.length > 0) changes[docUri] = edits;
        }
      }
      if (Object.keys(changes).length > 0) result = { changes };
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.method === "textDocument/formatting") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    let edits = [];
    if (doc) {
      const formatted = await formatWithUnparser(doc.text);
      if (typeof formatted === "string" && formatted.length > 0) {
        const lines = doc.text.split(/\r?\n/);
        const lastLine = Math.max(0, lines.length - 1);
        const lastChar = (lines[lastLine] || "").length;
        edits = [
          {
            range: { start: { line: 0, character: 0 }, end: { line: lastLine, character: lastChar } },
            newText: formatted,
          },
        ];
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: edits });
  } else if (msg.method === "workspace/prewarm") {
    const files = msg.params?.files || [];
    const maxWorkers = msg.params?.maxWorkers ?? 2;
    const res = await prewarmFilesParallel(files, maxWorkers);
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: res });
  } else if (msg.method === "textDocument/semanticTokens/full") {
    const doc = docs.get(msg.params.textDocument.uri);
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: { data: doc?.analysis?.semanticTokens || [] } });
  } else if (msg.method === "modelscript/getProjection") {
    const p = msg.params || {};
    const uri = p.uri || p.textDocument?.uri;
    const doc = docs.get(uri);
    const result = doc
      ? buildProjection({
          uri,
          text: doc.text,
          version: doc.version,
          languageId: p.languageId,
          views: p.views,
          params: p.params,
          analysis: doc.analysis,
          sidecarLayout: p.sidecarLayout,
        })
      : null;
    sendMsg({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.method === "modelscript/applyProjectionEdits") {
    const p = msg.params || {};
    const uri = p.uri || p.textDocument?.uri;
    const doc = docs.get(uri);
    const result = doc
      ? applyProjectionEdits({
          uri,
          text: doc.text,
          version: doc.version,
          expectedVersion: p.version,
          seq: p.seq ?? 0,
          ops: p.ops || [],
          languageId: p.languageId,
          targetMode: p.targetMode,
          sidecarLayout: p.sidecarLayout,
          getDocText: (targetUri) => docs.get(targetUri)?.text,
        })
      : { seq: p.seq ?? 0, changes: {}, rejected: [{ opIndex: 0, code: "DOC_NOT_OPEN", uri }] };
    sendMsg({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.method === "modelscript/runtimeCommand") {
    const p = msg.params || {};
    const result = handleRuntimeCommand({
      uri: p.uri || p.textDocument?.uri,
      command: p.command,
      payload: p.payload,
    });
    sendMsg({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.id !== undefined) {
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: null });
  }
}

let buf = Buffer.alloc(0);
let rpcQueue = Promise.resolve();
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const hdr = buf.subarray(0, sep).toString("ascii");
    const m = hdr.match(/Content-Length:\s*(\d+)/i);
    if (!m) {
      buf = buf.subarray(sep + 4);
      continue;
    }
    const len = parseInt(m[1], 10);
    if (buf.length < sep + 4 + len) break;
    const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
    buf = buf.subarray(sep + 4 + len);
    const parsed = JSON.parse(body);
    rpcQueue = rpcQueue.then(() => handleRpc(parsed));
  }
});
