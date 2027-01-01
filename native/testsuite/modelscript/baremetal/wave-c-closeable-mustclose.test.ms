// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=kernel
// Wave C E2E test: bare-metal-safe `Closeable` (static inline `Type_close(&x)`) and `MustClose`
// on `--target=kernel`, covering LIFO auto-close, early explicit `close()`, and `struct` impl.
import { Closeable, MustClose } from "@modelscript/std/core/closeable";

let gCloseLog: i32 = 0;

struct KernelHandle implements Closeable {
  id: i32;

  close(): void {
    gCloseLog = gCloseLog * 10 + this.id;
  }
}

struct StrictGate implements MustClose {
  id: i32;
  open: bool;

  close(): void {
    if (this.open) {
      this.open = false;
      gCloseLog = gCloseLog * 10 + this.id;
    }
  }

  release(): void {
    this.close();
  }
}

function testLifoHandles(): void {
  let h1 = KernelHandle { id: 1 };
  let h2 = KernelHandle { id: 2 };
  let h3 = KernelHandle { id: 3 };
  let _ = h1.id + h2.id + h3.id;
}

function testEarlyExplicitClose(): void {
  let h = KernelHandle { id: 4 };
  h.close();
}

function testMustCloseExplicit(): i32 {
  let g = StrictGate { id: 7, open: true };
  g.release();
  return 1;
}

function testTryFinallyCleanup(): i32 {
  let acc = 0;
  try {
    acc = 10;
  } finally {
    gCloseLog = gCloseLog * 10 + 9;
  }
  return acc;
}

export function test_wave_c_closeable_mustclose(): i32 {
  gCloseLog = 0;
  testLifoHandles();
  // LIFO order: h3 (3), h2 (2), h1 (1) => 321
  if (gCloseLog != 321) return 1;

  // Explicit close() suppresses duplicate scope-exit close (only one '4').
  gCloseLog = 0;
  testEarlyExplicitClose();
  if (gCloseLog != 4) return 2;

  // MustClose satisfied by explicit release() with idempotent close().
  gCloseLog = 0;
  if (testMustCloseExplicit() != 1) return 3;
  if (gCloseLog != 7) return 4;

  // try ... finally runs deterministically.
  gCloseLog = 0;
  if (testTryFinallyCleanup() != 10) return 5;
  if (gCloseLog != 9) return 6;

  return 0;
}
