// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 3 test: purity-based compile-time evaluation of `const` initializers.
// Verifies pure loop functions, bitwise unsigned shifts, recursion, and
// 256-entry IEEE 802.3 CRC32 lookup table generation evaluated at compile time.

function crc32Entry(idx: i32): u32 {
  let c: u32 = (idx as u32) & 255u32;
  for (bit in 0..8) {
    if ((c & 1u32) != 0u32) {
      c = (c >> 1u32) ^ 0xedb88320u32;
    } else {
      c = c >> 1u32;
    }
  }
  return c;
}

function factorial(n: i32): i32 {
  if (n <= 1) {
    return 1;
  }
  return n * factorial(n - 1);
}

function crc32OfDigits(): u32 {
  // IEEE 802.3 CRC32 of ASCII "123456789" -> 0xcbf43926
  let digits: i32[9] = [49, 50, 51, 52, 53, 54, 55, 56, 57];
  let crc: u32 = 0xffffffffu32;
  for (i in 0..9) {
    let idx: i32 = ((crc ^ (digits[i] as u32)) & 255u32) as i32;
    crc = (crc >> 8u32) ^ CRC32_TABLE[idx];
  }
  return crc ^ 0xffffffffu32;
}

const CRC32_ENTRY_0: u32 = crc32Entry(0);
const CRC32_ENTRY_1: u32 = crc32Entry(1);
const CRC32_ENTRY_2: u32 = crc32Entry(2);
const CRC32_ENTRY_128: u32 = crc32Entry(128);
const CRC32_ENTRY_255: u32 = crc32Entry(255);

const CRC32_TABLE: u32[256] = [crc32Entry(i) for i in 0..256];
const CRC32_CHECK: u32 = crc32OfDigits();
const FACT_10: i32 = factorial(10);

// Impure helper: mutates global state, must NOT be folded by comptime-eval.
let gCounter: i32 = 41;
function bumpCounter(): i32 {
  gCounter = gCounter + 1;
  return gCounter;
}

export function test_comptime_crc32_and_recursion(): i32 {
  if (CRC32_ENTRY_0 != 0x00000000u32) return 1;
  if (CRC32_ENTRY_1 != 0x77073096u32) return 2;
  if (CRC32_ENTRY_2 != 0xee0e612cu32) return 3;
  if (CRC32_ENTRY_128 != 0xedb88320u32) return 4;
  if (CRC32_ENTRY_255 != 0x2d02ef8du32) return 5;

  if (CRC32_TABLE[0] != 0x00000000u32) return 6;
  if (CRC32_TABLE[1] != 0x77073096u32) return 7;
  if (CRC32_TABLE[2] != 0xee0e612cu32) return 8;
  if (CRC32_TABLE[128] != 0xedb88320u32) return 9;
  if (CRC32_TABLE[255] != 0x2d02ef8du32) return 10;

  if (CRC32_CHECK != 0xcbf43926u32) return 11;
  if (FACT_10 != 3628800) return 12;

  const localFold: i32 = factorial(6);
  if (localFold != 720) return 13;

  // Verify impure call still executes at runtime.
  let v1 = bumpCounter();
  let v2 = bumpCounter();
  if (v1 != 42 || v2 != 43) return 14;

  return 0;
}
