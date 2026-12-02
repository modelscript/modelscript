// SPDX-License-Identifier: AGPL-3.0-or-later

import { globalLibraryRegistry, type LoadedLibraryPackage } from "@modelscript/runtime";
import { C_STD_LIB_PKG_JSON, C_STD_LIB_SYMBOLS } from "./c-std-lib-data.js";

export const C_STD_LIB_NAME = C_STD_LIB_PKG_JSON.name;
export const C_STD_LIB_VERSION = C_STD_LIB_PKG_JSON.version;

/**
 * Registers the built-in `@modelscript/c` cleanroom `libc` bundle into
 * `globalLibraryRegistry` with zero I/O (browser/WASM safe).
 */
export function registerBuiltInCLibrarySync(): LoadedLibraryPackage {
  const existing = globalLibraryRegistry.getPackagesForLanguage("c").find((p) => p.packageName === C_STD_LIB_NAME);
  if (existing) return existing;
  return globalLibraryRegistry.registerLibraryBundle(C_STD_LIB_PKG_JSON, {
    symbols: C_STD_LIB_SYMBOLS,
    diagrams: [],
  });
}

/**
 * Ensures the built-in `libc` standard library is registered in `globalLibraryRegistry`.
 */
export function ensureBuiltInCLibraryRegistered(): LoadedLibraryPackage {
  return registerBuiltInCLibrarySync();
}
