// SPDX-License-Identifier: AGPL-3.0-or-later
// Cross-Format Converter CLI (`msx convert <case.raw> [--to=]<ms|pscx|mo>`).

import { alloc, arenaInit, host_arg_count, host_arg_get, host_eprint, host_print, host_read_file, sliceEq } from "../../stage0/arena";
import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import { StdBuf, stdBufDataPtr, stdBufLen, stdBufNew } from "../../std/text/buf";
import { PsseRawCase, psseParseRaw } from "./raw-parser";
import { psseRawToModelica, psseRawToModelScript, psseRawToPscadPscx } from "../../domains/power-convert";

@unsafe
export function main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 2) {
    let usage: ptr<u8> = "Usage: msx convert <case.raw> [--to=]<ms|pscx|mo>\n" as ptr<u8>;
    host_eprint(usage as usize, 50);
    return 1;
  }
  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  let fmtBuf: usize = alloc(64);
  let fmtLen: i32 = host_arg_get(1, fmtBuf, 64);
  let fmtPtr: usize = fmtBuf;
  if (fmtLen > 5 && sliceEq(fmtBuf, 5, "--to=" as ptr<u8> as usize, 5)) {
    fmtPtr = fmtBuf + (5usize);
    fmtLen -= 5;
  }

  let rawCap: i32 = 8 * 1024 * 1024;
  let rawBuf: usize = alloc(rawCap);
  let rawLen: i32 = host_read_file(inPath, inLen, rawBuf, rawCap);
  if (rawLen <= 0) return 1;

  let pool: ptr<ScratchPool> = scratchPoolNew(24 * 1024 * 1024);
  let rawCase: ptr<PsseRawCase> = psseParseRaw(pool, rawBuf, rawLen);
  let out: StdBuf = stdBufNew(65536);
  if (sliceEq(fmtPtr, fmtLen, "pscx" as ptr<u8> as usize, 4)) {
    psseRawToPscadPscx(out, rawCase);
  } else if (sliceEq(fmtPtr, fmtLen, "mo" as ptr<u8> as usize, 2)) {
    psseRawToModelica(out, rawCase);
  } else {
    psseRawToModelScript(out, rawCase);
  }
  host_print(stdBufDataPtr(out), stdBufLen(out));
  return 0;
}
