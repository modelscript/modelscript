// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWasmParser, type Tree, type TreeSitterParser } from "../src-gen/bindings.js";
import { JsEmitter } from "./codegen/js-emitter.js";
import { NativeEmitter, type NativeCompileOptions } from "./codegen/native-emitter.js";
import { WasmEmitter } from "./codegen/wasm-emitter.js";

import {
  extractModelScriptFeatureTimeline,
  extractModelScriptParameters,
  ModelScriptCadPatcher,
  type AffineInvertLike,
  type ModelScriptCadDirectEdit,
  type ModelScriptCadEditKind,
  type ModelScriptCadPatchResult,
  type ModelScriptFeatureTimelineItem,
  type ModelScriptParameterDescriptor,
  type ModelScriptPatternCommitSpec,
  type ModelScriptSketchCommitSpec,
} from "./cad-patcher.js";
import { ModelScriptErrorCode, type ModelScriptDiagnostic } from "./errors.js";
import { ModelScriptLinter, type FunctionSig, type ImportedSymbols, type StructSig } from "./linter.js";
import {
  buildModuleGraph,
  getImportedSymbolsForModule,
  type ModuleGraph,
  type ModuleResolverOptions,
} from "./module-graph.js";
import {
  ModelScriptQueryEngine,
  unwrapNode,
  type ModelScriptCstNode,
  type ModelScriptType,
  type StructFieldLayout,
  type StructLayout,
} from "./queries.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultWasmPath =
  [
    path.join(__dirname, "../dist/parser.tables.bin"),
    path.join(__dirname, "../parser.tables.bin"),
    path.join(__dirname, "../../dist/parser.tables.bin"),
    path.join(__dirname, "../dist/parser.wasm"),
    path.join(__dirname, "../../dist/parser.wasm"),
  ].find((p) => fs.existsSync(p)) ?? path.join(__dirname, "../dist/parser.tables.bin");

type DynamicJsRunner = (...args: unknown[]) => unknown;
const createDynamicFunction = Object.getPrototypeOf(function () {}).constructor as (
  ...paramsAndBody: string[]
) => DynamicJsRunner;

export interface CompileOptions {
  wasmPath?: string | undefined;
  target?: "js" | "wasm" | "native" | undefined;
}

export class ModelScriptCompiler {
  private parser: TreeSitterParser | null = null;
  public linter = new ModelScriptLinter();
  public queries = new ModelScriptQueryEngine();

  async init(wasmPath = defaultWasmPath): Promise<void> {
    if (this.parser) return;
    const resolved = fs.existsSync(wasmPath)
      ? wasmPath
      : fs.existsSync(wasmPath.replace(/\.wasm$/, ".tables.bin"))
        ? wasmPath.replace(/\.wasm$/, ".tables.bin")
        : wasmPath;
    const wasmBytes = fs.readFileSync(resolved);
    const { parser } = await createWasmParser(wasmBytes);
    this.parser = parser;
  }

  parse(source: string): Tree {
    if (!this.parser) throw new Error("ModelScriptCompiler not initialized. Call await compiler.init() first.");
    const tree = this.parser.parse(source);
    if (!tree) throw new Error("Failed to parse ModelScript source.");
    return tree;
  }

  lint(source: string): ModelScriptDiagnostic[] {
    const tree = this.parse(source);
    return this.linter.lint(tree.rootNode);
  }

  compileToJs(source: string): { js: string; tree: Tree } {
    const tree = this.parse(source);
    const emitter = new JsEmitter();
    const js = emitter.emit(tree.rootNode);
    return { js, tree };
  }

  executeJs(source: string, context: Record<string, unknown> = {}): unknown {
    const { js } = this.compileToJs(source);
    const executableJs = js.replace(/^\s*import\s+[\s\S]*?\s+from\s+["'][^"']*["']\s*;\s*$/gm, "");
    const contextKeys = Object.keys(context);
    const contextVals = Object.values(context);
    const fn = createDynamicFunction(...contextKeys, executableJs);
    return fn(...contextVals);
  }

  compileToWat(source: string): string {
    const tree = this.parse(source);
    const emitter = new WasmEmitter();
    return emitter.emitWat(tree.rootNode);
  }

  async compileToWasm(source: string): Promise<Uint8Array> {
    const tree = this.parse(source);
    const emitter = new WasmEmitter();
    return await emitter.compile(tree.rootNode);
  }

  async executeWasm(
    source: string,
    entryFn = "main",
    args: number[] = [],
    imports?: WebAssembly.Imports,
  ): Promise<number> {
    const wasmBytes = await this.compileToWasm(source);
    return this.instantiateAndCall(wasmBytes, entryFn, args, imports);
  }

  private async instantiateAndCall(
    wasmBytes: Uint8Array,
    entryFn: string,
    args: number[],
    imports?: WebAssembly.Imports,
  ): Promise<number> {
    const defaultImports: WebAssembly.Imports = {
      Math: {
        sin: Math.sin,
        cos: Math.cos,
        tan: Math.tan,
        asin: Math.asin,
        acos: Math.acos,
        atan: Math.atan,
        atan2: Math.atan2,
        exp: Math.exp,
        log: Math.log,
        pow: Math.pow,
      },
      ...imports,
    };
    const res = (await WebAssembly.instantiate(wasmBytes, defaultImports)) as
      WebAssembly.WebAssemblyInstantiatedSource | WebAssembly.Instance;
    const exports = "instance" in res ? res.instance.exports : res.exports;
    const fn = exports[entryFn];
    if (typeof fn !== "function") {
      throw new Error(`Exported WASM function '${entryFn}' not found`);
    }
    return (fn as (...callArgs: number[]) => number)(...args);
  }

  buildProjectGraph(entryPath: string, options: Omit<ModuleResolverOptions, "parse"> = {}): ModuleGraph {
    return buildModuleGraph(entryPath, {
      ...options,
      parse: (src) => this.parse(src).rootNode as unknown as ModelScriptCstNode,
    });
  }

  lintProject(entryPath: string, options: Omit<ModuleResolverOptions, "parse"> = {}): ModelScriptDiagnostic[] {
    const graph = this.buildProjectGraph(entryPath, options);
    const allDiags: ModelScriptDiagnostic[] = [];
    for (const mod of graph.modules) {
      const imported = getImportedSymbolsForModule(mod, graph);
      allDiags.push(...this.linter.lint(mod.rootNode, imported));
    }
    return allDiags;
  }

  compileProjectToJs(
    entryPath: string,
    options: Omit<ModuleResolverOptions, "parse"> = {},
  ): { js: string; graph: ModuleGraph } {
    const graph = this.buildProjectGraph(entryPath, options);
    const emitter = new JsEmitter();
    const js = emitter.emitProject(graph);
    return { js, graph };
  }

  compileProjectToWat(entryPath: string, options: Omit<ModuleResolverOptions, "parse"> = {}): string {
    const graph = this.buildProjectGraph(entryPath, options);
    const emitter = new WasmEmitter();
    return emitter.emitWatProject(graph);
  }

  async compileProjectToWasm(
    entryPath: string,
    options: Omit<ModuleResolverOptions, "parse"> = {},
  ): Promise<Uint8Array> {
    const graph = this.buildProjectGraph(entryPath, options);
    const emitter = new WasmEmitter();
    return await emitter.compileProject(graph);
  }

  async executeProjectWasm(
    entryPath: string,
    entryFn = "main",
    args: number[] = [],
    options: Omit<ModuleResolverOptions, "parse"> & { imports?: WebAssembly.Imports | undefined } = {},
  ): Promise<number> {
    const wasmBytes = await this.compileProjectToWasm(entryPath, options);
    return this.instantiateAndCall(wasmBytes, entryFn, args, options.imports);
  }

  async compileToNative(source: string, options: NativeCompileOptions): Promise<string> {
    const tree = this.parse(source);
    const emitter = new NativeEmitter();
    return await emitter.compileToNative(tree.rootNode, options);
  }
}

export * from "./module-graph.js";
export * from "./polyglot/resolver.js";
export {
  extractModelScriptFeatureTimeline,
  extractModelScriptParameters,
  JsEmitter,
  ModelScriptCadPatcher,
  ModelScriptErrorCode,
  ModelScriptLinter,
  ModelScriptQueryEngine,
  NativeEmitter,
  unwrapNode,
  WasmEmitter,
  type AffineInvertLike,
  type FunctionSig,
  type ImportedSymbols,
  type ModelScriptCadDirectEdit,
  type ModelScriptCadEditKind,
  type ModelScriptCadPatchResult,
  type ModelScriptCstNode,
  type ModelScriptDiagnostic,
  type ModelScriptFeatureTimelineItem,
  type ModelScriptParameterDescriptor,
  type ModelScriptPatternCommitSpec,
  type ModelScriptSketchCommitSpec,
  type ModelScriptType,
  type NativeCompileOptions,
  type StructFieldLayout,
  type StructLayout,
  type StructSig,
};
