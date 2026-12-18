// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser Web Worker hosting:
// 1) Self-hosted ModelScript WASM LSP (msx-lsp.wasm)
// 2) In-browser ModelScript compiler & runner (msx.wasm -> .wasm execution)
// 3) Real DSL Compiler: compiles left-pane .ms DSL -> custom_dsl_lsp.wasm -> runs it as right-pane LSP!

const enc = new TextEncoder();
const dec = new TextDecoder();
const moduleCache = new Map();
let baseVfsPromise = null;
let customDslMod = null;
let customDslBytes = 0;
let customDslTblbBytes = 0;
let persistentLspInst = null;
let persistentLspMem = null;
let lspStdout = "";
let lspStderr = "";
let lspVfs = null;

async function ensurePersistentWorkerLsp(vfs) {
  lspVfs = vfs;
  if (persistentLspInst) return persistentLspInst;
  let mod;
  try {
    mod = await loadMod("/dist/msx-lsp-tblb.wasm");
  } catch {
    mod = await loadMod("/dist/msx-lsp.wasm");
  }
  const imports = {
    env: {
      host_print(ptr, len) {
        lspStdout += dec.decode(new Uint8Array(persistentLspMem.buffer, ptr, len));
      },
      host_eprint(ptr, len) {
        lspStderr += dec.decode(new Uint8Array(persistentLspMem.buffer, ptr, len));
      },
      host_read_file(pathPtr, pathLen, outPtr, maxLen) {
        const p = dec.decode(new Uint8Array(persistentLspMem.buffer, pathPtr, pathLen));
        const data = lspVfs && lspVfs.get(p);
        if (!data) return -1;
        const n = Math.min(data.length, maxLen);
        new Uint8Array(persistentLspMem.buffer, outPtr, n).set(data.subarray(0, n));
        return n;
      },
      host_write_file() {
        return -1;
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
      host_exit(code) {
        throw new ExitSignal(code);
      },
    },
  };
  persistentLspInst = await WebAssembly.instantiate(mod, imports);
  persistentLspMem = persistentLspInst.exports.memory;
  return persistentLspInst;
}

// Pre-warm VFS & core WASM modules immediately on worker boot (preferring TBLB-patched LSP)
getBaseVfs();
loadMod("/dist/msx-lsp-tblb.wasm").catch(() => loadMod("/dist/msx-lsp.wasm"));
loadMod("/dist/wasm_patcher.wasm").catch(() => {});
loadMod("/dist/msx.wasm");

class ExitSignal {
  constructor(code) {
    this.code = code;
  }
}

async function getBaseVfs() {
  if (!baseVfsPromise) {
    baseVfsPromise = (async () => {
      const vfs = new Map();
      const res = await fetch("/api/pkg-files");
      if (res.ok) {
        const files = await res.json();
        await Promise.all(
          files.map(async (rel) => {
            const r = await fetch(`/pkg/${rel}`);
            if (r.ok) vfs.set(rel, new Uint8Array(await r.arrayBuffer()));
          }),
        );
      }
      return vfs;
    })();
  }
  return new Map(await baseVfsPromise);
}

async function loadMod(url) {
  if (!moduleCache.has(url)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
    const bytes = await res.arrayBuffer();
    moduleCache.set(url, await WebAssembly.compile(bytes));
  }
  return moduleCache.get(url);
}

async function runCompiledMod(mod, args, vfs) {
  let memory = null;
  let stdout = "";
  let stderr = "";
  let exitCode = 0;

  const imports = {
    env: {
      host_print(ptr, len) {
        stdout += dec.decode(new Uint8Array(memory.buffer, ptr, len));
      },
      host_eprint(ptr, len) {
        stderr += dec.decode(new Uint8Array(memory.buffer, ptr, len));
      },
      host_read_file(pathPtr, pathLen, outPtr, maxLen) {
        const p = dec.decode(new Uint8Array(memory.buffer, pathPtr, pathLen));
        const data = vfs.get(p);
        if (!data) return -1;
        const n = Math.min(data.length, maxLen);
        new Uint8Array(memory.buffer, outPtr, n).set(data.subarray(0, n));
        return n;
      },
      host_write_file(pathPtr, pathLen, dataPtr, dataLen) {
        const p = dec.decode(new Uint8Array(memory.buffer, pathPtr, pathLen));
        const copy = new Uint8Array(dataLen);
        copy.set(new Uint8Array(memory.buffer, dataPtr, dataLen));
        vfs.set(p, copy);
        return dataLen;
      },
      host_list_dir() {
        return -1;
      },
      host_exec() {
        return -1;
      },
      host_arg_count() {
        return args.length;
      },
      host_arg_get(idx, outPtr, maxLen) {
        if (idx < 0 || idx >= args.length) return -1;
        const bytes = enc.encode(args[idx]);
        const n = Math.min(bytes.length, maxLen);
        new Uint8Array(memory.buffer, outPtr, n).set(bytes.subarray(0, n));
        return n;
      },
      host_exit(code) {
        exitCode = code;
        throw new ExitSignal(code);
      },
    },
  };

  const inst = await WebAssembly.instantiate(mod, imports);
  memory = inst.exports.memory;
  try {
    if (typeof inst.exports.main === "function") {
      exitCode = inst.exports.main() ?? 0;
    } else if (typeof inst.exports._start === "function") {
      inst.exports._start();
    }
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  }
  return { stdout, stderr, exitCode };
}

function parseDiagnostics(stderr) {
  const diags = [];
  for (const line of stderr.split(/\r?\n/)) {
    const m = line.match(/^(\d+):(\d+)(?:-(\d+):(\d+))?:\s*(error|warning|خطأ|تحذير):\s*(.*)$/);
    if (m) {
      const startLine = parseInt(m[1], 10);
      const startCol = parseInt(m[2], 10);
      const sev = m[5] === "warning" || m[5] === "تحذير" ? "warning" : "error";
      diags.push({
        line: startLine,
        col: startCol,
        endLine: m[3] ? parseInt(m[3], 10) : startLine,
        endCol: m[4] ? parseInt(m[4], 10) : startCol + 1,
        severity: sev,
        message: m[6] || "Syntax or type error",
      });
    }
  }
  return diags;
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === "lsp") {
      const vfs = await getBaseVfs();
      const src = msg.source || "";
      vfs.set("main.ms", enc.encode(src));
      const inst = await ensurePersistentWorkerLsp(vfs);
      lspStdout = "";
      lspStderr = "";
      const srcBytes = enc.encode(src);
      try {
        if (typeof inst.exports.lspAlloc === "function" && typeof inst.exports.lspAnalyzeFile === "function") {
          const ptr = inst.exports.lspAlloc(srcBytes.length + 1);
          new Uint8Array(persistentLspMem.buffer, ptr, srcBytes.length).set(srcBytes);
          new Uint8Array(persistentLspMem.buffer, ptr + srcBytes.length, 1)[0] = 0;
          inst.exports.lspAnalyzeFile(1, ptr, srcBytes.length, 0);
        }
      } catch (e) {
        if (!(e instanceof ExitSignal)) throw e;
      }
      const diagnostics = parseDiagnostics(lspStderr);
      let symbols = [];
      let locals = [];
      let completions = [];
      let semanticTokens = [];
      try {
        const parsed = JSON.parse(lspStdout || "{}");
        symbols = parsed.symbols || [];
        locals = parsed.locals || [];
        completions = parsed.completions || [];
        semanticTokens = parsed.semanticTokens || [];
      } catch {}
      self.postMessage({ type: "lspResult", id: msg.id, diagnostics, symbols, locals, completions, semanticTokens });
    } else if (msg.type === "lspComplete" || msg.type === "lspHover" || msg.type === "lspDefinition") {
      const vfs = await getBaseVfs();
      const src = msg.source || "";
      vfs.set("main.ms", enc.encode(src));
      const inst = await ensurePersistentWorkerLsp(vfs);
      lspStdout = "";
      lspStderr = "";
      const srcBytes = enc.encode(src);
      const fnName = msg.type;
      let result = fnName === "lspComplete" ? [] : null;
      try {
        if (typeof inst.exports.lspAlloc === "function" && typeof inst.exports[fnName] === "function") {
          const ptr = inst.exports.lspAlloc(srcBytes.length + 1);
          new Uint8Array(persistentLspMem.buffer, ptr, srcBytes.length).set(srcBytes);
          new Uint8Array(persistentLspMem.buffer, ptr + srcBytes.length, 1)[0] = 0;
          inst.exports[fnName](1, ptr, srcBytes.length, msg.line1 || 1, msg.col0 || 0);
          result = JSON.parse(lspStdout || (fnName === "lspComplete" ? "[]" : "null"));
        }
      } catch (e) {
        if (!(e instanceof ExitSignal)) throw e;
      }
      self.postMessage({ type: `${fnName}Result`, id: msg.id, result, items: Array.isArray(result) ? result : [] });
    } else if (msg.type === "run") {
      const vfs = await getBaseVfs();
      vfs.set("main.ms", enc.encode(msg.source || ""));
      const target = msg.target || "wasm";
      if (target === "wgsl") {
        const mod = await loadMod("/dist/arch_wgsl.wasm");
        const comp = await runCompiledMod(mod, ["main.ms", "-o", "out.wgsl"], vfs);
        const wgslBytes = vfs.get("out.wgsl");
        self.postMessage({
          type: "runResult",
          id: msg.id,
          ok: !comp.stderr,
          stdout: wgslBytes ? dec.decode(wgslBytes) : "",
          stderr: comp.stderr,
          exitCode: comp.exitCode,
        });
      } else {
        const mod = await loadMod("/dist/msx.wasm");
        const comp = await runCompiledMod(mod, ["main.ms", "-o", "out.wasm"], vfs);
        const wasmBytes = vfs.get("out.wasm");
        if (!wasmBytes || comp.stderr) {
          self.postMessage({
            type: "runResult",
            id: msg.id,
            ok: false,
            stdout: comp.stdout,
            stderr: comp.stderr || "Compilation failed",
            exitCode: comp.exitCode || 1,
          });
          return;
        }
        const userMod = await WebAssembly.compile(wasmBytes);
        const runRes = await runCompiledMod(userMod, [], vfs);
        self.postMessage({
          type: "runResult",
          id: msg.id,
          ok: true,
          stdout: runRes.stdout,
          stderr: runRes.stderr,
          exitCode: runRes.exitCode,
          wasmBytes: wasmBytes.length,
        });
      }
    } else if (msg.type === "compileDsl") {
      const vfs = await getBaseVfs();
      vfs.set("custom_dsl.ms", enc.encode(msg.dslSource || ""));
      const compilerMod = await loadMod("/dist/msx.wasm");
      const comp = await runCompiledMod(compilerMod, ["custom_dsl.ms", "-o", "custom_dsl_lsp.wasm"], vfs);
      const wasmBytes = vfs.get("custom_dsl_lsp.wasm");
      const diagnostics = parseDiagnostics(comp.stderr);
      if (!wasmBytes || comp.stderr) {
        self.postMessage({
          type: "compileDslResult",
          id: msg.id,
          ok: false,
          diagnostics,
          stderr: comp.stderr,
        });
        return;
      }
      customDslMod = await WebAssembly.compile(wasmBytes);
      customDslBytes = wasmBytes.length;
      customDslTblbBytes = 0;
      let patchedBytesLen = wasmBytes.length;
      try {
        let tMem = null;
        const noopEnv = {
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
          },
        };
        const tInst = await WebAssembly.instantiate(customDslMod, noopEnv);
        tMem = tInst.exports.memory;
        if (tInst.exports.__ms_sym_ptr && tInst.exports.language_emitTablesBlob && tInst.exports.language_allocBuf) {
          const cap = 262144;
          const outPtr = tInst.exports.language_allocBuf(cap);
          const tblbLen = tInst.exports.language_emitTablesBlob(
            tInst.exports.__ms_sym_ptr(),
            tInst.exports.__ms_sym_count(),
            outPtr,
            cap,
            0,
          );
          if (tblbLen > 8) {
            const view = new DataView(tMem.buffer, outPtr, tblbLen);
            if (view.getUint32(0, true) === 0x54424c42) {
              customDslTblbBytes = tblbLen;
              const tblbBytes = new Uint8Array(new Uint8Array(tMem.buffer, outPtr, tblbLen));
              try {
                const patchMod = await loadMod("/dist/wasm_patcher.wasm");
                const pInst = await WebAssembly.instantiate(patchMod, noopEnv);
                const framed = new Uint8Array(4 + tblbLen);
                new DataView(framed.buffer).setUint32(0, tblbLen, true);
                framed.set(tblbBytes, 4);
                const wp = pInst.exports.patchWasmAlloc(wasmBytes.length + 16);
                const bp = pInst.exports.patchWasmAlloc(framed.length + 16);
                const outSlot = pInst.exports.patchWasmAlloc(8);
                new Uint8Array(pInst.exports.memory.buffer).set(wasmBytes, wp);
                new Uint8Array(pInst.exports.memory.buffer).set(framed, bp);
                const outLen = pInst.exports.patchWasmRun(wp, wasmBytes.length, 524284, bp, framed.length, outSlot);
                if (outLen > 0) {
                  const outDataPtr = new DataView(pInst.exports.memory.buffer).getUint32(outSlot, true);
                  const patched = new Uint8Array(new Uint8Array(pInst.exports.memory.buffer, outDataPtr, outLen));
                  const compiledPatched = await WebAssembly.compile(patched);
                  customDslMod = compiledPatched;
                  patchedBytesLen = patched.length;
                }
              } catch {}
            }
          }
        }
      } catch {}
      self.postMessage({
        type: "compileDslResult",
        id: msg.id,
        ok: true,
        wasmBytes: customDslBytes,
        patchedWasmBytes: patchedBytesLen,
        tblbBytes: customDslTblbBytes,
        diagnostics: [],
      });
    } else if (msg.type === "format") {
      const vfs = await getBaseVfs();
      vfs.set("main.ms", enc.encode(msg.source || ""));
      const mod = await loadMod("/dist/dsl_unparser.wasm");
      const res = await runCompiledMod(mod, ["main.ms"], vfs);
      self.postMessage({ type: "formatResult", id: msg.id, formatted: res.stdout || msg.source });
    } else if (msg.type === "checkDslInstance") {
      if (!customDslMod) {
        self.postMessage({ type: "dslInstanceResult", id: msg.id, ok: false, error: "DSL not compiled yet" });
        return;
      }
      const instText = msg.instance || "";
      const instBytes = enc.encode(instText);
      const vfs = new Map([["instance.txt", instBytes]]);
      let data = {};
      let stderr = "";

      // Check if compiled DSL exposes `meta language` exports (`language_compileToGlr`)
      let mem = null;
      let out1 = "";
      const env1 = {
        env: {
          host_print(p, l) {
            out1 += dec.decode(new Uint8Array(mem.buffer, p, l));
          },
          host_eprint(p, l) {
            stderr += dec.decode(new Uint8Array(mem.buffer, p, l));
          },
          host_read_file(pp, pl, op, ml) {
            const p = dec.decode(new Uint8Array(mem.buffer, pp, pl));
            const d = vfs.get(p);
            if (!d) return -1;
            const n = Math.min(d.length, ml);
            new Uint8Array(mem.buffer, op, n).set(d.subarray(0, n));
            return n;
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
            return 1;
          },
          host_arg_get(i, op, ml) {
            if (i !== 0) return -1;
            const b = enc.encode("instance.txt");
            const n = Math.min(b.length, ml);
            new Uint8Array(mem.buffer, op, n).set(b.subarray(0, n));
            return n;
          },
          host_exit(c) {
            throw new ExitSignal(c);
          },
        },
      };
      const dslInst = await WebAssembly.instantiate(customDslMod, env1);
      mem = dslInst.exports.memory;
      if (dslInst.exports.__ms_sym_ptr && dslInst.exports.language_compileToGlr && dslInst.exports.language_allocBuf) {
        const symPtr = dslInst.exports.__ms_sym_ptr();
        const symCount = dslInst.exports.__ms_sym_count();
        const bufPtr = dslInst.exports.language_allocBuf(instBytes.length + 1);
        new Uint8Array(mem.buffer).set(instBytes, bufPtr);
        dslInst.exports.language_compileToGlr(symPtr, symCount, bufPtr, instBytes.length, 0);
        try {
          data = JSON.parse(out1 || "{}");
        } catch {}
        if (dslInst.exports.language_emitSemanticLsp) {
          out1 = "";
          dslInst.exports.language_emitSemanticLsp(symPtr, symCount, bufPtr, instBytes.length, 0);
          try {
            const sem = JSON.parse(out1 || "{}");
            data.monarch = sem.monarch;
            data.semanticTokens = sem.semanticTokens;
            data.hover = sem.hover;
            data.completions = sem.completions;
            data.definitions = sem.definitions;
            if (Array.isArray(sem.diagnostics)) data.diagnostics = sem.diagnostics;
          } catch {}
        }
      } else {
        const res = await runCompiledMod(customDslMod, ["instance.txt"], vfs);
        stderr = res.stderr;
        try {
          data = JSON.parse(res.stdout || "{}");
        } catch {}
      }

      const stderrDiags = parseDiagnostics(stderr);
      const merged = Array.isArray(data.diagnostics) ? [...data.diagnostics] : [];
      for (const d of stderrDiags) {
        if (!merged.some((m) => m.line === d.line && m.col === d.col && m.message === d.message)) {
          merged.push(d);
        }
      }
      self.postMessage({
        type: "dslInstanceResult",
        id: msg.id,
        ok: true,
        wasmBytes: customDslBytes,
        tblbBytes: customDslTblbBytes,
        ...data,
        diagnostics: merged,
      });
    }
  } catch (err) {
    self.postMessage({ type: "error", id: msg.id, error: String(err) });
  }
};
