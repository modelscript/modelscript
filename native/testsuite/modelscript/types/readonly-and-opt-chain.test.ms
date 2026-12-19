// SPDX-License-Identifier: AGPL-3.0-or-later
// readonly fields and optional chaining ?.[i] / ?.(args).
import { arenaInit } from "@modelscript/std/mem/arena";

class Config {
  readonly port: i32;
  name: i32;

  constructor(port: i32, name: i32) {
    this.port = port;
    this.name = name;
  }
}

function doubleIt(x: i32): i32 {
  return x * 2;
}

export function test_readonly_and_opt_chain(): i32 {
  arenaInit(4);
  let c = new Config(8080, 1);
  c.name = 2;
  if (c.port != 8080 || c.name != 2) return 1;

  // Optional indexing ?.[i]
  let a: i32[]? = [10, 20, 30];
  let b: i32[]? = null;
  if ((a?.[1] ?? -1) != 20) return 2;
  if ((b?.[1] ?? -1) != -1) return 3;

  // Optional call ?.(args)
  let fnOk: ((i32) => i32)? = doubleIt;
  let fnNull: ((i32) => i32)? = null;
  if ((fnOk?.(21) ?? -1) != 42) return 4;
  if ((fnNull?.(21) ?? -1) != -1) return 5;

  return 0;
}
