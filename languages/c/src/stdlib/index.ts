// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom ISO C11/C17 + POSIX.1-2017 Standard Library (`libc`) for `@modelscript/c`.
 *
 * Provides zero-I/O header access, `globalLibraryRegistry` registration,
 * symbol/declaration extraction for LSP services, and simulation runtime shims.
 */

import { getStdCHeaderSymbols, type CHeaderSymbols } from "../lints/rules.js";
import {
  C_STD_LIB_DESCRIPTIONS,
  C_STD_LIB_HEADERS,
  C_STD_LIB_PKG_JSON,
  C_STD_LIB_PROFILES,
  C_STD_LIB_SYMBOLS,
  type CStdHeaderProfile,
} from "./c-std-lib-data.js";
import {
  C_STD_LIB_NAME,
  C_STD_LIB_VERSION,
  ensureBuiltInCLibraryRegistered,
  registerBuiltInCLibrarySync,
} from "./registry.js";

export {
  C_STD_LIB_DESCRIPTIONS,
  C_STD_LIB_HEADERS,
  C_STD_LIB_NAME,
  C_STD_LIB_PKG_JSON,
  C_STD_LIB_PROFILES,
  C_STD_LIB_SYMBOLS,
  C_STD_LIB_VERSION,
  ensureBuiltInCLibraryRegistered,
  registerBuiltInCLibrarySync,
  type CStdHeaderProfile,
};

export {
  CStdlibRuntime,
  formatCPrintf,
  SUPPORTED_SIM_STDLIB_FUNCTIONS,
  type CSimFdState,
  type CSimFileStream,
  type CSimHeapBlock,
  type CSimRuntimeContext,
  type CSimValue,
  type CStdlibRuntimeOptions,
} from "./sim-runtime.js";

export {
  createCLibcWasmImports,
  runWasmWithCLibc,
  WasiExitError,
  type CLibcWasmBridgeOptions,
  type RunWasmWithCLibcOptions,
  type RunWasmWithCLibcResult,
} from "./wasi-bridge.js";

export const C_STD_LIB_URI_PREFIX = "file:///packages/libc/include/";

export interface CStdHeaderDeclaration {
  name: string;
  kind: "function" | "typedef" | "struct" | "enum" | "macro" | "variable";
  header: string;
  profile: CStdHeaderProfile;
  signature: string;
  doc?: string | undefined;
  line: number;
  col: number;
}

const declarationCache = new Map<string, CStdHeaderDeclaration[]>();

export function isStdCHeader(headerName: string): boolean {
  return Object.prototype.hasOwnProperty.call(C_STD_LIB_HEADERS, headerName.trim());
}

export function getStdCHeaderUri(headerName: string): string {
  return `${C_STD_LIB_URI_PREFIX}${headerName.trim()}`;
}

export function getStdCHeaderProfile(headerName: string): CStdHeaderProfile | undefined {
  return C_STD_LIB_PROFILES[headerName.trim()];
}

export function getStdCHeaderDescription(headerName: string): string | undefined {
  return C_STD_LIB_DESCRIPTIONS[headerName.trim()];
}

export function getStdCHeaderSource(
  headerName: string,
  options?: { freestanding?: boolean | undefined },
): string | undefined {
  const clean = headerName.trim();
  const src = C_STD_LIB_HEADERS[clean];
  if (src === undefined) return undefined;
  if (options?.freestanding && C_STD_LIB_PROFILES[clean] !== "freestanding") {
    return undefined;
  }
  return src;
}

export function listStdCHeaders(options?: { freestanding?: boolean | undefined }): string[] {
  const names = Object.keys(C_STD_LIB_HEADERS);
  if (options?.freestanding) {
    return names.filter((n) => C_STD_LIB_PROFILES[n] === "freestanding");
  }
  return names;
}

export { getStdCHeaderSymbols };

/**
 * Extracts declaration entries (with exact 1-based line/column positions) from a
 * built-in cleanroom `libc` header for LSP hover, completions, and go-to-definition.
 */
export function getStdCHeaderDeclarations(headerName: string): CStdHeaderDeclaration[] {
  const clean = headerName.trim();
  const cached = declarationCache.get(clean);
  if (cached) return cached;

  const source = C_STD_LIB_HEADERS[clean];
  if (source === undefined) return [];
  const profile = C_STD_LIB_PROFILES[clean] ?? "hosted";
  const syms: CHeaderSymbols | undefined = getStdCHeaderSymbols(clean);
  const lines = source.split("\n");
  const decls: CStdHeaderDeclaration[] = [];
  const seen = new Set<string>();

  const findLineFor = (name: string, patternStart?: string): { line: number; col: number; sig: string } => {
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      const trimmed = lineText.trim();
      if (!trimmed || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("//")) continue;
      if (patternStart && !trimmed.startsWith(patternStart)) continue;
      const idx = lineText.indexOf(name);
      if (idx !== -1) {
        const before = idx > 0 ? lineText[idx - 1]! : " ";
        const after = idx + name.length < lineText.length ? lineText[idx + name.length]! : " ";
        const isIdentChar = (c: string) =>
          (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_";
        if (!isIdentChar(before) && !isIdentChar(after)) {
          return { line: i + 1, col: idx + 1, sig: trimmed };
        }
      }
    }
    return { line: 1, col: 1, sig: name };
  };

  if (syms) {
    for (const [fnName, sig] of syms.externalFunctions.entries()) {
      if (seen.has(`fn:${fnName}`)) continue;
      seen.add(`fn:${fnName}`);
      const loc = findLineFor(fnName);
      decls.push({
        name: fnName,
        kind: "function",
        header: clean,
        profile,
        signature: loc.sig !== fnName ? loc.sig : `${sig.returnType.name} ${fnName}(...)`,
        line: loc.line,
        col: loc.col,
      });
    }

    for (const [tdName] of syms.externalTypes.typedefs.entries()) {
      if (seen.has(`td:${tdName}`)) continue;
      seen.add(`td:${tdName}`);
      const loc = findLineFor(tdName);
      decls.push({
        name: tdName,
        kind: "typedef",
        header: clean,
        profile,
        signature: loc.sig !== tdName ? loc.sig : `typedef ... ${tdName};`,
        line: loc.line,
        col: loc.col,
      });
    }

    for (const [structName] of syms.externalTypes.structs.entries()) {
      const shortName = structName.replace(/^(?:struct|union)\s+/, "");
      if (!shortName || shortName.startsWith("(anonymous")) continue;
      if (seen.has(`st:${shortName}`)) continue;
      seen.add(`st:${shortName}`);
      const loc = findLineFor(shortName);
      decls.push({
        name: shortName,
        kind: "struct",
        header: clean,
        profile,
        signature: loc.sig !== shortName ? loc.sig : `${structName} { ... }`,
        line: loc.line,
        col: loc.col,
      });
    }

    for (const [gName] of syms.externalGlobals.entries()) {
      if (seen.has(`var:${gName}`)) continue;
      seen.add(`var:${gName}`);
      const loc = findLineFor(gName);
      decls.push({
        name: gName,
        kind: "variable",
        header: clean,
        profile,
        signature: loc.sig,
        line: loc.line,
        col: loc.col,
      });
    }

    for (const [mName, mVal] of syms.externalMacros.entries()) {
      if (mName === "__MODELSCRIPT__" || mName.startsWith("_MODELSCRIPT_")) continue;
      if (seen.has(`macro:${mName}`)) continue;
      seen.add(`macro:${mName}`);
      const loc = findLineFor(mName, "#define");
      decls.push({
        name: mName,
        kind: "macro",
        header: clean,
        profile,
        signature: loc.sig !== mName ? loc.sig : `#define ${mName}${mVal ? ` ${mVal}` : ""}`,
        line: loc.line,
        col: loc.col,
      });
    }
  }

  declarationCache.set(clean, decls);
  return decls;
}
