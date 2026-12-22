// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc guide [--agent]` — prints a concise getting-started guide for humans
// or an embedded AI-agent primer matching `native/llms.txt`.
// Stage-0 safe: zero generics, no `Class*` pointer arrays, no `*Mark` 6-char locals.
import { print } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

function writeAgentGuide(b: ByteBuffer): void {
  b.writeString("# ModelScript Native (msc) - AI Agent Primer\n\n" as u8*);

  b.writeString("## Modern User Idioms (USE THESE)\n" as u8*);
  b.writeString("- Auto runtime init: hosted `main()` and `test` blocks call `arenaInit(16)` automatically.\n" as u8*);
  b.writeString("- Prelude (zero imports): String, Vector, HashMap, HashSet, Display, Error, println, eprintln, format, assertTrue.\n" as u8*);
  b.writeString("- Safe strings: \"hello\" is `String` (supports ==, !=, +, .len, .slice). Use c\"...\" only for C FFI `u8*`.\n" as u8*);
  b.writeString("- Literals: `let xs: Vector<i32> = [1, 2];` and `let m: HashMap<String, i32> = { \"k\": 1 };`.\n" as u8*);
  b.writeString("- Loops & ternary: `for (x in xs) {}`, `for (i in 0..n) {}`, `a if cond else b` (not ? :).\n" as u8*);
  b.writeString("- Types: `struct` (value), `class` (ref/OOP), `enum` (tagged union + exhaustive switch), `T?` (nullable).\n" as u8*);
  b.writeString("- Errors: `throws Error`, `try { ... } catch (e) { ... }`, `expr catch fallback`.\n" as u8*);
  b.writeString("- Tests: `test \"name\" { if (bad) return 1; }` (implicit return 0, auto-catches throws).\n" as u8*);
  b.writeString("- Layer 3: SI units (`f64<m>`, `f64<m/s>`, `f64<kg>`, `f64<J>`) + in-body `require`/`ensure` contracts.\n" as u8*);
  b.writeString("- Raw pointers require `unsafe { ... }`; avoid `as u8*` for ordinary strings.\n\n" as u8*);

  b.writeString("## Stage-0 Compiler Rules (DO NOT COPY INTO USER CODE)\n" as u8*);
  b.writeString("`packages/compiler/src/` builds with bootstrap `msc0`:\n" as u8*);
  b.writeString("- No generics, no Class* arrays, manual alloc/scratch, `\"...\" as u8*` + ByteBuffer.writeString.\n" as u8*);
  b.writeString("- Never copy those workarounds into user apps, examples, or tests.\n\n" as u8*);

  b.writeString("## Canonical Short Stdlib Imports (`@modelscript/std/<ns>`)\n" as u8*);
  b.writeString("coll, core, dae, data, diagram, domain, fmt, fs, gpu, http, io, json,\n" as u8*);
  b.writeString("knowledge, math, mem, ml, nn, regex, solve, sync, tensor, test, text, time, units\n\n" as u8*);

  b.writeString("## Fast Inner Loop\n" as u8*);
  b.writeString("  msc check --diag-format=json <file.ms>   # Typecheck + lint (fastest)\n" as u8*);
  b.writeString("  msc test --format=json [paths...]        # Run *.test.ms suites\n" as u8*);
  b.writeString("  msc run <file.ms> [-- args...]           # Compile native ELF & run\n" as u8*);
  b.writeString("  msc fmt [--check] <files...>             # Canonical formatting\n" as u8*);
  b.writeString("  msc outline <file.ms>                    # Symbol & signature outline\n" as u8*);
  b.writeString("  msc api <module>                         # Exported stdlib signatures\n" as u8*);
  b.writeString("  msc explain <code>                       # Diagnostic explanation\n" as u8*);
  b.writeString("  msc mcp                                  # MCP server over stdio\n" as u8*);
}

function writeHumanGuide(b: ByteBuffer): void {
  b.writeString("ModelScript Native (msc) - Quick Getting Started Guide\n\n" as u8*);

  b.writeString("1. Scaffold or write your first program:\n" as u8*);
  b.writeString("     msc init app my-app\n" as u8*);
  b.writeString("   Or save `hello.ms`:\n" as u8*);
  b.writeString("     export function main(): i32 {\n" as u8*);
  b.writeString("       println(\"Hello, ModelScript!\");\n" as u8*);
  b.writeString("       return 0;\n" as u8*);
  b.writeString("     }\n\n" as u8*);

  b.writeString("2. Run, check, format, and test:\n" as u8*);
  b.writeString("     msc run hello.ms           # Compile to native ELF and execute\n" as u8*);
  b.writeString("     msc check hello.ms         # Fast typecheck + lint without codegen\n" as u8*);
  b.writeString("     msc fmt hello.ms           # Format in place\n" as u8*);
  b.writeString("     msc test                   # Discover and run *.test.ms files\n" as u8*);
  b.writeString("     msc repl                   # Interactive compile-and-run REPL\n\n" as u8*);

  b.writeString("3. Key language features:\n" as u8*);
  b.writeString("   - Layer 1 (Everyday): safe `String`, `Vector`, `HashMap`, `struct`/`class`, `T?`, `throws`/`catch`, `test \"...\" {}`\n" as u8*);
  b.writeString("   - Layer 2 (Systems):  zero-GC arena/heap, `unsafe` pointers, SIMD, `@kernel` GPU (WGSL/SPIR-V)\n" as u8*);
  b.writeString("   - Layer 3 (Science):  SI unit types (`f64<m/s>`), `require`/`ensure` contracts, SoA DAE engine\n\n" as u8*);

  b.writeString("4. Explore docs & examples:\n" as u8*);
  b.writeString("   - `native/docs/tour-15min.md`, `rosetta-stone.md`, `layers.md`\n" as u8*);
  b.writeString("   - `native/examples/{hello,cli-tool,http-json,verified-physics,gpu-compute,modelica-dae}/main.ms`\n" as u8*);
  b.writeString("   - AI agent primer: `msc guide --agent` or `native/llms.txt`\n" as u8*);
}

export function runCliGuide(agentMode: bool): i32 {
  let b = new ByteBuffer(4096);
  if (agentMode) {
    writeAgentGuide(b);
  } else {
    writeHumanGuide(b);
  }
  print(b.data as usize, b.len as usize);
  return 0;
}
