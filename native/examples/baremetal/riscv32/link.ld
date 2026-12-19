/* SPDX-License-Identifier: AGPL-3.0-or-later */
/* RV32IMAC freestanding linker script (QEMU virt RAM at 0x80000000). */

ENTRY(_start)

MEMORY
{
  RAM (rwx) : ORIGIN = 0x80000000, LENGTH = 128M
}

SECTIONS
{
  .text :
  {
    . = ALIGN(4);
    KEEP(*(.text.init))
    *(.text)
    *(.text*)
    . = ALIGN(4);
  } > RAM

  .rodata :
  {
    . = ALIGN(4);
    *(.rodata)
    *(.rodata*)
    *(.srodata*)
    . = ALIGN(4);
  } > RAM

  .data :
  {
    . = ALIGN(4);
    *(.data)
    *(.data*)
    *(.sdata*)
    . = ALIGN(4);
  } > RAM

  .bss :
  {
    . = ALIGN(4);
    __bss_start = .;
    *(.bss)
    *(.bss*)
    *(.sbss*)
    *(COMMON)
    . = ALIGN(4);
    __bss_end = .;
  } > RAM

  . = ALIGN(16);
  _stack_top = ORIGIN(RAM) + 1M;

  /DISCARD/ :
  {
    *(.comment)
    *(.note*)
    *(.eh_frame*)
  }
}
