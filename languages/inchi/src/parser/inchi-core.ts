// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/inchi — IUPAC InChI, SMARTS, and Reaction SMIRKS Core Parser.
 */

import type {
  InchiDocument,
  InchiFormulaCounts,
  InchiLayer,
  InchiRange,
  InchiRecord,
  SmartsAtomNode,
  SmartsRecord,
  SmirksRecord,
} from "../types.js";

export const ATOMIC_NUMBER_TO_SYMBOL: readonly string[] = [
  "",
  "H",
  "He",
  "Li",
  "Be",
  "B",
  "C",
  "N",
  "O",
  "F",
  "Ne",
  "Na",
  "Mg",
  "Al",
  "Si",
  "P",
  "S",
  "Cl",
  "Ar",
  "K",
  "Ca",
  "Sc",
  "Ti",
  "V",
  "Cr",
  "Mn",
  "Fe",
  "Co",
  "Ni",
  "Cu",
  "Zn",
  "Ga",
  "Ge",
  "As",
  "Se",
  "Br",
  "Kr",
  "Rb",
  "Sr",
  "Y",
  "Zr",
  "Nb",
  "Mo",
  "Tc",
  "Ru",
  "Rh",
  "Pd",
  "Ag",
  "Cd",
  "In",
  "Sn",
  "Sb",
  "Te",
  "I",
  "Xe",
  "Cs",
  "Ba",
  "La",
  "Ce",
  "Pr",
  "Nd",
  "Pm",
  "Sm",
  "Eu",
  "Gd",
  "Tb",
  "Dy",
  "Ho",
  "Er",
  "Tm",
  "Yb",
  "Lu",
  "Hf",
  "Ta",
  "W",
  "Re",
  "Os",
  "Ir",
  "Pt",
  "Au",
  "Hg",
  "Tl",
  "Pb",
  "Bi",
  "Po",
  "At",
  "Rn",
  "Fr",
  "Ra",
  "Ac",
  "Th",
  "Pa",
  "U",
  "Np",
  "Pu",
  "Am",
  "Cm",
  "Bk",
  "Cf",
  "Es",
  "Fm",
  "Md",
  "No",
  "Lr",
  "Rf",
  "Db",
  "Sg",
  "Bh",
  "Hs",
  "Mt",
  "Ds",
  "Rg",
  "Cn",
  "Nh",
  "Fl",
  "Mc",
  "Lv",
  "Ts",
  "Og",
];

export const VALID_ELEMENT_SYMBOLS: ReadonlySet<string> = new Set(ATOMIC_NUMBER_TO_SYMBOL.filter((s) => s.length > 0));

export const STANDARD_ATOMIC_WEIGHTS: Readonly<Record<string, number>> = {
  H: 1.008,
  He: 4.0026,
  Li: 6.94,
  Be: 9.0122,
  B: 10.81,
  C: 12.011,
  N: 14.007,
  O: 15.999,
  F: 18.998,
  Ne: 20.18,
  Na: 22.99,
  Mg: 24.305,
  Al: 26.982,
  Si: 28.085,
  P: 30.974,
  S: 32.06,
  Cl: 35.45,
  Ar: 39.948,
  K: 39.098,
  Ca: 40.078,
  Sc: 44.956,
  Ti: 47.867,
  V: 50.942,
  Cr: 51.996,
  Mn: 54.938,
  Fe: 55.845,
  Co: 58.933,
  Ni: 58.693,
  Cu: 63.546,
  Zn: 65.38,
  Ga: 69.723,
  Ge: 72.63,
  As: 74.922,
  Se: 78.971,
  Br: 79.904,
  Kr: 83.798,
  Rb: 85.468,
  Sr: 87.62,
  Y: 88.906,
  Zr: 91.224,
  Nb: 92.906,
  Mo: 95.95,
  Ru: 101.07,
  Rh: 102.91,
  Pd: 106.42,
  Ag: 107.87,
  Cd: 112.41,
  In: 114.82,
  Sn: 118.71,
  Sb: 121.76,
  Te: 127.6,
  I: 126.9,
  Xe: 131.29,
  Cs: 132.91,
  Ba: 137.33,
  Pt: 195.08,
  Au: 196.97,
  Hg: 200.59,
  Pb: 207.2,
  Bi: 208.98,
  U: 238.03,
};

function parseHillFormula(formula: string): { counts: InchiFormulaCounts; valid: boolean } {
  const counts: InchiFormulaCounts = {};
  if (!formula || formula.trim().length === 0) {
    return { counts, valid: false };
  }

  const components = formula.split(".");
  for (const rawComp of components) {
    if (!rawComp) return { counts, valid: false };
    let i = 0;
    let mult = 1;
    const leadMatch = rawComp.match(/^(\d+)/);
    if (leadMatch && leadMatch[1]) {
      mult = Number(leadMatch[1]);
      if (!Number.isFinite(mult) || mult <= 0) return { counts, valid: false };
      i = leadMatch[1].length;
    }

    if (i >= rawComp.length) return { counts, valid: false };

    while (i < rawComp.length) {
      const ch = rawComp[i];
      if (!ch || ch < "A" || ch > "Z") {
        return { counts, valid: false };
      }
      let elem = ch;
      i++;
      const next = rawComp[i];
      if (next && next >= "a" && next <= "z") {
        elem += next;
        i++;
      }
      if (!VALID_ELEMENT_SYMBOLS.has(elem)) {
        return { counts, valid: false };
      }

      let countStr = "";
      while (i < rawComp.length) {
        const d = rawComp[i];
        if (!d || d < "0" || d > "9") break;
        countStr += d;
        i++;
      }
      const atomCount = countStr.length > 0 ? Number(countStr) : 1;
      if (!Number.isFinite(atomCount) || atomCount <= 0) {
        return { counts, valid: false };
      }
      counts[elem] = (counts[elem] ?? 0) + mult * atomCount;
    }
  }

  return { counts, valid: Object.keys(counts).length > 0 };
}

function parseInchiSignedSum(layerValue: string): number {
  let total = 0;
  for (const part of layerValue.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const multMatch = trimmed.match(/^(\d+)\*([+-]?\d+)$/);
    if (multMatch && multMatch[1] && multMatch[2]) {
      total += Number(multMatch[1]) * Number(multMatch[2]);
    } else {
      const val = Number(trimmed);
      if (Number.isFinite(val)) total += val;
    }
  }
  return total;
}

function parseInchiRecord(token: string, name: string | undefined, range: InchiRange): InchiRecord {
  const slashIdx = token.indexOf("/");
  const prefix = slashIdx >= 0 ? token.slice(0, slashIdx) : token;
  const version = prefix.startsWith("InChI=") ? prefix.slice("InChI=".length) : "";
  const isStandard = version === "1S";
  const hasFormulaSeparator = slashIdx >= 0;

  const rest = slashIdx >= 0 ? token.slice(slashIdx + 1) : "";
  const segments = hasFormulaSeparator ? rest.split("/") : [];
  const formula = segments[0] ?? "";

  const parsedFormula = parseHillFormula(formula);
  const atomCounts: InchiFormulaCounts = { ...parsedFormula.counts };

  const layers: InchiLayer[] = [];
  let qCharge = 0;
  let protonBalance = 0;

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i] ?? "";
    if (!seg) continue;
    const layerPrefix = seg[0] ?? "";
    const value = seg.slice(1);
    layers.push({ prefix: layerPrefix, raw: seg, value });

    if (layerPrefix === "q") {
      qCharge += parseInchiSignedSum(value);
    } else if (layerPrefix === "p") {
      protonBalance += parseInchiSignedSum(value);
    }
  }

  if (protonBalance !== 0) {
    const nextH = (atomCounts["H"] ?? 0) + protonBalance;
    if (nextH > 0) {
      atomCounts["H"] = nextH;
    } else {
      delete atomCounts["H"];
    }
  }

  return {
    kind: "inchi",
    raw: token,
    name,
    prefix,
    version,
    isStandard,
    hasFormulaSeparator,
    formula,
    formulaValid: parsedFormula.valid,
    atomCounts,
    formalCharge: qCharge + protonBalance,
    protonBalance,
    layers,
    range,
  };
}

function normalizeElementSymbol(raw: string): string {
  if (!raw) return raw;
  const first = raw[0]!.toUpperCase();
  const rest = raw.slice(1).toLowerCase();
  return first + rest;
}

function parseBracketAtom(inner: string, index: number, raw: string): SmartsAtomNode | null {
  let element = "";
  let atomicNumber: number | undefined;
  let aromatic = false;
  let formalCharge = 0;
  let implicitH = 0;
  let atomMap: number | undefined;

  const mapMatch = inner.match(/:(\d+)\s*$/);
  const body = mapMatch ? inner.slice(0, mapMatch.index) : inner;
  if (mapMatch && mapMatch[1]) {
    atomMap = Number(mapMatch[1]);
  }

  const noIso = body.replace(/^\d+/, "");

  const numMatch = noIso.match(/^#(\d+)/);
  if (numMatch && numMatch[1]) {
    const z = Number(numMatch[1]);
    atomicNumber = z;
    element = ATOMIC_NUMBER_TO_SYMBOL[z] ?? `#${z}`;
  } else {
    const elemMatch = noIso.match(/^(Cl|Br|Si|Se|As|Te|Na|Mg|Al|Ca|Fe|Cu|Zn|Mn|Co|Ni|[BCNOPSFIbcnops*])/);
    if (elemMatch && elemMatch[1]) {
      const sym = elemMatch[1];
      aromatic = sym === sym.toLowerCase() && sym !== "*";
      element = sym === "*" ? "*" : normalizeElementSymbol(sym);
    }
  }

  const hMatch = noIso.match(/H(\d*)/);
  if (hMatch) {
    implicitH = hMatch[1] ? Number(hMatch[1]) : 1;
  }

  const chargeMatch = noIso.match(/([+-])(\d*|[+-]*)/);
  if (chargeMatch && chargeMatch[1]) {
    const sign = chargeMatch[1] === "+" ? 1 : -1;
    const tail = chargeMatch[2] ?? "";
    if (!tail) {
      formalCharge = sign;
    } else if (/^\d+$/.test(tail)) {
      formalCharge = sign * Number(tail);
    } else {
      formalCharge = sign * (1 + tail.length);
    }
  }

  if (!element) {
    return null;
  }

  return {
    index,
    element,
    atomicNumber,
    aromatic,
    formalCharge,
    implicitH,
    atomMap,
    raw,
  };
}

export function parseSmartsPattern(pattern: string, range: InchiRange, name?: string | undefined): SmartsRecord {
  const atoms: SmartsAtomNode[] = [];
  const atomCounts: InchiFormulaCounts = {};
  let formalCharge = 0;

  let bracketDepth = 0;
  let parenDepth = 0;
  let unbalancedBrackets = false;
  let unbalancedParens = false;
  const openRings = new Set<number>();
  const unclosedRingsSet = new Set<number>();

  let i = 0;
  const n = pattern.length;
  while (i < n) {
    const ch = pattern[i]!;

    if (ch === "[") {
      bracketDepth++;
      const start = i;
      i++;
      let innerDepth = 1;
      while (i < n && innerDepth > 0) {
        if (pattern[i] === "[") innerDepth++;
        else if (pattern[i] === "]") innerDepth--;
        i++;
      }
      if (innerDepth > 0) {
        unbalancedBrackets = true;
        break;
      }
      bracketDepth--;
      const raw = pattern.slice(start, i);
      const inner = raw.slice(1, -1);
      const atom = parseBracketAtom(inner, atoms.length, raw);
      if (atom) {
        atoms.push(atom);
        if (atom.element !== "*") {
          atomCounts[atom.element] = (atomCounts[atom.element] ?? 0) + 1;
        }
        if (atom.implicitH > 0) {
          atomCounts["H"] = (atomCounts["H"] ?? 0) + atom.implicitH;
        }
        formalCharge += atom.formalCharge;
      }
      continue;
    }

    if (ch === "]") {
      unbalancedBrackets = true;
      i++;
      continue;
    }

    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }

    if (ch === ")") {
      if (parenDepth === 0) {
        unbalancedParens = true;
      } else {
        parenDepth--;
      }
      i++;
      continue;
    }

    if (ch === ".") {
      for (const r of openRings) unclosedRingsSet.add(r);
      openRings.clear();
      i++;
      continue;
    }

    if (ch === "%" && i + 2 < n && /\d/.test(pattern[i + 1]!) && /\d/.test(pattern[i + 2]!)) {
      const ringNum = Number(pattern.slice(i + 1, i + 3));
      if (openRings.has(ringNum)) openRings.delete(ringNum);
      else openRings.add(ringNum);
      i += 3;
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      const ringNum = Number(ch);
      if (openRings.has(ringNum)) openRings.delete(ringNum);
      else openRings.add(ringNum);
      i++;
      continue;
    }

    if ((ch === "C" && pattern[i + 1] === "l") || (ch === "B" && pattern[i + 1] === "r")) {
      const elem = pattern.slice(i, i + 2);
      atoms.push({
        index: atoms.length,
        element: elem,
        aromatic: false,
        formalCharge: 0,
        implicitH: 0,
        raw: elem,
      });
      atomCounts[elem] = (atomCounts[elem] ?? 0) + 1;
      i += 2;
      continue;
    }

    if ("BCNOPSFIbcnops".includes(ch)) {
      const aromatic = ch === ch.toLowerCase();
      const elem = ch.toUpperCase();
      atoms.push({
        index: atoms.length,
        element: elem,
        aromatic,
        formalCharge: 0,
        implicitH: 0,
        raw: ch,
      });
      atomCounts[elem] = (atomCounts[elem] ?? 0) + 1;
      i++;
      continue;
    }

    i++;
  }

  if (bracketDepth !== 0) unbalancedBrackets = true;
  if (parenDepth !== 0) unbalancedParens = true;
  for (const r of openRings) unclosedRingsSet.add(r);

  return {
    kind: "smarts",
    raw: pattern,
    name,
    pattern,
    atoms,
    atomCounts,
    formalCharge,
    unbalancedBrackets,
    unbalancedParens,
    unclosedRings: Array.from(unclosedRingsSet).sort((a, b) => a - b),
    range,
  };
}

function splitReactionSmirks(
  pattern: string,
): { reactants: string; agents?: string | undefined; products: string } | null {
  const dblIdx = pattern.indexOf(">>");
  if (dblIdx >= 0) {
    return {
      reactants: pattern.slice(0, dblIdx),
      products: pattern.slice(dblIdx + 2),
    };
  }
  const firstGt = pattern.indexOf(">");
  if (firstGt >= 0) {
    const secondGt = pattern.indexOf(">", firstGt + 1);
    if (secondGt >= 0) {
      return {
        reactants: pattern.slice(0, firstGt),
        agents: pattern.slice(firstGt + 1, secondGt),
        products: pattern.slice(secondGt + 1),
      };
    }
    return {
      reactants: pattern.slice(0, firstGt),
      products: pattern.slice(firstGt + 1),
    };
  }
  return null;
}

export function parseInchiText(source: string, sourceFile?: string): InchiDocument {
  const doc: InchiDocument = {
    sourceFile,
    entries: [],
    inchis: [],
    smarts: [],
    smirks: [],
    inchiKeys: [],
  };

  const rawLines = source.split(/\r?\n/);
  let offset = 0;
  let lastInchi: InchiRecord | undefined;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx] ?? "";
    const lineStartOffset = offset;
    offset += rawLine.length + 1;

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) {
      continue;
    }

    const firstNonWs = rawLine.search(/\S/);
    const startCol = firstNonWs >= 0 ? firstNonWs + 1 : 1;
    const trimmedEnd = rawLine.trimEnd();
    const range: InchiRange = {
      startLine: lineIdx + 1,
      startColumn: startCol,
      endLine: lineIdx + 1,
      endColumn: Math.max(startCol + 1, trimmedEnd.length + 1),
      startOffset: lineStartOffset + (startCol - 1),
      endOffset: lineStartOffset + trimmedEnd.length,
    };

    const commentIdx = trimmed.indexOf(" //");
    const effective = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
    if (!effective) continue;

    const wsMatch = effective.match(/^(\S+)(?:\s+(.+))?$/);
    const primary = wsMatch?.[1] ?? effective;
    const label = wsMatch?.[2]?.trim();

    if (primary.startsWith("InChIKey=")) {
      const key = primary.slice("InChIKey=".length);
      doc.inchiKeys.push(key);
      if (lastInchi) {
        lastInchi.inchiKey = key;
      }
      continue;
    }

    if (primary.startsWith("AuxInfo=")) {
      if (lastInchi) {
        lastInchi.auxInfo = effective;
      }
      continue;
    }

    if (primary.startsWith("InChI=") || primary.toLowerCase().startsWith("inchi=")) {
      const rec = parseInchiRecord(primary, label, range);
      doc.entries.push(rec);
      doc.inchis.push(rec);
      lastInchi = rec;
      continue;
    }

    if (primary.includes(">")) {
      const parts = splitReactionSmirks(primary);
      if (parts) {
        const reactants = parseSmartsPattern(parts.reactants, range, label);
        const agents = parts.agents !== undefined ? parseSmartsPattern(parts.agents, range) : undefined;
        const products = parseSmartsPattern(parts.products, range);

        const atomMapSet = new Set<number>();
        for (const a of reactants.atoms) {
          if (a.atomMap !== undefined) atomMapSet.add(a.atomMap);
        }
        for (const a of products.atoms) {
          if (a.atomMap !== undefined) atomMapSet.add(a.atomMap);
        }

        const smirksRec: SmirksRecord = {
          kind: "smirks",
          raw: primary,
          name: label,
          reactantsRaw: parts.reactants,
          agentsRaw: parts.agents,
          productsRaw: parts.products,
          reactants,
          agents,
          products,
          atomMapIds: Array.from(atomMapSet).sort((a, b) => a - b),
          atomCounts: { ...reactants.atomCounts },
          formalCharge: reactants.formalCharge,
          range,
        };
        doc.entries.push(smirksRec);
        doc.smirks.push(smirksRec);
        lastInchi = undefined;
        continue;
      }
    }

    const smartsRec = parseSmartsPattern(primary, range, label);
    doc.entries.push(smartsRec);
    doc.smarts.push(smartsRec);
    lastInchi = undefined;
  }

  return doc;
}
