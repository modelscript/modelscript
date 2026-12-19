/* SPDX-License-Identifier: AGPL-3.0-or-later */
/* x86_64 freestanding linker script (loaded at 1 MiB). */

ENTRY(_start)

SECTIONS
{
  . = 0x100000;

  .text : ALIGN(4096)
  {
    KEEP(*(.text.init))
    *(.text)
    *(.text*)
  }

  .rodata : ALIGN(4096)
  {
    *(.rodata)
    *(.rodata*)
  }

  .data : ALIGN(4096)
  {
    *(.data)
    *(.data*)
  }

  .bss : ALIGN(4096)
  {
    __bss_start = .;
    *(.bss)
    *(.bss*)
    *(COMMON)
    . = ALIGN(16);
    __bss_end = .;
  }

  /* 64 KiB bootstrap stack placed after .bss, 16-byte aligned. */
  .stack (NOLOAD) : ALIGN(16)
  {
    _stack_bottom = .;
    . += 65536;
    . = ALIGN(16);
    _stack_top = .;
  }

  /DISCARD/ :
  {
    *(.comment)
    *(.note*)
    *(.eh_frame*)
  }
}
