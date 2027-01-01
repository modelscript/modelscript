// SPDX-License-Identifier: AGPL-3.0-or-later
// Grouped Cargo-style CLI help output (`msc --help`).
// Stage-0 safe: zero generics, no `Class*` pointer arrays.
import { print } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

export function printGroupedHelp(): void {
  let b = new ByteBuffer(4096);
  b.writeString("msc - Self-hosted ModelScript compiler\n\n" as u8*);
  b.writeString("USAGE:\n" as u8*);
  b.writeString("    msc <command> [options] [args]\n" as u8*);
  b.writeString("    msc [options] <input.ms> [-o <out.wasm>]\n\n" as u8*);

  b.writeString("Core Commands:\n" as u8*);
  b.writeString("    build <file.ms> [-o <out>]   Compile a source file (default command)\n" as u8*);
  b.writeString("    web build|dev <app.msx>      Bundle .msx app to web or run live-reload dev server\n" as u8*);
  b.writeString("    check <file.ms>              Parse, elaborate, and typecheck without codegen\n" as u8*);
  b.writeString("    run <file.ms> [-- args...]   Compile to native ELF and execute, forwarding args\n" as u8*);
  b.writeString("    test [paths...]              Discover and run *.test.ms test suites\n" as u8*);
  b.writeString("    fmt [--check] <files...>     Format source files in place (or verify with --check)\n" as u8*);
  b.writeString("    lint [--fix] <file.ms>       Run linter checks and optional auto-fixes\n" as u8*);
  b.writeString("    init <template> [dir]        Scaffold a project (app | lib | sim | dsl)\n" as u8*);
  b.writeString("    doc <file.ms> [-o <out.md>]  Generate Markdown docs from /// comments & contracts\n" as u8*);
  b.writeString("    bindgen <header.h> [-o <out.ms>]\n" as u8*);
  b.writeString("                                 Generate ModelScript FFI bindings from a C header\n" as u8*);
  b.writeString("    repl                         Start an interactive compile-and-run REPL\n" as u8*);
  b.writeString("    inspect <file.ms> [flags]    Inspect memory rungs, SIMD, units & proofs\n" as u8*);
  b.writeString("    clean [--cache-dir=<path>]   Remove incremental compiler cache directory\n\n" as u8*);

  b.writeString("Verification & Safety:\n" as u8*);
  b.writeString("    audit [--json] <file.ms>     Run semantic safety & soundness audit\n" as u8*);
  b.writeString("    --verify=infer|strict|runtime|off\n" as u8*);
  b.writeString("                                 Contract verification mode\n" as u8*);
  b.writeString("    --verify-opt[=cert]          Verify HIR/MIR optimizations preserve semantics\n" as u8*);
  b.writeString("    --verify-codegen             Validate generated WASM/x64 against MIR\n" as u8*);
  b.writeString("    --verify-mir                 Verify MIR invariants before emission\n" as u8*);
  b.writeString("    --verify-mir-roundtrip       Verify MIR print/parse structural round-trip\n" as u8*);
  b.writeString("    --verify-mir-opt             Verify MIR optimizations and round-trip\n" as u8*);
  b.writeString("    --audit-safety               Emit safety audit report\n" as u8*);
  b.writeString("    --audit-safety-std           Audit standard library safety annotations\n" as u8*);
  b.writeString("    --emit-contracts-json        Emit inferred/declared contracts as JSON\n" as u8*);
  b.writeString("    --emit-certs-json            Emit proof certificates as JSON\n" as u8*);
  b.writeString("    --emit-proof-lock            Emit proof lock manifest JSON\n" as u8*);
  b.writeString("    --check-proof-lock=<path>    Validate proof lock manifest against program\n" as u8*);
  b.writeString("    --lean-allow-sorry           Allow `sorry` placeholders in Lean export\n" as u8*);
  b.writeString("    --lean-int=bitvec            Model fixed-width ints as Lean BitVec\n" as u8*);
  b.writeString("    --unproved-only              Emit only unproved Lean obligations\n" as u8*);
  b.writeString("    --sanitize=overflow|bounds|all\n" as u8*);
  b.writeString("                                 Enable runtime overflow and/or bounds checks\n" as u8*);
  b.writeString("    --check-bounds               Enable bounds checks (default on)\n" as u8*);
  b.writeString("    --no-bounds-check            Disable runtime bounds checks\n\n" as u8*);

  b.writeString("Backends:\n" as u8*);
  b.writeString("    --emit=<target>              wasm | wasm-mir | c23 | c23-mir | c23-split |\n" as u8*);
  b.writeString("                                 shared | c23-shared | lean | mir | wgsl-mir |\n" as u8*);
  b.writeString("                                 spirv-mir | elf-x64 | x64-obj | aarch64 |\n" as u8*);
  b.writeString("                                 riscv | thumb | pe64 | amdgpu | intel-xe\n" as u8*);
  b.writeString("    --mir                        Use the MIR compilation pipeline\n" as u8*);
  b.writeString("    --opt-mir[=0|1|2]            Set MIR optimization level\n" as u8*);
  b.writeString("    --fast-math                  Allow reassociating floating-point optimizations\n" as u8*);
  b.writeString("    --simd-width=128|256         Select target SIMD vector width\n" as u8*);
  b.writeString("    --cpu=baseline|v2|v3|native  Select x86-64 target CPU feature level\n" as u8*);
  b.writeString("    --addr-model=linear32|flat64 Select pointer address model (default: linear32)\n" as u8*);
  b.writeString("    --egraph-opt / --no-egraph-opt\n" as u8*);
  b.writeString("                                 Toggle e-graph equality saturation pass\n" as u8*);
  b.writeString("    --emit-header[=<path.h>]     Emit accompanying C23 header file\n" as u8*);
  b.writeString("    --static-mem-pages=<N>       Set static C23 linear memory size in 64KiB pages\n" as u8*);
  b.writeString("    --target=<triple>            Set package target triple\n" as u8*);
  b.writeString("    --wasm-gc                    Enable native WasmGC structs\n" as u8*);
  b.writeString("    --shared-memory              Emit shared WebAssembly linear memory\n" as u8*);
  b.writeString("    --wasm-tail-call             Enable WASM tail-call instructions\n" as u8*);
  b.writeString("    --wasm-relaxed-simd          Enable WASM relaxed SIMD instructions\n" as u8*);
  b.writeString("    --gpu-f64 / --gpu-i64        Enable 64-bit float/int in SPIR-V output\n" as u8*);
  b.writeString("    --lang=<locale|lang>         Select diagnostic locale (ar) or polyglot language\n\n" as u8*);

  b.writeString("Editor & Agent Servers:\n" as u8*);
  b.writeString("    --lsp                        Run Language Server Protocol server over stdio\n" as u8*);
  b.writeString("    --dap                        Run Debug Adapter Protocol server over stdio\n\n" as u8*);

  b.writeString("Diagnostics:\n" as u8*);
  b.writeString("    --diag-format=text|json|sarif\n" as u8*);
  b.writeString("                                 Select diagnostic output format\n" as u8*);
  b.writeString("    --warn                       Enable compiler warnings\n" as u8*);
  b.writeString("    --warn-strict                Enable strict warning checks\n" as u8*);
  b.writeString("    --warnings-as-errors         Treat all warnings as fatal errors\n" as u8*);
  b.writeString("    --rule=<id>                  Run only the specified lint rule\n" as u8*);
  b.writeString("    --disable-rule=<id>          Suppress the specified lint rule\n" as u8*);
  b.writeString("    --debug                      Emit names, error traces, and C23 debug lines\n" as u8*);
  b.writeString("    --emit-names                 Emit symbol name sections\n" as u8*);
  b.writeString("    --no-cache                   Bypass incremental compilation cache\n" as u8*);
  b.writeString("    --cache-dir=<path>           Override cache directory (default: .msc-cache)\n" as u8*);
  b.writeString("    --tables=<path>              Override embedded GLR parser tables path\n" as u8*);
  b.writeString("    --explain-alloc              Explain heap/stack/arena allocation decisions\n" as u8*);
  b.writeString("    --alloc-stats                Print arena/pool/scratch allocation summary\n" as u8*);
  b.writeString("    --alloc-phases               Print per-phase allocation deltas\n" as u8*);
  b.writeString("    --warn-redundant-stack-guard Warn on redundant stack guards\n" as u8*);
  b.writeString("    --warn-ptr-launder           Warn on pointer laundering patterns\n" as u8*);
  b.writeString("    --warn-rc-cycle              Warn on potential reference-count cycles\n" as u8*);
  b.writeString("    --version                    Print compiler version\n" as u8*);
  b.writeString("    -h, --help                   Print this help message\n" as u8*);

  print(b.data as usize, b.len as usize);
}
