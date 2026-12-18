// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal UEFI x86-64 Hello World (64-bit Long Mode, Subsystem = 10).
@external("uefi", "uefi_print")
declare function uefi_print(sysTable: usize, s: usize, len: i32): void;

export function main(imageHandle: usize, systemTable: usize): i32 {
  uefi_print(systemTable, "Hello from ModelScript UEFI (64-bit Long Mode)!\n", 48);
  return 0;
}
