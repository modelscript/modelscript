// SPDX-License-Identifier: AGPL-3.0-or-later

export function test_inline_asm(): i32 {
  let maxLeaf: i32 = 0;
  let vendB: i32 = 0;
  let vendC: i32 = 0;
  let vendD: i32 = 0;
  let tsLo: u32 = 0;
  let tsHi: u32 = 0;
  let tsLo2: u32 = 0;
  let tsHi2: u32 = 0;

  unsafe {
    asm("nop");
    asm("pause");
    asm("mfence");
    asm("lfence");
    asm("sfence");

    asm("cpuid") {
      eax = 0 -> maxLeaf;
      ebx -> vendB;
      ecx -> vendC;
      edx -> vendD;
    }

    asm("rdtsc") {
      eax -> tsLo;
      edx -> tsHi;
    }
    asm("nop");
    asm("rdtsc") {
      eax -> tsLo2;
      edx -> tsHi2;
    }
  }

  // On WASM targetMode() == 0, inline asm is a safe no-op.
  // On native C23/x64 (targetMode() == 1), verify cpuid and rdtsc populated outputs.
  if (targetMode() == 1) {
    if (maxLeaf <= 0) return 1;
    if (vendB == 0 && vendC == 0 && vendD == 0) return 2;
    if (tsLo == 0 && tsHi == 0 && tsLo2 == 0 && tsHi2 == 0) return 3;
  }
  return 0;
}
