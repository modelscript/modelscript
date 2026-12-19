/* SPDX-License-Identifier: AGPL-3.0-or-later */
/* RV32IMAC freestanding startup stub for QEMU virt (0x80000000). */

.section .text.init, "ax"
.globl _start
.type _start, @function
_start:
  /* Initialize stack pointer (16-byte aligned). */
  la    sp, _stack_top

  /* Zero-initialize .bss. */
  la    t0, __bss_start
  la    t1, __bss_end
1:
  bgeu  t0, t1, 2f
  sw    zero, 0(t0)
  addi  t0, t0, 4
  j     1b
2:
  call  __ms_init
  call  kernel_main

3:
  wfi
  j     3b
.size _start, . - _start
