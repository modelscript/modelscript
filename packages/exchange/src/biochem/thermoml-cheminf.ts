// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Chemical Engineering, Thermo, Cheminformatics, Atomistic/DFT & Safety Formats:
 *  - ThermoML (IUPAC XML) experimental thermophysical data parser
 *  - Reaction SMILES (>>), MDL RXN (V2000), InChI, and reaction atom-balance checker
 *  - AVEVA PRO/II (.inp) and Pyomo/IDAES equation-oriented extractor
 *  - GROMACS (.mdp, .gro), VASP (INCAR, POSCAR), and Quantum ESPRESSO parsers & validator
 *  - Darcy-Weisbach/Haaland plant piping hydraulics & Pasquill-Gifford Gaussian plume dispersion
 */

import { extractFirstElementText, extractXmlElements } from "./xml-utils.js";

// ── ThermoML (IUPAC XML) ────────────────────────────────────────────────

export interface ThermoMlDataPoint {
  temperatureK?: number;
  pressureKPa?: number;
  moleFraction?: number[];
  value: number;
  uncertainty?: number;
}

export interface ThermoMlDocument {
  compounds: Array<{ name: string; formula?: string; inchi?: string }>;
  properties: Array<{ propertyName: string; units: string; dataPoints: ThermoMlDataPoint[] }>;
}

export function parseThermoMl(xml: string): ThermoMlDocument {
  const compounds = extractXmlElements(xml, "Compound").map((cEl) => {
    const name = extractFirstElementText(cEl.body, "sCommonName") ?? "Compound";
    const formula = extractFirstElementText(cEl.body, "sFormulaMolec");
    const inchi = extractFirstElementText(cEl.body, "sStandardInChI");
    return { name, ...(formula ? { formula } : {}), ...(inchi ? { inchi } : {}) };
  });

  const properties = extractXmlElements(xml, "PureOrMixtureData").map((pEl) => {
    const propertyName = extractFirstElementText(pEl.body, "ePropName") ?? "Property";
    const units = extractFirstElementText(pEl.body, "eMethodName") ?? "SI";
    const dataPoints: ThermoMlDataPoint[] = extractXmlElements(pEl.body, "NumValues").map((nvEl) => {
      let temperatureK: number | undefined;
      let pressureKPa: number | undefined;
      for (const vv of extractXmlElements(nvEl.body, "VariableValue")) {
        const val = Number(extractFirstElementText(vv.body, "nVarValue") ?? NaN);
        const varNum = extractFirstElementText(vv.body, "nVarNumber");
        if (varNum === "1" && Number.isFinite(val)) temperatureK = val;
        if (varNum === "2" && Number.isFinite(val)) pressureKPa = val;
      }
      const pv = extractXmlElements(nvEl.body, "PropertyValue")[0];
      const value = Number(extractFirstElementText(pv?.body ?? "", "nPropValue") ?? 0);
      const uncTxt = extractFirstElementText(pv?.body ?? "", "nCombUncertAssessNum");
      const uncertainty = uncTxt !== undefined ? Number(uncTxt) : undefined;
      return {
        ...(temperatureK !== undefined ? { temperatureK } : {}),
        ...(pressureKPa !== undefined ? { pressureKPa } : {}),
        value,
        ...(uncertainty !== undefined && Number.isFinite(uncertainty) ? { uncertainty } : {}),
      };
    });
    return { propertyName, units, dataPoints };
  });

  return { compounds, properties };
}

// ── Cheminformatics: Reaction SMILES, MDL RXN, InChI & Balance ──────────

export interface ParsedReaction {
  reactants: string[];
  agents: string[];
  products: string[];
}

export function parseReactionSmiles(rxnSmiles: string): ParsedReaction {
  const parts = rxnSmiles.trim().split(">");
  const splitSide = (s: string) =>
    s
      .split(".")
      .map((t) => t.trim())
      .filter(Boolean);
  if (parts.length === 3) {
    return { reactants: splitSide(parts[0]!), agents: splitSide(parts[1]!), products: splitSide(parts[2]!) };
  }
  return { reactants: splitSide(parts[0] ?? ""), agents: [], products: splitSide(parts[1] ?? "") };
}

export function parseMdlRxn(rxnText: string): {
  title: string;
  reactantCount: number;
  productCount: number;
  molBlocks: string[];
} {
  const lines = rxnText.replace(/\r\n/g, "\n").split("\n");
  const title = lines[1]?.trim() ?? "RXN";
  const countsLine = lines[4]?.trim() ?? "0 0";
  const parts = countsLine.split(/\s+/).map(Number);
  const molBlocks = rxnText
    .split("$MOL")
    .slice(1)
    .map((b) => b.trim());
  return {
    title,
    reactantCount: parts[0] ?? 0,
    productCount: parts[1] ?? 0,
    molBlocks,
  };
}

export function parseInChI(inchi: string): {
  version: string;
  formula: string;
  layers: Record<string, string>;
} {
  const trimmed = inchi.trim().replace(/^InChI=/i, "");
  const parts = trimmed.split("/");
  const version = parts[0] ?? "1S";
  const formula = parts[1] ?? "";
  const layers: Record<string, string> = {};
  for (const p of parts.slice(2)) {
    if (p.length > 0) layers[p[0]!] = p.slice(1);
  }
  return { version, formula, layers };
}

function countFormulaAtoms(formula: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const re = /([A-Z][a-z]?)(\d*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(formula)) !== null) {
    const el = m[1]!;
    const n = m[2] ? Number(m[2]) : 1;
    counts[el] = (counts[el] ?? 0) + n;
  }
  return counts;
}

export function checkReactionAtomBalance(
  reactantFormulas: readonly string[],
  productFormulas: readonly string[],
): { balanced: boolean; residual: Record<string, number> } {
  const residual: Record<string, number> = {};
  for (const f of reactantFormulas) {
    for (const [el, cnt] of Object.entries(countFormulaAtoms(f))) {
      residual[el] = (residual[el] ?? 0) - cnt;
    }
  }
  for (const f of productFormulas) {
    for (const [el, cnt] of Object.entries(countFormulaAtoms(f))) {
      residual[el] = (residual[el] ?? 0) + cnt;
    }
  }
  const balanced = Object.values(residual).every((v) => v === 0);
  return { balanced, residual };
}

// ── AVEVA PRO/II & Pyomo/IDAES ──────────────────────────────────────────

export function parsePro2Input(inpText: string): {
  components: string[];
  thermoMethods: string[];
  streams: string[];
  unitOps: Array<{ kind: string; name: string }>;
} {
  const components: string[] = [];
  const thermoMethods: string[] = [];
  const streams: string[] = [];
  const unitOps: Array<{ kind: string; name: string }> = [];

  for (const raw of inpText.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/\$.*$/, "").trim();
    if (!line) continue;
    const compM = /^COMPID\s+(.+)$/i.exec(line);
    if (compM)
      components.push(
        ...compM[1]!
          .split(/[,\s]+/)
          .map((s) => s.replace(/^\d+\s*,\s*/, ""))
          .filter(Boolean),
      );
    const thM = /^METHOD\s+SYSTEM=(\S+)/i.exec(line);
    if (thM) thermoMethods.push(thM[1]!);
    const stM = /^STREAM\s+PROP\s+STREAM=(\S+)/i.exec(line);
    if (stM) streams.push(stM[1]!);
    const uM = /^(FLASH|COLUMN|HX|PUMP|COMPRESSOR|MIXER|SPLITTER|REACTOR)\s+UID=(\S+)/i.exec(line);
    if (uM) unitOps.push({ kind: uM[1]!.toUpperCase(), name: uM[2]! });
  }
  return { components, thermoMethods, streams, unitOps };
}

export function parsePyomoIdaesModel(pySource: string): {
  variables: string[];
  parameters: string[];
  constraints: string[];
  objectives: string[];
  unitModels: string[];
} {
  const matchNames = (re: RegExp) => {
    const out: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(pySource)) !== null) out.push(m[1]!);
    return out;
  };
  return {
    variables: matchNames(/\b(?:m|model)\.([A-Za-z_]\w*)\s*=\s*(?:pyo\.)?Var\b/g),
    parameters: matchNames(/\b(?:m|model)\.([A-Za-z_]\w*)\s*=\s*(?:pyo\.)?Param\b/g),
    constraints: matchNames(/\b(?:m|model)\.([A-Za-z_]\w*)\s*=\s*(?:pyo\.)?Constraint\b/g),
    objectives: matchNames(/\b(?:m|model)\.([A-Za-z_]\w*)\s*=\s*(?:pyo\.)?Objective\b/g),
    unitModels: matchNames(/\b(?:m|model)\.fs\.([A-Za-z_]\w*)\s*=\s*[A-Z]\w+\(/g),
  };
}

// ── GROMACS, VASP, Quantum ESPRESSO ─────────────────────────────────────

export function parseGromacsMdp(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/;.*$/, "").trim();
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim();
  }
  return out;
}

export function parseGromacsGro(text: string): {
  title: string;
  atoms: Array<{ resId: number; resName: string; atomName: string; atomId: number; x: number; y: number; z: number }>;
  box: [number, number, number];
} {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const title = lines[0]?.trim() ?? "";
  const count = Number(lines[1]?.trim() ?? 0);
  const atoms: Array<{
    resId: number;
    resName: string;
    atomName: string;
    atomId: number;
    x: number;
    y: number;
    z: number;
  }> = [];
  for (let i = 2; i < 2 + count && i < lines.length; i++) {
    const p = lines[i]!.trim().split(/\s+/);
    if (p.length >= 6) {
      atoms.push({
        resId: Number(p[0]!.replace(/\D.*$/, "")) || 1,
        resName: p[0]!.replace(/^\d+/, "") || "MOL",
        atomName: p[1]!,
        atomId: Number(p[2]),
        x: Number(p[3]),
        y: Number(p[4]),
        z: Number(p[5]),
      });
    }
  }
  const boxParts = (lines[2 + count] ?? "1 1 1").trim().split(/\s+/).map(Number);
  return { title, atoms, box: [boxParts[0] ?? 1, boxParts[1] ?? 1, boxParts[2] ?? 1] };
}

export interface VaspPoscar {
  comment: string;
  scale: number;
  lattice: [[number, number, number], [number, number, number], [number, number, number]];
  species: string[];
  counts: number[];
  coordinateMode: "Direct" | "Cartesian";
  positions: Array<[number, number, number]>;
}

export function parseVaspPoscar(text: string): VaspPoscar {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim());
  const comment = lines[0] ?? "";
  const scale = Number(lines[1] ?? 1);
  const vec = (idx: number): [number, number, number] => {
    const p = (lines[idx] ?? "1 0 0").split(/\s+/).map(Number);
    return [p[0]! * scale, p[1]! * scale, p[2]! * scale];
  };
  const lattice: VaspPoscar["lattice"] = [vec(2), vec(3), vec(4)];
  const species = (lines[5] ?? "").split(/\s+/).filter(Boolean);
  const counts = (lines[6] ?? "").split(/\s+/).filter(Boolean).map(Number);
  const modeLine = lines[7] ?? "Direct";
  const coordinateMode =
    modeLine.toLowerCase().startsWith("c") || modeLine.toLowerCase().startsWith("k") ? "Cartesian" : "Direct";
  const total = counts.reduce((s, c) => s + c, 0);
  const positions: Array<[number, number, number]> = [];
  for (let i = 8; i < 8 + total && i < lines.length; i++) {
    const p = lines[i]!.split(/\s+/).map(Number);
    positions.push([p[0] ?? 0, p[1] ?? 0, p[2] ?? 0]);
  }
  return { comment, scale, lattice, species, counts, coordinateMode, positions };
}

export function parseVaspIncar(text: string): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/[#!;].*$/, "").trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().toUpperCase();
    const v = line.slice(eq + 1).trim();
    if (v === ".TRUE.") out[k] = true;
    else if (v === ".FALSE.") out[k] = false;
    else if (v !== "" && Number.isFinite(Number(v))) out[k] = Number(v);
    else out[k] = v;
  }
  return out;
}

export function parseQuantumEspressoInput(text: string): {
  namelists: Record<string, Record<string, string | number>>;
  speciesCount: number;
  atomCount: number;
} {
  const namelists: Record<string, Record<string, string | number>> = Object.create(null) as Record<
    string,
    Record<string, string | number>
  >;
  let current = "";
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/!.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("&")) {
      const nextGroup = line.slice(1).trim().toUpperCase();
      if (nextGroup === "__PROTO__" || nextGroup === "CONSTRUCTOR" || nextGroup === "PROTOTYPE") {
        current = "";
        continue;
      }
      current = nextGroup;
      namelists[current] = Object.create(null) as Record<string, string | number>;
      continue;
    }
    if (line === "/") {
      current = "";
      continue;
    }
    if (current) {
      for (const pair of line
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        const eq = pair.indexOf("=");
        if (eq > 0) {
          const k = pair.slice(0, eq).trim().toLowerCase();
          if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
          const v = pair
            .slice(eq + 1)
            .trim()
            .replace(/^['"]|['"]$/g, "");
          const n = Number(v);
          namelists[current]![k] = v !== "" && Number.isFinite(n) ? n : v;
        }
      }
    }
  }
  const sys = namelists["SYSTEM"] ?? {};
  return {
    namelists,
    speciesCount: Number(sys["ntyp"] ?? 0),
    atomCount: Number(sys["nat"] ?? 0),
  };
}

export function validateAtomisticSetup(opts: {
  poscar?: VaspPoscar;
  incar?: Record<string, string | number | boolean>;
  mdp?: Record<string, string>;
}): { valid: boolean; cellVolumeA3: number; warnings: string[] } {
  const warnings: string[] = [];
  let cellVolumeA3 = 0;

  if (opts.poscar) {
    const [a, b, c] = opts.poscar.lattice;
    cellVolumeA3 = Math.abs(
      a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]),
    );
    if (cellVolumeA3 <= 1e-6) warnings.push("Degenerate POSCAR lattice with near-zero cell volume.");
  }
  if (opts.incar && typeof opts.incar["ENCUT"] === "number" && opts.incar["ENCUT"] < 250) {
    warnings.push(`Low plane-wave cutoff ENCUT=${opts.incar["ENCUT"]} eV (< 250 eV).`);
  }
  if (opts.mdp && opts.mdp["dt"] && Number(opts.mdp["dt"]) > 0.004) {
    warnings.push(`GROMACS timestep dt=${opts.mdp["dt"]} ps exceeds 0.004 ps.`);
  }

  return { valid: cellVolumeA3 >= 0 && warnings.length === 0, cellVolumeA3, warnings };
}

// ── Plant Hydraulics & Consequence Dispersion ───────────────────────────

/**
 * Darcy-Weisbach pressure drop using the explicit Haaland friction factor correlation.
 */
export function computePipePressureDrop(params: {
  lengthM: number;
  diameterM: number;
  velocityMS: number;
  densityKgM3: number;
  viscosityPaS: number;
  roughnessM?: number;
}): { reynolds: number; frictionFactor: number; pressureDropPa: number } {
  const { lengthM, diameterM, velocityMS, densityKgM3, viscosityPaS } = params;
  const eps = params.roughnessM ?? 4.5e-5;
  const re = (densityKgM3 * Math.abs(velocityMS) * diameterM) / Math.max(1e-12, viscosityPaS);
  let f: number;
  if (re < 2300) {
    f = re > 1e-6 ? 64 / re : 0;
  } else {
    const term = Math.pow(eps / (3.7 * diameterM), 1.11) + 6.9 / re;
    const invSqrtF = -1.8 * Math.log10(term);
    f = 1 / (invSqrtF * invSqrtF);
  }
  const dp = f * (lengthM / diameterM) * 0.5 * densityKgM3 * velocityMS * velocityMS;
  return { reynolds: re, frictionFactor: f, pressureDropPa: dp };
}

/**
 * Pasquill-Gifford steady-state Gaussian plume ground-level dispersion concentration (kg/m^3).
 */
export function computeGaussianPlumeConcentration(params: {
  releaseRateKgS: number;
  windSpeedMS: number;
  downwindM: number;
  crosswindM?: number;
  stackHeightM?: number;
  stabilityClass?: "A" | "B" | "C" | "D" | "E" | "F";
}): { sigmaYM: number; sigmaZM: number; concentrationKgM3: number } {
  const x = Math.max(1, params.downwindM);
  const y = params.crosswindM ?? 0;
  const H = params.stackHeightM ?? 0;
  const u = Math.max(0.5, params.windSpeedMS);
  const cls = params.stabilityClass ?? "D";
  const coeffs: Record<string, [number, number]> = {
    A: [0.22, 0.2],
    B: [0.16, 0.12],
    C: [0.11, 0.08],
    D: [0.08, 0.06],
    E: [0.06, 0.03],
    F: [0.04, 0.016],
  };
  const [ay, az] = coeffs[cls]!;
  const sigmaYM = ay * x * Math.pow(1 + 0.0001 * x, -0.5);
  const sigmaZM = az * x * Math.pow(1 + 0.0002 * x, -0.5);
  const conc =
    (params.releaseRateKgS / (Math.PI * u * sigmaYM * sigmaZM)) *
    Math.exp(-0.5 * Math.pow(y / sigmaYM, 2)) *
    Math.exp(-0.5 * Math.pow(H / sigmaZM, 2));
  return { sigmaYM, sigmaZM, concentrationKgM3: conc };
}
