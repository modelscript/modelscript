#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Persistent Incremental JSON-RPC 2.0 Stdio Language Server (LSP) wrapping `dist/msx-lsp-tblb.wasm`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyProjectionEdits, buildProjection, handleRuntimeCommand } from "./lsp-projection.mjs";
import { analyzeFilesParallel, createCancelToken } from "./query-pool.mjs";

const pkgDir = fs.existsSync(path.join(process.cwd(), "dist"))
  ? process.cwd()
  : path.resolve(import.meta.dirname, "..");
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
const extLangInsts = new Map(); // wasmRel -> WebAssembly.Instance
let nextFileId = 1;
let cacheFilePath = process.env.MSX_LSP_CACHE ? path.resolve(pkgDir, process.env.MSX_LSP_CACHE) : null;
let snapshotHydrated = false;
let activePrewarmCancel = null;

const POLYGLOT_EXTS = [".mo", ".sysml", ".kerml", ".raw", ".dyr", ".pscx"];

const EXT_LANG_SPECS = {
  ".raw": { wasmRel: "dist/psse_lang.wasm", fmt: "raw" },
  ".rawx": { wasmRel: "dist/psse_lang.wasm", fmt: "rawx" },
  ".dyr": { wasmRel: "dist/psse_lang.wasm", fmt: "dyr" },
  ".con": { wasmRel: "dist/psse_lang.wasm", fmt: "con" },
  ".seq": { wasmRel: "dist/psse_lang.wasm", fmt: "seq" },
  ".pscx": { wasmRel: "dist/pscad_lang.wasm", fmt: "pscx" },
  ".psc": { wasmRel: "dist/pscad_lang.wasm", fmt: "psc" },
};

function getExternalLangSpec(uri) {
  if (typeof uri !== "string" || !uri) return null;
  const clean = uri.split(/[?#]/)[0];
  const ext = path.extname(clean).toLowerCase();
  return EXT_LANG_SPECS[ext] || null;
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

async function ensureExtLangInst(wasmRel) {
  let inst = extLangInsts.get(wasmRel);
  if (inst) return inst;
  const absWasm = path.join(pkgDir, wasmRel);
  if (!fs.existsSync(absWasm)) return null;
  const mod = await WebAssembly.compile(fs.readFileSync(absWasm));
  inst = await WebAssembly.instantiate(mod, {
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
  extLangInsts.set(wasmRel, inst);
  return inst;
}

function writeExtWasmUtf8(inst, text) {
  const bytes = enc.encode(text);
  const ptr = inst.exports.langAlloc(bytes.length + 1);
  new Uint8Array(inst.exports.memory.buffer, ptr, bytes.length).set(bytes);
  new Uint8Array(inst.exports.memory.buffer, ptr + bytes.length, 1)[0] = 0;
  return [ptr, bytes.length];
}

function readExtWasmStr(inst, fn, minCap, ...args) {
  if (typeof fn !== "function") return "";
  const cap = Math.max(131072, minCap || 0);
  const ptr = inst.exports.langAlloc(cap);
  const len = fn(...args, ptr, cap);
  if (len <= 0) return "";
  return dec.decode(new Uint8Array(inst.exports.memory.buffer, ptr, len));
}

async function analyzeExtLangDoc(uri, text, version, spec) {
  const inst = await ensureExtLangInst(spec.wasmRel);
  if (!inst) return [];
  const fileId = getFileId(uri);
  const [srcPtr, srcLen] = writeExtWasmUtf8(inst, text);
  let fmtPrefixLen = 0;
  if (spec.fmt && typeof inst.exports.langOpenFileFormat === "function") {
    const [fmtPtr, fmtLen] = writeExtWasmUtf8(inst, spec.fmt);
    inst.exports.langOpenFileFormat(fileId, fmtPtr, fmtLen, srcPtr, srcLen);
    fmtPrefixLen = 9 + fmtLen;
  } else if (typeof inst.exports.langOpenFile === "function") {
    inst.exports.langOpenFile(fileId, srcPtr, srcLen);
  }
  const errJson = readExtWasmStr(inst, inst.exports.langGetErrorsJson, 131072, fileId);
  let rawErrs = [];
  try {
    rawErrs = errJson ? JSON.parse(errJson) : [];
  } catch {
    rawErrs = [];
  }
  const sourceName = path.basename(spec.wasmRel, ".wasm");
  const diagnostics = (Array.isArray(rawErrs) ? rawErrs : []).map((e) => {
    const rawStart = e.start ?? 0;
    const rawEnd = e.end ?? rawStart;
    const adjStart = fmtPrefixLen > 0 ? Math.max(0, rawStart - fmtPrefixLen) : rawStart;
    const adjEnd = fmtPrefixLen > 0 ? Math.max(adjStart, rawEnd - fmtPrefixLen) : Math.max(adjStart, rawEnd);
    return {
      range: {
        start: offsetToPos(text, adjStart),
        end: offsetToPos(text, adjEnd),
      },
      severity: 1,
      source: sourceName,
      message: e.message || "Syntax error",
    };
  });
  docs.set(uri, { text, version, analysis: null, diagnostics, extSpec: spec, fmtPrefixLen });
  return diagnostics;
}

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
        host_list_dir() {
          return 0;
        },
        host_exec() {
          return -1;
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

async function runWasmLspFileQuery(fnName, uri, ...args) {
  const inst = await ensurePersistentLsp();
  if (typeof inst.exports[fnName] !== "function") return undefined;
  curStdout = "";
  curStderr = "";
  const fileId = getFileId(uri);
  suppressExit = true;
  try {
    inst.exports[fnName](fileId, ...args);
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  } finally {
    suppressExit = false;
  }
  try {
    return JSON.parse(curStdout || "null");
  } catch {
    return null;
  }
}

async function runWasmLspQuery(fnName, uri, text, line0, char0) {
  const inst = await ensurePersistentLsp();
  if (typeof inst.exports[fnName] !== "function" || typeof inst.exports.lspAlloc !== "function") return undefined;
  curStdout = "";
  curStderr = "";
  virtualReadText = text;
  const srcBytes = enc.encode(text);
  const fileId = getFileId(uri);
  suppressExit = true;
  try {
    const ptr = inst.exports.lspAlloc(srcBytes.length + 1);
    new Uint8Array(persistentMem.buffer, ptr, srcBytes.length).set(srcBytes);
    new Uint8Array(persistentMem.buffer, ptr + srcBytes.length, 1)[0] = 0;
    inst.exports[fnName](fileId, ptr, srcBytes.length, line0 + 1, char0);
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  } finally {
    suppressExit = false;
    virtualReadText = null;
  }
  try {
    return JSON.parse(curStdout || "null");
  } catch {
    return null;
  }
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

function range1To0(line1, col1, len) {
  const l = Math.max(0, (line1 || 1) - 1);
  const c = Math.max(0, (col1 || 1) - 1);
  return { start: { line: l, character: c }, end: { line: l, character: c + Math.max(1, len || 1) } };
}

function wordAtPos(text, pos) {
  if (!text || !pos) return "";
  const off = offsetAt(text, pos);
  let s = off;
  let e = off;
  const isIdent = (ch) => /[A-Za-z0-9_]/.test(ch);
  while (s > 0 && isIdent(text[s - 1])) s--;
  while (e < text.length && isIdent(text[e])) e++;
  const word = text.slice(s, e);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(word) ? word : "";
}

function formatSymbolMarkdown(sym) {
  const sig =
    sym.signature ||
    (sym.detail ? `${sym.kind || "entity"} ${sym.name}: ${sym.detail}` : `${sym.kind || "entity"} ${sym.name}`);
  return { contents: { kind: "markdown", value: `\`\`\`modelscript\n${sig}\n\`\`\`` } };
}

function computeBraceFoldingRanges(text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const stack = [];
  const out = [];
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let inStr = false;
    let strCh = "";
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1] || "";
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          j++;
        }
        continue;
      }
      if (inStr) {
        if (ch === "\\") {
          j++;
        } else if (ch === strCh) {
          inStr = false;
        }
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        j++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        inStr = true;
        strCh = ch;
        continue;
      }
      if (ch === "{") {
        stack.push(i);
      } else if (ch === "}" && stack.length > 0) {
        const startLine = stack.pop();
        if (i > startLine) {
          out.push({ startLine, endLine: i, kind: "region" });
        }
      }
    }
  }
  return out;
}

async function formatWithUnparser(text) {
  if (!fs.existsSync(fmtWasmPath)) return null;
  if (!cachedFmtMod) {
    cachedFmtMod = await WebAssembly.compile(fs.readFileSync(fmtWasmPath));
  }
  const srcBytes = enc.encode(text);
  let fMem = null;
  let out = "";
  let truncated = false;
  const inst = await WebAssembly.instantiate(cachedFmtMod, {
    env: {
      host_print(p, l) {
        out += dec.decode(new Uint8Array(fMem.buffer, p, l));
      },
      host_eprint() {},
      host_read_file(pp, pl, op, ml) {
        const reqPath = dec.decode(new Uint8Array(fMem.buffer, pp, pl));
        if (reqPath !== "main.ms") return -1;
        if (srcBytes.length > ml) {
          truncated = true;
          return -1;
        }
        new Uint8Array(fMem.buffer, op, srcBytes.length).set(srcBytes);
        return srcBytes.length;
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
  fMem = inst.exports.memory;
  try {
    if (typeof inst.exports.main === "function") inst.exports.main();
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  }
  if (truncated || !out) return null;
  return out;
}

function polyglotStemName(impPath) {
  const base = path.basename(impPath, path.extname(impPath));
  if (!base) return "Model";
  const norm = base.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[0-9]/.test(norm) ? `M${norm}` : norm;
}

function locatePolyglotSymbol(ext, text, targetName) {
  let line = 1;
  let col = 1;
  const esc = targetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let re = null;
  if (ext === ".mo") {
    re = new RegExp(`\\b(?:model|block|connector|record|package|function)\\s+(${esc})\\b`);
  } else if (ext === ".sysml" || ext === ".kerml") {
    re = new RegExp(`\\b(?:part|port|calc|attribute|item|action|state|requirement|package)\\s+(?:def\\s+)?(${esc})\\b`);
  }
  if (re && text) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(re);
      if (m && m.index !== undefined) {
        line = i + 1;
        col = m.index + m[0].length - m[1].length + 1;
        break;
      }
    }
  }
  return { line, col };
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
    const lowerPath = imp.path.toLowerCase();
    const polyExt = POLYGLOT_EXTS.find((ext) => lowerPath.endsWith(ext));
    if (polyExt) {
      const candidate = path.resolve(docDir, imp.path);
      const specs = Array.isArray(imp.specs) ? imp.specs : [];
      let targetName = null;
      if (specs.length > 0) {
        const spec = specs.find((s) => (s.alias || s.name) === name);
        if (!spec) continue;
        targetName = spec.name;
      } else {
        const rawStem = path.basename(imp.path, path.extname(imp.path));
        const normStem = polyglotStemName(imp.path);
        if (name !== normStem && name !== rawStem) continue;
        targetName = rawStem || name;
      }
      if (!fs.existsSync(candidate)) continue;
      let text = "";
      try {
        text = fs.readFileSync(candidate, "utf8");
      } catch {
        continue;
      }
      const { line, col } = locatePolyglotSymbol(polyExt, text, targetName);
      return {
        uri: pathToFileURL(candidate).href,
        sym: {
          name,
          kind: "entity",
          detail: `polyglot ${polyExt.slice(1)} import from ${path.basename(candidate)}`,
          line,
          col,
        },
        analysis: null,
      };
    }
    const raw = imp.path.endsWith(".ms") ? imp.path : `${imp.path}.ms`;
    const candidate = path.resolve(docDir, raw);
    const impAnalysis = await analyzeImportedFile(candidate);
    if (!impAnalysis) continue;
    const targetSym = (impAnalysis.symbols || []).find((s) => s.name === name);
    if (targetSym) {
      return { uri: pathToFileURL(candidate).href, sym: targetSym, analysis: impAnalysis };
    }
  }
  return null;
}

async function resolveStructChain(uri, analysis, missingStruct, rest) {
  let curHit = await resolveImportedSymbol(uri, analysis, missingStruct);
  let curSym = curHit?.sym || null;
  let curUri = curHit?.uri || uri;
  let curAnalysis = curHit?.analysis || analysis;
  if (Array.isArray(rest)) {
    for (const fieldName of rest) {
      const fld = (curSym?.fields || []).find((f) => f.name === fieldName);
      if (!fld || !fld.type) {
        curSym = null;
        break;
      }
      const cleanTy = fld.type.startsWith("ptr<") && fld.type.endsWith(">") ? fld.type.slice(4, -1) : fld.type;
      const localNext = (analysis?.symbols || []).find(
        (s) => (s.kind === "struct" || s.kind === "entity" || s.kind === "meta") && s.name === cleanTy,
      );
      if (localNext) {
        curSym = localNext;
        curUri = uri;
        curAnalysis = analysis;
      } else {
        const nextHit = await resolveImportedSymbol(curUri, curAnalysis, cleanTy);
        curSym = nextHit?.sym || null;
        curUri = nextHit?.uri || curUri;
        curAnalysis = nextHit?.analysis || curAnalysis;
      }
      if (!curSym) break;
    }
  }
  return { sym: curSym, uri: curUri };
}

async function findIdentRefsViaCst(text, word) {
  if (!text || !word) return [];
  const inst = await ensurePersistentLsp();
  if (typeof inst.exports.lspFindIdentRefs !== "function" || typeof inst.exports.lspAlloc !== "function") return [];
  curStdout = "";
  curStderr = "";
  const srcBytes = enc.encode(text);
  const wordBytes = enc.encode(word);
  suppressExit = true;
  try {
    const bufPtr = inst.exports.lspAlloc(srcBytes.length + 1 + wordBytes.length + 1);
    const wordPtr = bufPtr + srcBytes.length + 1;
    new Uint8Array(persistentMem.buffer, bufPtr, srcBytes.length).set(srcBytes);
    new Uint8Array(persistentMem.buffer, bufPtr + srcBytes.length, 1)[0] = 0;
    new Uint8Array(persistentMem.buffer, wordPtr, wordBytes.length).set(wordBytes);
    new Uint8Array(persistentMem.buffer, wordPtr + wordBytes.length, 1)[0] = 0;
    inst.exports.lspFindIdentRefs(bufPtr, srcBytes.length, wordPtr, wordBytes.length);
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  } finally {
    suppressExit = false;
  }
  try {
    const arr = JSON.parse(curStdout || "[]");
    return Array.isArray(arr)
      ? arr.map((r) => range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + word.length) - r.col)))
      : [];
  } catch {
    return [];
  }
}

function collectWorkspaceEntries() {
  const map = new Map();
  for (const [absPath, c] of importedCache.entries()) {
    const u = pathToFileURL(absPath).href;
    map.set(u, { text: c.text, analysis: c.analysis });
  }
  for (const [u, d] of docs.entries()) {
    if (d.extSpec) continue;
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
          documentHighlightProvider: true,
          codeActionProvider: true,
          foldingRangeProvider: true,
          inlayHintProvider: true,
          completionProvider: { triggerCharacters: ["."], resolveProvider: true },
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
    const extSpec = getExternalLangSpec(uri);
    if (extSpec) {
      const diagnostics = await analyzeExtLangDoc(uri, text ?? "", version ?? 0, extSpec);
      sendMsg({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
      return;
    }
    const diagnostics = await analyzeWithWasm(uri, text, version ?? 0);
    sendMsg({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
  } else if (msg.method === "textDocument/didChange") {
    if (activePrewarmCancel) activePrewarmCancel.cancel();
    const uri = msg.params.textDocument.uri;
    const extSpec = getExternalLangSpec(uri);
    if (extSpec) {
      const prevDoc = docs.get(uri);
      const text = applyContentChanges(prevDoc?.text ?? "", msg.params.contentChanges);
      const version = msg.params.textDocument.version ?? 0;
      const diagnostics = await analyzeExtLangDoc(uri, text, version, extSpec);
      sendMsg({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
      return;
    }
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
        if (otherUri === uri || !otherUri.startsWith("file://") || otherDoc.extSpec) continue;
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
    const extSpec = getExternalLangSpec(closeUri);
    if (extSpec) {
      const inst = extLangInsts.get(extSpec.wasmRel);
      if (closeId && inst && typeof inst.exports.langCloseFile === "function") {
        inst.exports.langCloseFile(closeId);
      }
      docs.delete(closeUri);
      uriFileIds.delete(closeUri);
      sendMsg({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: closeUri, diagnostics: [] },
      });
      return;
    }
    if (closeId && persistentInst && typeof persistentInst.exports.lspDisposeFile === "function") {
      persistentInst.exports.lspDisposeFile(closeId);
    }
    docs.delete(closeUri);
    uriFileIds.delete(closeUri);
  } else if (msg.method === "textDocument/documentSymbol") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    if (doc?.extSpec || getExternalLangSpec(uri)) {
      const extSpec = doc?.extSpec || getExternalLangSpec(uri);
      const inst = extLangInsts.get(extSpec.wasmRel);
      const fid = uriFileIds.get(uri);
      let syms = [];
      if (inst && fid && typeof inst.exports.langGetSymbolsJson === "function") {
        const symJson = readExtWasmStr(inst, inst.exports.langGetSymbolsJson, 131072);
        try {
          const parsed = symJson ? JSON.parse(symJson) : [];
          if (Array.isArray(parsed)) {
            const docText = doc?.text ?? "";
            const fmtPrefixLen = doc?.fmtPrefixLen ?? 0;
            syms = parsed
              .filter((s) => Math.floor((s.id ?? 0) / 4096) === fid)
              .map((s) => {
                const startOff = Math.max(0, (s.start ?? 0) - fmtPrefixLen);
                const endOff = Math.max(startOff, (s.end ?? s.start ?? 0) - fmtPrefixLen);
                const range = docText
                  ? { start: offsetToPos(docText, startOff), end: offsetToPos(docText, endOff) }
                  : { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
                return { name: s.name, kind: 12, location: { uri, range } };
              });
          }
        } catch {}
      }
      sendMsg({ jsonrpc: "2.0", id: msg.id, result: syms });
      return;
    }
    const wasmSyms = doc ? await runWasmLspFileQuery("lspDocumentSymbols", uri) : undefined;
    const syms =
      Array.isArray(wasmSyms) && wasmSyms.length > 0
        ? wasmSyms.map((s) => ({
            name: s.name,
            detail: s.detail,
            kind: s.kind,
            location: { uri, range: range1To0(s.line, s.col, s.len || s.name.length) },
          }))
        : (doc?.analysis?.symbols || []).map((s) => ({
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
    if (doc && !doc.extSpec) {
      const wasmHover = await runWasmLspQuery("lspHover", uri, doc.text, pos.line, pos.character);
      if (wasmHover && wasmHover.missingStruct && wasmHover.field) {
        const resolved = await resolveStructChain(uri, doc.analysis, wasmHover.missingStruct, wasmHover.rest);
        const fld = (resolved.sym?.fields || []).find((f) => f.name === wasmHover.field);
        if (fld) {
          result = {
            contents: {
              kind: "markdown",
              value: `\`\`\`modelscript\n${resolved.sym.name}.${fld.name}: ${fld.type}\n\`\`\``,
            },
          };
        }
      } else if (wasmHover && wasmHover.missingSymbol) {
        const impHit = await resolveImportedSymbol(uri, doc.analysis, wasmHover.missingSymbol);
        if (impHit && impHit.sym) {
          const sym = impHit.sym;
          const sig =
            sym.signature ||
            (sym.detail ? `${sym.kind || "entity"} ${sym.name}: ${sym.detail}` : `${sym.kind || "entity"} ${sym.name}`);
          result = { contents: { kind: "markdown", value: `\`\`\`modelscript\n${sig}\n\`\`\`` } };
        }
      } else if (wasmHover) {
        result = wasmHover;
      }
      if (!result) {
        const word = wordAtPos(doc.text, pos);
        if (word) {
          const localSym = (doc.analysis?.symbols || []).find((s) => s.name === word);
          if (localSym) {
            result = formatSymbolMarkdown(localSym);
          } else {
            const localVar = (doc.analysis?.locals || []).find((l) => l.name === word);
            if (localVar) {
              result = formatSymbolMarkdown(localVar);
            } else {
              const impHit = await resolveImportedSymbol(uri, doc.analysis, word);
              if (impHit?.sym) {
                result = formatSymbolMarkdown(impHit.sym);
              }
            }
          }
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.method === "textDocument/definition") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    let result = null;
    if (doc && !doc.extSpec) {
      const wasmDef = await runWasmLspQuery("lspDefinition", uri, doc.text, pos.line, pos.character);
      if (wasmDef && wasmDef.missingStruct && wasmDef.field) {
        const resolved = await resolveStructChain(uri, doc.analysis, wasmDef.missingStruct, wasmDef.rest);
        const fld = (resolved.sym?.fields || []).find((f) => f.name === wasmDef.field);
        if (fld) result = { uri: resolved.uri, range: range1To0(fld.line, fld.col, fld.name.length) };
      } else if (wasmDef && wasmDef.missingSymbol) {
        const impHit = await resolveImportedSymbol(uri, doc.analysis, wasmDef.missingSymbol);
        if (impHit && impHit.sym) {
          const symName = impHit.sym.name || wasmDef.missingSymbol;
          result = { uri: impHit.uri, range: range1To0(impHit.sym.line || 1, impHit.sym.col || 1, symName.length) };
        }
      } else if (wasmDef && wasmDef.line) {
        result = { uri, range: range1To0(wasmDef.line, wasmDef.col, wasmDef.len || 1) };
      }
      if (!result) {
        const word = wordAtPos(doc.text, pos);
        if (word) {
          const localSym = (doc.analysis?.symbols || []).find((s) => s.name === word);
          if (localSym && localSym.line) {
            result = { uri, range: range1To0(localSym.line, localSym.col || 1, localSym.name.length) };
          } else {
            const localVar = (doc.analysis?.locals || []).find((l) => l.name === word && l.line);
            if (localVar) {
              result = { uri, range: range1To0(localVar.line, localVar.col || 1, localVar.name.length) };
            } else {
              const impHit = await resolveImportedSymbol(uri, doc.analysis, word);
              if (impHit?.sym) {
                const symName = impHit.sym.name || word;
                result = {
                  uri: impHit.uri,
                  range: range1To0(impHit.sym.line || 1, impHit.sym.col || 1, symName.length),
                };
              }
            }
          }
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
    for (const inst of extLangInsts.values()) {
      if (typeof inst.exports.langGetSymbolsJson !== "function") continue;
      const symJson = readExtWasmStr(inst, inst.exports.langGetSymbolsJson, 131072);
      let syms = [];
      try {
        syms = symJson ? JSON.parse(symJson) : [];
      } catch {
        syms = [];
      }
      if (!Array.isArray(syms)) continue;
      for (const s of syms) {
        const name = String(s.name || "");
        if (query && !name.toLowerCase().includes(query)) continue;
        const fid = Math.floor((s.id ?? 0) / 4096);
        const docUri = [...uriFileIds.entries()].find(([, id]) => id === fid)?.[0] || "";
        const doc = docUri ? docs.get(docUri) : null;
        const docText = doc?.text ?? "";
        const fmtPrefixLen = doc?.fmtPrefixLen ?? 0;
        const startOff = Math.max(0, (s.start ?? 0) - fmtPrefixLen);
        const endOff = Math.max(startOff, (s.end ?? s.start ?? 0) - fmtPrefixLen);
        const range = docText
          ? { start: offsetToPos(docText, startOff), end: offsetToPos(docText, endOff) }
          : { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
        out.push({
          name,
          kind: 12,
          location: { uri: docUri, range },
        });
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: out });
  } else if (msg.method === "textDocument/references") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    let locs = [];
    if (doc && !doc.extSpec) {
      const wasmRefs = await runWasmLspQuery("lspReferences", uri, doc.text, pos.line, pos.character);
      if (wasmRefs && wasmRefs.scope === "local") {
        locs = (wasmRefs.ranges || []).map((r) => ({
          uri,
          range: range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + 1) - r.col)),
        }));
      } else {
        const word = (wasmRefs && wasmRefs.word) || wordAtPos(doc.text, pos);
        if (word) {
          for (const [docUri, entry] of collectWorkspaceEntries().entries()) {
            const cstRefs = (entry.analysis?.references || {})[word] || [];
            const ranges =
              cstRefs.length > 0
                ? cstRefs.map((r) => range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + word.length) - r.col)))
                : await findIdentRefsViaCst(entry.text, word);
            for (const range of dedupRanges(ranges)) {
              locs.push({ uri: docUri, range });
            }
          }
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: locs });
  } else if (msg.method === "textDocument/foldingRange") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const wasmFolds = doc && !doc.extSpec ? await runWasmLspFileQuery("lspFoldingRanges", uri) : undefined;
    let ranges =
      Array.isArray(wasmFolds) && wasmFolds.length > 0
        ? wasmFolds
        : (doc?.analysis?.foldingRanges || []).map((r) => ({
            startLine: Math.max(0, r.startLine - 1),
            endLine: Math.max(0, r.endLine - 1),
            kind: "region",
          }));
    if (ranges.length === 0 && doc?.text) {
      ranges = computeBraceFoldingRanges(doc.text);
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: ranges });
  } else if (msg.method === "textDocument/inlayHint") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const reqRange = msg.params.range;
    const wasmHints =
      doc && !doc.extSpec
        ? await runWasmLspFileQuery(
            "lspInlayHints",
            uri,
            reqRange ? reqRange.start.line : 0,
            reqRange ? reqRange.end.line : -1,
          )
        : undefined;
    const hints =
      Array.isArray(wasmHints) && wasmHints.length > 0
        ? wasmHints
        : (doc?.analysis?.inlayHints || [])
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
    if (doc && !doc.extSpec) {
      const wasmComp = await runWasmLspQuery("lspComplete", uri, doc.text, pos.line, pos.character);
      if (Array.isArray(wasmComp)) {
        items = wasmComp;
      } else if (wasmComp && wasmComp.missingStruct) {
        const resolved = await resolveStructChain(uri, doc.analysis, wasmComp.missingStruct, wasmComp.rest);
        const prefix = wasmComp.prefix || "";
        items = [
          ...(resolved.sym?.fields || [])
            .filter((f) => !prefix || f.name.startsWith(prefix))
            .map((f) => ({ label: f.name, kind: 5, detail: f.type })),
          ...(resolved.sym?.methods || [])
            .filter((m) => !prefix || m.name.startsWith(prefix))
            .map((m) => ({ label: m.name, kind: 2, detail: m.signature || m.returnType })),
        ];
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: items });
  } else if (msg.method === "completionItem/resolve") {
    const item = msg.params || {};
    if (item.detail && !item.documentation) {
      item.documentation = { kind: "markdown", value: `\`\`\`modelscript\n${item.detail}\n\`\`\`` };
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: item });
  } else if (msg.method === "textDocument/documentHighlight") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    let highlights = [];
    if (doc && !doc.extSpec) {
      const wasmHl = await runWasmLspQuery("lspDocumentHighlight", uri, doc.text, pos.line, pos.character);
      if (Array.isArray(wasmHl) && wasmHl.length > 0) {
        highlights = wasmHl.map((r) => ({
          range: range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + 1) - r.col)),
          kind: r.kind || 1,
        }));
      } else {
        const word = wordAtPos(doc.text, pos);
        if (word) {
          const cstRefs = (doc.analysis?.references || {})[word] || [];
          const ranges =
            cstRefs.length > 0
              ? cstRefs.map((r) => range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + word.length) - r.col)))
              : await findIdentRefsViaCst(doc.text, word);
          highlights = dedupRanges(ranges).map((range) => ({ range, kind: 1 }));
        }
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: highlights });
  } else if (msg.method === "textDocument/codeAction") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const range = msg.params.range;
    let actions = [];
    if (doc && !doc.extSpec) {
      const sLine1 = (range?.start?.line ?? 0) + 1;
      const eLine1 = (range?.end?.line ?? 0) + 1;
      const wasmCa = await runWasmLspFileQuery("lspCodeAction", uri, sLine1, eLine1);
      if (Array.isArray(wasmCa)) {
        actions = wasmCa.map((a) => ({
          title: a.title,
          kind: a.kind || "quickfix",
          edit: {
            changes: {
              [uri]: [
                {
                  range: {
                    start: { line: Math.max(0, a.line - 1), character: Math.max(0, a.col - 1) },
                    end: {
                      line: Math.max(0, (a.endLine || a.line) - 1),
                      character: Math.max(0, (a.endCol || a.col) - 1),
                    },
                  },
                  newText: a.newText,
                },
              ],
            },
          },
        }));
      }
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result: actions });
  } else if (msg.method === "textDocument/signatureHelp") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    let result = null;
    if (doc && !doc.extSpec) {
      const wasmSig = await runWasmLspQuery("lspSignatureHelp", uri, doc.text, pos.line, pos.character);
      if (wasmSig !== undefined) result = wasmSig;
    }
    sendMsg({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.method === "textDocument/rename") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const pos = msg.params.position;
    const newName = msg.params.newName;
    let result = null;
    if (doc && !doc.extSpec && typeof newName === "string") {
      const wasmRefs = await runWasmLspQuery("lspReferences", uri, doc.text, pos.line, pos.character);
      const changes = {};
      if (wasmRefs && wasmRefs.scope === "local") {
        const edits = dedupRanges(
          (wasmRefs.ranges || []).map((r) => range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + 1) - r.col))),
        ).map((range) => ({ range, newText: newName }));
        if (edits.length > 0) changes[uri] = edits;
      } else if (wasmRefs && wasmRefs.word) {
        const word = wasmRefs.word;
        for (const [docUri, entry] of collectWorkspaceEntries().entries()) {
          const cstRefs = (entry.analysis?.references || {})[word] || [];
          const ranges =
            cstRefs.length > 0
              ? cstRefs.map((r) => range1To0(r.line, r.col, Math.max(1, (r.endCol || r.col + word.length) - r.col)))
              : await findIdentRefsViaCst(entry.text, word);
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
    const extSpec = getExternalLangSpec(uri);
    let edits = [];
    if (extSpec) {
      const inst = await ensureExtLangInst(extSpec.wasmRel);
      if (doc && inst && typeof inst.exports.langFormatFile === "function") {
        const fileId = getFileId(uri);
        const minCap = Buffer.byteLength(doc.text, "utf8") * 2 + 4096;
        let formatted = readExtWasmStr(inst, inst.exports.langFormatFile, minCap, fileId);
        const fmtPrefix = extSpec.fmt ? `__FMT_${extSpec.fmt}__ ` : "";
        if (fmtPrefix && formatted.startsWith(fmtPrefix)) {
          formatted = formatted.slice(fmtPrefix.length);
        }
        if (typeof formatted === "string" && formatted.length > 0) {
          const endPos = offsetToPos(doc.text, doc.text.length);
          edits = [
            {
              range: { start: { line: 0, character: 0 }, end: endPos },
              newText: formatted,
            },
          ];
        }
      }
      sendMsg({ jsonrpc: "2.0", id: msg.id, result: edits });
      return;
    }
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
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    const wasmToks = doc && !doc.extSpec ? await runWasmLspFileQuery("lspSemanticTokens", uri) : undefined;
    sendMsg({
      jsonrpc: "2.0",
      id: msg.id,
      result: wasmToks && Array.isArray(wasmToks.data) ? wasmToks : { data: doc?.analysis?.semanticTokens || [] },
    });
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
