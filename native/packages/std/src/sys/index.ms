// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable system namespace barrel (`@modelscript/std/sys`).
import { Vector } from "@modelscript/std/coll/vector";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { argumentCount, getArgument } from "./bootstrap/sys";

export { AmpMailbox } from "./amp";
export { argumentCount, getArgument, exit } from "./bootstrap/sys";
export { DynamicLib, RTLD_GLOBAL, RTLD_LAZY, RTLD_LOCAL, RTLD_NOW } from "./dynlib";
export { environmentCount, getEnvironment, envVars, setEnv, unsetEnv } from "./env";
export { OsInfo, cwd, homeDir, osInfo, tempDir } from "./os";
export {
  Command,
  CommandOutput,
  ExitStatus,
  clearProcessHooks,
  clearProcessOutputHook,
  setProcessHooks,
  setProcessOutputHook,
} from "./process";
export { Random, fillSecureBytes, fillRandomSlice } from "./random";
export { Instant, monotonicNowNs, monotonicNowMs, unixTimeNanoseconds, unixTimeSeconds } from "./time";

const ARG_CAPACITY: usize = 32768;

// Returns all process command-line arguments (excluding argv[0]) copied into the arena.
export function args(): Vector<String> {
  let count = argumentCount();
  let result = new Vector<String>(count if count > 4 else 4);
  if (count <= 0) return result;
  let mark = scratchMark();
  let buf = scratchAlloc(ARG_CAPACITY);
  for (let i = 0; i < count; i += 1) {
    let n = getArgument(i, buf, ARG_CAPACITY);
    let len: isize = (n as isize) if n > 0 else 0;
    let copy = alloc((len + 1) as usize);
    if (len > 0) copyBytes(copy, buf, len as usize);
    unsafe {
      (copy as u8*)[len] = 0u8;
    }
    result.push(String.new(copy, len));
  }
  scratchReset(mark);
  return result;
}
