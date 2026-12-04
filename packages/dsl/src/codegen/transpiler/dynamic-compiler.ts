// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser, type BuildOptions } from "../../dsl/api.js";
import type { LanguageOptions } from "../../dsl/language.js";
import { patchWasmStaticTables } from "../parser/wasm-table-patcher.js";

export interface DynamicCompileOptions extends BuildOptions {
  extensions?: string[] | undefined;
  optimize?: boolean | undefined;
  shrink?: boolean | undefined;
}

export interface CompiledLanguageBundle {
  id: string;
  name: string;
  extensions: string[];
  wasmBytes: Uint8Array;
  monarch: unknown;
  textmate: unknown;
  jsWrapper: string;
  parserInfo: unknown;
  languageDef?: LanguageOptions | undefined;
}

/**
 * Compiles a DSL grammar definition into WebAssembly bytecode, Monaco Monarch tokens,
 * TextMate grammars, and JavaScript runtime wrappers purely in-memory using AssemblyScript.
 */
export async function compileDslToWasm(
  langDef: LanguageOptions,
  options?: DynamicCompileOptions,
): Promise<CompiledLanguageBundle> {
  const id = langDef.name.toLowerCase();

  let extensions: string[] = [];
  const anyLang = langDef as LanguageOptions & {
    lsp?: { fileExtensions?: string[] };
    fileExtensions?: string[];
  };
  if (anyLang.lsp?.fileExtensions && Array.isArray(anyLang.lsp.fileExtensions)) {
    extensions = anyLang.lsp.fileExtensions.map((e: string) => (e.startsWith(".") ? e : `.${e}`));
  } else if (anyLang.fileExtensions && Array.isArray(anyLang.fileExtensions)) {
    extensions = anyLang.fileExtensions.map((e: string) => (e.startsWith(".") ? e : `.${e}`));
  } else if (options?.extensions && options.extensions.length > 0) {
    extensions = options.extensions.map((e: string) => (e.startsWith(".") ? e : `.${e}`));
  } else {
    extensions = [`.${id}`];
  }

  // 1. Generate LR tables, recovery sets, Monaco Monarch & TextMate grammars
  const buildResult = buildParser(langDef, { ...options, patchStaticTables: true });

  // 2. Prepare Virtual Filesystem Map for in-memory AssemblyScript compilation
  const vfs: Record<string, string> = {};
  for (const file of buildResult.assemblyScriptFiles) {
    vfs[file.filename] = file.content;
  }

  // Extract Monarch and TextMate
  const monarchFile = buildResult.assemblyScriptFiles.find((f) => f.filename === "monarch.json");
  const tmFile = buildResult.assemblyScriptFiles.find((f) => f.filename === "tmLanguage.json");
  const monarch: unknown = monarchFile ? JSON.parse(monarchFile.content) : null;
  const textmate: unknown = tmFile ? JSON.parse(tmFile.content) : null;

  // 3. Compile AssemblyScript to WASM in-memory (opaque import so browser bundlers do not inline asc/binaryen)
  interface AscModuleLike {
    default?: AscModuleLike;
    main: (args: string[], options: Record<string, unknown>) => Promise<{ error?: Error | null }>;
  }
  let ascModule: AscModuleLike | null = null;
  const ascMainPkg = ["assemblyscript", "asc"].join("/");
  const ascDistPkg = ["assemblyscript", "dist", "asc.js"].join("/");
  try {
    ascModule = (await import(/* @vite-ignore */ ascMainPkg)) as AscModuleLike;
  } catch {
    ascModule = (await import(/* @vite-ignore */ ascDistPkg)) as AscModuleLike;
  }
  const asc = ascModule?.default ?? ascModule;

  let stderrOutput = "";
  const stderrStream = {
    write(chunk: string) {
      stderrOutput += chunk;
    },
  };

  const outputFiles: Record<string, Uint8Array | string> = {};
  const flags = [
    "parser.ts",
    "--outFile",
    "parser.wasm",
    "--exportRuntime",
    "--enable",
    "threads",
    "--runtime",
    "stub",
  ];

  if (options?.optimize) {
    flags.push("--optimize");
  }

  if (options?.shrink) {
    flags.push("--shrinkLevel", "2");
  }

  const { error } = await asc.main(flags, {
    stderr: stderrStream,
    readFile(filename: string) {
      const normalized = filename.replace(/^\.\//, "");
      if (vfs[filename]) return vfs[filename];
      if (vfs[`${filename}.ts`]) return vfs[`${filename}.ts`];
      if (vfs[normalized]) return vfs[normalized];
      if (vfs[`${normalized}.ts`]) return vfs[`${normalized}.ts`];
      const baseName = normalized.replace(/^.*[/\\]/, "");
      if (vfs[baseName]) return vfs[baseName];
      if (vfs[`${baseName}.ts`]) return vfs[`${baseName}.ts`];
      return null;
    },
    writeFile(filename: string, contents: Uint8Array | string) {
      outputFiles[filename] = contents;
    },
    listFiles() {
      return Object.keys(vfs);
    },
  });

  const wasmOutput = outputFiles["parser.wasm"];
  if (error || !wasmOutput) {
    throw new Error(
      `AssemblyScript in-memory compilation failed: ${error?.message ?? "unknown error"}\nSTDERR:\n${stderrOutput}`,
    );
  }

  let wasmBytes = typeof wasmOutput === "string" ? new TextEncoder().encode(wasmOutput) : (wasmOutput as Uint8Array);
  if (buildResult.staticTablesBlob && buildResult.staticTablesBlob.length > 0) {
    wasmBytes = patchWasmStaticTables(wasmBytes, buildResult.staticTablesBlob);
  }

  return {
    id,
    name: langDef.name,
    extensions,
    wasmBytes,
    monarch,
    textmate,
    jsWrapper: buildResult.javascriptWrapper.js,
    parserInfo: buildResult.parserInfo,
    languageDef: langDef,
  };
}
