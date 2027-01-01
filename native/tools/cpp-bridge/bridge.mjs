#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Scoped `cpp:"..."` interop bridge CLI.
// Inspects a C++ header via `clang++ -Xclang -ast-dump=json`, generates an
// `extern "C"` shim (`<key>_shim.cpp`), compiles it (`<key>_shim.o` and
// optional `.so`/`.a`), and emits typed ModelScript wrappers (`<key>.ms`) plus
// a manifest (`<key>.json`) and FNV-1a 64-bit header lookup indices for loader.ms.

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const BRIDGE_VERSION = "msc-cpp-bridge-v1";
const FNV_OFFSET_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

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
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "interface",
  "is",
  "let",
  "match",
  "meta",
  "mut",
  "new",
  "newtype",
  "null",
  "override",
  "private",
  "protected",
  "public",
  "readonly",
  "ref",
  "return",
  "self",
  "static",
  "struct",
  "super",
  "switch",
  "this",
  "throw",
  "throws",
  "trait",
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
]);

function fnv1a64Hex(str) {
  const bytes = Buffer.from(str, "utf8");
  let h = FNV_OFFSET_64;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]);
    h = (h * FNV_PRIME_64) & MASK_64;
  }
  return h.toString(16).padStart(16, "0");
}

function usage(exitCode = 1) {
  console.error(
    [
      "Usage: node tools/cpp-bridge/bridge.mjs --header <header> [options]",
      "Options:",
      "  --header <path>          C++ header path or include name (required)",
      "  --symbols <s1,s2,...>    Comma-separated symbols to export (optional; repeatable)",
      "  --cache-dir <dir>        Cache directory (default: .msc-cache/cpp)",
      "  --include <dir>          Extra include directory (repeatable)",
      "  --std <std>              C++ standard (default: c++20)",
      "  --shared                 Also build <key>_shim.so",
      "  --static                 Also build <key>_shim.a",
      "  --force                  Bypass cache hit and regenerate",
      "  --json                   Print manifest JSON to stdout",
    ].join("\n"),
  );
  process.exit(exitCode);
}

function parseArgs(argv) {
  const opts = {
    header: "",
    symbols: [],
    cacheDir: ".msc-cache/cpp",
    includes: [],
    std: "c++20",
    shared: false,
    staticLib: false,
    force: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      usage(0);
    } else if (arg === "--header" && i + 1 < argv.length) {
      opts.header = argv[++i];
    } else if (arg.startsWith("--header=")) {
      opts.header = arg.slice("--header=".length);
    } else if (arg === "--symbols" && i + 1 < argv.length) {
      for (const s of argv[++i].split(",")) {
        const trimmed = s.trim();
        if (trimmed) opts.symbols.push(trimmed);
      }
    } else if (arg.startsWith("--symbols=")) {
      for (const s of arg.slice("--symbols=".length).split(",")) {
        const trimmed = s.trim();
        if (trimmed) opts.symbols.push(trimmed);
      }
    } else if (arg === "--cache-dir" && i + 1 < argv.length) {
      opts.cacheDir = argv[++i];
    } else if (arg.startsWith("--cache-dir=")) {
      opts.cacheDir = arg.slice("--cache-dir=".length);
    } else if (arg === "--include" && i + 1 < argv.length) {
      opts.includes.push(argv[++i]);
    } else if (arg.startsWith("--include=")) {
      opts.includes.push(arg.slice("--include=".length));
    } else if (arg === "--std" && i + 1 < argv.length) {
      opts.std = argv[++i].replace(/^-std=/, "");
    } else if (arg.startsWith("--std=")) {
      opts.std = arg.slice("--std=".length).replace(/^-std=/, "");
    } else if (arg === "--shared") {
      opts.shared = true;
    } else if (arg === "--static") {
      opts.staticLib = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      console.error(`Unknown argument: ${arg}`);
      usage(1);
    }
  }
  if (!opts.header) {
    console.error("Error: --header is required.");
    usage(1);
  }
  opts.symbols = [...new Set(opts.symbols)].sort();
  return opts;
}

function resolveHeaderFile(headerArg, includes) {
  const direct = path.resolve(headerArg);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return direct;
  }
  for (const inc of includes) {
    const candidate = path.resolve(inc, headerArg);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function computeCacheKey(headerArg, headerPath, headerContent, opts) {
  const h = crypto.createHash("sha256");
  h.update(BRIDGE_VERSION);
  h.update("\0");
  h.update(opts.std);
  h.update("\0");
  h.update(opts.symbols.length > 0 ? opts.symbols.join(",") : "*");
  h.update("\0");
  h.update([...opts.includes].sort().join("\0"));
  h.update("\0");
  if (headerContent !== null) {
    h.update("FILE\0");
    h.update(headerContent);
  } else {
    h.update("SPEC\0");
    h.update(headerArg);
    if (headerPath) {
      h.update("\0");
      h.update(headerPath);
    }
  }
  return h.digest("hex").slice(0, 16);
}

function sanitizeIdent(s) {
  let out = s
    .replace(/::/g, "_")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!out) out = "sym";
  if (/^[0-9]/.test(out)) out = `_${out}`;
  return out;
}

function safeMsIdent(s) {
  const id = sanitizeIdent(s);
  return MS_KEYWORDS.has(id) ? `${id}_` : id;
}

function normalizeQualType(qt) {
  return (qt || "")
    .replace(/\bstruct\s+/g, "")
    .replace(/\bclass\s+/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([*&<>,])\s*/g, "$1")
    .replace(/([*&>])([A-Za-z0-9_])/g, "$1 $2")
    .replace(/,(?=\S)/g, ", ")
    .trim();
}

function stripTopConst(t) {
  return t
    .replace(/^const\s+/, "")
    .replace(/\s+const$/, "")
    .trim();
}

function stripRef(t) {
  const m = t.match(/^(.*?)(\s*&&|\s*&)$/);
  if (!m) return { base: t.trim(), isRef: false, isRvalRef: false };
  return {
    base: m[1].trim(),
    isRef: m[2].trim() === "&",
    isRvalRef: m[2].trim() === "&&",
  };
}

const SCALAR_MAP = new Map([
  ["void", { cType: "void", msType: "void", tag: "void" }],
  ["bool", { cType: "bool", msType: "bool", tag: "bool" }],
  ["char", { cType: "char", msType: "i8", tag: "i8" }],
  ["signed char", { cType: "signed char", msType: "i8", tag: "i8" }],
  ["int8_t", { cType: "int8_t", msType: "i8", tag: "i8" }],
  ["std::int8_t", { cType: "std::int8_t", msType: "i8", tag: "i8" }],
  ["unsigned char", { cType: "unsigned char", msType: "u8", tag: "u8" }],
  ["uint8_t", { cType: "uint8_t", msType: "u8", tag: "u8" }],
  ["std::uint8_t", { cType: "std::uint8_t", msType: "u8", tag: "u8" }],
  ["short", { cType: "short", msType: "i16", tag: "i16" }],
  ["short int", { cType: "short int", msType: "i16", tag: "i16" }],
  ["signed short", { cType: "short", msType: "i16", tag: "i16" }],
  ["int16_t", { cType: "int16_t", msType: "i16", tag: "i16" }],
  ["std::int16_t", { cType: "std::int16_t", msType: "i16", tag: "i16" }],
  ["unsigned short", { cType: "unsigned short", msType: "u16", tag: "u16" }],
  ["unsigned short int", { cType: "unsigned short int", msType: "u16", tag: "u16" }],
  ["uint16_t", { cType: "uint16_t", msType: "u16", tag: "u16" }],
  ["std::uint16_t", { cType: "std::uint16_t", msType: "u16", tag: "u16" }],
  ["int", { cType: "int", msType: "i32", tag: "i32" }],
  ["signed", { cType: "int", msType: "i32", tag: "i32" }],
  ["signed int", { cType: "int", msType: "i32", tag: "i32" }],
  ["int32_t", { cType: "int32_t", msType: "i32", tag: "i32" }],
  ["std::int32_t", { cType: "std::int32_t", msType: "i32", tag: "i32" }],
  ["unsigned", { cType: "unsigned int", msType: "u32", tag: "u32" }],
  ["unsigned int", { cType: "unsigned int", msType: "u32", tag: "u32" }],
  ["uint32_t", { cType: "uint32_t", msType: "u32", tag: "u32" }],
  ["std::uint32_t", { cType: "std::uint32_t", msType: "u32", tag: "u32" }],
  ["long", { cType: "long", msType: "i64", tag: "i64" }],
  ["long int", { cType: "long", msType: "i64", tag: "i64" }],
  ["long long", { cType: "long long", msType: "i64", tag: "i64" }],
  ["long long int", { cType: "long long", msType: "i64", tag: "i64" }],
  ["int64_t", { cType: "int64_t", msType: "i64", tag: "i64" }],
  ["std::int64_t", { cType: "std::int64_t", msType: "i64", tag: "i64" }],
  ["unsigned long", { cType: "unsigned long", msType: "u64", tag: "u64" }],
  ["unsigned long long", { cType: "unsigned long long", msType: "u64", tag: "u64" }],
  ["uint64_t", { cType: "uint64_t", msType: "u64", tag: "u64" }],
  ["std::uint64_t", { cType: "std::uint64_t", msType: "u64", tag: "u64" }],
  ["size_t", { cType: "size_t", msType: "usize", tag: "usize" }],
  ["std::size_t", { cType: "std::size_t", msType: "usize", tag: "usize" }],
  ["ptrdiff_t", { cType: "ptrdiff_t", msType: "isize", tag: "isize" }],
  ["std::ptrdiff_t", { cType: "std::ptrdiff_t", msType: "isize", tag: "isize" }],
  ["ssize_t", { cType: "ssize_t", msType: "isize", tag: "isize" }],
  ["float", { cType: "float", msType: "f32", tag: "f32" }],
  ["double", { cType: "double", msType: "f64", tag: "f64" }],
]);

function mapType(rawType, recordByQualified, aliasToTarget) {
  const norm = normalizeQualType(rawType);
  if (!norm) return null;

  // Reject function pointers / arrays / pack expansions in v1.
  if (norm.includes("(*") || norm.includes("[") || norm.includes("...")) {
    return null;
  }

  const refInfo = stripRef(norm);
  if (refInfo.isRvalRef) return null;
  const isConstRef = refInfo.isRef && /^const\s+|\s+const$/.test(refInfo.base);
  const baseNoConst = stripTopConst(refInfo.base);

  // Check alias resolution first for direct match.
  const aliasTarget = aliasToTarget.get(baseNoConst) || null;
  const lookupName = aliasTarget ? normalizeQualType(aliasTarget) : baseNoConst;
  const lookupNoConst = stripTopConst(lookupName);

  // Scalar (or const scalar ref).
  if (SCALAR_MAP.has(lookupNoConst) && (!refInfo.isRef || isConstRef)) {
    const s = SCALAR_MAP.get(lookupNoConst);
    return {
      kind: "scalar",
      cppType: norm,
      cType: s.cType,
      msAbiType: s.msType,
      msType: s.msType,
      tag: s.tag,
    };
  }

  // Raw pointer (non-ref).
  if (!refInfo.isRef && baseNoConst.endsWith("*")) {
    const isConstPtr = baseNoConst.startsWith("const ");
    const pointee = stripTopConst(baseNoConst.slice(0, -1).trim());
    const cType = pointee === "void" || SCALAR_MAP.has(pointee) ? baseNoConst : isConstPtr ? "const void*" : "void*";
    return {
      kind: "pointer",
      cppType: norm,
      cType,
      msAbiType: "usize",
      msType: "usize",
      tag: "ptr",
    };
  }

  // Known record type by value or reference.
  const rec = recordByQualified.get(baseNoConst) || recordByQualified.get(lookupNoConst) || null;
  if (rec) {
    return {
      kind: "record",
      cppType: norm,
      cType: isConstRef ? "const void*" : "void*",
      msAbiType: "usize",
      msType: rec.msName,
      recordQualified: rec.qualifiedName,
      recordCppType: rec.cppType,
      isRef: refInfo.isRef,
      isConstRef,
      tag: sanitizeIdent(rec.msName),
    };
  }

  return null;
}

function parseFuncTypeParts(qualType) {
  // Fallback for splitting return type when AST node lacks explicit return type.
  const norm = normalizeQualType(qualType);
  const idx = norm.indexOf("(");
  return idx >= 0 ? norm.slice(0, idx).trim() : norm;
}

async function dumpClangAst(headerArg, headerPath, opts, isTargetFile) {
  const includeFlags = [];
  if (headerPath) {
    includeFlags.push(`-I${path.dirname(headerPath)}`);
  }
  for (const inc of opts.includes) {
    includeFlags.push(`-I${path.resolve(inc)}`);
  }
  const driverSource = `#include "${headerPath || headerArg}"\n`;
  const args = ["-x", "c++", `-std=${opts.std}`, ...includeFlags, "-fsyntax-only", "-Xclang", "-ast-dump=json", "-"];

  const proc = spawn("clang++", args, {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  proc.stdin.end(driverSource);

  const rl = readline.createInterface({
    input: proc.stdout,
    crlfDelay: Infinity,
  });

  const keptInner = [];
  const headerBase = path.basename(headerPath || headerArg);
  let inTopInner = false;
  let inChunk = false;
  let chunkLines = [];
  let chunkHasTarget = false;
  let chunkStartFile = "";
  let lastFile = "";
  let skipIncludedFrom = 0;

  for await (const line of rl) {
    if (!inTopInner) {
      if (line === '  "inner": [') inTopInner = true;
      continue;
    }
    if (!inChunk) {
      if (line === "    {") {
        inChunk = true;
        chunkLines = [line];
        chunkStartFile = lastFile;
        chunkHasTarget = isTargetFile(lastFile);
      } else if (line === "  ]") {
        inTopInner = false;
      }
      continue;
    }

    chunkLines.push(line);

    if (skipIncludedFrom > 0) {
      if (line.includes("}")) skipIncludedFrom--;
      continue;
    }
    if (line.includes('"includedFrom": {')) {
      if (!line.includes("}")) skipIncludedFrom++;
      continue;
    }

    if (line.includes('"file": "')) {
      const m = line.match(/"file":\s*"((?:\\.|[^"\\])*)"/);
      if (m) {
        const f = JSON.parse(`"${m[1]}"`);
        lastFile = f;
        if (!chunkHasTarget && (isTargetFile(f) || f.endsWith(headerBase))) {
          chunkHasTarget = isTargetFile(f);
        }
      }
    }

    if (line === "    }," || line === "    }") {
      if (chunkHasTarget) {
        const raw = chunkLines.join("\n").replace(/,\s*$/, "");
        try {
          const parsed = JSON.parse(raw);
          parsed._mscStartFile = chunkStartFile;
          keptInner.push(parsed);
        } catch {
          // Ignore malformed chunk if clang emitted partial output.
        }
      }
      inChunk = false;
      chunkLines = [];
      chunkHasTarget = false;
    }
  }

  const exitCode = await new Promise((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", resolve);
  });
  if (exitCode !== 0) {
    throw new Error(`clang++ AST dump failed (exit ${exitCode}):\n${stderr}`);
  }
  return { kind: "TranslationUnitDecl", inner: keptInner };
}

function extractLocationFile(loc) {
  if (!loc || typeof loc !== "object") return null;
  if (loc.spellingLoc && loc.spellingLoc.file) return loc.spellingLoc.file;
  if (loc.expansionLoc && loc.expansionLoc.file) return loc.expansionLoc.file;
  if (loc.file) return loc.file;
  return null;
}

function makeFileMatcher(headerArg, headerPath) {
  const targets = new Set();
  if (headerPath) {
    targets.add(path.resolve(headerPath));
    try {
      targets.add(fs.realpathSync(headerPath));
    } catch {
      // ignore
    }
  }
  const normArg = headerArg.replace(/\\/g, "/").replace(/^\.\//, "");
  return (file) => {
    if (!file) return false;
    if (targets.has(file)) return true;
    const normFile = file.replace(/\\/g, "/");
    try {
      const resolved = path.resolve(file);
      if (targets.has(resolved)) return true;
    } catch {
      // ignore
    }
    if (!headerPath && (normFile === normArg || normFile.endsWith(`/${normArg}`))) {
      return true;
    }
    return false;
  };
}

function isSpecialMethodName(name) {
  if (!name) return true;
  if (name.startsWith("operator")) return true;
  if (name.startsWith("~")) return true;
  return false;
}

function getFuncReturnType(fnNode) {
  if (fnNode.type && typeof fnNode.type.qualType === "string") {
    const qt = fnNode.type.qualType;
    const parsed = parseFuncTypeParts(qt);
    if (parsed) return parsed;
  }
  return "void";
}

function isMethodConst(fnNode) {
  if (fnNode.type && typeof fnNode.type.qualType === "string") {
    return /\)\s*const\b/.test(fnNode.type.qualType);
  }
  return false;
}

function extractParams(fnNode) {
  const params = [];
  if (!Array.isArray(fnNode.inner)) return params;
  let idx = 0;
  for (const child of fnNode.inner) {
    if (child.kind !== "ParmVarDecl") continue;
    const qt = child.type && typeof child.type.qualType === "string" ? child.type.qualType : "";
    const desugared =
      child.type && typeof child.type.desugaredQualType === "string" ? child.type.desugaredQualType : "";
    params.push({
      name: child.name ? safeMsIdent(child.name) : `arg${idx}`,
      rawType: qt,
      desugaredType: desugared,
    });
    idx++;
  }
  return params;
}

function extractTemplateArgs(node) {
  if (!Array.isArray(node.inner)) return [];
  const args = [];
  for (const child of node.inner) {
    if (child.kind !== "TemplateArgument") continue;
    if (child.type && typeof child.type.qualType === "string") {
      args.push(normalizeQualType(child.type.qualType));
    } else if (child.value !== undefined) {
      args.push(String(child.value));
    }
  }
  return args;
}

function collectDeclarations(ast, isTargetFile) {
  const records = [];
  const recordByQualified = new Map();
  const functions = [];
  const aliases = [];
  const aliasToTarget = new Map();
  const templateDecls = [];

  let currentFile = "";

  function updateFile(node) {
    const f = extractLocationFile(node.loc) || (node.range ? extractLocationFile(node.range.begin) : null);
    if (f) currentFile = f;
  }

  function recordAlias(name, nsStack, qt, desugared) {
    const qName = nsStack.length > 0 ? `${nsStack.join("::")}::${name}` : name;
    const target = normalizeQualType(desugared || qt);
    aliases.push({ name, qualifiedName: qName, target, rawType: normalizeQualType(qt) });
    aliasToTarget.set(qName, target);
    aliasToTarget.set(name, target);
  }

  function collectRecord(node, nsStack, isSpec = false) {
    if (!node.completeDefinition) return;
    if (!node.name) return;
    if (node.isImplicit) return;

    const templateArgs = isSpec ? extractTemplateArgs(node) : [];
    const baseName = node.name;
    const cppLocal = isSpec && templateArgs.length > 0 ? `${baseName}<${templateArgs.join(", ")}>` : baseName;
    const qualifiedName = nsStack.length > 0 ? `${nsStack.join("::")}::${cppLocal}` : cppLocal;
    const plainQualified = nsStack.length > 0 ? `${nsStack.join("::")}::${baseName}` : baseName;

    if (recordByQualified.has(qualifiedName)) return;

    const defaultAccess = node.tagUsed === "class" ? "private" : "public";
    let access = defaultAccess;
    const ctors = [];
    const methods = [];
    const fields = [];
    let hasDeletedDtor = false;
    let hasPrivateDtor = false;
    let hasUserCtor = false;

    const inner = Array.isArray(node.inner) ? node.inner : [];
    for (const child of inner) {
      if (child.kind === "AccessSpecDecl") {
        if (child.access) access = child.access;
        continue;
      }
      if (child.isImplicit && child.kind !== "CXXConstructorDecl" && child.kind !== "CXXDestructorDecl") {
        continue;
      }
      if (child.kind === "CXXConstructorDecl") {
        if (child.explicitlyDeleted) continue;
        if (child.isImplicit) continue;
        hasUserCtor = true;
        if (access !== "public") continue;
        ctors.push({
          params: extractParams(child),
        });
      } else if (child.kind === "CXXDestructorDecl") {
        if (child.explicitlyDeleted) hasDeletedDtor = true;
        if (access !== "public") hasPrivateDtor = true;
      } else if (child.kind === "CXXMethodDecl") {
        if (access !== "public") continue;
        if (child.explicitlyDeleted) continue;
        if (!child.name || isSpecialMethodName(child.name)) continue;
        if (child.isImplicit) continue;
        methods.push({
          name: child.name,
          isStatic: child.storageClass === "static",
          isConst: isMethodConst(child),
          rawReturn: getFuncReturnType(child),
          desugaredReturn:
            child.type && typeof child.type.desugaredQualType === "string"
              ? parseFuncTypeParts(child.type.desugaredQualType)
              : "",
          params: extractParams(child),
        });
      } else if (child.kind === "FieldDecl") {
        if (access !== "public") continue;
        if (!child.name || child.isImplicit) continue;
        const qt = child.type && typeof child.type.qualType === "string" ? child.type.qualType : "";
        const dq = child.type && typeof child.type.desugaredQualType === "string" ? child.type.desugaredQualType : "";
        fields.push({
          name: child.name,
          rawType: qt,
          desugaredType: dq,
        });
      }
    }

    if (!hasUserCtor) {
      ctors.push({ params: [] });
    }

    const rec = {
      name: baseName,
      aliasName: null,
      msName: safeMsIdent(isSpec && templateArgs.length > 0 ? `${baseName}_${templateArgs.join("_")}` : baseName),
      qualifiedName,
      plainQualified,
      cppType: qualifiedName,
      tagUsed: node.tagUsed || "struct",
      isTemplateSpecialization: isSpec,
      templateArgs,
      ctors,
      methods,
      fields,
      destructible: !hasDeletedDtor && !hasPrivateDtor,
    };
    records.push(rec);
    recordByQualified.set(qualifiedName, rec);
    recordByQualified.set(cppLocal, rec);
    if (!isSpec) {
      recordByQualified.set(baseName, rec);
    }
  }

  function walk(node, nsStack) {
    if (!node || typeof node !== "object") return;
    if (typeof node._mscStartFile === "string" && node._mscStartFile) {
      currentFile = node._mscStartFile;
    }
    updateFile(node);
    const k = node.kind;

    if (k === "TranslationUnitDecl") {
      if (Array.isArray(node.inner)) {
        for (const ch of node.inner) walk(ch, nsStack);
      }
      return;
    }

    if (k === "NamespaceDecl") {
      const nextNs = node.name ? [...nsStack, node.name] : nsStack;
      if (Array.isArray(node.inner)) {
        for (const ch of node.inner) walk(ch, nextNs);
      }
      return;
    }

    if (k === "LinkageSpecDecl") {
      if (Array.isArray(node.inner)) {
        for (const ch of node.inner) walk(ch, nsStack);
      }
      return;
    }

    if (!isTargetFile(currentFile)) {
      return;
    }

    if (k === "TypeAliasDecl" || k === "TypedefDecl") {
      if (node.name && !node.isImplicit && node.type) {
        recordAlias(node.name, nsStack, node.type.qualType || "", node.type.desugaredQualType || "");
      }
      return;
    }

    if (k === "ClassTemplateDecl") {
      const tName = node.name || "";
      const tQual = nsStack.length > 0 ? `${nsStack.join("::")}::${tName}` : tName;
      templateDecls.push({ name: tName, qualifiedName: tQual });
      if (Array.isArray(node.inner)) {
        for (const ch of node.inner) {
          if (ch.kind === "ClassTemplateSpecializationDecl") {
            collectRecord(ch, nsStack, true);
          }
        }
      }
      return;
    }

    if (k === "ClassTemplateSpecializationDecl") {
      collectRecord(node, nsStack, true);
      return;
    }

    if (k === "CXXRecordDecl") {
      collectRecord(node, nsStack, false);
      return;
    }

    if (k === "FunctionDecl") {
      if (node.isImplicit || node.explicitlyDeleted) return;
      if (!node.name || isSpecialMethodName(node.name)) return;
      if (nsStack[0] === "std") return;
      const qName = nsStack.length > 0 ? `${nsStack.join("::")}::${node.name}` : node.name;
      functions.push({
        name: node.name,
        qualifiedName: qName,
        rawReturn: getFuncReturnType(node),
        desugaredReturn:
          node.type && typeof node.type.desugaredQualType === "string"
            ? parseFuncTypeParts(node.type.desugaredQualType)
            : "",
        params: extractParams(node),
      });
    }
  }

  walk(ast, []);

  // Attach clean alias names (e.g. `using Vec3d = Vec3<double>;` -> msName = "Vec3d").
  for (const al of aliases) {
    const targetNorm = normalizeQualType(al.target);
    const rec = recordByQualified.get(targetNorm) || null;
    if (rec && !rec.aliasName) {
      rec.aliasName = al.name;
      rec.msName = safeMsIdent(al.name);
      recordByQualified.set(al.qualifiedName, rec);
      recordByQualified.set(al.name, rec);
    }
  }

  return { records, recordByQualified, functions, aliases, aliasToTarget, templateDecls };
}

function resolveMappedType(raw, desugared, recordByQualified, aliasToTarget) {
  return (
    mapType(raw, recordByQualified, aliasToTarget) ||
    (desugared ? mapType(desugared, recordByQualified, aliasToTarget) : null)
  );
}

function filterBySymbols(extracted, symbols) {
  if (!symbols || symbols.length === 0) {
    return {
      records: extracted.records,
      functions: extracted.functions,
    };
  }
  const want = new Set(symbols);
  const records = extracted.records.filter(
    (r) =>
      want.has(r.name) ||
      want.has(r.qualifiedName) ||
      want.has(r.plainQualified) ||
      (r.aliasName && want.has(r.aliasName)),
  );
  const functions = extracted.functions.filter((f) => want.has(f.name) || want.has(f.qualifiedName));
  return { records, functions };
}

function uniqueNameAssigner() {
  const used = new Set();
  return (base, suffixHint) => {
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    if (suffixHint) {
      const candidate = `${base}_${suffixHint}`;
      if (!used.has(candidate)) {
        used.add(candidate);
        return candidate;
      }
    }
    let idx = 1;
    while (used.has(`${base}_${idx}`)) idx++;
    const chosen = `${base}_${idx}`;
    used.add(chosen);
    return chosen;
  };
}

function formatCParamCall(p, idx) {
  const name = `a${idx}`;
  if (p.mapped.kind === "record") {
    if (p.mapped.isConstRef) {
      return `*static_cast<const ${p.mapped.recordCppType}*>(${name})`;
    }
    return `*static_cast<${p.mapped.recordCppType}*>(${name})`;
  }
  return name;
}

function formatCReturnExpr(retMapped, callExpr) {
  if (retMapped.kind === "void" || retMapped.cType === "void") {
    return `  ${callExpr};`;
  }
  if (retMapped.kind === "record") {
    if (retMapped.isRef) {
      return `  return static_cast<${retMapped.cType}>(${retMapped.isConstRef ? "" : ""}&(${callExpr}));`;
    }
    return `  return static_cast<void*>(new ${retMapped.recordCppType}(${callExpr}));`;
  }
  return `  return ${callExpr};`;
}

function generateArtifacts(headerInclude, selected, extracted, meta) {
  const { recordByQualified, aliasToTarget } = extracted;
  const skipped = [];
  const shimLines = [];
  const msDecls = [];
  const msWrappers = [];
  const wrapperManifest = { functions: [], classes: [] };

  const assignShim = uniqueNameAssigner();
  const assignMsTop = uniqueNameAssigner();

  shimLines.push("// SPDX-License-Identifier: AGPL-3.0-or-later");
  shimLines.push("// Auto-generated by native/tools/cpp-bridge/bridge.mjs — do not edit.");
  shimLines.push(`#include "${headerInclude}"`);
  shimLines.push("#include <cstddef>");
  shimLines.push("#include <cstdint>");
  shimLines.push("");
  shimLines.push('extern "C" {');
  shimLines.push("");

  // Detect overloaded free function names up front so all overloads get clean typed suffixes.
  const fnNameCounts = new Map();
  for (const fn of selected.functions) {
    fnNameCounts.set(fn.name, (fnNameCounts.get(fn.name) || 0) + 1);
  }

  for (const fn of selected.functions) {
    const ret = resolveMappedType(fn.rawReturn, fn.desugaredReturn, recordByQualified, aliasToTarget);
    if (!ret) {
      skipped.push({ kind: "function", name: fn.qualifiedName, reason: `unsupported return type '${fn.rawReturn}'` });
      continue;
    }
    const mappedParams = [];
    let ok = true;
    for (const p of fn.params) {
      const m = resolveMappedType(p.rawType, p.desugaredType, recordByQualified, aliasToTarget);
      if (!m || (m.kind === "scalar" && m.tag === "void")) {
        skipped.push({ kind: "function", name: fn.qualifiedName, reason: `unsupported param type '${p.rawType}'` });
        ok = false;
        break;
      }
      mappedParams.push({ name: p.name, mapped: m });
    }
    if (!ok) continue;

    const sigHint = mappedParams.map((p) => p.mapped.tag).join("_") || "void";
    const isOverloaded = (fnNameCounts.get(fn.name) || 0) > 1;
    const baseShim = `msc_cpp_${sanitizeIdent(fn.qualifiedName)}`;
    const shimName = assignShim(isOverloaded ? `${baseShim}_${sigHint}` : baseShim, sigHint);
    const msBase = safeMsIdent(fn.name);
    const msName = assignMsTop(isOverloaded ? `${msBase}_${sigHint}` : msBase, sigHint);

    const cParams = mappedParams.map((p, i) => `${p.mapped.cType} a${i}`).join(", ");
    const cArgs = mappedParams.map((p, i) => formatCParamCall(p, i)).join(", ");
    shimLines.push(`${ret.cType} ${shimName}(${cParams}) {`);
    shimLines.push(formatCReturnExpr(ret, `${fn.qualifiedName}(${cArgs})`));
    shimLines.push("}");
    shimLines.push("");

    const abiParams = mappedParams.map((p) => `${p.name}: ${p.mapped.msAbiType}`).join(", ");
    msDecls.push(`@external("env", "${shimName}")`);
    msDecls.push(`declare function ${shimName}(${abiParams}): ${ret.msAbiType};`);

    const wrapParams = mappedParams.map((p) => `${p.name}: ${p.mapped.msType}`).join(", ");
    const wrapArgs = mappedParams.map((p) => (p.mapped.kind === "record" ? `${p.name}.handle` : p.name)).join(", ");
    msWrappers.push(`export function ${msName}(${wrapParams}): ${ret.msType} {`);
    if (ret.kind === "record") {
      msWrappers.push(`  unsafe { return ${ret.msType} { handle: ${shimName}(${wrapArgs}) }; }`);
    } else if (ret.tag === "void") {
      msWrappers.push(`  unsafe { ${shimName}(${wrapArgs}); }`);
    } else {
      msWrappers.push(`  unsafe { return ${shimName}(${wrapArgs}); }`);
    }
    msWrappers.push("}");
    msWrappers.push("");

    wrapperManifest.functions.push({
      cppName: fn.qualifiedName,
      shimName,
      msName,
      returnType: ret.msType,
      params: mappedParams.map((p) => ({ name: p.name, type: p.mapped.msType })),
    });
  }

  for (const rec of selected.records) {
    const classMsName = assignMsTop(rec.msName, sanitizeIdent(rec.qualifiedName));
    const prefix = `msc_cpp_${sanitizeIdent(rec.qualifiedName)}`;
    const structBody = [];
    const classInfo = {
      cppName: rec.qualifiedName,
      msName: classMsName,
      constructors: [],
      methods: [],
      fields: [],
      destructor: null,
    };

    structBody.push("  handle: usize;");
    structBody.push("");

    // Constructors.
    const ctorAssign = uniqueNameAssigner();
    const mappedCtors = [];
    for (const ctor of rec.ctors) {
      const mappedParams = [];
      let ok = true;
      for (const p of ctor.params) {
        const m = resolveMappedType(p.rawType, p.desugaredType, recordByQualified, aliasToTarget);
        if (!m || (m.kind === "scalar" && m.tag === "void")) {
          ok = false;
          break;
        }
        mappedParams.push({ name: p.name, mapped: m });
      }
      if (ok) mappedCtors.push(mappedParams);
    }

    for (const mappedParams of mappedCtors) {
      const sigHint = mappedParams.map((p) => p.mapped.tag).join("_") || "default";
      const isOverloaded = mappedCtors.length > 1;
      const shimName = assignShim(isOverloaded ? `${prefix}_new_${sigHint}` : `${prefix}_new`, sigHint);
      const msCtorName = ctorAssign(isOverloaded ? `create_${sigHint}` : "create", sigHint);

      const cParams = mappedParams.map((p, i) => `${p.mapped.cType} a${i}`).join(", ");
      const cArgs = mappedParams.map((p, i) => formatCParamCall(p, i)).join(", ");
      shimLines.push(`void* ${shimName}(${cParams}) {`);
      shimLines.push(`  return static_cast<void*>(new ${rec.cppType}(${cArgs}));`);
      shimLines.push("}");
      shimLines.push("");

      const abiParams = mappedParams.map((p) => `${p.name}: ${p.mapped.msAbiType}`).join(", ");
      msDecls.push(`@external("env", "${shimName}")`);
      msDecls.push(`declare function ${shimName}(${abiParams}): usize;`);

      const wrapParams = mappedParams.map((p) => `${p.name}: ${p.mapped.msType}`).join(", ");
      const wrapArgs = mappedParams.map((p) => (p.mapped.kind === "record" ? `${p.name}.handle` : p.name)).join(", ");
      structBody.push(`  static ${msCtorName}(${wrapParams}): ${classMsName} {`);
      structBody.push(`    unsafe { return ${classMsName} { handle: ${shimName}(${wrapArgs}) }; }`);
      structBody.push("  }");
      structBody.push("");

      classInfo.constructors.push({
        shimName,
        msName: msCtorName,
        params: mappedParams.map((p) => ({ name: p.name, type: p.mapped.msType })),
      });
    }

    // Destructor / dispose.
    if (rec.destructible) {
      const dtorShim = assignShim(`${prefix}_delete`, "dtor");
      shimLines.push(`void ${dtorShim}(void* self) {`);
      shimLines.push(`  delete static_cast<${rec.cppType}*>(self);`);
      shimLines.push("}");
      shimLines.push("");

      msDecls.push(`@external("env", "${dtorShim}")`);
      msDecls.push(`declare function ${dtorShim}(self: usize): void;`);

      structBody.push("  dispose(): void {");
      structBody.push("    unsafe {");
      structBody.push("      if (this.handle != 0) {");
      structBody.push(`        ${dtorShim}(this.handle);`);
      structBody.push("        this.handle = 0;");
      structBody.push("      }");
      structBody.push("    }");
      structBody.push("  }");
      structBody.push("");

      classInfo.destructor = dtorShim;
    }

    // Public scalar/pointer field accessors.
    const memberAssign = uniqueNameAssigner();
    memberAssign("dispose", null);
    for (const ctor of classInfo.constructors) memberAssign(ctor.msName, null);

    for (const f of rec.fields) {
      const m = resolveMappedType(f.rawType, f.desugaredType, recordByQualified, aliasToTarget);
      if (!m || m.kind === "record" || (m.kind === "scalar" && m.tag === "void")) continue;
      const gShim = assignShim(`${prefix}_get_${sanitizeIdent(f.name)}`, "get");
      const sShim = assignShim(`${prefix}_set_${sanitizeIdent(f.name)}`, "set");
      const gMs = memberAssign(`get_${safeMsIdent(f.name)}`, "get");
      const sMs = memberAssign(`set_${safeMsIdent(f.name)}`, "set");

      shimLines.push(`${m.cType} ${gShim}(const void* self) {`);
      shimLines.push(`  return static_cast<const ${rec.cppType}*>(self)->${f.name};`);
      shimLines.push("}");
      shimLines.push(`void ${sShim}(void* self, ${m.cType} val) {`);
      shimLines.push(`  static_cast<${rec.cppType}*>(self)->${f.name} = val;`);
      shimLines.push("}");
      shimLines.push("");

      msDecls.push(`@external("env", "${gShim}")`);
      msDecls.push(`declare function ${gShim}(self: usize): ${m.msAbiType};`);
      msDecls.push(`@external("env", "${sShim}")`);
      msDecls.push(`declare function ${sShim}(self: usize, val: ${m.msAbiType}): void;`);

      structBody.push(`  ${gMs}(): ${m.msType} {`);
      structBody.push(`    unsafe { return ${gShim}(this.handle); }`);
      structBody.push("  }");
      structBody.push(`  ${sMs}(val: ${m.msType}): void {`);
      structBody.push(`    unsafe { ${sShim}(this.handle, val); }`);
      structBody.push("  }");
      structBody.push("");

      classInfo.fields.push({
        cppName: f.name,
        type: m.msType,
        getter: gMs,
        setter: sMs,
        getterShim: gShim,
        setterShim: sShim,
      });
    }

    // Methods.
    const methodCounts = new Map();
    for (const m of rec.methods) {
      methodCounts.set(m.name, (methodCounts.get(m.name) || 0) + 1);
    }

    for (const method of rec.methods) {
      const ret = resolveMappedType(method.rawReturn, method.desugaredReturn, recordByQualified, aliasToTarget);
      if (!ret) {
        skipped.push({
          kind: "method",
          name: `${rec.qualifiedName}::${method.name}`,
          reason: `unsupported return type '${method.rawReturn}'`,
        });
        continue;
      }
      const mappedParams = [];
      let ok = true;
      for (const p of method.params) {
        const m = resolveMappedType(p.rawType, p.desugaredType, recordByQualified, aliasToTarget);
        if (!m || (m.kind === "scalar" && m.tag === "void")) {
          skipped.push({
            kind: "method",
            name: `${rec.qualifiedName}::${method.name}`,
            reason: `unsupported param type '${p.rawType}'`,
          });
          ok = false;
          break;
        }
        mappedParams.push({ name: p.name, mapped: m });
      }
      if (!ok) continue;

      const sigHint = mappedParams.map((p) => p.mapped.tag).join("_") || "void";
      const isOverloaded = (methodCounts.get(method.name) || 0) > 1;
      const baseShim = `${prefix}_${sanitizeIdent(method.name)}`;
      const shimName = assignShim(isOverloaded ? `${baseShim}_${sigHint}` : baseShim, sigHint);
      const msMethodBase = safeMsIdent(method.name);
      const msMethodName = memberAssign(isOverloaded ? `${msMethodBase}_${sigHint}` : msMethodBase, sigHint);

      const cParamList = mappedParams.map((p, i) => `${p.mapped.cType} a${i}`);
      const cArgs = mappedParams.map((p, i) => formatCParamCall(p, i)).join(", ");
      if (method.isStatic) {
        shimLines.push(`${ret.cType} ${shimName}(${cParamList.join(", ")}) {`);
        shimLines.push(formatCReturnExpr(ret, `${rec.cppType}::${method.name}(${cArgs})`));
      } else {
        const selfType = method.isConst ? "const void*" : "void*";
        const castType = method.isConst ? `const ${rec.cppType}*` : `${rec.cppType}*`;
        shimLines.push(`${ret.cType} ${shimName}(${[`${selfType} self`, ...cParamList].join(", ")}) {`);
        shimLines.push(formatCReturnExpr(ret, `static_cast<${castType}>(self)->${method.name}(${cArgs})`));
      }
      shimLines.push("}");
      shimLines.push("");

      const abiParamList = mappedParams.map((p) => `${p.name}: ${p.mapped.msAbiType}`);
      const fullAbiParams = method.isStatic ? abiParamList : ["self: usize", ...abiParamList];
      msDecls.push(`@external("env", "${shimName}")`);
      msDecls.push(`declare function ${shimName}(${fullAbiParams.join(", ")}): ${ret.msAbiType};`);

      const wrapParams = mappedParams.map((p) => `${p.name}: ${p.mapped.msType}`).join(", ");
      const wrapArgList = mappedParams.map((p) => (p.mapped.kind === "record" ? `${p.name}.handle` : p.name));
      const fullWrapArgs = method.isStatic ? wrapArgList : ["this.handle", ...wrapArgList];
      const prefixKw = method.isStatic ? "static " : "";
      structBody.push(`  ${prefixKw}${msMethodName}(${wrapParams}): ${ret.msType} {`);
      if (ret.kind === "record") {
        structBody.push(`    unsafe { return ${ret.msType} { handle: ${shimName}(${fullWrapArgs.join(", ")}) }; }`);
      } else if (ret.tag === "void") {
        structBody.push(`    unsafe { ${shimName}(${fullWrapArgs.join(", ")}); }`);
      } else {
        structBody.push(`    unsafe { return ${shimName}(${fullWrapArgs.join(", ")}); }`);
      }
      structBody.push("  }");
      structBody.push("");

      classInfo.methods.push({
        cppName: method.name,
        shimName,
        msName: msMethodName,
        isStatic: method.isStatic,
        isConst: method.isConst,
        returnType: ret.msType,
        params: mappedParams.map((p) => ({ name: p.name, type: p.mapped.msType })),
      });
    }

    msWrappers.push(`export struct ${classMsName} {`);
    msWrappers.push(...structBody);
    msWrappers.push("}");
    msWrappers.push("");

    wrapperManifest.classes.push(classInfo);
  }

  shimLines.push('} // extern "C"');
  shimLines.push("");

  const msLines = [
    "// SPDX-License-Identifier: AGPL-3.0-or-later",
    "// Auto-generated by native/tools/cpp-bridge/bridge.mjs — do not edit.",
    `// Header: ${meta.header}`,
    `// Key: ${meta.key}`,
    `// Std: ${meta.std}`,
    `// Shim object: ${meta.shimObj}`,
    "",
    ...msDecls,
    "",
    ...msWrappers,
  ];

  return {
    shimCpp: shimLines.join("\n"),
    msSource: msLines.join("\n"),
    wrappers: wrapperManifest,
    skipped,
  };
}

function writeLookupIndices(cacheDir, key, headerArg, headerPath, manifest) {
  const keys = new Set();
  const addKey = (k) => {
    if (!k) return;
    keys.add(k);
    const posix = k.replace(/\\/g, "/");
    keys.add(posix);
    if (posix.startsWith("./")) {
      keys.add(posix.slice(2));
    }
  };
  addKey(headerArg);
  if (headerPath) {
    const abs = path.resolve(headerPath);
    addKey(abs);
    try {
      addKey(fs.realpathSync(headerPath));
    } catch {
      // ignore
    }
  }
  const indexFiles = [];
  for (const k of keys) {
    const h = fnv1a64Hex(k);
    const idxFile = path.join(cacheDir, `index_${h}.txt`);
    fs.writeFileSync(idxFile, `${key}.ms\n`, "utf8");
    indexFiles.push({ key: k, fnv1a64: h, file: idxFile });
  }

  const globalManifestPath = path.join(cacheDir, "manifest.json");
  let globalManifest = { version: BRIDGE_VERSION, entries: {} };
  if (fs.existsSync(globalManifestPath)) {
    try {
      globalManifest = JSON.parse(fs.readFileSync(globalManifestPath, "utf8"));
      if (!globalManifest.entries) globalManifest.entries = {};
    } catch {
      globalManifest = { version: BRIDGE_VERSION, entries: {} };
    }
  }
  for (const k of keys) {
    globalManifest.entries[k] = {
      key,
      msFile: `${key}.ms`,
      shimObj: `${key}_shim.o`,
      manifestFile: `${key}.json`,
      std: manifest.std,
      symbols: manifest.symbols,
    };
  }
  fs.writeFileSync(globalManifestPath, JSON.stringify(globalManifest, null, 2) + "\n", "utf8");
  return indexFiles;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cacheDir = path.resolve(opts.cacheDir);
  fs.mkdirSync(cacheDir, { recursive: true });

  const headerPath = resolveHeaderFile(opts.header, opts.includes);
  const headerContent = headerPath ? fs.readFileSync(headerPath, "utf8") : null;
  const key = computeCacheKey(opts.header, headerPath, headerContent, opts);

  const shimCppPath = path.join(cacheDir, `${key}_shim.cpp`);
  const shimObjPath = path.join(cacheDir, `${key}_shim.o`);
  const shimSharedPath = path.join(cacheDir, `${key}_shim.so`);
  const shimStaticPath = path.join(cacheDir, `${key}_shim.a`);
  const msPath = path.join(cacheDir, `${key}.ms`);
  const manifestPath = path.join(cacheDir, `${key}.json`);

  const hasCoreCache =
    fs.existsSync(shimCppPath) && fs.existsSync(shimObjPath) && fs.existsSync(msPath) && fs.existsSync(manifestPath);
  const hasSharedCache = !opts.shared || fs.existsSync(shimSharedPath);
  const hasStaticCache = !opts.staticLib || fs.existsSync(shimStaticPath);

  if (!opts.force && hasCoreCache && hasSharedCache && hasStaticCache) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.cacheHit = true;
    manifest.indexFiles = writeLookupIndices(cacheDir, key, opts.header, headerPath, manifest);
    if (opts.json) {
      console.log(JSON.stringify(manifest, null, 2));
    } else {
      console.log(`[cpp-bridge] cache hit: ${key} -> ${msPath}`);
    }
    return;
  }

  const isTargetFile = makeFileMatcher(opts.header, headerPath);
  const ast = await dumpClangAst(opts.header, headerPath, opts, isTargetFile);
  const extracted = collectDeclarations(ast, isTargetFile);
  const selected = filterBySymbols(extracted, opts.symbols);

  const headerInclude = headerPath || opts.header;
  const generated = generateArtifacts(headerInclude, selected, extracted, {
    header: opts.header,
    key,
    std: opts.std,
    shimObj: path.basename(shimObjPath),
  });

  fs.writeFileSync(shimCppPath, generated.shimCpp, "utf8");
  fs.writeFileSync(msPath, generated.msSource, "utf8");

  const includeFlags = [];
  if (headerPath) includeFlags.push(`-I${path.dirname(headerPath)}`);
  for (const inc of opts.includes) includeFlags.push(`-I${path.resolve(inc)}`);

  execFileSync("clang++", [`-std=${opts.std}`, "-O2", "-fPIC", ...includeFlags, "-c", shimCppPath, "-o", shimObjPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (opts.shared) {
    execFileSync("clang++", ["-shared", "-fPIC", shimObjPath, "-o", shimSharedPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  if (opts.staticLib) {
    execFileSync("ar", ["rcs", shimStaticPath, shimObjPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  const manifest = {
    version: BRIDGE_VERSION,
    key,
    header: opts.header,
    headerPath,
    std: opts.std,
    includes: opts.includes.map((d) => path.resolve(d)),
    symbols: opts.symbols,
    cacheDir,
    cacheHit: false,
    artifacts: {
      shimCpp: shimCppPath,
      shimObj: shimObjPath,
      shimShared: opts.shared ? shimSharedPath : null,
      shimStatic: opts.staticLib ? shimStaticPath : null,
      ms: msPath,
      manifest: manifestPath,
    },
    templateDecls: extracted.templateDecls,
    wrappers: generated.wrappers,
    skipped: generated.skipped,
  };

  manifest.indexFiles = writeLookupIndices(cacheDir, key, opts.header, headerPath, manifest);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  if (opts.json) {
    console.log(JSON.stringify(manifest, null, 2));
  } else {
    console.log(
      `[cpp-bridge] generated ${key}: ${generated.wrappers.functions.length} fn(s), ${generated.wrappers.classes.length} class(es) -> ${msPath}`,
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
