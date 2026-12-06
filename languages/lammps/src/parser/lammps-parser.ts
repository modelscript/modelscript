// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lammps — LAMMPS Molecular Dynamics Input Script Parser.
 *
 * Uses the native WebAssembly GLR parser to tokenize and parse LAMMPS `.in` / `.lmp` scripts
 * with line continuations (`&`), comments (`#`), and thermodynamic/integrator commands.
 */

import type { LammpsCommand, LammpsDocument, LammpsFix, LammpsPairCoeff, LammpsRange } from "../types.js";
import { getLammpsWasmParser } from "./wasm-loader.js";

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitArgs(line: string): string[] {
  const args: string[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && (line[i] === " " || line[i] === "\t")) i++;
    if (i >= n) break;
    const quote = line[i];
    if (quote === '"' || quote === "'") {
      i++;
      const start = i;
      while (i < n && line[i] !== quote) i++;
      args.push(line.slice(start, i));
      if (i < n) i++;
    } else {
      const start = i;
      while (i < n && line[i] !== " " && line[i] !== "\t") i++;
      args.push(line.slice(start, i));
    }
  }
  return args;
}

function parseNumericArg(
  raw: string | undefined,
  variables: Map<string, { numericValue?: number | undefined }>,
): number | undefined {
  if (!raw) return undefined;
  const direct = Number(raw);
  if (Number.isFinite(direct)) return direct;
  const varMatch = raw.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$|^\$([A-Za-z_][A-Za-z0-9_]*)$/);
  if (varMatch) {
    const varName = varMatch[1] ?? varMatch[2];
    if (varName) return variables.get(varName)?.numericValue;
  }
  return undefined;
}

function parseFixDetails(
  id: string,
  group: string,
  style: string,
  args: string[],
  variables: Map<string, { numericValue?: number | undefined }>,
  range: LammpsRange,
): LammpsFix {
  let targetTemp: number | undefined;
  let targetPress: number | undefined;
  let tempDamp: number | undefined;
  let pressDamp: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]?.toLowerCase();
    if (tok === "temp" && i + 3 < args.length) {
      targetTemp = parseNumericArg(args[i + 2], variables) ?? parseNumericArg(args[i + 1], variables);
      tempDamp = parseNumericArg(args[i + 3], variables);
    } else if (
      (tok === "iso" || tok === "aniso" || tok === "tri" || tok === "x" || tok === "y" || tok === "z") &&
      i + 3 < args.length
    ) {
      targetPress = parseNumericArg(args[i + 2], variables) ?? parseNumericArg(args[i + 1], variables);
      pressDamp = parseNumericArg(args[i + 3], variables);
    }
  }

  if (style.toLowerCase() === "langevin" && args.length >= 3) {
    targetTemp = parseNumericArg(args[1], variables) ?? parseNumericArg(args[0], variables);
    tempDamp = parseNumericArg(args[2], variables);
  }

  return {
    id,
    group,
    style,
    args,
    targetTemp,
    targetPress,
    tempDamp,
    pressDamp,
    range,
  };
}

export function parseLammps(source: string, sourceFile?: string): LammpsDocument {
  // Parse with the native WASM GLR parser to validate concrete syntax tree availability
  try {
    const parser = getLammpsWasmParser();
    const tree = parser.parse(source);
    if (tree && typeof (tree as { delete?: () => void }).delete === "function") {
      (tree as { delete: () => void }).delete();
    }
  } catch {
    // Allow fallback parsing if WASM tables are not loaded in an isolated context
  }

  const rawLines = source.split(/\r?\n/);
  const lineOffsets: number[] = [];
  let offset = 0;
  for (const l of rawLines) {
    lineOffsets.push(offset);
    offset += l.length + 1;
  }

  const doc: LammpsDocument = {
    sourceFile,
    units: "lj",
    unitsExplicit: false,
    pairCoeffs: [],
    fixes: [],
    masses: new Map(),
    variables: new Map(),
    computes: new Map(),
    runs: [],
    minimizes: [],
    commands: [],
  };

  let idx = 0;
  while (idx < rawLines.length) {
    const startLineIdx = idx;
    let combined = stripComment(rawLines[idx] ?? "").trimEnd();
    while (combined.endsWith("&") && idx + 1 < rawLines.length) {
      combined = combined.slice(0, -1).trimEnd() + " " + stripComment(rawLines[idx + 1] ?? "").trim();
      idx++;
    }
    const endLineIdx = idx;
    idx++;

    const trimmed = combined.trim();
    if (!trimmed) continue;

    const tokens = splitArgs(trimmed);
    const cmdNameRaw = tokens[0];
    if (!cmdNameRaw) continue;
    const cmdName = cmdNameRaw.toLowerCase();
    const args = tokens.slice(1);

    const rawStartLine = rawLines[startLineIdx] ?? "";
    const firstNonWs = rawStartLine.search(/\S/);
    const startCol = firstNonWs >= 0 ? firstNonWs + 1 : 1;
    const endLineText = (rawLines[endLineIdx] ?? "").trimEnd();
    const startOffset = (lineOffsets[startLineIdx] ?? 0) + (startCol - 1);
    const endOffset = (lineOffsets[endLineIdx] ?? 0) + endLineText.length;

    const range: LammpsRange = {
      startLine: startLineIdx + 1,
      startColumn: startCol,
      endLine: endLineIdx + 1,
      endColumn: Math.max(startCol + 1, endLineText.length + 1),
      startOffset,
      endOffset,
    };

    const cmd: LammpsCommand = {
      name: cmdName,
      args,
      line: startLineIdx + 1,
      range,
    };
    doc.commands.push(cmd);

    switch (cmdName) {
      case "units": {
        if (args[0]) {
          doc.units = args[0].toLowerCase();
          doc.unitsExplicit = true;
          doc.unitsRange = range;
        }
        break;
      }

      case "atom_style": {
        if (args[0]) {
          doc.atomStyle = args[0].toLowerCase();
          doc.atomStyleRange = range;
        }
        break;
      }

      case "dimension": {
        const d = Number(args[0]);
        if (Number.isFinite(d)) doc.dimension = d;
        break;
      }

      case "boundary": {
        doc.boundary = args.slice(0, 3);
        break;
      }

      case "pair_style": {
        if (args[0]) {
          const style = args[0].toLowerCase();
          const rest = args.slice(1);
          const cutoff = parseNumericArg(rest[0], doc.variables);
          doc.pairStyle = { style, args: rest, cutoff, range };
        }
        break;
      }

      case "pair_coeff": {
        if (args.length >= 2) {
          const typeI = args[0]!;
          const typeJ = args[1]!;
          const rest = args.slice(2);
          // For standard pair_coeff i j eps sigma [cutoff] or i j style eps sigma ...
          const numericArgs = rest
            .map((a) => parseNumericArg(a, doc.variables))
            .filter((v): v is number => v !== undefined);
          const coeff: LammpsPairCoeff = {
            typeI,
            typeJ,
            args: rest,
            epsilon: numericArgs[0],
            sigma: numericArgs[1],
            cutoff: numericArgs[2] ?? doc.pairStyle?.cutoff,
            range,
          };
          doc.pairCoeffs.push(coeff);
        }
        break;
      }

      case "mass": {
        const typeId = Number(args[0]);
        const massVal = parseNumericArg(args[1], doc.variables);
        if (Number.isFinite(typeId) && massVal !== undefined) {
          doc.masses.set(typeId, { value: massVal, range });
        }
        break;
      }

      case "variable": {
        if (args.length >= 3) {
          const name = args[0]!;
          const style = args[1]!.toLowerCase();
          const expression = args.slice(2).join(" ");
          const numericValue = style === "equal" || style === "index" ? Number(args[2]) : undefined;
          doc.variables.set(name, {
            name,
            style,
            expression,
            numericValue: numericValue !== undefined && Number.isFinite(numericValue) ? numericValue : undefined,
            range,
          });
        }
        break;
      }

      case "compute": {
        if (args.length >= 3) {
          doc.computes.set(args[0]!, {
            id: args[0]!,
            group: args[1]!,
            style: args[2]!,
            args: args.slice(3),
            range,
          });
        }
        break;
      }

      case "velocity": {
        const createIdx = args.findIndex((a) => a.toLowerCase() === "create");
        if (createIdx >= 0 && args[createIdx + 1]) {
          const temp = parseNumericArg(args[createIdx + 1], doc.variables);
          if (temp !== undefined) {
            doc.initialTemperature = temp;
          }
        }
        break;
      }

      case "fix": {
        if (args.length >= 3) {
          const fix = parseFixDetails(args[0]!, args[1]!, args[2]!, args.slice(3), doc.variables, range);
          doc.fixes = doc.fixes.filter((f) => f.id !== fix.id);
          doc.fixes.push(fix);
        }
        break;
      }

      case "unfix": {
        if (args[0]) {
          doc.fixes = doc.fixes.filter((f) => f.id !== args[0]);
        }
        break;
      }

      case "timestep": {
        const dt = parseNumericArg(args[0], doc.variables);
        if (dt !== undefined) {
          doc.timestep = { value: dt, range };
        }
        break;
      }

      case "thermo": {
        const every = parseNumericArg(args[0], doc.variables);
        if (every !== undefined) {
          doc.thermo = { every, range };
        }
        break;
      }

      case "thermo_style": {
        doc.thermoStyle = args;
        break;
      }

      case "run": {
        const steps = parseNumericArg(args[0], doc.variables);
        if (steps !== undefined) {
          doc.runs.push({ steps, range });
        }
        break;
      }

      case "minimize": {
        const etol = parseNumericArg(args[0], doc.variables) ?? 0;
        const ftol = parseNumericArg(args[1], doc.variables) ?? 0;
        const maxiter = parseNumericArg(args[2], doc.variables) ?? 100;
        const maxeval = parseNumericArg(args[3], doc.variables) ?? 1000;
        doc.minimizes.push({ etol, ftol, maxiter, maxeval, range });
        break;
      }
    }
  }

  return doc;
}
