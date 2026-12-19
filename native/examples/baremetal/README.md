# Bare-Metal Target Templates

Freestanding linker scripts and startup stubs (`crt0`) for linking ModelScript's
`-DMS_FREESTANDING` C23 output with **zero libc / OS dependencies** and **zero
undefined symbols**.

## Files

- `blink.ms` — Minimal zero-alloc bare-metal ModelScript program using typed `mmio` registers (`GpioRegs`) and `export function kernel_main(): i32`.
- `cortex-m4/` — ARM Cortex-M4 (`256 KiB` Flash at `0x08000000`, `64 KiB` SRAM at `0x20000000`), vector table, `Reset_Handler` (copies `.data`, zeroes `.bss`, calls `__ms_init()` and `kernel_main()`, loops `wfi`).
- `riscv32/` — RV32IMAC (QEMU `virt` RAM at `0x80000000`), `_start` (sets `sp`, zeroes `.bss`, calls `__ms_init` and `kernel_main`, loops `wfi`).
- `x86_64/` — x86_64 freestanding (loaded at `1 MiB`), `_start` (sets 16-byte aligned stack, zeroes `.bss`, calls `__ms_init` and `kernel_main`, loops `hlt`).

## Step 1: Emit Freestanding C23

From `/home/omar/git3/modelscript/native`:

```sh
./packages/compiler/bin/msc examples/baremetal/blink.ms --target=freestanding --emit=c23 -o build/blink.c
```

Under `-DMS_FREESTANDING`, the C23 emitter automatically exports both
`void __ms_init(void)` and every top-level `export function` (such as
`int32_t kernel_main(void)`) with external C linkage — **no wrapper shim is
needed**. Compiling `build/blink.c` with
`-DMS_FREESTANDING -ffreestanding -nostdlib -fno-builtin` produces zero
undefined symbols (`nm -u build/blink.o` is empty) and links directly against
`crt0.o`.

## Step 2: Build & Link Per Target (Direct Link, Zero Wrapper Shim)

### ARM Cortex-M4 (`thumbv7em-none-eabihf`)

```sh
clang --target=thumbv7em-none-eabihf -mcpu=cortex-m4 -std=c23 -O2 \
  -ffreestanding -nostdlib -fno-builtin -DMS_FREESTANDING \
  -c build/blink.c -o build/blink.o

clang --target=thumbv7em-none-eabihf -mcpu=cortex-m4 -O2 \
  -ffreestanding -nostdlib -fno-builtin \
  -c examples/baremetal/cortex-m4/crt0.c -o build/crt0.o

arm-none-eabi-ld -T examples/baremetal/cortex-m4/link.ld \
  build/crt0.o build/blink.o -o build/blink.elf
```

### RISC-V 32 (`riscv32-unknown-elf`, QEMU `virt`)

```sh
clang --target=riscv32-unknown-elf -march=rv32imac -mabi=ilp32 -std=c23 -O2 \
  -ffreestanding -nostdlib -fno-builtin -DMS_FREESTANDING \
  -c build/blink.c -o build/blink.o

clang --target=riscv32-unknown-elf -march=rv32imac -mabi=ilp32 \
  -c examples/baremetal/riscv32/crt0.s -o build/crt0.o

riscv32-unknown-elf-ld -T examples/baremetal/riscv32/link.ld \
  build/crt0.o build/blink.o -o build/blink.elf
```

Run under QEMU:

```sh
qemu-system-riscv32 -machine virt -bios none -nographic -kernel build/blink.elf
```

### x86_64 (`x86_64-none-elf`)

```sh
clang --target=x86_64-none-elf -std=c23 -O2 \
  -ffreestanding -nostdlib -fno-builtin -DMS_FREESTANDING \
  -c build/blink.c -o build/blink.o

clang --target=x86_64-none-elf \
  -c examples/baremetal/x86_64/crt0.s -o build/crt0.o

ld -T examples/baremetal/x86_64/link.ld -nostdlib \
  build/crt0.o build/blink.o -o build/blink.elf
```

With GCC instead of Clang on x86_64, replace `clang --target=x86_64-none-elf`
with `gcc -std=c2x` (or `-std=c23` on GCC 14+) and `-ffreestanding -nostdlib -fno-builtin -DMS_FREESTANDING`.
