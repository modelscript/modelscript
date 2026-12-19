/* SPDX-License-Identifier: AGPL-3.0-or-later */
/* x86_64 freestanding startup stub. */

.section .text.init, "ax"
.globl _start
.type _start, @function
_start:
  /* Set up 16-byte aligned stack pointer. */
  lea   _stack_top(%rip), %rsp
  andq  $-16, %rsp
  xorl  %ebp, %ebp

  /* Zero-initialize .bss. */
  lea   __bss_start(%rip), %rdi
  lea   __bss_end(%rip), %rcx
  subq  %rdi, %rcx
  xorl  %eax, %eax
  rep   stosb

  call  __ms_init
  call  kernel_main

1:
  hlt
  jmp   1b
.size _start, . - _start
