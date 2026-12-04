// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  aliasCode,
  arenaCode,
  bdfCode,
  bltCode,
  branch_and_boundCode,
  builtins_mathCode,
  casCode,
  coloringCode,
  correspondenceCode,
  cseCode,
  daeAccessorsCode,
  daeBuilderCode,
  daeTypesCode,
  delayCode,
  doeCode,
  dualCode,
  evalCode,
  eventsCode,
  fmi2_wasmCode,
  fmi3_wasmCode,
  foldCode,
  groebnerCode,
  hashmapCode,
  homotopyCode,
  integrateCode,
  integratorsCode,
  intervalCode,
  isolationCode,
  linalgCode,
  matrixCode,
  mccormickCode,
  monte_carloCode,
  ontologyCode,
  ontology_projectionCode,
  pantelidesCode,
  polyglot_arenaCode,
  rootShimFiles,
  runtimeTemplateFiles,
  scalarizeCode,
  scope_stackCode,
  sparse_choleskyCode,
  sparse_luCode,
  statementsCode,
  string_poolCode,
  stubCode,
  tapeCode,
  tearingCode,
  tgg_reconcilerCode,
  trigramCode,
  verifierCode,
  vmapCode,
} from "../../src-gen/runtime-templates.js";
import type { GeneratedFile } from "./parser.js";

/**
 * Generates the standalone AssemblyScript source tree for the shared `core-runtime.wasm`
 * module containing DAE/simulation/solvers/TGG/ontology/autodiff/arena subsystems.
 */
export function generateCoreRuntimeFiles(): GeneratedFile[] {
  const ignoreList = new Set(["getInputBuffer", "VarAccessor", "ExprAccessor", "EqAccessor", "StmtAccessor"]);
  for (const t of runtimeTemplateFiles) {
    const classMatches = t.content.matchAll(/\b(?:class|interface)\s+([a-zA-Z0-9_]+)/g);
    for (const m of classMatches) {
      ignoreList.add(m[1]!);
    }
  }

  const extractExports = (codeStr: string, moduleName: string): string => {
    const exports: string[] = [];
    const regex =
      /^export\s+(?:@(?:unmanaged|inline)\s+)?(?:abstract\s+)?(function|const|let|var|enum)\s+([a-zA-Z0-9_]+)/gm;
    let match;
    const localClassMatches = codeStr.matchAll(/\b(?:class|interface)\s+([a-zA-Z0-9_]+)/g);
    for (const m of localClassMatches) {
      ignoreList.add(m[1]!);
    }
    while ((match = regex.exec(codeStr)) !== null) {
      if (!ignoreList.has(match[2]!)) {
        exports.push(match[2]!);
      }
    }
    const reexportRegex = /^export\s+\{([^}]+)\}/gm;
    let reexportMatch;
    while ((reexportMatch = reexportRegex.exec(codeStr)) !== null) {
      const items = reexportMatch[1]!.split(",");
      for (const item of items) {
        const trimmed = item
          .trim()
          .split(/\bas\b/)[0]!
          .trim();
        if (trimmed && !ignoreList.has(trimmed) && !exports.includes(trimmed)) {
          exports.push(trimmed);
        }
      }
    }
    const wildcardReexportRegex = /^export\s+\*\s+from\s+["'][^"']+["']/m;
    if (wildcardReexportRegex.test(codeStr)) {
      return `export * from "${moduleName}";\n`;
    }
    if (exports.length > 0) {
      return `export { ${exports.join(", ")} } from "${moduleName}";\n`;
    }
    return "";
  };

  let entry = `// Standalone shared ModelScript core runtime (DAE, Solvers, TGG, Ontology, Arena)
import { initArena } from "./arena";
export { getInputBuffer } from "./arena";

export function initCoreRuntime(arenaBytes: u32 = 96 * 1024 * 1024): void {
  initArena(arenaBytes);
}

`;

  const modules: Array<[string, string]> = [
    [arenaCode, "./arena"],
    [bltCode, "./structural/blt"],
    [correspondenceCode, "./indexing/correspondence"],
    [polyglot_arenaCode, "./polyglot/polyglot_arena"],
    [tgg_reconcilerCode, "./polyglot/tgg_reconciler"],
    [groebnerCode, "./solvers/groebner"],
    [linalgCode, "./solvers/linalg"],
    [daeBuilderCode, "./dae/builder"],
    [daeTypesCode, "./dae/types"],
    [daeAccessorsCode, "./dae/accessors"],
    [aliasCode, "./dae/alias"],
    [evalCode, "./dae/eval"],
    [eventsCode, "./simulation/events"],
    [integratorsCode, "./solvers/integrators"],
    [matrixCode, "./solvers/matrix"],
    [builtins_mathCode, "./dae/builtins_math"],
    [casCode, "./dae/cas"],
    [tapeCode, "./autodiff/tape"],
    [foldCode, "./dae/fold"],
    [tearingCode, "./structural/tearing"],
    [pantelidesCode, "./structural/pantelides"],
    [isolationCode, "./optimization/isolation"],
    [scalarizeCode, "./dae/scalarize"],
    [cseCode, "./cse"],
    [coloringCode, "./autodiff/coloring"],
    [sparse_luCode, "./solvers/sparse_lu"],
    [sparse_choleskyCode, "./solvers/sparse_cholesky"],
    [bdfCode, "./solvers/bdf"],
    [homotopyCode, "./simulation/homotopy"],
    [delayCode, "./simulation/delay"],
    [fmi2_wasmCode, "./fmi/fmi2_wasm"],
    [fmi3_wasmCode, "./fmi/fmi3_wasm"],
    [vmapCode, "./simulation/vmap"],
    [integrateCode, "./solvers/integrate"],
    [intervalCode, "./autodiff/interval"],
    [mccormickCode, "./autodiff/mccormick"],
    [branch_and_boundCode, "./optimization/branch_and_bound"],
    [dualCode, "./autodiff/dual"],
    [monte_carloCode, "./simulation/monte_carlo"],
    [doeCode, "./simulation/doe"],
    [statementsCode, "./dae/statements"],
    [verifierCode, "./simulation/verifier"],
    [stubCode, "./indexing/stub"],
    [trigramCode, "./indexing/trigram"],
    [ontologyCode, "./ontology_module/ontology"],
    [ontology_projectionCode, "./ontology_module/ontology_projection"],
    [scope_stackCode, "./core/scope_stack"],
    [string_poolCode, "./core/string_pool"],
    [hashmapCode, "./core/hashmap"],
  ];

  for (const [src, mod] of modules) {
    entry += extractExports(src, mod);
  }

  const parserShim = `// Minimal parser shim for standalone core-runtime.wasm
import { DaeBuilder } from "./dae";
@external("parser", "logInt")
export declare function logInt(val: i32): void;
export let inputEncoding: u8 = 0;
export function setInputEncoding(enc: u8): void { inputEncoding = enc; }
export function simplifyAst(exprId: u32, _dae: DaeBuilder): u32 { return exprId; }
export function peekChar(_pos: u32): i32 { return 0; }
export function peekCharLen(_pos: u32): u32 { return 1; }
`;

  const graphShim = `// Minimal graph shim for standalone core-runtime.wasm
export function salsa_invalidateNegativeDependencies(_key: u64 = 0): void {}
`;

  const outFiles: GeneratedFile[] = [
    { filename: "core-entry.ts", content: entry },
    { filename: "parser.ts", content: parserShim },
    { filename: "graph.ts", content: graphShim },
  ];

  for (const t of runtimeTemplateFiles) {
    if (t.filename.startsWith("parser/") || t.filename === "parser.ts" || t.filename === "graph.ts") {
      continue;
    }
    outFiles.push({ filename: t.filename, content: t.content });
  }
  for (const s of rootShimFiles) {
    if (s.filename === "parser.ts" || s.filename === "graph.ts") continue;
    if (outFiles.some((f) => f.filename === s.filename)) continue;
    outFiles.push({ filename: s.filename, content: s.content });
  }

  return outFiles;
}
