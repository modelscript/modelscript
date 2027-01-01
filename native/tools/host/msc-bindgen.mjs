#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone `msc bindgen` CLI: parses a C header via `clang -Xclang -ast-dump=json`
// and emits idiomatic ModelScript FFI bindings (structs, unions, bitfields, FAMs,
// enums, typedefs, #define integer macros, readonly/noalias pointers, variadics).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MS_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "declare",
  "default",
  "defer",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "get",
  "if",
  "implements",
  "import",
  "in",
  "interface",
  "is",
  "let",
  "macro",
  "match",
  "new",
  "null",
  "of",
  "override",
  "package",
  "private",
  "protected",
  "public",
  "readonly",
  "return",
  "set",
  "static",
  "struct",
  "super",
  "switch",
  "test",
  "this",
  "throw",
  "throws",
  "true",
  "try",
  "type",
  "typeof",
  "union",
  "unsafe",
  "using",
  "var",
  "void",
  "where",
  "while",
  "with",
  "yield",
  "asm",
]);

function sanitizeIdent(name) {
  if (!name) return "_";
  let clean = name.replace(/[^A-Za-z0-9_]/g, "_");
  if (/^[0-9]/.test(clean)) clean = "_" + clean;
  if (MS_KEYWORDS.has(clean)) clean = clean + "_";
  return clean;
}

function printHelp() {
  console.log(`msc bindgen - Generate ModelScript FFI bindings from a C header

USAGE:
    msc bindgen [options] <header.h> [-o <out.ms>]

OPTIONS:
    -o <out.ms>        Write bindings to file (defaults to stdout)
    --lib <name>       External library name for @external (default: libc)
    -I <dir>           Add header include directory (repeatable)
    -D <macro>         Define preprocessor macro (repeatable)
    --std=<std>        C standard: c11 | c17 | c23 (default: c23)
    --include-deps     Include declarations from transitively included headers
    --no-macros        Skip emitting integer #define macros
    -h, --help         Print this help message`);
}

function parseArgs(argv) {
  const opts = {
    header: null,
    out: null,
    lib: "libc",
    includes: [],
    defines: [],
    std: "c23",
    includeDeps: false,
    noMacros: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "-o" && i + 1 < argv.length) {
      opts.out = argv[++i];
    } else if (a.startsWith("-o=")) {
      opts.out = a.slice(3);
    } else if (a === "--lib" && i + 1 < argv.length) {
      opts.lib = argv[++i];
    } else if (a.startsWith("--lib=")) {
      opts.lib = a.slice(6);
    } else if (a === "-I" && i + 1 < argv.length) {
      opts.includes.push(argv[++i]);
    } else if (a.startsWith("-I") && a.length > 2) {
      opts.includes.push(a.slice(2));
    } else if (a === "-D" && i + 1 < argv.length) {
      opts.defines.push(argv[++i]);
    } else if (a.startsWith("-D") && a.length > 2) {
      opts.defines.push(a.slice(2));
    } else if (a.startsWith("--std=")) {
      opts.std = a.slice(6);
    } else if (a === "--include-deps") {
      opts.includeDeps = true;
    } else if (a === "--no-macros") {
      opts.noMacros = true;
    } else if (!a.startsWith("-") && !opts.header) {
      opts.header = a;
    } else {
      throw new Error(`Unknown or incomplete option: ${a}`);
    }
  }
  return opts;
}

function stripQualifiers(qt) {
  return qt
    .replace(/\b(const|volatile|restrict|_Atomic|__restrict__|__restrict)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isRestrictPtr(qt) {
  return /\*\s*(const\s+|volatile\s+)*(restrict|__restrict__|__restrict)\b/.test(qt);
}

function mapPrimitiveBase(raw) {
  const s = raw.replace(/\s+/g, " ").trim();
  const table = {
    void: "void",
    _Bool: "bool",
    bool: "bool",
    char: "i8",
    "signed char": "i8",
    "unsigned char": "u8",
    short: "i16",
    "short int": "i16",
    "signed short": "i16",
    "signed short int": "i16",
    "unsigned short": "u16",
    "unsigned short int": "u16",
    int: "i32",
    signed: "i32",
    "signed int": "i32",
    unsigned: "u32",
    "unsigned int": "u32",
    long: "i64",
    "long int": "i64",
    "signed long": "i64",
    "signed long int": "i64",
    "unsigned long": "u64",
    "unsigned long int": "u64",
    "long long": "i64",
    "long long int": "i64",
    "signed long long": "i64",
    "signed long long int": "i64",
    "unsigned long long": "u64",
    "unsigned long long int": "u64",
    __int128: "i128",
    __int128_t: "i128",
    "unsigned __int128": "u128",
    __uint128_t: "u128",
    int8_t: "i8",
    uint8_t: "u8",
    int16_t: "i16",
    uint16_t: "u16",
    int32_t: "i32",
    uint32_t: "u32",
    int64_t: "i64",
    uint64_t: "u64",
    size_t: "usize",
    uintptr_t: "usize",
    ssize_t: "isize",
    intptr_t: "isize",
    ptrdiff_t: "isize",
    _Float16: "f16",
    __fp16: "f16",
    __bf16: "bf16",
    float: "f32",
    double: "f64",
    "long double": "f64",
  };
  if (Object.prototype.hasOwnProperty.call(table, s)) return table[s];
  if (s.startsWith("struct ")) return sanitizeIdent(s.slice(7).trim());
  if (s.startsWith("union ")) return sanitizeIdent(s.slice(6).trim());
  if (s.startsWith("enum ")) return sanitizeIdent(s.slice(5).trim());
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return sanitizeIdent(s);
  return null;
}

function mapCType(typeObj, anonRecordNames) {
  if (!typeObj) return "usize";
  const rawQt = (typeObj.qualType || "").trim();
  if (!rawQt) return "usize";

  // Function pointer: e.g. "int (*)(int, char *)"
  if (rawQt.includes("(*)(") || /\(\*\s*[A-Za-z0-9_]*\)\s*\(/.test(rawQt)) {
    return "usize";
  }

  // Flexible array member: "T[]"
  const famMatch = rawQt.match(/^(.*)\[\s*\]$/);
  if (famMatch) {
    const elem = mapCType({ qualType: famMatch[1].trim() }, anonRecordNames);
    return `${elem}[...]`;
  }

  // Fixed-size array: "T[N]"
  const arrMatch = rawQt.match(/^(.*)\[\s*(\d+)\s*\]$/);
  if (arrMatch) {
    const elem = mapCType({ qualType: arrMatch[1].trim() }, anonRecordNames);
    return `${elem}[${arrMatch[2]}]`;
  }

  // Pointer types (handle nested pointers right-to-left)
  const ptrIdx = rawQt.lastIndexOf("*");
  if (ptrIdx !== -1) {
    const before = rawQt.slice(0, ptrIdx).trim();
    const isConstPointee = /\bconst\b/.test(before);
    const baseClean = stripQualifiers(before);
    let mappedBase = mapPrimitiveBase(baseClean);
    if (!mappedBase || mappedBase === "void" || mappedBase === "i8") {
      // C void* and char* map ergonomically to u8* / readonly u8*.
      if (mappedBase === "void" || mappedBase === "i8") {
        mappedBase = "u8";
      } else {
        // Fallback for anonymous or complex pointee types.
        mappedBase = "u8";
      }
    }
    if (isConstPointee && !mappedBase.includes("*")) {
      return `readonly ${mappedBase}*`;
    }
    if (before.includes("*")) {
      const inner = mapCType({ qualType: before }, anonRecordNames);
      return `${inner}*`;
    }
    return `${mappedBase}*`;
  }

  // Anonymous record reference resolved via typedef table
  if (anonRecordNames && anonRecordNames.has(rawQt)) {
    return anonRecordNames.get(rawQt);
  }

  const clean = stripQualifiers(rawQt);
  const prim = mapPrimitiveBase(clean);
  if (prim) return prim;

  // Fallback for desugared type if provided
  if (typeObj.desugaredQualType && typeObj.desugaredQualType !== rawQt) {
    return mapCType({ qualType: typeObj.desugaredQualType }, anonRecordNames);
  }
  return "usize";
}

function getFieldBitWidth(fieldNode) {
  if (!fieldNode.isBitfield || !Array.isArray(fieldNode.inner)) return null;
  for (const child of fieldNode.inner) {
    if (child.kind === "ConstantExpr" && child.value !== undefined) {
      const v = parseInt(child.value, 10);
      if (!Number.isNaN(v)) return v;
    }
    if (child.kind === "IntegerLiteral" && child.value !== undefined) {
      const v = parseInt(child.value, 10);
      if (!Number.isNaN(v)) return v;
    }
  }
  return null;
}

function extractIntegerMacros(headerPath) {
  const src = fs.readFileSync(headerPath, "utf8");
  const macros = [];
  const seen = new Set();
  for (const line of src.split(/\r?\n/)) {
    const m = line.match(
      /^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)\s+([+-]?(?:0[xX][0-9A-Fa-f]+|0[bB][01]+|\d+))[uUlL]*\s*(?:\/\/.*|\/\*.*\*\/)?$/,
    );
    if (!m) continue;
    const name = m[1];
    const lit = m[2];
    if (seen.has(name)) continue;
    seen.add(name);
    let val;
    try {
      val = BigInt(lit);
    } catch {
      continue;
    }
    const isI32 = val >= -2147483648n && val <= 2147483647n;
    const ty = isI32 ? "i32" : "i64";
    const formatted = isI32 ? lit : `${lit}i64`;
    macros.push(`export const ${sanitizeIdent(name)}: ${ty} = ${formatted};`);
  }
  return macros;
}

function hasPackedAttr(node) {
  if (!Array.isArray(node.inner)) return false;
  return node.inner.some((c) => c.kind === "PackedAttr");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (!opts.header) {
    printHelp();
    process.exit(1);
  }

  const absHeader = path.resolve(opts.header);
  if (!fs.existsSync(absHeader)) {
    console.error(`msc bindgen: header not found: ${opts.header}`);
    process.exit(1);
  }

  const clangArgs = ["-x", "c", `-std=${opts.std}`, "-Xclang", "-ast-dump=json", "-fsyntax-only"];
  for (const inc of opts.includes) clangArgs.push("-I", inc);
  for (const def of opts.defines) clangArgs.push("-D", def);
  clangArgs.push(absHeader);

  const res = spawnSync("clang", clangArgs, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    console.error(`msc bindgen: failed to run clang: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0 && !res.stdout) {
    console.error(res.stderr || `clang exited with status ${res.status}`);
    process.exit(res.status || 1);
  }

  const ast = JSON.parse(res.stdout);
  const decls = Array.isArray(ast.inner) ? ast.inner : [];

  // Track effective file path across Clang's elided `loc.file` inheritance.
  let curFile = "";
  const topDecls = [];
  for (const d of decls) {
    if (d.loc && d.loc.file) {
      curFile = path.resolve(d.loc.file);
    }
    if (d.isImplicit) continue;
    const inTarget = opts.includeDeps || curFile === absHeader;
    if (inTarget) topDecls.push(d);
  }

  // First pass: map anonymous RecordDecl IDs to typedef names (`typedef struct { ... } Foo;`).
  const recordById = new Map();
  const anonRecordNameById = new Map();
  const anonRecordNames = new Map();
  for (const d of topDecls) {
    if (d.kind === "RecordDecl" && d.id) {
      recordById.set(d.id, d);
    }
    if (d.kind === "TypedefDecl" && d.name && Array.isArray(d.inner)) {
      const rec = d.inner.find((c) => c.kind === "RecordType" || c.kind === "ElaboratedType");
      const ownId = rec ? rec.ownedTagDecl?.id || rec.decl?.id || null : null;
      if (ownId && recordById.has(ownId)) {
        const rd = recordById.get(ownId);
        if (!rd.name) {
          anonRecordNameById.set(ownId, sanitizeIdent(d.name));
        }
      }
    }
  }

  const lines = [];
  lines.push(`// SPDX-License-Identifier: AGPL-3.0-or-later`);
  lines.push(`// Generated by \`msc bindgen\` from ${path.basename(absHeader)}`);
  lines.push(``);

  // Integer #define macros
  if (!opts.noMacros) {
    const macros = extractIntegerMacros(absHeader);
    if (macros.length > 0) {
      lines.push(`// Macros`);
      for (const m of macros) lines.push(m);
      lines.push(``);
    }
  }

  const emittedTypes = new Set();

  // Enums
  for (const d of topDecls) {
    if (d.kind !== "EnumDecl") continue;
    const enumName = d.name ? sanitizeIdent(d.name) : null;
    if (enumName && !emittedTypes.has(enumName)) {
      lines.push(`export type ${enumName} = i32;`);
      emittedTypes.add(enumName);
    }
    let nextVal = 0;
    for (const c of d.inner || []) {
      if (c.kind !== "EnumConstantDecl" || !c.name) continue;
      let val = nextVal;
      if (Array.isArray(c.inner)) {
        const ce = c.inner.find((x) => x.kind === "ConstantExpr" && x.value !== undefined);
        if (ce) {
          const parsed = parseInt(ce.value, 10);
          if (!Number.isNaN(parsed)) val = parsed;
        }
      }
      lines.push(`export const ${sanitizeIdent(c.name)}: i32 = ${val};`);
      nextVal = val + 1;
    }
    lines.push(``);
  }

  // Structs & Unions
  for (const d of topDecls) {
    if (d.kind !== "RecordDecl" || !d.completeDefinition) continue;
    const recName = d.name ? sanitizeIdent(d.name) : anonRecordNameById.get(d.id);
    if (!recName || emittedTypes.has(recName)) continue;
    emittedTypes.add(recName);

    const kw = d.tagUsed === "union" ? "union" : "struct";
    if (hasPackedAttr(d)) lines.push(`@packed`);
    lines.push(`@repr(C)`);
    lines.push(`export ${kw} ${recName} {`);

    let anonIdx = 0;
    let bitGroupIdx = 0;
    let bfBackingTy = null;
    let bfBits = 0;
    let bfOffset = 0;
    let bfFields = [];
    const flushBitGroup = () => {
      if (!bfBackingTy || bfFields.length === 0) return;
      lines.push(`  _bits${bitGroupIdx++}: ${bfBackingTy} {`);
      for (const bf of bfFields) {
        lines.push(`    ${bf.name}: ${bf.ty}[${bf.lo}..${bf.hi}];`);
      }
      lines.push(`  };`);
      bfBackingTy = null;
      bfBits = 0;
      bfOffset = 0;
      bfFields = [];
    };
    const typeBitWidth = (t) => {
      if (t === "u8" || t === "i8") return 8;
      if (t === "u16" || t === "i16") return 16;
      if (t === "u32" || t === "i32") return 32;
      if (t === "u64" || t === "i64") return 64;
      return 32;
    };
    for (const f of d.inner || []) {
      if (f.kind !== "FieldDecl") continue;
      const fname = f.name ? sanitizeIdent(f.name) : `_pad${anonIdx++}`;
      const fty = mapCType(f.type, anonRecordNames);
      const bw = getFieldBitWidth(f);
      if (bw !== null) {
        const unitBits = typeBitWidth(fty);
        if (bfBackingTy !== fty || bfOffset + bw > unitBits) {
          flushBitGroup();
          bfBackingTy = fty;
          bfBits = unitBits;
          bfOffset = 0;
        }
        if (f.name) {
          bfFields.push({ name: fname, ty: fty, lo: bfOffset, hi: bfOffset + bw });
        }
        bfOffset += bw;
      } else {
        flushBitGroup();
        lines.push(`  ${fname}: ${fty};`);
      }
    }
    flushBitGroup();
    lines.push(`}`);
    lines.push(``);
  }

  // Typedefs
  for (const d of topDecls) {
    if (d.kind !== "TypedefDecl" || !d.name) continue;
    const alias = sanitizeIdent(d.name);
    if (emittedTypes.has(alias)) continue;
    const qt = d.type ? d.type.qualType || "" : "";
    const clean = stripQualifiers(qt);
    // Skip redundant `typedef struct Foo Foo;`.
    if (clean === `struct ${d.name}` || clean === `union ${d.name}` || clean === `enum ${d.name}`) {
      continue;
    }
    const mapped = mapCType(d.type, anonRecordNames);
    if (mapped === alias) continue;
    emittedTypes.add(alias);
    lines.push(`export type ${alias} = ${mapped};`);
  }
  if (lines[lines.length - 1] !== "") lines.push(``);

  // Functions
  const emittedFns = new Set();
  for (const d of topDecls) {
    if (d.kind !== "FunctionDecl" || !d.name) continue;
    if (d.storageClass === "static") continue;
    if (emittedFns.has(d.name)) continue;
    emittedFns.add(d.name);

    const fnQt = d.type ? d.type.qualType || "" : "";
    const retMatch = fnQt.split("(")[0].trim();
    const retTy = mapCType({ qualType: retMatch || "void" }, anonRecordNames);

    const params = [];
    let pIdx = 0;
    for (const c of d.inner || []) {
      if (c.kind !== "ParmVarDecl") continue;
      const pname = c.name ? sanitizeIdent(c.name) : `arg${pIdx}`;
      const pqt = c.type ? c.type.qualType || "" : "";
      const pty = mapCType(c.type, anonRecordNames);
      const noalias = isRestrictPtr(pqt) && pty.includes("*") ? "@noalias " : "";
      params.push(`${noalias}${pname}: ${pty}`);
      pIdx++;
    }
    if (d.variadic) params.push("...");

    lines.push(`@external("${opts.lib}", "${d.name}")`);
    lines.push(`export declare function ${sanitizeIdent(d.name)}(${params.join(", ")}): ${retTy};`);
    lines.push(``);
  }

  const output =
    lines
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd() + "\n";
  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, output, "utf8");
  } else {
    process.stdout.write(output);
  }
}

main();
