// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CompletionItemKind,
  DiagnosticSeverity,
  MarkupKind,
  type CompletionItem,
  type Diagnostic,
  type Hover,
  type Location,
  type Position,
  type SemanticTokens,
} from "vscode-languageserver";
import { computeLineStarts, offsetToPosition, positionToOffset } from "./position-index.js";

/** Opt-in flag check for enabling the native ModelScript (`msx`) Modelica LSP provider. */
export function isMsxModelicaLspEnabled(
  config?: { msxModelicaLsp?: boolean | undefined } | boolean | undefined,
): boolean {
  if (typeof config === "boolean") return config;
  if (config?.msxModelicaLsp !== undefined) return Boolean(config.msxModelicaLsp);
  const envVal = (process.env["MSX_MODELICA_LSP"] ?? "").trim().toLowerCase();
  return envVal === "1" || envVal === "true";
}

export interface MsxModelicaProviderOptions {
  /** Explicit opt-in flag (defaults to `false`; helper `createMsxModelicaProvider` instantiates regardless). */
  enabled?: boolean | undefined;
  /** Prebuilt `modelica_lsp.wasm` file path. */
  wasmPath?: string | undefined;
  /** Raw `modelica_lsp.wasm` bytes. */
  wasmBytes?: Uint8Array | undefined;
  /** Explicit path to `packages/compiler`. */
  compilerDir?: string | undefined;
  /** Whether to compile `languages/modelica/lsp-service.ms` on demand when `wasmPath` is absent (default: `true`). */
  autoCompile?: boolean | undefined;
}

export interface MsxDiagnosticResult {
  code: number;
  startByte: number;
  endByte: number;
  message: string;
}

export interface MsxCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
}

export interface MsxSemanticTokenSpan {
  start: number;
  len: number;
  type: string;
  mod: number;
}

export interface MsxGraphicsPrimitive {
  "@type": string;
  type: string;
  [key: string]: unknown;
}

export interface MsxCoordinateSystem {
  preserveAspectRatio?: boolean | undefined;
  extent?: [[number, number], [number, number]] | undefined;
  [key: string]: unknown;
}

export interface MsxIconOrDiagramSpec {
  coordinateSystem: MsxCoordinateSystem;
  graphics: MsxGraphicsPrimitive[];
}

export interface MsxComponentPlacement {
  transformation?:
    | {
        origin?: [number, number] | undefined;
        extent?: [[number, number], [number, number]] | undefined;
        rotation?: number | undefined;
        [key: string]: unknown;
      }
    | undefined;
  iconTransformation?:
    | {
        origin?: [number, number] | undefined;
        extent?: [[number, number], [number, number]] | undefined;
        rotation?: number | undefined;
        [key: string]: unknown;
      }
    | undefined;
  visible?: boolean | undefined;
  [key: string]: unknown;
}

export interface MsxComponentGraphicsEntry {
  name: string;
  type: string;
  placement: MsxComponentPlacement | null;
}

export interface MsxModelicaGraphicsJson {
  class: string;
  icon: MsxIconOrDiagramSpec | null;
  diagram: MsxIconOrDiagramSpec | null;
  components: MsxComponentGraphicsEntry[];
}

interface MsxLspWasmExports extends WebAssembly.Exports {
  memory?: WebAssembly.Memory;
  stdAlloc?: (bytes: number) => number;
  alloc?: (bytes: number) => number;
  stdArenaInit?: (pages: number) => void;
  stdArenaMark?: () => number;
  stdArenaReset?: (mark: number) => void;
  stdBufDataPtr?: (bufPtr: number) => number;
  stdBufLen?: (bufPtr: number) => number;
  diagBufCount?: (diagBufPtr: number) => number;
  diagBufCode?: (diagBufPtr: number, idx: number) => number;
  diagBufStart?: (diagBufPtr: number, idx: number) => number;
  diagBufEnd?: (diagBufPtr: number, idx: number) => number;
  diagBufMsgPtr?: (diagBufPtr: number, idx: number) => number;
  diagBufMsgLen?: (diagBufPtr: number, idx: number) => number;
  moLspDiagnostics: (srcPtr: number, srcLen: number) => number;
  moLspDefinitionOffset: (srcPtr: number, srcLen: number, identPtr: number, identLen: number) => number;
  moLspDefinitionAt: (srcPtr: number, srcLen: number, offset: number) => number;
  moLspHover: (srcPtr: number, srcLen: number, identPtr: number, identLen: number) => number;
  moLspHoverAt: (srcPtr: number, srcLen: number, offset: number) => number;
  moLspCompletions: (srcPtr: number, srcLen: number, offset: number) => number;
  moLspSemanticTokens: (srcPtr: number, srcLen: number) => number;
  moLspExtractIconJson: (srcPtr: number, srcLen: number, clsPtr: number, clsLen: number) => number;
  moLspExtractGraphicsJson: (srcPtr: number, srcLen: number, clsPtr: number, clsLen: number) => number;
}

const SEMANTIC_TOKEN_TYPES = [
  "keyword",
  "type",
  "class",
  "variable",
  "parameter",
  "function",
  "string",
  "number",
  "operator",
  "comment",
  "namespace",
  "enumMember",
  "property",
  "macro",
] as const;

const SEMANTIC_TYPE_INDEX = new Map<string, number>(SEMANTIC_TOKEN_TYPES.map((t, i) => [t, i]));

function resolveCompilerDir(explicitDir?: string): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    explicitDir,
    process.env["MSX_COMPILER_DIR"],
    path.resolve(selfDir, "../../../../packages/compiler"),
    path.resolve(selfDir, "../../../compiler"),
    path.resolve(process.cwd(), "packages/compiler"),
    path.resolve(process.cwd(), "../packages/compiler"),
    path.resolve(process.cwd(), "../../packages/compiler"),
  ].filter((p): p is string => Boolean(p));

  for (const cand of candidates) {
    if (fs.existsSync(path.join(cand, "languages", "modelica", "lsp-service.ms"))) {
      return cand;
    }
  }
  throw new Error("Could not locate packages/compiler/languages/modelica/lsp-service.ms");
}

function resolveOrCompileWasmBytes(options: MsxModelicaProviderOptions): Uint8Array {
  if (options.wasmBytes) {
    return options.wasmBytes;
  }
  if (options.wasmPath) {
    return new Uint8Array(fs.readFileSync(path.resolve(options.wasmPath)));
  }

  const compilerDir = resolveCompilerDir(options.compilerDir);
  const prebuiltCandidates = [
    path.join(compilerDir, "dist", "modelica_lsp.wasm"),
    path.join(compilerDir, "dist", "modelica-lsp.wasm"),
  ];
  const lspSrc = path.join(compilerDir, "languages", "modelica", "lsp-service.ms");
  const srcStat = fs.statSync(lspSrc);

  for (const cand of prebuiltCandidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).mtimeMs >= srcStat.mtimeMs) {
      return new Uint8Array(fs.readFileSync(cand));
    }
  }

  if (options.autoCompile === false) {
    throw new Error(`modelica_lsp.wasm not found in ${path.join(compilerDir, "dist")} and autoCompile is false.`);
  }

  const msxWasm = path.join(compilerDir, "dist", "msx.wasm");
  const runWasm = path.join(compilerDir, "host", "run-wasm.mjs");
  if (!fs.existsSync(msxWasm) || !fs.existsSync(runWasm)) {
    throw new Error(`Missing compiler host/binary at ${compilerDir} (expected dist/msx.wasm and host/run-wasm.mjs).`);
  }

  const cacheDir = path.join(os.tmpdir(), "modelscript-lsp-bridge");
  fs.mkdirSync(cacheDir, { recursive: true });
  const key = crypto.createHash("sha256").update(`${lspSrc}:${srcStat.mtimeMs}`).digest("hex").slice(0, 16);
  const cachedWasm = path.join(cacheDir, `modelica_lsp_${key}.wasm`);

  if (!fs.existsSync(cachedWasm)) {
    execFileSync(process.execPath, [runWasm, msxWasm, lspSrc, "--lib", "-o", cachedWasm], {
      cwd: compilerDir,
      stdio: "pipe",
    });
  }
  return new Uint8Array(fs.readFileSync(cachedWasm));
}

function parseEnvMemoryImportLimits(bytes: Uint8Array): {
  initial: number;
  maximum?: number | undefined;
  hasMax: boolean;
  shared: boolean;
} {
  let off = 8;
  const readUleb = (): number => {
    let val = 0;
    let shift = 0;
    while (off < bytes.length) {
      const b = bytes[off++] ?? 0;
      val |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return val >>> 0;
  };
  const readStr = (): string => {
    const len = readUleb();
    const s = Buffer.from(bytes.subarray(off, off + len)).toString("utf8");
    off += len;
    return s;
  };
  while (off < bytes.length) {
    const secId = bytes[off++] ?? 0;
    const secLen = readUleb();
    const secEnd = off + secLen;
    if (secId === 2) {
      const count = readUleb();
      for (let i = 0; i < count; i++) {
        const modName = readStr();
        const impName = readStr();
        const kind = bytes[off++] ?? 0;
        if (kind === 0x00) {
          readUleb();
        } else if (kind === 0x01) {
          off++;
          const fl = readUleb();
          readUleb();
          if (fl & 1) readUleb();
        } else if (kind === 0x02) {
          const fl = readUleb();
          const initial = readUleb();
          const hasMax = (fl & 1) !== 0;
          const shared = (fl & 2) !== 0;
          const maximum = hasMax ? readUleb() : undefined;
          if (modName === "env" && impName === "memory") {
            return { initial, maximum, hasMax, shared };
          }
        } else if (kind === 0x03) {
          off += 2;
        } else {
          break;
        }
      }
      break;
    }
    off = secEnd;
  }
  return { initial: 32, maximum: 1024, hasMax: true, shared: false };
}

function utf16OffsetToUtf8ByteOffset(text: string, utf16Offset: number): number {
  const clamped = Math.max(0, Math.min(utf16Offset, text.length));
  return Buffer.byteLength(text.slice(0, clamped), "utf8");
}

function utf8ByteOffsetToUtf16Offset(text: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  const buf = Buffer.from(text, "utf8");
  const clamped = Math.min(byteOffset, buf.length);
  return buf.subarray(0, clamped).toString("utf8").length;
}

/**
 * Opt-in provider wrapping the native ModelScript (`msx`) Modelica WASM LSP services
 * (`moLspDiagnostics`, `moLspHoverAt`, `moLspDefinitionAt`, `moLspCompletions`, `moLspSemanticTokens`, `moLspExtractGraphicsJson`).
 */
export class MsxModelicaProvider {
  private readonly exports: MsxLspWasmExports;
  private readonly memory: WebAssembly.Memory;
  private arenaInitialized = false;

  constructor(exports: MsxLspWasmExports, memory: WebAssembly.Memory) {
    this.exports = exports;
    this.memory = memory;
  }

  private alloc(bytes: number): number {
    if (typeof this.exports.stdAlloc === "function") {
      if (!this.arenaInitialized && typeof this.exports.stdArenaInit === "function") {
        this.exports.stdArenaInit(64);
        this.arenaInitialized = true;
      }
      return this.exports.stdAlloc(bytes) >>> 0;
    }
    if (typeof this.exports.alloc === "function") {
      return this.exports.alloc(bytes) >>> 0;
    }
    throw new Error("modelica_lsp WASM module does not export stdAlloc/alloc");
  }

  private withArenaScope<T>(fn: () => T): T {
    const mark = typeof this.exports.stdArenaMark === "function" ? this.exports.stdArenaMark() >>> 0 : null;
    try {
      return fn();
    } finally {
      if (mark !== null && typeof this.exports.stdArenaReset === "function") {
        this.exports.stdArenaReset(mark);
      }
    }
  }

  private writeUtf8(str: string): { ptr: number; len: number } {
    const buf = Buffer.from(str, "utf8");
    const ptr = this.alloc(buf.length + 1);
    const view = new Uint8Array(this.memory.buffer, ptr, buf.length + 1);
    view.set(buf);
    view[buf.length] = 0;
    return { ptr, len: buf.length };
  }

  private readUtf8(ptr: number, len: number): string {
    if (ptr === 0 || len <= 0) return "";
    return Buffer.from(new Uint8Array(this.memory.buffer, ptr >>> 0, len >>> 0)).toString("utf8");
  }

  private readStdBufUtf8(bufPtr: number): string {
    const p = bufPtr >>> 0;
    if (p === 0) return "";
    if (typeof this.exports.stdBufDataPtr === "function" && typeof this.exports.stdBufLen === "function") {
      const dataPtr = this.exports.stdBufDataPtr(p) >>> 0;
      const len = this.exports.stdBufLen(p) | 0;
      return this.readUtf8(dataPtr, len);
    }
    const dv = new DataView(this.memory.buffer);
    const dataPtr = dv.getUint32(p, true);
    const len = dv.getInt32(p + 4, true);
    return this.readUtf8(dataPtr, len);
  }

  /** Returns raw diagnostic entries from `moLspDiagnostics`. */
  public diagnostics(text: string): MsxDiagnosticResult[] {
    return this.withArenaScope(() => {
      const src = this.writeUtf8(text);
      const dbuf = this.exports.moLspDiagnostics(src.ptr, src.len) >>> 0;
      if (
        dbuf === 0 ||
        typeof this.exports.diagBufCount !== "function" ||
        typeof this.exports.diagBufCode !== "function" ||
        typeof this.exports.diagBufStart !== "function" ||
        typeof this.exports.diagBufEnd !== "function" ||
        typeof this.exports.diagBufMsgPtr !== "function" ||
        typeof this.exports.diagBufMsgLen !== "function"
      ) {
        return [];
      }
      const count = this.exports.diagBufCount(dbuf) | 0;
      const out: MsxDiagnosticResult[] = [];
      for (let i = 0; i < count; i++) {
        const msgPtr = this.exports.diagBufMsgPtr(dbuf, i) >>> 0;
        const msgLen = this.exports.diagBufMsgLen(dbuf, i) | 0;
        out.push({
          code: this.exports.diagBufCode(dbuf, i) | 0,
          startByte: this.exports.diagBufStart(dbuf, i) | 0,
          endByte: this.exports.diagBufEnd(dbuf, i) | 0,
          message: this.readUtf8(msgPtr, msgLen),
        });
      }
      return out;
    });
  }

  /** Returns VS Code LSP `Diagnostic[]` for `textDocument/publishDiagnostics`. */
  public lspDiagnostics(text: string): Diagnostic[] {
    const raw = this.diagnostics(text);
    const lineStarts = computeLineStarts(text);
    return raw.map((d) => {
      const startOff = utf8ByteOffsetToUtf16Offset(text, d.startByte);
      const endOff = utf8ByteOffsetToUtf16Offset(text, Math.max(d.startByte, d.endByte));
      return {
        range: {
          start: offsetToPosition(text, startOff, lineStarts),
          end: offsetToPosition(text, endOff, lineStarts),
        },
        severity: DiagnosticSeverity.Error,
        code: `M${d.code}`,
        source: "msx-modelica",
        message: d.message,
      };
    });
  }

  /** Resolves definition byte offset at UTF-8 byte `offset` via `moLspDefinitionAt`. */
  public definitionOffset(text: string, utf8Offset: number): number {
    return this.withArenaScope(() => {
      const src = this.writeUtf8(text);
      return this.exports.moLspDefinitionAt(src.ptr, src.len, utf8Offset | 0) | 0;
    });
  }

  /** Resolves definition byte offset by identifier name via `moLspDefinitionOffset`. */
  public definitionByNameOffset(text: string, ident: string): number {
    return this.withArenaScope(() => {
      const src = this.writeUtf8(text);
      const id = this.writeUtf8(ident);
      return this.exports.moLspDefinitionOffset(src.ptr, src.len, id.ptr, id.len) | 0;
    });
  }

  /** Resolves LSP `Location` at cursor `position` via `moLspDefinitionAt`. */
  public definition(uri: string, text: string, position: Position): Location | null {
    const lineStarts = computeLineStarts(text);
    const charOff = positionToOffset(text, position, lineStarts);
    const utf8Off = utf16OffsetToUtf8ByteOffset(text, charOff);
    const targetByte = this.definitionOffset(text, utf8Off);
    if (targetByte < 0) return null;
    const targetChar = utf8ByteOffsetToUtf16Offset(text, targetByte);
    const pos = offsetToPosition(text, targetChar, lineStarts);
    return {
      uri,
      range: { start: pos, end: pos },
    };
  }

  /** Returns hover signature string at UTF-8 byte `offset` via `moLspHoverAt`. */
  public hoverAt(text: string, utf8Offset: number): string {
    return this.withArenaScope(() => {
      const src = this.writeUtf8(text);
      const bufPtr = this.exports.moLspHoverAt(src.ptr, src.len, utf8Offset | 0) >>> 0;
      return this.readStdBufUtf8(bufPtr);
    });
  }

  /** Returns LSP `Hover` at cursor `position` via `moLspHoverAt`. */
  public hover(text: string, position: Position): Hover | null {
    const charOff = positionToOffset(text, position);
    const utf8Off = utf16OffsetToUtf8ByteOffset(text, charOff);
    const sig = this.hoverAt(text, utf8Off);
    if (!sig) return null;
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `\`\`\`modelica\n${sig}\n\`\`\``,
      },
    };
  }

  /** Returns raw completion items at UTF-8 byte `offset` via `moLspCompletions`. */
  public completionsAt(text: string, utf8Offset: number): MsxCompletionItem[] {
    return this.withArenaScope(() => {
      const src = this.writeUtf8(text);
      const bufPtr = this.exports.moLspCompletions(src.ptr, src.len, utf8Offset | 0) >>> 0;
      const json = this.readStdBufUtf8(bufPtr);
      if (!json) return [];
      return JSON.parse(json) as MsxCompletionItem[];
    });
  }

  /** Returns LSP `CompletionItem[]` at cursor `position` via `moLspCompletions`. */
  public completions(text: string, position: Position): CompletionItem[] {
    const charOff = positionToOffset(text, position);
    const utf8Off = utf16OffsetToUtf8ByteOffset(text, charOff);
    return this.completionsAt(text, utf8Off).map((item) => ({
      label: item.label,
      kind: item.kind as CompletionItemKind,
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
    }));
  }

  /** Returns raw semantic token spans from `moLspSemanticTokens`. */
  public semanticTokensRaw(text: string): MsxSemanticTokenSpan[] {
    return this.withArenaScope(() => {
      const src = this.writeUtf8(text);
      const bufPtr = this.exports.moLspSemanticTokens(src.ptr, src.len) >>> 0;
      const json = this.readStdBufUtf8(bufPtr);
      if (!json) return [];
      return JSON.parse(json) as MsxSemanticTokenSpan[];
    });
  }

  /** Returns LSP delta-encoded `SemanticTokens` from `moLspSemanticTokens`. */
  public semanticTokens(text: string): SemanticTokens {
    const spans = this.semanticTokensRaw(text);
    const lineStarts = computeLineStarts(text);
    const data: number[] = [];
    let prevLine = 0;
    let prevChar = 0;

    for (const tok of spans) {
      const typeIdx = SEMANTIC_TYPE_INDEX.get(tok.type);
      if (typeIdx === undefined) continue;
      const startCharOff = utf8ByteOffsetToUtf16Offset(text, tok.start);
      const endCharOff = utf8ByteOffsetToUtf16Offset(text, tok.start + tok.len);
      const charLen = Math.max(0, endCharOff - startCharOff);
      if (charLen === 0) continue;
      const pos = offsetToPosition(text, startCharOff, lineStarts);
      const deltaLine = pos.line - prevLine;
      const deltaStart = deltaLine === 0 ? pos.character - prevChar : pos.character;
      data.push(deltaLine, deltaStart, charLen, typeIdx, tok.mod & 3);
      prevLine = pos.line;
      prevChar = pos.character;
    }

    return { data };
  }

  /** Extracts structured `Icon`/`Diagram`/`Placement` graphics JSON for `className` via `moLspExtractGraphicsJson`. */
  public extractGraphicsJson(text: string, className: string): MsxModelicaGraphicsJson | null {
    return this.withArenaScope(() => {
      const src = this.writeUtf8(text);
      const cls = this.writeUtf8(className);
      const bufPtr = this.exports.moLspExtractGraphicsJson(src.ptr, src.len, cls.ptr, cls.len) >>> 0;
      const json = this.readStdBufUtf8(bufPtr);
      if (!json) return null;
      return JSON.parse(json) as MsxModelicaGraphicsJson;
    });
  }

  /** Extracts annotation + graphics JSON via `moLspExtractIconJson`. */
  public extractIconJson(text: string, className: string): Record<string, unknown> | null {
    return this.withArenaScope(() => {
      const src = this.writeUtf8(text);
      const cls = this.writeUtf8(className);
      const bufPtr = this.exports.moLspExtractIconJson(src.ptr, src.len, cls.ptr, cls.len) >>> 0;
      const json = this.readStdBufUtf8(bufPtr);
      if (!json) return null;
      return JSON.parse(json) as Record<string, unknown>;
    });
  }
}

/**
 * Instantiates an opt-in `MsxModelicaProvider` backed by the compiled `modelica_lsp` WASM module.
 */
export async function createMsxModelicaProvider(
  options: MsxModelicaProviderOptions = {},
): Promise<MsxModelicaProvider> {
  const bytes = resolveOrCompileWasmBytes(options);
  const mod = await WebAssembly.compile(bytes.slice().buffer);
  const modImports = WebAssembly.Module.imports(mod);
  const importsMemory = modImports.some((im) => im.module === "env" && im.name === "memory" && im.kind === "memory");

  let memory: WebAssembly.Memory | null = null;
  const env: Record<string, WebAssembly.ImportValue> = {
    host_print() {},
    host_eprint() {},
    host_read_file: () => -1,
    host_write_file: () => -1,
    host_list_dir: () => -1,
    host_exec: () => -1,
    host_arg_count: () => 0,
    host_arg_get: () => -1,
    host_exit(code: number) {
      throw new Error(`modelica_lsp WASM exited with code ${code | 0}`);
    },
    host_thread_id: () => 0,
    host_thread_spawn: () => -1,
    host_http_post: () => -1,
    dom_query: () => 0,
    dom_create_elem: () => 0,
    dom_create_text: () => 0,
    dom_set_attr() {},
    dom_append() {},
    dom_on() {},
    abort(_msg: number, _file: number, line: number, col: number) {
      throw new Error(`modelica_lsp WASM abort at ${line}:${col}`);
    },
  };

  if (importsMemory) {
    const lim = parseEnvMemoryImportLimits(bytes);
    const memOpts: WebAssembly.MemoryDescriptor = {
      initial: lim.initial,
      shared: lim.shared,
      ...(lim.hasMax && lim.maximum !== undefined
        ? { maximum: lim.maximum }
        : lim.shared
          ? { maximum: Math.max(lim.initial, 1024) }
          : {}),
    };
    memory = new WebAssembly.Memory(memOpts);
    env["memory"] = memory;
  }

  const instance = await WebAssembly.instantiate(mod, { env });
  const exports = instance.exports as MsxLspWasmExports;
  if (exports.memory instanceof WebAssembly.Memory) {
    memory = exports.memory;
  }
  if (!memory) {
    throw new Error("modelica_lsp WASM module must export or import 'memory'");
  }
  return new MsxModelicaProvider(exports, memory);
}
