// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 5: Open-world `export interface` binary ABI (2-word fat pointer + deterministic
// declaration-ordered vtable with `close`/`destroy` at slot 0 for `Closeable`/`MustClose`)
// and portable `DynamicLib` API contract check.
import { Closeable } from "@modelscript/std/core/closeable";
import { DynamicLib, RTLD_LAZY, RTLD_NOW } from "@modelscript/std/sys/dynlib";

export interface Plugin {
  id(): i32;
  apply(x: i32): i32;
}

export interface ManagedPlugin extends Closeable {
  run(x: i32): i32;
}

class AddPlugin implements Plugin {
  bias: i32;
  id(): i32 { return 1; }
  apply(x: i32): i32 {
    this.bias += x;
    return this.bias;
  }
}

struct MulPlugin implements Plugin {
  factor: i32;
  id(): i32 { return 2; }
  apply(x: i32): i32 {
    return x * this.factor;
  }
}

class ScopedPlugin implements ManagedPlugin {
  state: i32;
  closed: i32;
  run(x: i32): i32 {
    return this.state + x;
  }
  close(): void {
    this.closed = 1;
  }
}

function invokePlugin(p: Plugin, x: i32): i32 {
  return p.id() * 100 + p.apply(x);
}

function runAndClose(mp: ManagedPlugin, x: i32): i32 {
  let out = mp.run(x);
  mp.close();
  return out;
}

function closeViaInterface(c: Closeable): void {
  c.close();
}

export function test_export_interface_fat_ptr_dispatch(): i32 {
  let add = AddPlugin { bias: 10 };
  if (invokePlugin(add, 5) != 115) return 1;
  if (add.bias != 15) return 2;

  let mul = MulPlugin { factor: 6 };
  if (invokePlugin(mul, 7) != 242) return 3;

  let p: Plugin = add;
  if (p.apply(5) != 20) return 4;
  p = mul;
  if (p.apply(4) != 24) return 5;
  return 0;
}

export function test_export_interface_closeable_slot0(): i32 {
  let sp = ScopedPlugin { state: 30, closed: 0 };
  let r = runAndClose(sp, 12);
  if (r != 42) return 1;
  if (sp.closed != 1) return 2;
  return 0;
}

export function test_dynamic_lib_api(): i32 {
  if (RTLD_LAZY != 1) return 1;
  if (RTLD_NOW != 2) return 2;

  let empty = DynamicLib.open("");
  if (empty != null) return 3;

  let dl = new DynamicLib(0 as usize);
  if (dl.isOpen()) return 5;
  if (dl.rawHandle() != (0 as usize)) return 6;
  if (dl.rawSymbol("ms_nonexistent_sym") != (0 as usize)) return 7;
  closeViaInterface(dl);
  if (dl.isOpen()) return 8;
  return 0;
}
