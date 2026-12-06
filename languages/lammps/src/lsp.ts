// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lammps — Language Server Protocol (LSP) Services.
 */

import { lowerLammpsToDae } from "./dae/lammps-to-dae.js";
import { lintLammps } from "./lints/index.js";
import { parseLammps } from "./parser/lammps-parser.js";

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
  severity: 1 | 2 | 3 | 4;
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
}

function lammpsSpanToLspRange(
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | undefined,
  lines: string[],
): LspRange {
  if (!range) {
    return {
      start: { line: 0, character: 0 },
      end: { line: 0, character: Math.max(1, (lines[0] ?? "").trimEnd().length) },
    };
  }
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  const endCol = Math.max(startCol + 1, range.endColumn - 1);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validateLammps(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  const doc = parseLammps(text);
  const diags = lintLammps(doc);

  return diags.map((d) => {
    let sev: 1 | 2 | 3 = 1;
    if (d.severity === "warning") sev = 2;
    if (d.severity === "info") sev = 3;

    return {
      range: lammpsSpanToLspRange(d.range, lines),
      severity: sev,
      code: `M${d.code}`,
      rule: d.rule,
      source: "lammps-linter",
      message: d.message,
    };
  });
}

export function getLammpsDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseLammps(text);
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  if (doc.unitsExplicit) {
    const r = lammpsSpanToLspRange(doc.unitsRange, lines);
    children.push({
      name: `units ${doc.units}`,
      detail: "Unit System",
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  if (doc.atomStyle) {
    const r = lammpsSpanToLspRange(doc.atomStyleRange, lines);
    children.push({
      name: `atom_style ${doc.atomStyle}`,
      detail: "Atom Representation",
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  if (doc.pairStyle) {
    const r = lammpsSpanToLspRange(doc.pairStyle.range, lines);
    children.push({
      name: `pair_style ${doc.pairStyle.style}`,
      detail: doc.pairStyle.cutoff !== undefined ? `cutoff=${doc.pairStyle.cutoff}` : "Pair Potential",
      kind: LspSymbolKind.Interface,
      range: r,
      selectionRange: r,
    });
  }

  for (const coeff of doc.pairCoeffs) {
    const r = lammpsSpanToLspRange(coeff.range, lines);
    children.push({
      name: `pair_coeff ${coeff.typeI} ${coeff.typeJ}`,
      detail: coeff.args.join(" "),
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const v of doc.variables.values()) {
    const r = lammpsSpanToLspRange(v.range, lines);
    children.push({
      name: v.name,
      detail: `${v.style} ${v.expression}`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const fix of doc.fixes) {
    const r = lammpsSpanToLspRange(fix.range, lines);
    children.push({
      name: `fix ${fix.id}`,
      detail: `${fix.group} ${fix.style} ${fix.args.join(" ")}`.trim(),
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  if (doc.timestep) {
    const r = lammpsSpanToLspRange(doc.timestep.range, lines);
    children.push({
      name: "timestep",
      detail: `dt = ${doc.timestep.value} (${doc.units})`,
      kind: LspSymbolKind.Number,
      range: r,
      selectionRange: r,
    });
  }

  if (doc.thermo) {
    const r = lammpsSpanToLspRange(doc.thermo.range, lines);
    children.push({
      name: "thermo",
      detail: `every ${doc.thermo.every} steps`,
      kind: LspSymbolKind.Field,
      range: r,
      selectionRange: r,
    });
  }

  for (const run of doc.runs) {
    const r = lammpsSpanToLspRange(run.range, lines);
    children.push({
      name: `run ${run.steps}`,
      detail: "MD Time Integration",
      kind: LspSymbolKind.Event,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: doc.sourceFile || "LammpsSimulation",
      detail: `LAMMPS (${doc.units} units, ${doc.fixes.length} fixes, ${doc.commands.length} commands)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

const COMMAND_DOCS: Readonly<Record<string, string>> = {
  units: "Sets the physical unit system (`lj`, `real`, `metal`, `si`, `cgs`, `electron`, `micro`, `nano`).",
  atom_style: "Defines per-atom attributes stored during simulation (`atomic`, `molecular`, `charge`, `full`).",
  pair_style: "Selects the pairwise non-bonded interaction potential (e.g., `lj/cut`, `eam`, `coul/long`).",
  pair_coeff: "Specifies pairwise force-field coefficients (epsilon, sigma, cutoff) between atom type pairs.",
  fix: "Applies an operation, time integrator (`nve`, `nvt`, `npt`), thermostat, or constraint during timestepping.",
  timestep: "Sets the velocity-Verlet integration timestep size in the active unit system.",
  thermo: "Sets the output cadence (in timesteps) for thermodynamic ensemble observables.",
  run: "Advances the molecular dynamics simulation for N timesteps.",
};

export function getLammpsHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseLammps(text);
  const targetLine = position.line + 1;

  const cmd = doc.commands.find((c) => targetLine >= c.range.startLine && targetLine <= c.range.endLine);
  if (!cmd) return null;

  if (cmd.name === "fix" && cmd.args[0]) {
    const fix = doc.fixes.find((f) => f.id === cmd.args[0]);
    if (fix) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### LAMMPS Fix: **${fix.id}** (\`${fix.style}\`)`,
            `- **Group:** \`${fix.group}\``,
            fix.targetTemp !== undefined ? `- **Target Temperature:** \`${fix.targetTemp}\`` : undefined,
            fix.targetPress !== undefined ? `- **Target Pressure:** \`${fix.targetPress}\`` : undefined,
            `- **Description:** ${COMMAND_DOCS["fix"]}`,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      };
    }
  }

  if (cmd.name === "pair_style" && doc.pairStyle) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### LAMMPS Pair Style: **${doc.pairStyle.style}**`,
          doc.pairStyle.cutoff !== undefined ? `- **Cutoff:** \`${doc.pairStyle.cutoff}\`` : undefined,
          `- **Description:** ${COMMAND_DOCS["pair_style"]}`,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    };
  }

  if (cmd.name === "pair_coeff") {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### LAMMPS Pair Coefficients: **${cmd.args.slice(0, 2).join(" ")}**`,
          `- **Parameters:** \`${cmd.args.slice(2).join(" ")}\``,
          `- **Description:** ${COMMAND_DOCS["pair_coeff"]}`,
        ].join("\n"),
      },
    };
  }

  if (cmd.name === "timestep" && doc.timestep) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### LAMMPS Timestep: **${doc.timestep.value}** (\`${doc.units}\` units)`,
          `- **Description:** ${COMMAND_DOCS["timestep"]}`,
        ].join("\n"),
      },
    };
  }

  const docText = COMMAND_DOCS[cmd.name];
  if (docText) {
    return {
      contents: {
        kind: "markdown",
        value: [
          `### LAMMPS Command: **${cmd.name}**`,
          cmd.args.length > 0 ? `- **Arguments:** \`${cmd.args.join(" ")}\`` : undefined,
          `- **Description:** ${docText}`,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    };
  }

  return null;
}

export async function executeLammpsAction(
  action: string,
  text: string,
): Promise<ReturnType<typeof lintLammps> | { modelName: string; variableCount: number; equationCount: number }> {
  const doc = parseLammps(text);
  switch (action) {
    case "lint_lammps":
      return lintLammps(doc);
    case "lammps_to_dae": {
      const dae = lowerLammpsToDae(doc);
      return {
        modelName: doc.sourceFile || "LammpsMdEnsemble",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown LAMMPS action: ${action}`);
  }
}
