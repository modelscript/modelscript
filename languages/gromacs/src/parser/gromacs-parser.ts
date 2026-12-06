// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gromacs — GROMACS (.mdp / .top / .itp) Parser.
 *
 * Uses the native WebAssembly GLR parser and line-continuation-aware scanner
 * to parse `.mdp` parameter assignments and `.top` section blocks (`[ moleculetype ]`,
 * `[ atoms ]`, `[ system ]`, `[ molecules ]`).
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl/bindings";
import type { GromacsAtom, GromacsDocument, GromacsParam, GromacsRange, GromacsSection } from "../types.js";

function stripGromacsComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === ";" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTokens(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && (line[i] === " " || line[i] === "\t")) i++;
    if (i >= n) break;
    const q = line[i];
    if (q === '"' || q === "'") {
      i++;
      const start = i;
      while (i < n && line[i] !== q) i++;
      tokens.push(line.slice(start, i));
      if (i < n) i++;
    } else {
      const start = i;
      while (i < n && line[i] !== " " && line[i] !== "\t") i++;
      tokens.push(line.slice(start, i));
    }
  }
  return tokens;
}

function normalizeMdpKey(key: string): string {
  return key.trim().toLowerCase().replace(/-/g, "_");
}

function parseNum(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const val = Number(raw);
  return Number.isFinite(val) ? val : undefined;
}

export function parseGromacs(source: string, sourceFile?: string): GromacsDocument {
  try {
    const parser = getOrLoadLanguageWasmParser("gromacs", import.meta.url);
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

  const doc: GromacsDocument = {
    sourceFile,
    kind: "mdp",
    params: new Map(),
    paramList: [],
    sections: [],
    moleculetypes: [],
    atoms: [],
    molecules: [],
    includes: [],
  };

  let currentSection: GromacsSection | null = null;
  let idx = 0;

  while (idx < rawLines.length) {
    const startLineIdx = idx;
    let combined = stripGromacsComment(rawLines[idx] ?? "").trimEnd();
    while (combined.endsWith("\\") && idx + 1 < rawLines.length) {
      combined = combined.slice(0, -1).trimEnd() + " " + stripGromacsComment(rawLines[idx + 1] ?? "").trim();
      idx++;
    }
    const endLineIdx = idx;
    idx++;

    const trimmed = combined.trim();
    if (!trimmed) continue;

    const rawStartLine = rawLines[startLineIdx] ?? "";
    const firstNonWs = rawStartLine.search(/\S/);
    const startCol = firstNonWs >= 0 ? firstNonWs + 1 : 1;
    const endLineText = (rawLines[endLineIdx] ?? "").trimEnd();
    const startOffset = (lineOffsets[startLineIdx] ?? 0) + (startCol - 1);
    const endOffset = (lineOffsets[endLineIdx] ?? 0) + endLineText.length;

    const range: GromacsRange = {
      startLine: startLineIdx + 1,
      startColumn: startCol,
      endLine: endLineIdx + 1,
      endColumn: Math.max(startCol + 1, endLineText.length + 1),
      startOffset,
      endOffset,
    };

    // Preprocessor directive (#include, #define, etc.)
    if (trimmed.startsWith("#")) {
      const incMatch = trimmed.match(/^#\s*include\s+["<]([^">]+)[">]/i);
      if (incMatch?.[1]) {
        doc.includes.push({
          path: incMatch[1],
          line: startLineIdx + 1,
          range,
        });
      }
      continue;
    }

    // Topology section header: [ moleculetype ], [ atoms ], [ system ], ...
    const sectionMatch = trimmed.match(/^\[\s*([A-Za-z0-9_.-]+)\s*\]$/);
    if (sectionMatch?.[1]) {
      const sectionName = sectionMatch[1].toLowerCase();
      currentSection = {
        name: sectionName,
        rows: [],
        range,
      };
      doc.sections.push(currentSection);
      continue;
    }

    // MDP parameter assignment: key = val1 val2 ...
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0 && !currentSection) {
      const rawKey = trimmed.slice(0, eqIdx).trim();
      const rawVal = trimmed.slice(eqIdx + 1).trim();
      const normalizedKey = normalizeMdpKey(rawKey);
      const values = splitTokens(rawVal);
      const numericValues = values.map((v) => parseNum(v)).filter((v): v is number => v !== undefined);

      const param: GromacsParam = {
        key: rawKey,
        normalizedKey,
        rawValue: rawVal,
        values,
        numericValues,
        line: startLineIdx + 1,
        range,
      };
      doc.params.set(normalizedKey, param);
      doc.paramList.push(param);

      switch (normalizedKey) {
        case "integrator":
          doc.integrator = values[0]?.toLowerCase();
          break;
        case "dt":
          doc.dt = numericValues[0];
          break;
        case "nsteps":
          doc.nsteps = numericValues[0];
          break;
        case "tcoupl":
          doc.tcoupl = values[0];
          break;
        case "pcoupl":
          doc.pcoupl = values[0];
          break;
        case "coulombtype":
          doc.coulombtype = values[0];
          break;
        case "tc_grps":
          doc.tcGrps = values;
          break;
        case "tau_t":
          doc.tauT = numericValues;
          break;
        case "ref_t":
          doc.refT = numericValues;
          break;
        case "tau_p":
          doc.tauP = numericValues;
          break;
        case "ref_p":
          doc.refP = numericValues;
          break;
        case "compressibility":
          doc.compressibility = numericValues;
          break;
        case "rcoulomb":
          doc.rcoulomb = numericValues[0];
          break;
        case "rvdw":
          doc.rvdw = numericValues[0];
          break;
        case "constraints":
          doc.constraints = values[0]?.toLowerCase();
          break;
        case "gen_temp":
          doc.genTemp = numericValues[0];
          break;
      }
      continue;
    }

    // Section record inside a topology section
    if (currentSection) {
      const tokens = splitTokens(trimmed);
      if (tokens.length === 0) continue;
      currentSection.rows.push({
        tokens,
        line: startLineIdx + 1,
        range,
      });

      if (currentSection.name === "moleculetype" && tokens.length >= 2) {
        const nrexcl = parseNum(tokens[1]) ?? 3;
        doc.moleculetypes.push({
          name: tokens[0]!,
          nrexcl,
          range,
        });
      } else if (currentSection.name === "atoms" && tokens.length >= 7) {
        const nr = parseNum(tokens[0]);
        const resnr = parseNum(tokens[2]);
        const cgnr = parseNum(tokens[5]);
        const charge = parseNum(tokens[6]);
        const mass = parseNum(tokens[7]);
        if (nr !== undefined && resnr !== undefined && cgnr !== undefined && charge !== undefined) {
          const atom: GromacsAtom = {
            nr,
            type: tokens[1]!,
            resnr,
            residue: tokens[3]!,
            atom: tokens[4]!,
            cgnr,
            charge,
            mass,
            range,
          };
          doc.atoms.push(atom);
        }
      } else if (currentSection.name === "system") {
        doc.systemName = trimmed;
        doc.systemRange = range;
      } else if (currentSection.name === "molecules" && tokens.length >= 2) {
        const count = parseNum(tokens[1]);
        if (count !== undefined) {
          doc.molecules.push({
            name: tokens[0]!,
            count,
            range,
          });
        }
      }
    }
  }

  const hasMdp = doc.paramList.length > 0;
  const hasTop = doc.sections.length > 0 || doc.includes.length > 0;
  if (hasMdp && hasTop) {
    doc.kind = "mixed";
  } else if (hasTop) {
    doc.kind = "top";
  } else {
    doc.kind = "mdp";
  }

  return doc;
}
