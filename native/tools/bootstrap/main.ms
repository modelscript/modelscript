import {
  s0Alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
} from "./arena";
import { checkProgram } from "./checker";
import { elaborateProgram } from "./elaborate";
import { loadEntryProgram } from "./loader";
import { emitWasm } from "./wasm-emitter";

export function main(): i32 {
  arenaInit(32);
  let argc = host_arg_count();
  if (argc < 1) return 1;

  let inPath = s0Alloc(512);
  let inLen = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  // Default output: "out.wasm"
  let outPath = s0Alloc(512);
  store<u8>(outPath, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46); store<u8>(outPath + 4, 119); store<u8>(outPath + 5, 97);
  store<u8>(outPath + 6, 115); store<u8>(outPath + 7, 109);
  let outLen = 8;

  if (argc >= 3) {
    let flagBuf = s0Alloc(16);
    let flagLen = host_arg_get(1, flagBuf, 16);
    if (flagLen == 2 && load<u8>(flagBuf) == 45 && load<u8>(flagBuf + 1) == 111) {
      outLen = host_arg_get(2, outPath, 512);
    }
  }

  let mergedProg = loadEntryProgram(inPath, inLen);
  elaborateProgram(mergedProg);
  checkProgram(mergedProg);

  let wasmLenPtr = s0Alloc(4);
  let wasmPtr = emitWasm(mergedProg, wasmLenPtr);
  let wasmLen = load<i32>(wasmLenPtr);

  let wr = host_write_file(outPath, outLen, wasmPtr, wasmLen);
  if (wr < 0) return 3;
  return 0;
}
