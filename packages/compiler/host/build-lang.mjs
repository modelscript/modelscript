#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Compiles any declarative `meta language` `.ms` grammar into a standalone `<name>.wasm`
// containing patched CSR `TBLB`+`LEXT` GLR tables + the generic WASM LSP shell (`src/lsp-lang-shell.ms`).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host", "run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist", "msx.wasm");
const shellWasm = path.join(pkgDir, "dist", "lsp_lang_shell.wasm");
const patcherWasm = path.join(pkgDir, "dist", "wasm_patcher.wasm");

const args = process.argv.slice(2);
let inputPath = null;
let outArg = null;
let overrideName = null;
let emitArtifacts = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-o" && i + 1 < args.length) outArg = args[++i];
  else if (a.startsWith("--name=")) overrideName = a.slice("--name=".length);
  else if (a === "--name" && i + 1 < args.length) overrideName = args[++i];
  else if (a === "--emit-artifacts") emitArtifacts = true;
  else if (!a.startsWith("-")) inputPath = a;
}

if (!inputPath) {
  console.error("Usage: msx build-lang <lang.grammar.ms> [-o <outDirOrWasm>] [--name=<name>] [--emit-artifacts]");
  process.exit(1);
}

const absIn = path.resolve(process.cwd(), inputPath);
if (!fs.existsSync(absIn)) {
  console.error(`Grammar file not found: ${absIn}`);
  process.exit(1);
}

const srcText = fs.readFileSync(absIn, "utf8");
const langMatch = srcText.match(/^\s*language\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/m);
const baseStem = path.basename(absIn).replace(/\.grammar\.ms$|\.ms$/i, "");
const langName = overrideName || (langMatch ? langMatch[1] : baseStem);

let outWasmPath;
if (outArg) {
  const resolved = path.resolve(process.cwd(), outArg);
  if (resolved.endsWith(".wasm")) {
    outWasmPath = resolved;
  } else {
    fs.mkdirSync(resolved, { recursive: true });
    outWasmPath = path.join(resolved, `${langName}.wasm`);
  }
} else {
  outWasmPath = path.join(path.dirname(absIn), `${langName}.wasm`);
}
fs.mkdirSync(path.dirname(outWasmPath), { recursive: true });

const shellSrc = path.join(pkgDir, "src", "lsp-lang-shell.ms");
const shellNeedBuild = !fs.existsSync(shellWasm) || fs.statSync(shellSrc).mtimeMs > fs.statSync(shellWasm).mtimeMs;
if (shellNeedBuild) {
  execFileSync("node", [runWasm, msxWasm, "src/lsp-lang-shell.ms", "-o", "dist/lsp_lang_shell.wasm"], {
    cwd: pkgDir,
    stdio: "inherit",
  });
}
if (!fs.existsSync(patcherWasm)) {
  execFileSync("node", [runWasm, msxWasm, "dsl/wasm-table-patcher.ms", "-o", "dist/wasm_patcher.wasm"], {
    cwd: pkgDir,
    stdio: "inherit",
  });
}

const tmpGramWasm = path.join(pkgDir, "dist", `tmp_buildlang_${process.pid}.wasm`);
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
    host_arg_count() {
      return 0;
    },
    host_arg_get() {
      return 0;
    },
    host_exit() {},
  },
};

try {
  const relIn = path.relative(pkgDir, absIn);
  execFileSync("node", [runWasm, msxWasm, relIn, "-o", path.relative(pkgDir, tmpGramWasm)], {
    cwd: pkgDir,
    stdio: "inherit",
  });

  const gramMod = await WebAssembly.compile(fs.readFileSync(tmpGramWasm));
  const gi = await WebAssembly.instantiate(gramMod, noopEnv);
  if (!gi.exports.language_emitTablesBlob || !gi.exports.__ms_sym_ptr) {
    throw new Error(`Grammar module ${inputPath} must import { language } from dsl/language`);
  }

  const cap = 524288;
  const tPtr = gi.exports.language_allocBuf(cap);
  const symPtr = gi.exports.__ms_sym_ptr();
  const symCnt = gi.exports.__ms_sym_count();
  const blobLen = gi.exports.language_emitTablesBlob(symPtr, symCnt, tPtr, cap, 0);
  if (blobLen <= 0) throw new Error(`language_emitTablesBlob failed: ${blobLen}`);
  const blobBytes = Buffer.from(new Uint8Array(gi.exports.memory.buffer, tPtr, blobLen));

  const framed = Buffer.allocUnsafe(4 + blobLen);
  framed.writeUInt32LE(blobLen, 0);
  blobBytes.copy(framed, 4);

  const inShell = fs.readFileSync(shellWasm);
  const patchMod = await WebAssembly.compile(fs.readFileSync(patcherWasm));
  const pi = await WebAssembly.instantiate(patchMod, noopEnv);
  const wp = pi.exports.patchWasmAlloc(inShell.length + 16);
  const bp = pi.exports.patchWasmAlloc(framed.length + 16);
  const outSlot = pi.exports.patchWasmAlloc(8);
  new Uint8Array(pi.exports.memory.buffer).set(inShell, wp);
  new Uint8Array(pi.exports.memory.buffer).set(framed, bp);

  const outLen = pi.exports.patchWasmRun(wp, inShell.length, 524284, bp, framed.length, outSlot);
  if (outLen <= 0) throw new Error(`patchWasmRun failed: ${outLen}`);
  const outDataPtr = new DataView(pi.exports.memory.buffer).getUint32(outSlot, true);
  fs.writeFileSync(outWasmPath, Buffer.from(new Uint8Array(pi.exports.memory.buffer, outDataPtr, outLen)));

  if (emitArtifacts) {
    const outDir = path.dirname(outWasmPath);
    const emitters = [
      ["language_emitTextMate", `${langName}.tmLanguage.json`],
      ["language_emitWit", `${langName}.wit`],
      ["language_emitMcp", `${langName}.mcp.json`],
    ];
    for (const [fnName, fileName] of emitters) {
      if (typeof gi.exports[fnName] === "function") {
        const aPtr = gi.exports.language_allocBuf(cap);
        const aLen = gi.exports[fnName](symPtr, symCnt, aPtr, cap, 0);
        if (aLen > 0) {
          fs.writeFileSync(
            path.join(outDir, fileName),
            Buffer.from(new Uint8Array(gi.exports.memory.buffer, aPtr, aLen)),
          );
        }
      }
    }
  }
  console.log(`Built ${outWasmPath} (${blobLen}B TBLB+LEXT)`);
} finally {
  if (fs.existsSync(tmpGramWasm)) fs.unlinkSync(tmpGramWasm);
}
