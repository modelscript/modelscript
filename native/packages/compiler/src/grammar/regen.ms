// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript grammar artifact generator (`pnpm run regen:grammar`).
// Emits packages/compiler/gen/stage0-grammar.ms, modelscript.tblb, and cst-kinds.ms.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { printError, print } from "@modelscript/std/sys/bootstrap/io";
import { writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { emitLanguageCstKindsMs, emitLanguageTablesBlob } from "./emit-tables";
import { emitStage0Impl } from "./language";
import "./modelscript";

export function main(): i32 {
  arenaInit(64);
  let symPtr = __ms_sym_ptr();
  let symCount = __ms_sym_count();

  // 1. packages/compiler/gen/stage0-grammar.ms
  let s0Cap = 65536;
  let s0Buf = alloc(s0Cap);
  let s0Len = emitStage0Impl(symPtr, symCount, s0Buf, s0Cap, 0);
  if (s0Len <= 0) {
    printError("error: emitStage0 failed\n" as usize, 25);
    return 1;
  }
  if (writeFile("packages/compiler/gen/stage0-grammar.ms" as usize, 39, s0Buf, s0Len) < 0) return 2;

  // 2. packages/compiler/gen/modelscript.tblb
  let tbCap = 1048576;
  let tbBuf = alloc(tbCap);
  let tbLen = emitLanguageTablesBlob(symPtr, symCount, tbBuf, tbCap, 0);
  if (tbLen <= 0) {
    printError("error: emitTablesBlob failed\n" as usize, 29);
    return 3;
  }
  if (writeFile("packages/compiler/gen/modelscript.tblb" as usize, 38, tbBuf, tbLen) < 0) return 4;

  // 3. packages/compiler/gen/cst-kinds.ms
  let ckCap = 65536;
  let ckBuf = alloc(ckCap);
  let ckLen = emitLanguageCstKindsMs(symPtr, symCount, ckBuf, ckCap, 0);
  if (ckLen <= 0) {
    printError("error: emitCstKinds failed\n" as usize, 27);
    return 5;
  }
  if (writeFile("packages/compiler/gen/cst-kinds.ms" as usize, 34, ckBuf, ckLen) < 0) return 6;

  // Print compact TBLB grammar stats: [magic, ver, states, terms, nonterms, prods, conflicts]
  let hdr = tbBuf as i32*;
  let numStates = hdr[2];
  let numTerms = hdr[3];
  let numNonTerms = hdr[4];
  let numProds = hdr[5];
  let conflictLen = hdr[6];

  let out = new ByteBuffer(192);
  out.writeString("[regen] stage0=" as u8*); out.writeDecimalI32(s0Len);
  out.writeString("B, cst-kinds=" as u8*); out.writeDecimalI32(ckLen);
  out.writeString("B, tblb=" as u8*); out.writeDecimalI32(tbLen);
  out.writeString("B (" as u8*); out.writeDecimalI32(numStates);
  out.writeString(" states, " as u8*); out.writeDecimalI32(numProds);
  out.writeString(" prods, " as u8*); out.writeDecimalI32(numTerms);
  out.writeString(" terms, " as u8*); out.writeDecimalI32(numNonTerms);
  out.writeString(" nonterms, " as u8*); out.writeDecimalI32(conflictLen);
  out.writeString(" conflicts)" as u8*);
  out.writeByte(10);
  print(out.data as usize, out.len);
  return 0;
}
