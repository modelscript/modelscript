// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: exceeds register width
mmio BadDev @ 0x4000_0000 {
  reg CTRL: u32 @ 0x00 rw {
    F: bit[32];
  }
}

export function main(): i32 {
  let dev = BadDev.default();
  let _ = dev.CTRL().F();
  return 0;
}
