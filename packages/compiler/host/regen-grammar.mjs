#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Regenerate dist/ms_grammar.wasm, stage0/generated-grammar.ms, src/generated-glr-table.ms, and src/generated-cst-kinds.ms
// from dsl/modelscript.grammar.ms.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const gramSrc = path.join(pkgDir, "dsl/modelscript.grammar.ms");
const gramWasm = path.join(pkgDir, "dist/ms_grammar.wasm");

execFileSync("node", [runWasm, msxWasm, gramSrc, "-o", gramWasm], { stdio: "inherit" });

const gramBytes = fs.readFileSync(gramWasm);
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
};
const { instance: gi } = await WebAssembly.instantiate(gramBytes, noopEnv);
const symPtr = gi.exports.__ms_sym_ptr();
const symCount = gi.exports.__ms_sym_count();
const dec = new TextDecoder("utf-8");

// 1. stage0/generated-grammar.ms
{
  const cap = 65536;
  const outPtr = gi.exports.language_allocBuf(cap);
  const written = gi.exports.language_emitStage0(symPtr, symCount, outPtr, cap, 0);
  if (written <= 0) throw new Error(`language_emitStage0 failed: ${written}`);
  const text = dec.decode(new Uint8Array(gi.exports.memory.buffer, outPtr, written));
  fs.writeFileSync(path.join(pkgDir, "stage0/generated-grammar.ms"), text);
  console.log(`wrote stage0/generated-grammar.ms (${written}B)`);
}

// 2. src/generated-glr-table.ms & src/generated-cst-kinds.ms
{
  const cap = 4194304;
  const outPtr = gi.exports.language_allocBuf(cap);
  const written = gi.exports.language_emitGlrTables(symPtr, symCount, outPtr, cap, 0);
  if (written <= 0) throw new Error(`language_emitGlrTables failed: ${written}`);
  const text = dec.decode(new Uint8Array(gi.exports.memory.buffer, outPtr, written));
  fs.writeFileSync(path.join(pkgDir, "src/generated-glr-table.ms"), text);
  console.log(`wrote src/generated-glr-table.ms (${written}B)`);

  // Extract CST_R_* / TOK_KW_* constants and generate cstIsNamedRule(...) into src/generated-cst-kinds.ms
  const startIdx = text.indexOf("export const CST_R_");
  const fnIdx = text.indexOf("export function aotGlrIsNamedRule");
  const consts = text.slice(startIdx, fnIdx).trimEnd();
  const ruleNames = [...consts.matchAll(/export const (CST_R_[A-Z0-9_]+):/g)].map((m) => m[1]);
  const fnLines = [
    "export function cstIsNamedRule(kind: i32): bool {",
    ...ruleNames.map((r) => `  if (kind == ${r}) return true;`),
    "  return false;",
    "}",
  ];
  const kindsText = `// SPDX-License-Identifier: AGPL-3.0-or-later\n${consts}\n\n${fnLines.join("\n")}\n`;
  fs.writeFileSync(path.join(pkgDir, "src/generated-cst-kinds.ms"), kindsText);
  console.log(`wrote src/generated-cst-kinds.ms (${kindsText.length}B)`);
}
