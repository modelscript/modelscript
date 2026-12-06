// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gromacs — Language Server Protocol (LSP) Services.
 */

import { lowerGromacsToDae } from "./dae/gromacs-to-dae.js";
import { lintGromacs } from "./lints/index.js";
import { parseGromacs } from "./parser/gromacs-parser.js";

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

function gromacsSpanToLspRange(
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

export function validateGromacs(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  const doc = parseGromacs(text);
  const diags = lintGromacs(doc);

  return diags.map((d) => {
    let sev: 1 | 2 | 3 = 1;
    if (d.severity === "warning") sev = 2;
    if (d.severity === "info") sev = 3;

    return {
      range: gromacsSpanToLspRange(d.range, lines),
      severity: sev,
      code: `M${d.code}`,
      rule: d.rule,
      source: "gromacs-linter",
      message: d.message,
    };
  });
}

export function getGromacsDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseGromacs(text);
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (const param of doc.paramList) {
    const r = gromacsSpanToLspRange(param.range, lines);
    children.push({
      name: param.key,
      detail: param.rawValue,
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (const sec of doc.sections) {
    const r = gromacsSpanToLspRange(sec.range, lines);
    children.push({
      name: `[ ${sec.name} ]`,
      detail: `${sec.rows.length} row(s)`,
      kind: LspSymbolKind.Namespace,
      range: r,
      selectionRange: r,
    });
  }

  for (const mol of doc.moleculetypes) {
    const r = gromacsSpanToLspRange(mol.range, lines);
    children.push({
      name: mol.name,
      detail: `nrexcl=${mol.nrexcl}`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: doc.sourceFile || doc.systemName || "GromacsSimulation",
      detail: `GROMACS (${doc.paramList.length} params, ${doc.sections.length} sections)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

const PARAM_DOCS: Readonly<Record<string, string>> = {
  integrator: "Integration or minimization algorithm (`md`, `md-vv`, `sd`, `bd`, `steep`, `cg`, `l-bfgs`).",
  dt: "Time step for integration in picoseconds (ps); typically `0.001`–`0.002` ps (up to `0.005` ps with H-bond constraints).",
  nsteps: "Maximum number of integration or minimization steps to perform.",
  tcoupl: "Temperature coupling thermostat algorithm (`V-rescale`, `Berendsen`, `Nose-Hoover`, `andersen`, or `no`).",
  pcoupl: "Pressure coupling barostat algorithm (`Parrinello-Rahman`, `C-rescale`, `Berendsen`, `MTTK`, or `no`).",
  ref_t: "Reference temperature(s) for coupling in Kelvin (K), one value per `tc-grps` entry.",
  ref_p: "Reference pressure(s) for coupling in bar.",
  tau_t: "Time constant(s) for temperature coupling in picoseconds (ps).",
  tau_p: "Time constant for pressure coupling in picoseconds (ps).",
  coulombtype: "Treatment of long-range electrostatic interactions (`PME`, `Cut-off`, `Reaction-Field`, `Ewald`).",
};

const SECTION_DOCS: Readonly<Record<string, string>> = {
  moleculetype: "Declares a molecular species name and non-bonded exclusion distance (`nrexcl`).",
  atoms: "Defines atom indices, atom types, residue numbers/names, partial charges, and atomic masses.",
  system: "Provides the human-readable title of the molecular system.",
  molecules: "Lists molecule types and copy counts present in the simulation box.",
};

export function getGromacsHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseGromacs(text);
  const targetLine = position.line + 1;

  const param = doc.paramList.find((p) => targetLine >= p.range.startLine && targetLine <= p.range.endLine);
  if (param) {
    const docText = PARAM_DOCS[param.normalizedKey] ?? "GROMACS `.mdp` simulation parameter.";
    return {
      contents: {
        kind: "markdown",
        value: [
          `### GROMACS Parameter: **${param.key}**`,
          `- **Value:** \`${param.rawValue}\``,
          `- **Description:** ${docText}`,
        ].join("\n"),
      },
    };
  }

  const section = doc.sections.find((s) => targetLine >= s.range.startLine && targetLine <= s.range.endLine);
  if (section) {
    const docText = SECTION_DOCS[section.name] ?? "GROMACS topology section directive.";
    return {
      contents: {
        kind: "markdown",
        value: [
          `### GROMACS Section: **[ ${section.name} ]**`,
          `- **Records:** ${section.rows.length}`,
          `- **Description:** ${docText}`,
        ].join("\n"),
      },
    };
  }

  return null;
}

export async function executeGromacsAction(
  action: string,
  text: string,
): Promise<ReturnType<typeof lintGromacs> | { modelName: string; variableCount: number; equationCount: number }> {
  const doc = parseGromacs(text);
  switch (action) {
    case "lint_gromacs":
      return lintGromacs(doc);
    case "gromacs_to_dae": {
      const dae = lowerGromacsToDae(doc);
      return {
        modelName: doc.sourceFile || doc.systemName || "GromacsMdEnsemble",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown GROMACS action: ${action}`);
  }
}
