// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  arenaCode,
  encodingCode,
  gssCode,
  lexerEngineCode,
  lspCode,
  parserLoopCode,
  polyglotArenaCode,
  recoveryCode,
  rootShimFiles,
  runtimeTemplateFiles,
  tablesLoaderCode,
  tggBytecodeVmCode,
  tggReconcilerCode,
} from "../../src-gen/runtime-templates.js";
import { generateCodeGraphBridge } from "../shared/graph.js";
import type { GeneratedFile } from "./parser.js";

/**
 * Generates the AssemblyScript bridge files (`core-entry.ts`, `parser.ts`, `types.ts`, `graph.ts`)
 * for the unified shared `modelscript-core.wasm` runtime, combining:
 *  - GLR parser + table-driven lexer + `"MSTB"` blob loader + LSP features + CodeGraph
 *  - Bytecode TGG interpreter (`tgg_bytecode_vm.ts`) + multi-master reconciler
 *  - `@modelscript/runtime` (`assembly/index.ts`: DAE, BLT, flattener, ontology, FEA/CFD/CAD/diagram)
 *  - `@modelscript/simulate` (`assembly/index.ts`: meshing, ROM/SVD, SSA/Radau/QSS, power grid)
 *  - `@modelscript/webgpu-slm` (`assembly/index.ts`: BPE, GGUF, quantizer, sampler, CPU fallback)
 */
export interface CoreRuntimeOptions {
  includeWorkspaceKernels?: boolean;
  includeSysml2Hooks?: boolean;
  includeModelicaHooks?: boolean;
  includeModelicaFlattener?: boolean;
  sysml2HooksCode?: string;
  modelicaHooksCode?: string;
  modelicaFlattenerCode?: string;
  spiceCodes?: string[];
}

export function generateCoreRuntimeFiles(options?: CoreRuntimeOptions): GeneratedFile[] {
  const includeKernels = options?.includeWorkspaceKernels !== false;
  const includeSysml2Hooks = Boolean(options?.includeSysml2Hooks);
  const includeModelicaHooks = Boolean(options?.includeModelicaHooks);
  const includeModelicaFlattener = Boolean(options?.includeModelicaFlattener);
  const shadowedFlattenerExports = [
    "flattener_create",
    "flattener_flattenClass",
    "flattener_createEnv",
    "flattener_envBind",
    "flattener_envLookup",
    "flattener_addConnection",
    "flattener_finalizeConnections",
    "flattener_addStreamConnection",
    "flattener_expandConnector",
  ];
  const seenExports = new Set<string>([
    "VarAccessor",
    "ExprAccessor",
    "EqAccessor",
    "StmtAccessor",
    ...shadowedFlattenerExports,
  ]);

  const classNames = new Set<string>();
  for (const t of runtimeTemplateFiles) {
    const classMatches = t.content.matchAll(/\b(?:class|interface)\s+([a-zA-Z0-9_]+)/g);
    for (const m of classMatches) {
      classNames.add(m[1]!);
    }
  }

  const extractNamedExports = (codeStr: string, moduleName: string): string => {
    const exports: string[] = [];
    const localClassMatches = codeStr.matchAll(/\b(?:class|interface)\s+([a-zA-Z0-9_]+)/g);
    for (const m of localClassMatches) {
      classNames.add(m[1]!);
    }
    const regex =
      /^export\s+(?:@(?:unmanaged|inline)\s+)?(?:abstract\s+)?(function|const|let|var|enum)\s+([a-zA-Z0-9_]+)/gm;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(codeStr)) !== null) {
      const sym = match[2]!;
      if (!classNames.has(sym) && !seenExports.has(sym)) {
        seenExports.add(sym);
        exports.push(sym);
      }
    }
    const reexportRegex = /^export\s+\{([^}]+)\}/gm;
    let reexportMatch: RegExpExecArray | null;
    while ((reexportMatch = reexportRegex.exec(codeStr)) !== null) {
      const items = reexportMatch[1]!.split(",");
      for (const item of items) {
        const trimmed = item.trim();
        const asParts = trimmed.split(/\s+as\s+/);
        const exportedSym = (asParts[1] || asParts[0] || "").trim();
        if (exportedSym && !classNames.has(exportedSym) && !seenExports.has(exportedSym)) {
          seenExports.add(exportedSym);
          exports.push(asParts.length > 1 ? trimmed : exportedSym);
        }
      }
    }
    if (exports.length > 0) {
      return `export { ${exports.join(", ")} } from "${moduleName}";\n`;
    }
    return "";
  };

  let graphBridgeCode = generateCodeGraphBridge({ name: "core", rules: {} } as never);
  if (includeKernels) {
    const modPrefixGraph = "./parser";
    let hookGraphImports = `import { activeLanguageHooks } from "${modPrefixGraph}";\n`;
    if (includeModelicaHooks) {
      hookGraphImports += `import { runCustomQuery as modelica_runCustomQuery, lsp_invokeDefinition as modelica_lspInvokeDefinition } from "../../../modelica/hooks-dispatch";\n`;
    }
    if (includeSysml2Hooks) {
      hookGraphImports += `import { runCustomQuery as sysml2_runCustomQuery, lsp_invokeDefinition as sysml2_lspInvokeDefinition } from "../../../sysml2/hooks-dispatch";\n`;
    }
    graphBridgeCode = hookGraphImports + graphBridgeCode;

    let queryDispatch = `if (queryType == 0) { // PARSE
      // For parse, arg1 is fileId. 
      // result = parse();
   }`;
    if (includeModelicaHooks) {
      queryDispatch += ` else if (activeLanguageHooks == 1) {
      result = modelica_runCustomQuery(queryType, arg1, arg2, arg3, arg4);
   }`;
    }
    if (includeSysml2Hooks) {
      queryDispatch += ` else if (activeLanguageHooks == 2) {
      result = sysml2_runCustomQuery(queryType, arg1, arg2, arg3, arg4);
   }`;
    }
    graphBridgeCode = graphBridgeCode.replace(
      `if (queryType == 0) { // PARSE\n      // For parse, arg1 is fileId. \n      // result = parse();\n   }`,
      queryDispatch,
    );

    const defDispatchLines: string[] = [];
    if (includeModelicaHooks) {
      defDispatchLines.push(`  if (activeLanguageHooks == 1) return modelica_lspInvokeDefinition(node);`);
    }
    if (includeSysml2Hooks) {
      defDispatchLines.push(`  if (activeLanguageHooks == 2) return sysml2_lspInvokeDefinition(node);`);
    }
    defDispatchLines.push(`  return 0;`);
    graphBridgeCode = graphBridgeCode.replace(
      `export function lsp_invokeDefinition(node: u32): u32 { return 0; }`,
      `export function lsp_invokeDefinition(node: u32): u32 {\n${defDispatchLines.join("\n")}\n}`,
    );
  }

  let entry = `// Unified shared ModelScript Core WASM Entrypoint (Parser + Table Lexer + TGG VM + DAE/Solvers/SLM)
import { initArena } from "./src/wasm/arena";
export { getInputBuffer } from "./src/wasm/arena";

export function initCoreRuntime(arenaBytes: u32 = 96 * 1024 * 1024): void {
  initArena(arenaBytes);
}

`;
  seenExports.add("getInputBuffer");
  seenExports.add("initCoreRuntime");

  // Re-export parser, table lexer, MSTB blob loader, LSP features, CodeGraph, Arena, and TGG VM
  // Note: runtime/assembly/index is exported below and already owns `alloc`, `free`, `flattener_*`,
  // `dae_*`, `blt_*`, `ontology_*`, `correspondence_*`, `solveHomotopy`, etc.
  if (includeKernels) {
    entry += `export * from "./assembly/index";\n`;
    seenExports.add("alloc");
    seenExports.add("free");
    seenExports.add("solveHomotopy");
    seenExports.add("MAX_COST_DIFFERENCE");
    seenExports.add("cursorNodeStack");

    // Simulation domain kernels (excluding duplicate alloc/free)
    entry += `export * from "../simulate/assembly/meshing";\n`;
    entry += `export * from "../simulate/assembly/rom_linalg";\n`;
    entry += `export * from "../simulate/assembly/integrators";\n`;
    entry += `export * from "../simulate/assembly/power_grid";\n`;
    entry += `export * from "../simulate/assembly/control_bifurcation";\n`;
    entry += `export * from "../simulate/assembly/harmonics_qss";\n`;
    entry += `export * from "../simulate/assembly/scopf_uc";\n`;
    entry += `export * from "../simulate/assembly/adjoint_kernels";\n`;
    entry += `export * from "../simulate/assembly/control_uq";\n`;
    entry += `export * from "../simulate/assembly/optimizer_kernels";\n`;
    entry += `export * from "../simulate/assembly/dsp_water";\n`;
    entry += `export * from "../simulate/assembly/wam_mlp";\n`;
    entry += `export * from "../simulate/assembly/fea_amg";\n`;
    entry += `export * from "../simulate/assembly/cfd_fvm";\n`;
    entry += `export * from "../simulate/assembly/nilss_adjoint";\n`;
    entry += `export * from "../simulate/assembly/biochem_thermo";\n`;

    // WebGPU SLM kernels (export arena_* under slm_arena_* names to avoid colliding with CST arena_alloc)
    entry += `export {
  arena_init as slm_arena_init,
  arena_alloc as slm_arena_alloc,
  arena_reset as slm_arena_reset,
  arena_used as slm_arena_used,
  arena_base as slm_arena_base,
} from "../webgpu-slm/assembly/arena";\n`;
    entry += `export {
  bpe_init,
  bpe_train,
  bpe_encode,
  bpe_decode,
  bpe_get_token_bytes,
  bpe_get_vocab_size,
  bpe_get_merge,
  bpe_load_merges,
} from "../webgpu-slm/assembly/bpe_tokenizer";\n`;
    entry += `export { rng_seed, rng_next_f32, pack_ntp_sequences, pack_sft_example } from "../webgpu-slm/assembly/shard_packer";\n`;
    entry += `export { slm_plan_activation_buffers } from "../webgpu-slm/assembly/memory_planner";\n`;
    entry += `export { sample_logits } from "../webgpu-slm/assembly/sampler";\n`;
    entry += `export { grpo_compute_advantages, grpo_clipped_surrogate_loss } from "../webgpu-slm/assembly/grpo_math";\n`;
    entry += `export {
  f32_to_f16_bits,
  f16_bits_to_f32,
  quantize_f32_to_f16,
  dequantize_f16_to_f32,
  quantize_f32_to_q8_0,
  dequantize_q8_0_to_f32,
  quantize_f32_to_q4_0,
  dequantize_q4_0_to_f32,
  lora_merge_f32,
} from "../webgpu-slm/assembly/quantizer";\n`;
    entry += `export {
  gguf_begin,
  gguf_write_kv_string,
  gguf_write_kv_u32,
  gguf_write_kv_f32,
  gguf_write_kv_string_array_begin,
  gguf_write_kv_string_array_item,
  gguf_write_tensor_info,
  gguf_align_data_section,
  gguf_write_tensor_bytes,
  gguf_finish,
  gguf_read_header,
} from "../webgpu-slm/assembly/gguf_codec";\n`;
    entry += `export {
  nano_init,
  nano_forward_loss,
  nano_zero_grads,
  nano_backward_accumulate,
  nano_apply_adamw,
  nano_backward_adamw,
  nano_policy_logprobs,
  nano_rlvr_step,
  nano_forward_logits,
  nano_get_tensor_count,
  nano_get_tensor_info,
  nano_get_weights_ptr,
  nano_get_grads_ptr,
  nano_get_param_count,
} from "../webgpu-slm/assembly/cpu_fallback";\n`;

    // Domain AS kernels consolidated into modelscript-core.wasm (c-vm stays standalone due to 9 env.host_* imports)
    entry += `export * from "../cad/assembly/pcb_kernel";\n`;
    entry += `export * from "../kernels/relap5/point_kinetics";\n`;
    entry += `export * from "../kernels/psse/psse-sav-codec";\n`;
    entry += `export * from "../kernels/psse/assembly/dyr-kernel";\n`;
    entry += `export * from "../kernels/simpack/kinematics";\n`;
    entry += `export * from "../kernels/gensys/contact";\n`;
    entry += `export * from "../kernels/sima/catenary";\n`;
    entry += `export * from "../kernels/pscad/psout";\n`;

    // Re-export spice MNA kernels (aliasing alloc/free/luSolve to avoid collisions)
    entry += `export { alloc as spice_alloc, free as spice_free, luSolve as spice_luSolve } from "../kernels/spice/spice_mna";\n`;
    const spiceSeen = new Set<string>([
      ...seenExports,
      "alloc",
      "free",
      "luSolve",
      "align8",
      "ensureMemoryEnd",
      "luFactorize",
    ]);
    for (const sCode of options?.spiceCodes ?? []) {
      const mRegex =
        /^export\s+(?:@(?:unmanaged|inline)\s+)?(?:abstract\s+)?(function|const|let|var|enum)\s+([a-zA-Z0-9_]+)/gm;
      const picked: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = mRegex.exec(sCode)) !== null) {
        const sym = m[2]!;
        if (!spiceSeen.has(sym) && !seenExports.has(sym)) {
          spiceSeen.add(sym);
          seenExports.add(sym);
          picked.push(sym);
        }
      }
      if (picked.length > 0) {
        entry += `export { ${picked.join(", ")} } from "../kernels/spice/spice_mna";\n`;
      }
    }
  }

  // Export parser, lexer, MSTB loader, LSP, GSS, recovery, TGG bytecode VM, and CodeGraph
  const modPrefix = includeKernels ? "./src/wasm" : ".";
  // Pre-seed runtime/assembly exports when includeKernels=true so graph/encoding don't duplicate
  if (includeKernels) {
    for (const dup of [
      "inputEncoding",
      "buildHessianSparsity",
      "buildJacobianSparsity",
      "resolveFqnSymbol",
      "scopedImportHead",
      "debugLog",
    ]) {
      seenExports.add(dup);
    }
  }

  const engineCodeObj = runtimeTemplateFiles.find((f) => f.filename === "parser/engine.ts");
  const parserSubModules: Array<[string, string]> = [
    [engineCodeObj?.content || "", `${modPrefix}/parser/engine`],
    [tablesLoaderCode, `${modPrefix}/parser/tables-loader`],
    [lexerEngineCode, `${modPrefix}/parser/lexer-engine`],
    [lspCode, `${modPrefix}/parser/lsp`],
    [parserLoopCode, `${modPrefix}/parser/parser-loop`],
    [gssCode, `${modPrefix}/parser/gss`],
    [recoveryCode, `${modPrefix}/parser/recovery`],
    [encodingCode, `${modPrefix}/core/encoding`],
    [arenaCode, `${modPrefix}/arena`],
    [polyglotArenaCode, `${modPrefix}/polyglot/polyglot_arena`],
    [tggReconcilerCode, `${modPrefix}/polyglot/tgg_reconciler`],
    [tggBytecodeVmCode, `${modPrefix}/polyglot/tgg_bytecode_vm`],
    [graphBridgeCode, `${modPrefix}/graph`],
  ];

  for (const [src, mod] of parserSubModules) {
    if (src) entry += extractNamedExports(src, mod);
  }
  entry += `export { simplifyAst, saturateEGraph, initDPExtractor, extractAst, proveInductive, mcp_getToolCount, mcp_getToolNameHash, mcp_dispatchTool, mcp_getOutputBuffer, mcp_getOutputLength, setInputEncoding, inputLength, setInputLength, inputEncoding, MAX_TERMINAL_ID, MAX_SYMBOL_ID, SYMBOL_COUNT, START_SYMBOL_ID, MAX_FIELD_CURSOR_DEPTH, HAS_COMPILED_LINTS, executeLints, activeLanguageHooks, setActiveLanguageHooks, expected_tokens } from "${modPrefix}/parser";\n`;

  if (includeKernels) {
    if (includeModelicaFlattener) {
      // Modelica annotation + flattener (unshadow legacy graph.ts stubs so modelica/flattener owns flattener_*)
      for (const sym of shadowedFlattenerExports) {
        seenExports.delete(sym);
      }
      entry += `export * from "../modelica/annotation";\n`;
      if (options?.modelicaFlattenerCode) {
        entry += extractNamedExports(options.modelicaFlattenerCode, "../modelica/flattener");
      } else {
        entry += `export * from "../modelica/flattener";\n`;
      }
    }
    seenExports.add("runCustomQuery");
    if (includeModelicaHooks && options?.modelicaHooksCode) {
      entry += extractNamedExports(options.modelicaHooksCode, "../modelica/hooks");
    }
    if (includeSysml2Hooks && options?.sysml2HooksCode) {
      entry += extractNamedExports(options.sysml2HooksCode, "../sysml2/hooks");
    }
  }

  const typesContent = `// Placeholder enum types for shared core-runtime (syntax IDs are supplied dynamically via .tables.bin)
export enum SyntaxType { ERROR = 0, EOF = 1023 }
export enum FieldId { NONE = 0 }
export enum NodeFlag { NONE = 0 }
export enum Property { NONE = 0 }
`;

  let parserHookImports = "";
  if (includeModelicaHooks) {
    parserHookImports += `import { executeLints as modelica_executeLints } from "../../../modelica/hooks-dispatch";\n`;
  }
  if (includeSysml2Hooks) {
    parserHookImports += `import { executeLints as sysml2_executeLints } from "../../../sysml2/hooks-dispatch";\n`;
  }
  const parserLintExec = [
    includeModelicaHooks
      ? `  if (activeLanguageHooks == 1) { modelica_executeLints(type, node, nodeStart, nodeEnd); return; }`
      : "",
    includeSysml2Hooks
      ? `  if (activeLanguageHooks == 2) { sysml2_executeLints(type, node, nodeStart, nodeEnd); return; }`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const parserShim = `// Core parser shim re-exporting table-driven lexer & dynamic table pointers
import { DaeBuilder } from "./dae";
import { cas_simplify } from "./dae/cas";
${parserHookImports}export {
  inputLength,
  setInputLength,
  inputEncoding,
  setInputEncoding,
  lexPos,
  setLexPos,
  lexLen,
  setLexLen,
  getLexLen,
  srcLexPos,
  srcLexLen,
  setSrcLexPos,
  currentScannerState,
  setCurrentScannerState,
  is_extra_token,
  initExtras,
  lex,
  lexExtraToken,
  peekToken,
  invokeLexer,
  peekChar,
  peekCharLen,
  peekPrevChar,
  peekPrevCharLen,
  saveLexerAuxState,
  restoreLexerAuxState,
} from "./parser/lexer-engine";

@external("parser", "logInt")
export declare function logInt(val: i32): void;

export let expected_tokens: usize = 0;

export let MAX_TERMINAL_ID: i32 = 0;
export let MAX_SYMBOL_ID: i32 = 0;
export let SYMBOL_COUNT: i32 = 0;
export let START_SYMBOL_ID: i32 = 1;
export let MAX_FIELD_CURSOR_DEPTH: i32 = 16;
export const TOKEN_EOF: i32 = 1023;
export const TOKEN_UNKNOWN: i32 = 2047;

export let activeLanguageHooks: u32 = 0;
export let HAS_COMPILED_LINTS: bool = false;
export function setActiveLanguageHooks(langId: u32): void {
  activeLanguageHooks = langId;
  HAS_COMPILED_LINTS = langId == 1 || langId == 2;
}
export function executeLints(type: u16, node: u32, nodeStart: u32, nodeEnd: u32): void {
${parserLintExec || "  // No custom language hooks compiled into this profile"}
}

// Mutable LSP/symbol table pointers populated by initTablesFromBlob()
export let type_semantics: usize = 0;
export let type_semantic_data: usize = 0;
export let type_is_folding: usize = 0;
export let type_is_outline: usize = 0;
export let type_is_symbol: usize = 0;
export let symbol_name_field: usize = 0;
export let symbol_is_scope: usize = 0;

export function setParserScalars(maxTerminal: i32, maxSymbol: i32, startSymbol: i32, maxFieldDepth: i32): void {
  MAX_TERMINAL_ID = maxTerminal;
  MAX_SYMBOL_ID = maxSymbol;
  SYMBOL_COUNT = maxSymbol;
  START_SYMBOL_ID = startSymbol;
  MAX_FIELD_CURSOR_DEPTH = maxFieldDepth;
}

export function setLspTablePtr(sectionId: u32, ptr: usize): void {
  switch (sectionId) {
    case 50: type_semantics = ptr; break;
    case 51: type_semantic_data = ptr; break;
    case 52: type_is_folding = ptr; break;
    case 53: type_is_outline = ptr; break;
    case 54: type_is_symbol = ptr; break;
    case 55: symbol_name_field = ptr; break;
    case 56: symbol_is_scope = ptr; break;
    default: break;
  }
}

// Empty baked placeholders so engine.ts initStaticTables() compiles for both modes
export const action_offsets: StaticArray<i32> = [];
export const action_data: StaticArray<u16> = [];
export const action_entry_offsets: StaticArray<i32> = [];
export const action_entry_data: StaticArray<i32> = [];
export const action_disp_base: StaticArray<i32> = [];
export const action_disp_check: StaticArray<u16> = [];
export const action_disp_val: StaticArray<u16> = [];
export const action_multi_offsets: StaticArray<i32> = [];
export const pure_reduce_la_row: StaticArray<u16> = [];
export const pure_reduce_la_bits: StaticArray<u8> = [];
export const token_bracket_deltas: StaticArray<i32> = [];
export const open_bracket_chars: StaticArray<i32> = [0];
export const close_bracket_chars: StaticArray<i32> = [0];
export const goto_offsets: StaticArray<i32> = [];
export const goto_data: StaticArray<i32> = [];
export const goto_disp_base: StaticArray<i32> = [];
export const goto_disp_check: StaticArray<u16> = [];
export const goto_disp_val: StaticArray<u16> = [];
export const mrd_data: StaticArray<u8> = [];
export const token_insert_costs: StaticArray<u8> = [];
export const type_is_structural: StaticArray<u8> = [];
export const token_delete_costs: StaticArray<u16> = [];
export const token_is_word: StaticArray<u8> = [];
export const reachability_matrix: StaticArray<u8> = [];
export const precomputed_repairs_row: StaticArray<u16> = [];
export const precomputed_repairs: StaticArray<u16> = [];
export const precomputed_nt_repairs_row: StaticArray<u16> = [];
export const precomputed_nt_repairs: StaticArray<u16> = [];
export const token_string_offsets: StaticArray<i32> = [];
export const token_string_bytes: StaticArray<i32> = [];
export const prod_lengths: StaticArray<u8> = [];
export const prod_right_offsets: StaticArray<i32> = [];
export const prod_right_symbols: StaticArray<u16> = [];
export const prod_lhs: StaticArray<u16> = [];
export const prod_is_invisible: StaticArray<u8> = [];
export const prod_is_list: StaticArray<u8> = [];
export const prod_dynamic_prec: StaticArray<i32> = [];
export const prod_aliases: StaticArray<i32> = [];
export const alias_data: StaticArray<i32> = [0];
export const type_fields: StaticArray<i32> = [];
export const type_field_data: StaticArray<i32> = [0];
export const type_is_list: StaticArray<u8> = [];

export function simplifyAst(exprId: u32, dae: DaeBuilder): u32 {
  if (changetype<usize>(dae) == 0) return exprId;
  return cas_simplify(dae, exprId);
}
export function saturateEGraph(): void {}
export function initDPExtractor(): void {}
export function extractAst(_rootClass: u32, _dae: DaeBuilder): u32 { return 0; }
export function proveInductive(_rootNode: u32, _dae: DaeBuilder): boolean { return false; }

export function mcp_getToolCount(): u32 { return 0; }
export function mcp_getToolNameHash(_index: u32): u32 { return 0; }
export function mcp_dispatchTool(_toolIndex: u32, _arg1: u32, _arg2: u32, _arg3: u32): u32 { return 0; }
export function mcp_getOutputBuffer(): usize { return 0; }
export function mcp_getOutputLength(): u32 { return 0; }
`;

  const wasmSubPrefix = includeKernels ? "runtime/src/wasm/" : "";
  const lspCoreImports = `import { inputLength, inputEncoding, logInt, peekChar, peekCharLen, peekPrevChar, peekPrevCharLen, type_semantics, type_semantic_data, type_is_folding, type_is_outline, MAX_TERMINAL_ID, MAX_SYMBOL_ID, executeLints, HAS_COMPILED_LINTS } from "../parser";\nimport { SyntaxType } from "../types";\nimport { lsp_invokeDefinition } from "../graph";\n`;
  const patchedLspCode = lspCode.replace(/import\s*\{[^}]*\}\s*from\s*"[^"]*parser";/, lspCoreImports);

  const outFiles: GeneratedFile[] = [
    { filename: includeKernels ? "runtime/core-entry.ts" : "core-entry.ts", content: entry },
    { filename: `${wasmSubPrefix}parser.ts`, content: parserShim },
    { filename: `${wasmSubPrefix}types.ts`, content: typesContent },
    { filename: `${wasmSubPrefix}graph.ts`, content: graphBridgeCode },
    { filename: `${wasmSubPrefix}parser/lsp.ts`, content: patchedLspCode },
  ];

  for (const s of rootShimFiles) {
    if (s.filename === "parser.ts" || s.filename === "graph.ts" || s.filename === "types.ts") continue;
    outFiles.push({ filename: `${wasmSubPrefix}${s.filename}`, content: s.content });
  }

  return outFiles;
}
