// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseVerilog,
  type VerilogDesign,
  type VerilogGenerateNode,
  type VerilogModule,
  type VerilogModuleItem,
} from "@modelscript/verilog";
import { vhdlToVerilog, type VhdlDesignFile } from "@modelscript/vhdl";
import { AigGraph } from "../aig.js";
import { technologyMapAigWithCuts } from "../techmap.js";
import { preprocessVerilog } from "../verilog-preprocess.js";
import { annotateCellProvenance, technologyMapAig } from "./direct-techmap.js";
import { elaborateModule } from "./elaborate.js";
import type { SynthesisDiagnostic, SynthesisOptions, SynthesisResult } from "./types.js";

function buildModuleRegistry(
  primaryDesign: VerilogDesign | null,
  extraSources?: readonly string[],
  moduleAstCache?: Map<string, VerilogModule>,
  preprocessOpts?: {
    defines?: Record<string, string> | undefined;
    includeFiles?: Record<string, string> | undefined;
    topModule?: string | undefined;
  },
  outDiagnostics?: SynthesisDiagnostic[],
): { modules: VerilogModule[]; byName: Map<string, VerilogModule> } {
  const byName = new Map<string, VerilogModule>();
  const modules: VerilogModule[] = [];

  const registerModule = (m: VerilogModule, updateCache: boolean) => {
    const existingIdx = modules.findIndex((existing) => existing.name === m.name);
    if (existingIdx >= 0) modules[existingIdx] = m;
    else modules.push(m);
    byName.set(m.name, m);
    if (updateCache) moduleAstCache?.set(m.name, m);
  };

  const registerDesign = (design: VerilogDesign) => {
    for (const m of design.modules) {
      registerModule(m, true);
    }
  };

  if (moduleAstCache) {
    for (const m of moduleAstCache.values()) {
      registerModule(m, false);
    }
  }

  if (extraSources) {
    for (const src of extraSources) {
      if (!src.trim()) continue;
      try {
        const isVhdl = detectRtlLanguage(src) === "vhdl";
        const asVerilog = isVhdl
          ? vhdlToVerilog(src)
          : (() => {
              const pp = preprocessVerilog(src, {
                defines: preprocessOpts?.defines,
                includeFiles: preprocessOpts?.includeFiles,
                moduleName: preprocessOpts?.topModule,
              });
              if (outDiagnostics) {
                for (const d of pp.diagnostics) {
                  outDiagnostics.push({
                    code: d.code,
                    severity: d.severity,
                    message: d.message,
                    moduleName: d.moduleName || preprocessOpts?.topModule || "TOP",
                    line: d.line,
                  });
                }
              }
              return pp.source;
            })();
        registerDesign(parseVerilog(asVerilog));
      } catch {
        // Ignore unparseable sibling buffers when building multi-file registry
      }
    }
  }
  if (primaryDesign) {
    registerDesign(primaryDesign);
  }
  return { modules, byName };
}

function collectInstantiatedModules(items: readonly VerilogModuleItem[], referenced: Set<string>): void {
  const walkGen = (nodes: readonly VerilogGenerateNode[]): void => {
    for (const n of nodes) {
      if (n.kind === "items") collectInstantiatedModules(n.moduleItems, referenced);
      else if (n.kind === "for") {
        collectInstantiatedModules(n.moduleItems, referenced);
        walkGen(n.items);
      } else if (n.kind === "if") {
        walkGen(n.consequent);
        if (n.alternate) walkGen(n.alternate);
      } else if (n.kind === "case") {
        for (const ci of n.items) walkGen(ci.nodes);
      }
    }
  };
  for (const item of items) {
    if (item.kind === "instantiation") referenced.add(item.moduleType);
    else if (item.kind === "generate") walkGen(item.body);
  }
}

function selectTopModule(
  modules: readonly VerilogModule[],
  byName: ReadonlyMap<string, VerilogModule>,
  requestedTop?: string,
): VerilogModule | undefined {
  if (requestedTop && byName.has(requestedTop)) {
    return byName.get(requestedTop);
  }
  const referenced = new Set<string>();
  for (const m of modules) {
    collectInstantiatedModules(m.items, referenced);
  }
  for (let i = modules.length - 1; i >= 0; i--) {
    const m = modules[i]!;
    if (!referenced.has(m.name)) return m;
  }
  return modules[modules.length - 1];
}

/**
 * Synthesizes behavioral, structural, or multi-module/multi-file hierarchical Verilog RTL
 * into an AIG and mapped CMOS standard-cell netlist.
 */
export function synthesizeVerilogToGateNetlist(
  input: string | VerilogDesign,
  options?: SynthesisOptions,
): SynthesisResult {
  const preDiagnostics: SynthesisDiagnostic[] = [];
  let primaryDesign: VerilogDesign | null = null;
  if (typeof input === "string") {
    if (input.trim().length > 0) {
      const pp = preprocessVerilog(input, {
        defines: options?.defines,
        includeFiles: options?.includeFiles,
        moduleName: options?.topModule,
      });
      for (const d of pp.diagnostics) {
        preDiagnostics.push({
          code: d.code,
          severity: d.severity,
          message: d.message,
          moduleName: d.moduleName || options?.topModule || "TOP",
          line: d.line,
        });
      }
      primaryDesign = parseVerilog(pp.source);
    }
  } else {
    primaryDesign = input;
  }

  const { modules, byName } = buildModuleRegistry(
    primaryDesign,
    options?.extraSources,
    options?.moduleAstCache,
    { defines: options?.defines, includeFiles: options?.includeFiles, topModule: options?.topModule },
    preDiagnostics,
  );
  const mod = selectTopModule(modules, byName, options?.topModule);
  if (!mod) {
    const emptyAig = new AigGraph({ useWasm: options?.useWasmAig });
    return {
      aig: emptyAig,
      netlist: {
        moduleName: "EMPTY",
        inputs: [],
        outputs: [],
        cells: [],
        nets: [],
        gateCount: 0,
        cellAreaUm2: 0,
        logicDepth: 0,
      },
      diagnostics: preDiagnostics,
    };
  }

  const diagnostics: SynthesisDiagnostic[] = [...preDiagnostics];
  const sharedAig = new AigGraph({ useWasm: options?.useWasmAig });
  const {
    aig: rawAig,
    clockNet,
    resetNet,
    preEmittedCells,
    extraRootBindings,
    customMacros,
  } = elaborateModule(mod, {
    aig: sharedAig,
    moduleRegistry: byName,
    prefix: "",
    visited: new Set<string>([mod.name]),
    diagnostics,
    emittedDiagKeys: new Set<string>(),
    inferSram: options?.inferSram,
    inferSramThresholdBits: options?.inferSramThresholdBits,
    inferPla: options?.inferPla,
  });
  let aig = rawAig;
  const extraRootLits = extraRootBindings.map((b) => b.lit);
  if (options?.optimizeAig ?? true) {
    aig = rawAig.optimize(extraRootLits);
    rawAig.dispose();
    for (let i = 0; i < extraRootBindings.length; i++) {
      extraRootBindings[i]!.lit = extraRootLits[i]!;
    }
  }
  const netlist =
    options?.techMapMode === "direct"
      ? technologyMapAig(mod.name, aig, clockNet, resetNet, {
          preEmittedCells,
          extraRootBindings,
          customMacros,
        })
      : technologyMapAigWithCuts(mod.name, aig, {
          clockNet,
          resetNet,
          preEmittedCells,
          extraRootBindings,
          customMacros,
        });
  annotateCellProvenance(netlist);
  return { aig, netlist, diagnostics };
}

/**
 * Heuristically detects whether an RTL source string is IEEE 1076 VHDL or IEEE 1364 Verilog.
 */
export function detectRtlLanguage(source: string): "verilog" | "vhdl" {
  const withoutComments = source
    .replace(/--[^\n]*/g, "")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  if (/\b(?:entity\s+[A-Za-z_]\w*\s+is|architecture\s+[A-Za-z_]\w*\s+of|library\s+ieee\s*;)\b/i.test(withoutComments)) {
    return "vhdl";
  }
  return "verilog";
}

/**
 * Synthesizes IEEE 1076 VHDL RTL into an AIG and mapped CMOS standard-cell netlist
 * by lowering through ModelScript's VHDL-to-Verilog projection and AIG technology mapper.
 */
export function synthesizeVhdlToGateNetlist(
  input: string | VhdlDesignFile,
  entityName?: string,
  options?: SynthesisOptions,
): SynthesisResult {
  const verilogSource = vhdlToVerilog(input, entityName);
  return synthesizeVerilogToGateNetlist(verilogSource, options);
}
