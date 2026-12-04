// SPDX-License-Identifier: AGPL-3.0-or-later

import { lookupVerilogModelSchema } from "./catalog/library-package-adapter.js";
import { verilogToDae } from "./dae/verilog-to-dae.js";
import { verifyVerilogModule } from "./formal/hdl-verifier.js";
import { lintVerilog } from "./lints/index.js";
import { parseVerilog } from "./parser/index.js";
import { verilogToModelica, verilogToVhdl } from "./projections/index.js";
import {
  CompiledVerilogSimulator,
  MixedSignalCoSimulator,
  createRcFilterAnalogBlock,
  emitVerilogWasmBytes,
  emitVerilogWgslShader,
  measureVerilogToggleActivity,
  runVerilogSta,
  simulateVerilog,
  simulateVerilogBatch32,
  type A2DConnectionSpec,
  type D2AConnectionSpec,
  type SimulationStepStimulus,
  type StimulusValue,
} from "./solver/index.js";
import type { BitRange, VerilogDesign, VerilogDiagnosticTag, VerilogRelatedLocation } from "./types.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4; // 1 = Error, 2 = Warning, 3 = Information, 4 = Hint
  code: string;
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: VerilogDiagnosticTag[] | undefined;
  relatedInformation?: VerilogRelatedLocation[] | undefined;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

const DEFAULT_RANGE: LspRange = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 1 },
};

function formatRange(range?: BitRange): string {
  return range ? `[${range.msb}:${range.lsb}]` : "[0:0]";
}

function firstNonEmptyVerilogRange(content: string): LspRange {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmedEnd = raw.trimEnd();
    if (trimmedEnd.trim().length > 0) {
      const startCol = Math.max(0, raw.search(/\S/));
      return {
        start: { line: i, character: startCol },
        end: { line: i, character: Math.max(startCol + 1, trimmedEnd.length) },
      };
    }
  }
  return DEFAULT_RANGE;
}

function resolveVerilogDiagRange(
  lines: string[],
  line1: number,
  col1: number,
  symbolName?: string,
  startOffset?: number,
  endOffset?: number,
): LspRange {
  const lineNum = Math.max(0, line1 - 1);
  const lt = (lines[lineNum] ?? "").trimEnd();
  const startChar = Math.max(0, col1 - 1);
  let endChar: number;
  if (symbolName) {
    endChar = Math.min(Math.max(startChar + symbolName.length, startChar + 1), Math.max(lt.length, startChar + 1));
  } else if (startOffset !== undefined && endOffset !== undefined && endOffset > startOffset) {
    endChar = Math.min(
      Math.max(startChar + (endOffset - startOffset), startChar + 1),
      Math.max(lt.length, startChar + 1),
    );
  } else {
    endChar = Math.max(startChar + 1, lt.length);
  }
  return {
    start: { line: lineNum, character: startChar },
    end: { line: lineNum, character: endChar },
  };
}

/**
 * Validates IEEE 1364 Verilog source text and returns LSP diagnostics (`VLOG1001`–`VLOG5006`).
 */
export function validateVerilog(content: string, _uri: string = "design.v"): LspDiagnostic[] {
  try {
    const design = parseVerilog(content);
    const diags = lintVerilog(design);
    const lines = content.split(/\r?\n/);

    const lspDiags: LspDiagnostic[] = diags.map((d) => ({
      range: resolveVerilogDiagRange(lines, d.line, d.column, d.symbolName, d.startOffset, d.endOffset),
      severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
      code: d.code,
      rule: d.rule,
      source: "modelscript-verilog",
      message: d.message,
      ...(d.tags ? { tags: d.tags } : {}),
      ...(d.relatedInformation ? { relatedInformation: d.relatedInformation } : {}),
    }));

    try {
      const formalResult = verifyVerilogModule(content, { design, timeBudgetMs: 250 });
      for (const fd of formalResult.diagnostics) {
        lspDiags.push({
          range: resolveVerilogDiagRange(lines, fd.line, fd.column, fd.signalName, fd.startOffset, fd.endOffset),
          severity: fd.severity === "error" ? 1 : 2,
          code: fd.code,
          rule: fd.code.toLowerCase().replace(/_/g, "-"),
          source: "verilog-verifier",
          message: fd.message,
        });
      }
    } catch {
      // Formal verification is best-effort and must not disrupt baseline linting diagnostics.
    }

    return lspDiags;
  } catch (err: unknown) {
    return [
      {
        range: firstNonEmptyVerilogRange(content),
        severity: 1,
        code: "VLOG1001",
        rule: "parse-error",
        source: "modelscript-verilog",
        message: `Failed to parse Verilog source: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }
}

/**
 * Extracts hierarchical LSP document symbols (modules, ports, nets/regs, parameters, instances).
 */
export function getVerilogDocumentSymbols(content: string, _uri: string = "design.v"): LspDocumentSymbol[] {
  try {
    const design = parseVerilog(content);
    return design.modules.map((mod) => {
      const children: LspDocumentSymbol[] = [];

      for (const [pName, param] of mod.parameters) {
        const line = Math.max(0, param.span.line - 1);
        const col = Math.max(0, param.span.column - 1);
        const rng: LspRange = {
          start: { line, character: col },
          end: { line, character: col + pName.length },
        };
        children.push({
          name: pName,
          detail: param.isLocal ? "localparam" : "parameter",
          kind: LspSymbolKind.Constant,
          range: rng,
          selectionRange: rng,
        });
      }

      for (const [pName, port] of mod.ports) {
        const line = Math.max(0, port.span.line - 1);
        const col = Math.max(0, port.span.column - 1);
        const rng: LspRange = {
          start: { line, character: col },
          end: { line, character: col + pName.length },
        };
        children.push({
          name: pName,
          detail: `${port.direction} ${port.netKind ?? "wire"} ${formatRange(port.range)}`,
          kind: LspSymbolKind.Interface,
          range: rng,
          selectionRange: rng,
        });
      }

      for (const [nName, net] of mod.nets) {
        if (mod.ports.has(nName)) continue;
        const line = Math.max(0, net.span.line - 1);
        const col = Math.max(0, net.span.column - 1);
        const rng: LspRange = {
          start: { line, character: col },
          end: { line, character: col + nName.length },
        };
        children.push({
          name: nName,
          detail: `${net.kind} ${formatRange(net.range)}`,
          kind: LspSymbolKind.Variable,
          range: rng,
          selectionRange: rng,
        });
      }

      for (const item of mod.items) {
        if (item.kind === "instantiation") {
          const line = Math.max(0, item.span.line - 1);
          const col = Math.max(0, item.span.column - 1);
          const rng: LspRange = {
            start: { line, character: col },
            end: { line, character: col + item.instanceName.length },
          };
          children.push({
            name: item.instanceName,
            detail: `instance of ${item.moduleType}`,
            kind: LspSymbolKind.Object,
            range: rng,
            selectionRange: rng,
          });
        }
      }

      const modLine = Math.max(0, mod.span.line - 1);
      const modCol = Math.max(0, mod.span.column - 1);
      const modRange: LspRange = {
        start: { line: modLine, character: modCol },
        end: { line: modLine, character: modCol + mod.name.length },
      };

      return {
        name: mod.name,
        detail: `module (${mod.ports.size} ports, ${mod.nets.size} nets/regs)`,
        kind: LspSymbolKind.Module,
        range: modRange,
        selectionRange: modRange,
        children: children.length > 0 ? children : undefined,
      };
    });
  } catch {
    return [];
  }
}

/**
 * Contextual hover documentation for Verilog ports, nets, registers, parameters, and IEEE 1364 primitives.
 */
export function getVerilogHover(
  content: string,
  position: LspPosition,
  _uri: string = "design.v",
): LspHover | undefined {
  try {
    const design = parseVerilog(content);
    const lines = content.split(/\r?\n/);
    const line = lines[position.line] ?? "";
    if (!line) return undefined;

    // Extract word under cursor
    let start = Math.min(position.character, line.length);
    let end = start;
    while (start > 0 && /[A-Za-z0-9_$]/.test(line[start - 1]!)) start--;
    while (end < line.length && /[A-Za-z0-9_$]/.test(line[end]!)) end++;
    const word = line.slice(start, end);
    if (!word) return undefined;

    // 1. Check declared symbols in parsed modules
    for (const mod of design.modules) {
      if (mod.name === word) {
        return {
          contents: {
            kind: "markdown",
            value: `### Verilog Module \`${mod.name}\`\n- **Ports**: ${mod.portOrder.join(", ") || "(none)"}\n- **Parameters**: ${Array.from(mod.parameters.keys()).join(", ") || "(none)"}`,
          },
        };
      }
      const port = mod.ports.get(word);
      if (port) {
        return {
          contents: {
            kind: "markdown",
            value: `### Port \`${port.name}\` (\`${mod.name}\`)\n- **Direction**: \`${port.direction}\`\n- **Kind**: \`${port.netKind ?? "wire"}\`\n- **Range**: \`${formatRange(port.range)}\``,
          },
        };
      }
      const net = mod.nets.get(word);
      if (net) {
        return {
          contents: {
            kind: "markdown",
            value: `### Signal \`${net.name}\` (\`${mod.name}\`)\n- **Kind**: \`${net.kind}\`\n- **Range**: \`${formatRange(net.range)}\``,
          },
        };
      }
      const param = mod.parameters.get(word);
      if (param) {
        return {
          contents: {
            kind: "markdown",
            value: `### ${param.isLocal ? "Localparam" : "Parameter"} \`${param.name}\` (\`${mod.name}\`)`,
          },
        };
      }
    }

    // 2. Check IEEE 1364 built-in gate primitives & standard library schemas
    const schema = lookupVerilogModelSchema(word);
    if (schema) {
      return {
        contents: {
          kind: "markdown",
          value: `### IEEE 1364 Primitive \`${schema.name}\`\n- **Category**: ${schema.category}\n- **Description**: ${schema.description}\n- **Standard**: ${schema.provenance}`,
        },
      };
    }

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Executes domain actions on an IEEE 1364 Verilog source document.
 */
export async function executeVerilogAction(action: string, args: Record<string, unknown>): Promise<unknown> {
  const content = typeof args["content"] === "string" ? args["content"] : "";
  const design: VerilogDesign = parseVerilog(content);

  switch (action) {
    case "lint":
      return lintVerilog(design);

    case "to_modelica":
      return verilogToModelica(design);

    case "to_vhdl":
      return verilogToVhdl(design);

    case "to_dae": {
      const dae = verilogToDae(design);
      return {
        varCount: dae.varCount,
        eqCount: dae.eqCount,
      };
    }

    case "simulate": {
      const steps = Array.isArray(args["steps"]) ? (args["steps"] as SimulationStepStimulus[]) : [];
      const topModule = typeof args["topModule"] === "string" ? args["topModule"] : undefined;
      return simulateVerilog(design, steps, { topModule });
    }

    case "simulate_compiled": {
      const steps = Array.isArray(args["steps"]) ? (args["steps"] as SimulationStepStimulus[]) : [];
      const topModule = typeof args["topModule"] === "string" ? args["topModule"] : undefined;
      const sim = new CompiledVerilogSimulator(design, { topModule });
      return sim.run(steps);
    }

    case "simulate_batch32": {
      const laneStimuli = Array.isArray(args["laneStimuli"]) ? (args["laneStimuli"] as SimulationStepStimulus[][]) : [];
      const topModule = typeof args["topModule"] === "string" ? args["topModule"] : undefined;
      const res = simulateVerilogBatch32(design, laneStimuli, { topModule });
      return {
        laneCount: res.laneCount,
        stepCount: res.stepCount,
        signalNames: res.signalNames,
        lanes: res.lanes,
      };
    }

    case "simulate_ams": {
      const topModule = typeof args["topModule"] === "string" ? args["topModule"] : undefined;
      const rOhm = typeof args["rOhm"] === "number" ? args["rOhm"] : 1000;
      const cFarad = typeof args["cFarad"] === "number" ? args["cFarad"] : 1e-9;
      const tStart = typeof args["tStart"] === "number" ? args["tStart"] : 0;
      const tEnd = typeof args["tEnd"] === "number" ? args["tEnd"] : 1e-6;
      const dt = typeof args["dt"] === "number" ? args["dt"] : 5e-8;
      const digitalOutput = typeof args["digitalOutput"] === "string" ? args["digitalOutput"] : "out";
      const d2aConnections = Array.isArray(args["d2aConnections"])
        ? (args["d2aConnections"] as D2AConnectionSpec[])
        : [{ digitalSignal: digitalOutput, analogInput: "vin" }];
      const a2dConnections = Array.isArray(args["a2dConnections"])
        ? (args["a2dConnections"] as A2DConnectionSpec[])
        : [];
      const steps = Array.isArray(args["steps"]) ? (args["steps"] as SimulationStepStimulus[]) : undefined;
      const sim = new CompiledVerilogSimulator(design, { topModule });
      const coSim = new MixedSignalCoSimulator({
        digitalSimulator: sim,
        analogBlock: createRcFilterAnalogBlock(rOhm, cFarad),
        d2aConnections,
        a2dConnections,
        digitalStimulus: steps
          ? (_t: number, idx: number): Record<string, StimulusValue> | undefined => steps[idx]?.inputs
          : undefined,
      });
      return coSim.run(tStart, tEnd, dt);
    }

    case "toggle_activity": {
      const steps = Array.isArray(args["steps"]) ? (args["steps"] as SimulationStepStimulus[]) : [];
      const topModule = typeof args["topModule"] === "string" ? args["topModule"] : undefined;
      const clockFreqHz = typeof args["clockFreqHz"] === "number" ? args["clockFreqHz"] : undefined;
      return measureVerilogToggleActivity(design, steps, { topModule, clockFreqHz });
    }

    case "sta": {
      const topModule = typeof args["topModule"] === "string" ? args["topModule"] : undefined;
      const clockPeriodPs = typeof args["clockPeriodPs"] === "number" ? args["clockPeriodPs"] : undefined;
      const netDelaysPs =
        args["netDelaysPs"] && typeof args["netDelaysPs"] === "object"
          ? (args["netDelaysPs"] as Record<string, number>)
          : undefined;
      return runVerilogSta(design, { topModule, clockPeriodPs, netDelaysPs });
    }

    case "wasm_codegen": {
      const topModule = typeof args["topModule"] === "string" ? args["topModule"] : undefined;
      const workgroupSize = typeof args["workgroupSize"] === "number" ? args["workgroupSize"] : undefined;
      const wasm = emitVerilogWasmBytes(design, { topModule });
      const wgsl = emitVerilogWgslShader(design, { topModule, workgroupSize });
      return {
        wasmByteLength: wasm.wasmBytes.byteLength,
        signalCount: wasm.signalMap.size,
        signals: Array.from(wasm.signalMap.keys()),
        wgsl,
      };
    }

    default:
      throw new Error(`Unknown Verilog action: ${action}`);
  }
}
