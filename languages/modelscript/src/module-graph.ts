// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import type { FunctionSig, ImportedSymbols, StructSig } from "./linter.js";
import { parseTypeName, unwrapNode, type ModelScriptCstNode, type ModelScriptType } from "./queries.js";

const MODELSCRIPT_EXTENSIONS = new Set([".msx", ".modelscript"]);
const NON_MODELSCRIPT_EXTENSIONS = new Set([
  ".mo",
  ".sysml",
  ".step",
  ".stp",
  ".p21",
  ".urdf",
  ".mjcf",
  ".xml",
  ".onnx",
  ".json",
]);

export interface ExportTarget {
  kind: "function" | "struct" | "global" | "declare";
  moduleId: string;
  localName: string;
  wasmName: string;
}

export interface ModuleImportBinding {
  localName: string;
  importedName: string;
  sourceSpecifier: string;
  resolvedModuleId?: string | undefined;
}

export interface ModuleReexportBinding {
  exportedName: string;
  importedName: string;
  sourceSpecifier?: string | undefined;
  resolvedModuleId?: string | undefined;
}

export interface ResolvedModule {
  id: string;
  prefix: string;
  source: string;
  rootNode: ModelScriptCstNode;
  hasExplicitExports: boolean;
  structs: Map<string, ModelScriptCstNode>;
  functions: Map<string, ModelScriptCstNode>;
  declareFunctions: Map<string, ModelScriptCstNode>;
  variables: Map<string, ModelScriptCstNode>;
  declaredExports: Map<string, ExportTarget>;
  reexports: ModuleReexportBinding[];
  importBindings: ModuleImportBinding[];
  resolvedImports: Map<string, ExportTarget>;
  resolvedExports: Map<string, ExportTarget>;
  dependencies: string[];
}

export interface ModuleGraph {
  entryId: string;
  modules: ResolvedModule[]; // topological order: dependencies first, entry last
  byId: Map<string, ResolvedModule>;
}

export interface ModuleResolverOptions {
  files?: Record<string, string> | undefined;
  baseDir?: string | undefined;
  parse: (source: string) => ModelScriptCstNode;
}

function normalizeVirtualPath(p: string): string {
  const norm = path.posix.normalize(p.replace(/\\/g, "/"));
  return norm.startsWith("./") ? norm.slice(2) : norm;
}

function stripQuotes(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function hasExportToken(node: ModelScriptCstNode): boolean {
  if (node.childForFieldName?.("export")) return true;
  for (let i = 0; i < node.childCount; i++) {
    if (node.child(i)?.text === "export") return true;
  }
  return false;
}

function isModelScriptImport(specifier: string): boolean {
  const ext = path.posix.extname(specifier).toLowerCase();
  if (NON_MODELSCRIPT_EXTENSIONS.has(ext)) return false;
  if (!ext || MODELSCRIPT_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * Builds a topological `ModuleGraph` starting from `entryPath`, resolving relative
 * `.msx` / `.modelscript` imports against an optional virtual file map or the local filesystem.
 */
export function buildModuleGraph(entryPath: string, options: ModuleResolverOptions): ModuleGraph {
  const virtualFiles = new Map<string, string>();
  if (options.files) {
    for (const [k, v] of Object.entries(options.files)) {
      virtualFiles.set(normalizeVirtualPath(k), v);
    }
  }

  const useVirtual = virtualFiles.size > 0;
  const baseDir = options.baseDir ?? process.cwd();

  const resolveModuleId = (rawTarget: string, fromId?: string): { id: string; source: string } | null => {
    if (useVirtual) {
      const base = fromId ? path.posix.dirname(fromId) : ".";
      const joined = fromId ? normalizeVirtualPath(path.posix.join(base, rawTarget)) : normalizeVirtualPath(rawTarget);
      const candidates = [
        joined,
        `${joined}.msx`,
        `${joined}.modelscript`,
        normalizeVirtualPath(path.posix.join(joined, "index.msx")),
        normalizeVirtualPath(path.posix.join(joined, "index.modelscript")),
      ];
      for (const cand of candidates) {
        const src = virtualFiles.get(cand);
        if (src !== undefined) {
          return { id: cand, source: src };
        }
      }
      if (!fromId && virtualFiles.has(rawTarget)) {
        return { id: rawTarget, source: virtualFiles.get(rawTarget)! };
      }
      // Fall back to disk if not found in virtual map
    }

    const fromDir = fromId && path.isAbsolute(fromId) ? path.dirname(fromId) : baseDir;
    const absTarget = path.resolve(fromDir, rawTarget);
    const diskCandidates = [
      absTarget,
      `${absTarget}.msx`,
      `${absTarget}.modelscript`,
      path.join(absTarget, "index.msx"),
      path.join(absTarget, "index.modelscript"),
    ];
    for (const cand of diskCandidates) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return { id: cand, source: fs.readFileSync(cand, "utf8") };
      }
    }
    return null;
  };

  const entryResolved = resolveModuleId(entryPath);
  if (!entryResolved) {
    throw new Error(`Cannot resolve entry ModelScript module '${entryPath}'.`);
  }

  const byId = new Map<string, ResolvedModule>();
  const orderedIds: string[] = [];
  const visiting = new Set<string>();
  let depCounter = 0;

  const visit = (id: string, source: string, isEntry: boolean): ResolvedModule => {
    const existing = byId.get(id);
    if (existing) return existing;

    if (visiting.has(id)) {
      throw new Error(`Circular module import detected involving '${id}'.`);
    }
    visiting.add(id);

    const prefix = isEntry ? "" : `m${++depCounter}__`;
    const rootNode = unwrapNode(options.parse(source));

    const mod: ResolvedModule = {
      id,
      prefix,
      source,
      rootNode,
      hasExplicitExports: false,
      structs: new Map(),
      functions: new Map(),
      declareFunctions: new Map(),
      variables: new Map(),
      declaredExports: new Map(),
      reexports: [],
      importBindings: [],
      resolvedImports: new Map(),
      resolvedExports: new Map(),
      dependencies: [],
    };

    for (let i = 0; i < rootNode.childCount; i++) {
      const child = unwrapNode(rootNode.child(i));
      if (!child || child.type === ";" || child.type === "_EmptyStatement") continue;

      if (child.type === "ImportDeclaration") {
        const specText = stripQuotes(child.childForFieldName?.("source")?.text || "");
        if (!specText || !isModelScriptImport(specText)) continue;
        const dep = resolveModuleId(specText, id);
        if (!dep) {
          throw new Error(`Cannot resolve import '${specText}' from '${id}'.`);
        }
        if (!mod.dependencies.includes(dep.id)) {
          mod.dependencies.push(dep.id);
        }
        const specsList = child.childForFieldName?.("specifiers");
        if (specsList) {
          for (let j = 0; j < specsList.childCount; j++) {
            const sp = specsList.child(j);
            if (sp?.type === "ImportSpecifier") {
              const importedName =
                sp.childForFieldName?.("imported")?.text || sp.childForFieldName?.("name")?.text || "";
              const localName = sp.childForFieldName?.("local")?.text || importedName;
              if (importedName && localName) {
                mod.importBindings.push({
                  localName,
                  importedName,
                  sourceSpecifier: specText,
                  resolvedModuleId: dep.id,
                });
              }
            }
          }
        }
        if (!byId.has(dep.id)) {
          visit(dep.id, dep.source, false);
        }
      } else if (child.type === "ExportListDeclaration") {
        mod.hasExplicitExports = true;
        const srcNode = child.childForFieldName?.("source");
        const specText = srcNode ? stripQuotes(srcNode.text) : undefined;
        let depId: string | undefined;
        if (specText && isModelScriptImport(specText)) {
          const dep = resolveModuleId(specText, id);
          if (!dep) {
            throw new Error(`Cannot resolve re-export '${specText}' from '${id}'.`);
          }
          depId = dep.id;
          if (!mod.dependencies.includes(dep.id)) {
            mod.dependencies.push(dep.id);
          }
          if (!byId.has(dep.id)) {
            visit(dep.id, dep.source, false);
          }
        }
        const specsList = child.childForFieldName?.("specifiers");
        if (specsList) {
          for (let j = 0; j < specsList.childCount; j++) {
            const sp = specsList.child(j);
            if (sp?.type === "ImportSpecifier") {
              const importedName =
                sp.childForFieldName?.("imported")?.text || sp.childForFieldName?.("name")?.text || "";
              const exportedName = sp.childForFieldName?.("local")?.text || importedName;
              if (importedName && exportedName) {
                mod.reexports.push({
                  exportedName,
                  importedName,
                  sourceSpecifier: specText,
                  resolvedModuleId: depId,
                });
              }
            }
          }
        }
      } else if (child.type === "StructDeclaration") {
        const name = child.childForFieldName?.("name")?.text;
        if (name) {
          mod.structs.set(name, child);
          const isExp = hasExportToken(child);
          if (isExp) {
            mod.hasExplicitExports = true;
            mod.declaredExports.set(name, {
              kind: "struct",
              moduleId: id,
              localName: name,
              wasmName: `${prefix}${name}`,
            });
          }
        }
      } else if (child.type === "FunctionDeclaration") {
        const name = child.childForFieldName?.("name")?.text;
        if (name) {
          mod.functions.set(name, child);
          const isExp = hasExportToken(child);
          if (isExp) {
            mod.hasExplicitExports = true;
            mod.declaredExports.set(name, {
              kind: "function",
              moduleId: id,
              localName: name,
              wasmName: `${prefix}${name}`,
            });
          }
        }
      } else if (child.type === "DeclareFunctionDeclaration") {
        const name = child.childForFieldName?.("name")?.text;
        if (name) {
          mod.declareFunctions.set(name, child);
        }
      } else if (child.type === "VariableDeclaration") {
        const name = child.childForFieldName?.("name")?.text;
        if (name) {
          mod.variables.set(name, child);
          const isExp = hasExportToken(child);
          if (isExp) {
            mod.hasExplicitExports = true;
            mod.declaredExports.set(name, {
              kind: "global",
              moduleId: id,
              localName: name,
              wasmName: `${prefix}${name}`,
            });
          }
        }
      }
    }

    visiting.delete(id);
    byId.set(id, mod);
    orderedIds.push(id);
    return mod;
  };

  visit(entryResolved.id, entryResolved.source, true);

  // Resolve export tables (supporting explicit exports, implicit exports when no `export` keyword is used, and re-exports)
  const resolveModuleExports = (mod: ResolvedModule, seen = new Set<string>()): Map<string, ExportTarget> => {
    if (seen.has(mod.id)) return mod.resolvedExports;
    seen.add(mod.id);

    for (const [k, v] of mod.declaredExports) {
      mod.resolvedExports.set(k, v);
    }

    // If a dependency module uses no `export` keywords at all, expose its top-level declarations for convenience
    if (!mod.hasExplicitExports) {
      for (const name of mod.structs.keys()) {
        mod.resolvedExports.set(name, {
          kind: "struct",
          moduleId: mod.id,
          localName: name,
          wasmName: `${mod.prefix}${name}`,
        });
      }
      for (const name of mod.functions.keys()) {
        mod.resolvedExports.set(name, {
          kind: "function",
          moduleId: mod.id,
          localName: name,
          wasmName: `${mod.prefix}${name}`,
        });
      }
      for (const name of mod.variables.keys()) {
        mod.resolvedExports.set(name, {
          kind: "global",
          moduleId: mod.id,
          localName: name,
          wasmName: `${mod.prefix}${name}`,
        });
      }
    }

    for (const re of mod.reexports) {
      if (re.resolvedModuleId) {
        const depMod = byId.get(re.resolvedModuleId);
        if (depMod) {
          const depExports = resolveModuleExports(depMod, seen);
          const target = depExports.get(re.importedName);
          if (!target) {
            throw new Error(`Module '${depMod.id}' does not export '${re.importedName}' (re-exported by '${mod.id}').`);
          }
          mod.resolvedExports.set(re.exportedName, target);
        }
      } else {
        // Local `export { foo as bar };`
        if (mod.functions.has(re.importedName)) {
          mod.resolvedExports.set(re.exportedName, {
            kind: "function",
            moduleId: mod.id,
            localName: re.importedName,
            wasmName: `${mod.prefix}${re.importedName}`,
          });
        } else if (mod.structs.has(re.importedName)) {
          mod.resolvedExports.set(re.exportedName, {
            kind: "struct",
            moduleId: mod.id,
            localName: re.importedName,
            wasmName: `${mod.prefix}${re.importedName}`,
          });
        } else if (mod.variables.has(re.importedName)) {
          mod.resolvedExports.set(re.exportedName, {
            kind: "global",
            moduleId: mod.id,
            localName: re.importedName,
            wasmName: `${mod.prefix}${re.importedName}`,
          });
        } else {
          throw new Error(`Cannot export local symbol '${re.importedName}' from '${mod.id}' (not declared).`);
        }
      }
    }

    return mod.resolvedExports;
  };

  for (const modId of orderedIds) {
    resolveModuleExports(byId.get(modId)!);
  }

  for (const modId of orderedIds) {
    const mod = byId.get(modId)!;
    for (const imp of mod.importBindings) {
      if (!imp.resolvedModuleId) continue;
      const depMod = byId.get(imp.resolvedModuleId);
      if (!depMod) continue;
      const target = depMod.resolvedExports.get(imp.importedName);
      if (!target) {
        throw new Error(`Module '${depMod.id}' does not export '${imp.importedName}' (imported by '${mod.id}').`);
      }
      mod.resolvedImports.set(imp.localName, target);
    }
  }

  return {
    entryId: entryResolved.id,
    modules: orderedIds.map((id) => byId.get(id)!),
    byId,
  };
}

/**
 * Extracts `ImportedSymbols` for a module in a `ModuleGraph` so `ModelScriptLinter`
 * can typecheck cross-file struct fields, function signatures, and globals.
 */
export function getImportedSymbolsForModule(mod: ResolvedModule, graph: ModuleGraph): ImportedSymbols {
  const structs = new Map<string, StructSig>();
  const functions = new Map<string, FunctionSig>();
  const variables = new Map<string, ModelScriptType>();

  for (const [localName, target] of mod.resolvedImports) {
    const srcMod = graph.byId.get(target.moduleId);
    if (!srcMod) continue;
    if (target.kind === "struct") {
      const structNode = srcMod.structs.get(target.localName);
      if (structNode) {
        const fields = new Set<string>();
        const fieldTypes = new Map<string, ModelScriptType>();
        for (let i = 0; i < structNode.childCount; i++) {
          const f = structNode.child(i);
          if (f?.type === "StructField") {
            const fName = f.childForFieldName?.("name")?.text;
            const fTypeText = f.childForFieldName?.("type")?.text?.trim();
            if (fName) {
              fields.add(fName);
              if (fTypeText) {
                fieldTypes.set(fName, parseTypeName(fTypeText));
              }
            }
          }
        }
        structs.set(localName, { fields, fieldTypes });
      }
    } else if (target.kind === "function") {
      const fnNode = srcMod.functions.get(target.localName);
      if (fnNode) {
        const paramsNode = fnNode.childForFieldName?.("parameters");
        let paramCount = 0;
        const paramTypes: (string | undefined)[] = [];
        if (paramsNode) {
          for (let j = 0; j < paramsNode.childCount; j++) {
            const p = paramsNode.child(j);
            if (p?.type === "Parameter") {
              paramCount++;
              paramTypes.push(p.childForFieldName?.("type")?.text?.trim());
            }
          }
        }
        const retType = fnNode.childForFieldName?.("returnType")?.text?.trim();
        functions.set(localName, { paramCount, paramTypes, returnType: retType });
      }
    } else if (target.kind === "global") {
      const varNode = srcMod.variables.get(target.localName);
      const typeStr = varNode?.childForFieldName?.("type")?.text?.trim();
      if (typeStr) {
        variables.set(localName, parseTypeName(typeStr));
      } else {
        variables.set(localName, { kind: "i32" });
      }
    }
  }

  return { structs, functions, variables };
}
