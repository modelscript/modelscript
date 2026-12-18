// SPDX-License-Identifier: AGPL-3.0-or-later
// `cst-dump`: print the GLR concrete syntax tree of a .ms file as TSV, one node per line:
//   id <TAB> kind <TAB> start <TAB> end <TAB> parentId <TAB> fieldId
// Offsets are byte offsets into the source. Kind ids are the numeric `CST_R_*` constants in
// src/generated-cst-kinds.ms (leaves carry token kinds). Consumed by host/codemod-syntax.mjs.
// Build: node host/run-wasm.mjs dist/msx.wasm dsl/cst-dump.ms -o dist/cst_dump.wasm
import { alloc, arenaInit, host_arg_count, host_arg_get, host_print, host_read_file } from "../stage0/arena";
import { Buf, bufByte, bufI32, bufLen, bufNew } from "../src/buf";
import { aotGlrParse, AotParseResult } from "../src/generated-glr-table";
import { CstNode, cstNodePtr } from "./linear-cst";

@unsafe
function dumpNode(arenaPtr: usize, out: usize, id: i32, parent: i32, depth: i32): void {
  if (id < 0 || depth > 4096) return;
  let n: CstNode = cstNodePtr(arenaPtr, id) as CstNode;
  bufI32(out, id);
  bufByte(out, 9);
  bufI32(out, n.kind);
  bufByte(out, 9);
  bufI32(out, n.start);
  bufByte(out, 9);
  bufI32(out, n.end);
  bufByte(out, 9);
  bufI32(out, parent);
  bufByte(out, 9);
  bufI32(out, n.fieldId);
  bufByte(out, 10);
  let c: i32 = n.firstChild;
  while (c >= 0) {
    dumpNode(arenaPtr, out, c, id, depth + 1);
    c = (cstNodePtr(arenaPtr, c) as CstNode).nextSibling;
  }
}

@unsafe
export function main(): i32 {
  arenaInit(64);
  if (host_arg_count() < 1) return 1;
  let inPath: usize = alloc(1024);
  let inLen: i32 = host_arg_get(0, inPath, 1024);
  if (inLen <= 0) return 1;
  let cap: i32 = 8388608;
  let srcBuf: usize = alloc(cap);
  let srcLen: i32 = host_read_file(inPath, inLen, srcBuf, cap);
  if (srcLen < 0) return 2;
  let res: ptr<AotParseResult> = aotGlrParse(srcBuf, srcLen);
  let arenaPtr: usize = res.arena;
  if (arenaPtr == 0 || res.root < 0) return 3;
  let out: usize = bufNew(1048576);
  // Only the tree reachable from the root: the arena also holds nodes from abandoned GLR forks.
  dumpNode(arenaPtr, out, res.root, -1, 0);
  host_print((out as Buf).data as usize, bufLen(out));
  return 5 if (res as AotParseResult).errorCount > 0 else 0;
}
