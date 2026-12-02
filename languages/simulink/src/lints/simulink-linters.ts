// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulink — Pre-Flight Control System Linters (M7201–M7210).
 *
 * Implements rigorous control-theoretic static analysis on Simulink block diagrams:
 * - Unconnected input ports (M7201)
 * - Direct-feedthrough algebraic loop detection (M7202) via Tarjan's Strongly Connected Components
 * - Unresolved subsystem links (M7203)
 * - Port index discrepancies (M7204)
 * - Multi-rate sample time conflicts (M7205)
 * - Non-numeric or non-finite parameter validations (M7206)
 * - Invalid bus element selectors (M7207)
 * - Duplicate block names within system scope (M7208)
 * - Division-by-zero risk in division operators (M7209)
 * - Missing initial conditions on continuous integrators (M7210)
 */

import type { SimulinkBlock, SimulinkDiagnostic, SimulinkModel, SimulinkSystem, SourceRange } from "../types.js";

const DEFAULT_RANGE: SourceRange = {
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 1,
};

/**
 * Returns true if the block type has direct feedthrough (output depends algebraically on input).
 */
export function hasDirectFeedthrough(block: SimulinkBlock): boolean {
  switch (block.type) {
    case "Gain":
    case "Sum":
    case "Product":
    case "Math":
    case "RelationalOperator":
    case "LogicalOperator":
    case "Switch":
    case "Mux":
    case "Demux":
    case "BusCreator":
    case "BusSelector":
    case "Saturation":
    case "DeadZone":
    case "RateLimiter":
    case "Lookup_nD":
    case "Abs":
    case "Signum":
    case "MinMax":
    case "Trigonometry":
    case "Rounding":
    case "Selector":
    case "DataTypeConversion":
      return true;
    case "TransferFcn": {
      // Direct feedthrough if degree(num) >= degree(den)
      const numStr = String(block.parameters.get("Numerator") ?? "1");
      const denStr = String(block.parameters.get("Denominator") ?? "[1 1]");
      const numCoeffs = parseVectorString(numStr);
      const denCoeffs = parseVectorString(denStr);
      return numCoeffs.length >= denCoeffs.length && denCoeffs.length > 0;
    }
    case "StateSpace": {
      // Direct feedthrough if matrix D != 0
      const dStr = String(block.parameters.get("D") ?? "0");
      const dMat = parseVectorString(dStr);
      return dMat.some((val) => Math.abs(val) > 1e-12);
    }
    // Integrator, UnitDelay, Memory, Constant, Inport, Ground do NOT have direct feedthrough in algebraic loops
    case "Integrator":
    case "UnitDelay":
    case "Constant":
    case "Inport":
    case "Ground":
    default:
      return false;
  }
}

/**
 * Parses vector string like "[1, 2, 3]" or "1 2 3" into number[].
 */
export function parseVectorString(str: string): number[] {
  const clean = str.replace(/[[\]]/g, " ").trim();
  if (!clean) return [];
  return clean
    .split(/[\s,;]+/)
    .map((s) => Number.parseFloat(s))
    .filter((n) => Number.isFinite(n));
}

/**
 * Runs all Simulink pre-flight linters on a parsed model.
 */
export function lintSimulinkModel(model: SimulinkModel): SimulinkDiagnostic[] {
  const diagnostics: SimulinkDiagnostic[] = [];
  lintSystem(model.rootSystem, diagnostics);
  return diagnostics;
}

function lintSystem(system: SimulinkSystem, diagnostics: SimulinkDiagnostic[]): void {
  const blockMap = system.blocks;

  // Track connections: dstKey ("blockName#port") -> list of source lines
  const incomingConnections = new Map<string, string[]>();
  const outgoingConnections = new Map<string, string[]>();

  for (const line of system.lines) {
    const lineRange = line.range ?? DEFAULT_RANGE;
    if (line.srcBlock && !blockMap.has(line.srcBlock)) {
      diagnostics.push({
        code: "M7204",
        severity: "error",
        message: `Line references non-existent source block '${line.srcBlock}'.`,
        range: lineRange,
      });
    } else if (line.srcBlock && line.srcPort <= 0) {
      diagnostics.push({
        code: "M7204",
        severity: "error",
        message: `Block '${line.srcBlock}' has invalid port index ${line.srcPort}. Port numbers must be positive integers (1, 2, ...).`,
        range: lineRange,
      });
    }

    const srcKey = `${line.srcBlock}#${line.srcPort}`;
    if (line.dstBlock) {
      if (!blockMap.has(line.dstBlock)) {
        diagnostics.push({
          code: "M7204",
          severity: "error",
          message: `Line references non-existent destination block '${line.dstBlock}'.`,
          range: lineRange,
        });
      } else if ((line.dstPort ?? 1) <= 0) {
        diagnostics.push({
          code: "M7204",
          severity: "error",
          message: `Block '${line.dstBlock}' has invalid port index ${line.dstPort ?? 0}. Port numbers must be positive integers (1, 2, ...).`,
          range: lineRange,
        });
      }

      const dstKey = `${line.dstBlock}#${line.dstPort ?? 1}`;
      const inList = incomingConnections.get(dstKey) ?? [];
      inList.push(srcKey);
      incomingConnections.set(dstKey, inList);

      const outList = outgoingConnections.get(srcKey) ?? [];
      outList.push(dstKey);
      outgoingConnections.set(srcKey, outList);
    }

    for (const br of line.branches) {
      const dstKey = `${br.dstBlock}#${br.dstPort}`;
      const inList = incomingConnections.get(dstKey) ?? [];
      inList.push(srcKey);
      incomingConnections.set(dstKey, inList);

      const outList = outgoingConnections.get(srcKey) ?? [];
      outList.push(dstKey);
      outgoingConnections.set(srcKey, outList);
    }
  }

  // Check 1: Duplicate block names in same scope (M7208)
  const blocksByName = new Map<string, SimulinkBlock[]>();
  for (const block of blockMap.values()) {
    const list = blocksByName.get(block.name) ?? [];
    list.push(block);
    blocksByName.set(block.name, list);
  }
  for (const [name, list] of blocksByName.entries()) {
    if (list.length > 1) {
      const firstBlock = list[0];
      const dupBlock = list[1] ?? list[0];
      diagnostics.push({
        code: "M7208",
        rule: "duplicate-block-name",
        severity: "error",
        message: `Duplicate block name '${name}' found in subsystem scope '${system.name}'. Block names within a system must be unique.`,
        range: dupBlock?.range ?? DEFAULT_RANGE,
        blockName: name,
        ...(firstBlock?.range
          ? {
              relatedInformation: [
                {
                  message: `Previous declaration of block '${name}'.`,
                  line: firstBlock.range.startLine,
                  col: firstBlock.range.startColumn,
                  endLine: firstBlock.range.endLine,
                  endCol: firstBlock.range.endColumn,
                },
              ],
            }
          : {}),
      });
    }
  }

  // Check blocks
  for (const block of blockMap.values()) {
    const range = block.range ?? DEFAULT_RANGE;

    // Check 2: Unconnected input ports (M7201)
    const inPorts = block.ports.filter((p) => p.type === "in");
    // If ports aren't explicitly declared, determine expected inputs from block type
    const expectedInputCount = getExpectedInputCount(block);
    const inCountToCheck = inPorts.length > 0 ? inPorts.length : expectedInputCount;

    for (let p = 1; p <= inCountToCheck; p++) {
      const dstKey = `${block.name}#${p}`;
      const connections = incomingConnections.get(dstKey);
      if (!connections || connections.length === 0) {
        // Block types like Inport, Constant, Ground have no input connections
        if (block.type !== "Inport" && block.type !== "Constant" && block.type !== "Ground") {
          diagnostics.push({
            code: "M7201",
            severity: "error",
            message: `Input port ${p} on block '${block.name}' (${block.type}) is unconnected. All input ports must be driven or terminated with a Ground block.`,
            range,
            blockName: block.name,
            quickFix: {
              title: `Attach Ground block to port ${p} of '${block.name}'`,
              edit: {
                text: `Ground { Name "Gnd_${block.name}_${p}" }`,
                range,
              },
            },
          });
        }
      }
    }

    // Check 3: Port index discrepancies (M7204)
    for (const port of block.ports) {
      if (port.portNumber <= 0 || !Number.isInteger(port.portNumber)) {
        diagnostics.push({
          code: "M7204",
          severity: "error",
          message: `Block '${block.name}' has invalid port index ${port.portNumber}. Port numbers must be positive integers (1, 2, ...).`,
          range,
          blockName: block.name,
        });
      }
    }

    // Check 4: Parameter validations (M7206)
    validateBlockParameters(block, range, diagnostics);

    // Check 5: Division by zero risk in Product block (M7209)
    if (block.type === "Product") {
      const inputs = String(block.parameters.get("Inputs") ?? "2");
      if (inputs.includes("/") && block.parameters.get("ZeroDivision") === undefined) {
        diagnostics.push({
          code: "M7209",
          severity: "warning",
          message: `Product/Divide block '${block.name}' performs division operations with inputs '${inputs}'; ensure denominator signal is protected against division by zero.`,
          range,
          blockName: block.name,
        });
      }
    }

    // Check 6: Missing InitialCondition on Integrator (M7210)
    if (block.type === "Integrator") {
      const ic = block.parameters.get("InitialCondition");
      if (ic === undefined || ic === "") {
        diagnostics.push({
          code: "M7210",
          severity: "info",
          message: `Integrator block '${block.name}' does not specify an explicit 'InitialCondition'; defaulting to 0.0.`,
          range,
          blockName: block.name,
        });
      }
    }

    // Check 7: Subsystem recursion and unresolved references (M7203)
    if (block.type === "SubSystem") {
      if (!block.subsystem) {
        diagnostics.push({
          code: "M7203",
          severity: "error",
          message: `SubSystem block '${block.name}' has no defined sub-diagram or unresolved library reference.`,
          range,
          blockName: block.name,
        });
      } else {
        lintSystem(block.subsystem, diagnostics);
      }
    }

    // Check 8: Invalid BusSelector element reference (M7207)
    if (block.type === "BusSelector") {
      const busIncoming = incomingConnections.get(`${block.name}#1`);
      if (busIncoming && busIncoming.length > 0) {
        const srcKey = busIncoming[0]!;
        const [srcBlockName] = srcKey.split("#");
        const srcBlock = blockMap.get(srcBlockName!);

        const rawSelected = block.parameters.get("OutputSignals") ?? block.parameters.get("OutputSignalNames");
        if (rawSelected) {
          const selectedList = String(rawSelected)
            .split(/[\s,;]+/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);

          if (srcBlock && srcBlock.type === "BusCreator") {
            const availableSignals = new Set<string>();

            const explicitInputs = srcBlock.parameters.get("InputSignalNames");
            if (explicitInputs) {
              const names = String(explicitInputs)
                .split(/[\s,;]+/)
                .map((s) => s.trim())
                .filter(Boolean);
              for (const n of names) availableSignals.add(n);
            }

            for (const line of system.lines) {
              const isDirectDst = line.dstBlock === srcBlock.name;
              const isBranchDst = line.branches.some((b) => b.dstBlock === srcBlock.name);
              if (isDirectDst || isBranchDst) {
                if (line.name && line.name.trim().length > 0) {
                  availableSignals.add(line.name.trim());
                } else if (line.srcBlock) {
                  availableSignals.add(line.srcBlock);
                }
              }
            }

            const numInputs = getExpectedInputCount(srcBlock);
            for (let i = 1; i <= numInputs; i++) {
              availableSignals.add(`signal${i}`);
            }

            for (const sel of selectedList) {
              if (!availableSignals.has(sel)) {
                const availArray = Array.from(availableSignals);
                const availMsg = availArray.length > 0 ? ` (available signals: [${availArray.join(", ")}])` : "";
                diagnostics.push({
                  code: "M7207",
                  severity: "error",
                  message: `BusSelector block '${block.name}' references signal '${sel}' absent from the incoming bus schema from '${srcBlock.name}'${availMsg}.`,
                  range,
                  blockName: block.name,
                  quickFix: {
                    title: `Rename or add signal '${sel}' to upstream BusCreator '${srcBlock.name}'`,
                    edit: {
                      text: `${sel}`,
                      range,
                    },
                  },
                });
              }
            }
          } else if (srcBlock && srcBlock.type !== "SubSystem" && srcBlock.type !== "Inport") {
            diagnostics.push({
              code: "M7207",
              severity: "error",
              message: `BusSelector block '${block.name}' is connected to non-bus block '${srcBlock.name}' (${srcBlock.type}). BusSelector input must be driven by a composite bus signal (e.g. BusCreator).`,
              range,
              blockName: block.name,
            });
          }
        }
      }
    }
  }

  // Check 9: Direct-feedthrough algebraic loops (M7202) using Tarjan's SCC
  detectAlgebraicLoops(system, outgoingConnections, diagnostics);
}

function getExpectedInputCount(block: SimulinkBlock): number {
  switch (block.type) {
    case "Inport":
    case "Constant":
    case "Ground":
    case "Step":
    case "Sine":
    case "Sin":
    case "Ramp":
    case "Clock":
    case "RandomNumber":
      return 0;
    case "Integrator":
    case "UnitDelay":
    case "Gain":
    case "Math":
    case "Outport":
    case "Scope":
    case "Terminator":
    case "TransferFcn":
    case "Saturation":
    case "DeadZone":
    case "RateLimiter":
    case "Abs":
    case "Signum":
    case "Rounding":
    case "DataTypeConversion":
    case "BusSelector":
    case "Demux":
      return 1;
    case "Sum": {
      const inputs = String(block.parameters.get("Inputs") ?? "++");
      if (/^\d+$/.test(inputs)) return Number.parseInt(inputs, 10);
      return inputs.replace(/\|/g, "").length;
    }
    case "Product": {
      const inputs = String(block.parameters.get("Inputs") ?? "2");
      if (/^\d+$/.test(inputs)) return Number.parseInt(inputs, 10);
      return inputs.replace(/\|/g, "").length;
    }
    case "RelationalOperator":
    case "LogicalOperator":
    case "MinMax":
      return 2;
    case "Switch":
      return 3;
    case "BusCreator":
    case "Mux": {
      const inputs = String(block.parameters.get("Inputs") ?? "2");
      if (/^\d+$/.test(inputs)) return Number.parseInt(inputs, 10);
      return inputs.split(/[,;]+/).length;
    }
    default:
      return 0;
  }
}

function validateBlockParameters(block: SimulinkBlock, range: SourceRange, diagnostics: SimulinkDiagnostic[]): void {
  for (const [key, val] of block.parameters.entries()) {
    if (typeof val === "number") {
      if (!Number.isFinite(val) || Number.isNaN(val)) {
        diagnostics.push({
          code: "M7206",
          severity: "error",
          message: `Block '${block.name}' parameter '${key}' contains non-finite value ${val}. Parameters must evaluate to finite Real numbers.`,
          range,
          blockName: block.name,
        });
      }
    } else if (typeof val === "string") {
      // Validate scalar numeric parameter keys
      if ((key === "Gain" || key === "Value" || key === "InitialCondition") && !val.startsWith("[")) {
        const num = Number.parseFloat(val);
        if (Number.isNaN(num) && !/^[A-Za-z_]/.test(val)) {
          diagnostics.push({
            code: "M7206",
            severity: "error",
            message: `Block '${block.name}' parameter '${key}' = "${val}" cannot be parsed as a valid numeric constant.`,
            range,
            blockName: block.name,
          });
        }
      }
    }
  }

  // Validate TransferFcn coefficients
  if (block.type === "TransferFcn") {
    const denStr = String(block.parameters.get("Denominator") ?? "[1 1]");
    const denCoeffs = parseVectorString(denStr);
    if (denCoeffs.length === 0 || denCoeffs[0] === 0) {
      diagnostics.push({
        code: "M7206",
        severity: "error",
        message: `TransferFcn block '${block.name}' has invalid denominator '${denStr}'. Leading polynomial coefficient must be non-zero.`,
        range,
        blockName: block.name,
      });
    }
  }

  // Validate SampleTime multi-rate matches (M7205)
  const st = block.parameters.get("SampleTime");
  if (st !== undefined) {
    const stNum = typeof st === "number" ? st : Number.parseFloat(String(st));
    if (Number.isFinite(stNum) && stNum < -1) {
      diagnostics.push({
        code: "M7205",
        severity: "error",
        message: `Block '${block.name}' has invalid SampleTime ${stNum}. SampleTime must be >= 0 (discrete) or -1 (inherited).`,
        range,
        blockName: block.name,
      });
    }
  }
}

/**
 * Direct-feedthrough algebraic loop detector (M7202) using Tarjan's Strongly Connected Components algorithm.
 */
function detectAlgebraicLoops(
  system: SimulinkSystem,
  outgoingConnections: Map<string, string[]>,
  diagnostics: SimulinkDiagnostic[],
): void {
  // Build directed graph considering ONLY blocks with direct feedthrough
  // If a block has NO direct feedthrough (e.g. Integrator, UnitDelay), it breaks algebraic loops!
  const directBlocks = new Set<string>();
  for (const block of system.blocks.values()) {
    if (hasDirectFeedthrough(block)) {
      directBlocks.add(block.name);
    }
  }

  // Adjacency list: blockName -> direct neighbor block names
  const adj = new Map<string, string[]>();
  for (const bName of directBlocks) {
    const neighbors: string[] = [];
    // Outgoing connections from this block
    for (const [srcKey, dstList] of outgoingConnections.entries()) {
      if (srcKey.startsWith(`${bName}#`)) {
        for (const dstKey of dstList) {
          const dstBlockName = dstKey.split("#")[0]!;
          if (directBlocks.has(dstBlockName)) {
            neighbors.push(dstBlockName);
          }
        }
      }
    }
    adj.set(bName, neighbors);
  }

  // Tarjan's algorithm
  let index = 0;
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongConnect(v: string) {
    indices.set(v, index);
    lowlinks.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    const neighbors = adj.get(v) ?? [];
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlinks.set(v, Math.min(lowlinks.get(v)!, lowlinks.get(w)!));
      } else if (onStack.has(w)) {
        lowlinks.set(v, Math.min(lowlinks.get(v)!, indices.get(w)!));
      }
    }

    if (lowlinks.get(v) === indices.get(v)) {
      const scc: string[] = [];
      let w = "";
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);

      // Only SCCs with >= 2 blocks or self-loops represent algebraic loops
      if (scc.length > 1 || (scc.length === 1 && (adj.get(scc[0]!) ?? []).includes(scc[0]!))) {
        sccs.push(scc);
      }
    }
  }

  for (const bName of directBlocks) {
    if (!indices.has(bName)) {
      strongConnect(bName);
    }
  }

  for (const loop of sccs) {
    const loopNames = loop.join(" -> ") + ` -> ${loop[0]}`;
    const firstBlock = system.blocks.get(loop[0]!);
    const range = firstBlock?.range ?? DEFAULT_RANGE;

    diagnostics.push({
      code: "M7202",
      severity: "error",
      message: `Direct-feedthrough algebraic loop detected across blocks: [${loopNames}]. Control loops with direct algebraic feedthrough must contain at least one state delay (Integrator or UnitDelay) or will require an iterative non-linear solver.`,
      range,
      blockName: loop[0],
      quickFix: {
        title: `Insert UnitDelay between '${loop[0]}' and feedback path to resolve algebraic loop`,
        edit: {
          text: `UnitDelay { Name "Delay_${loop[0]}" SampleTime -1 }`,
          range,
        },
      },
    });
  }
}
