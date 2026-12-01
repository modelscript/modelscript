// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Direct Linear-Memory `DAEBuilder` Lowering.
 *
 * Lowers a parsed KiCad `.kicad_sch` schematic directly into ModelScript's
 * zero-GC WebAssembly linear-memory `DAEBuilder` using Modified Nodal Analysis
 * (MNA) conservation equations for resistors, capacitors, inductors, and DC
 * voltage/current sources.
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  StringInterner,
  Variability,
  VarType,
} from "@modelscript/runtime";
import { extractBoardParasitics } from "../parasitics.js";
import { extractSchematicNetlist, type SchematicNetlistResult } from "../schematic-netlist.js";
import type {
  KiCadBoard,
  KiCadDiagnostic,
  KiCadSchematic,
  KiCadSymbolInstance,
  KiCadSymbolPinInstance,
} from "../types.js";

export {
  buildKiCadBoardAcSweep,
  buildKiCadBoardSiPiSpice,
  computeKiCadThermalIrOverlay,
  listKiCadSimulatableNets,
  type KiCadBoardAcOptions,
  type KiCadBoardAcResult,
  type KiCadBoardSiPiOptions,
  type KiCadBoardSiPiResult,
  type KiCadNetThermalIrMetrics,
  type KiCadSimNetSummary,
  type KiCadThermalIrOptions,
} from "./pcb-si-sim.js";

export interface KiCadDaeOptions {
  /** Override ground net name (defaults to auto-detecting GND / 0 / VSS / AGND / DGND). */
  groundNet?: string;
  /**
   * When true in `lowerKiCadSchematicWithParasitics()`, emit coupled RLGC trace
   * branch current (`i_trace_<id>`), intermediate voltage (`v_trace_<id>`), and
   * differential MNA equations for every matching non-ground parasitic net.
   */
  injectTraceEquations?: boolean | undefined;
}

export interface KiCadSpiceExportOptions {
  /** Optional paired `.kicad_pcb` board whose extracted trace RLGC parasitics will be spliced into matching nets. */
  board?: KiCadBoard | undefined;
  /** Optional map of SPICE library path/filename -> `.lib`/`.mod` contents to inline `.MODEL`/`.SUBCKT` definitions. */
  libraries?: Record<string, string> | undefined;
  /** Emit `.INCLUDE "<Sim.Library>"` directives when library source text is not provided in `libraries`. */
  emitIncludeDirectives?: boolean | undefined;
  /** Emit a `.TRAN` analysis directive instead of `.OP` only. */
  transient?: boolean | undefined;
  /** Convert pure DC voltage sources to a fast turn-on step (`PULSE`) for transient settling/ringing visibility. */
  stepSources?: boolean | undefined;
  /** Transient stop time in seconds (default: `1e-3`). */
  stopTime?: number | undefined;
  /** Transient timestep in seconds (default: `stopTime / 200`). */
  tstep?: number | undefined;
}

export interface KiCadDaeResult {
  arena: DAEBuilder;
  interner: StringInterner;
  netlistResult: SchematicNetlistResult;
  groundNet: string;
  nodeCount: number;
  loweredComponentCount: number;
  diagnostics: KiCadDiagnostic[];
}

const SI_SUFFIX: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  µ: 1e-6,
  m: 1e-3,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  Meg: 1e6,
  MEG: 1e6,
  G: 1e9,
  T: 1e12,
};

/**
 * Parses engineering SI values commonly used in KiCad schematics
 * (e.g., `"10k"`, `"4.7k"`, `"100nF"`, `"10uH"`, `"5V"`, `"1Meg"`, `"4k7"`).
 */
export function parseEngineeringValue(raw: string): number | null {
  const cleaned = raw
    .trim()
    .replace(/(?:[Ωω]|Ohm|ohm|Hz|V|A|F|H)$/, "")
    .trim();
  if (!cleaned) return null;

  // European shorthand like 4k7, 2u2, 4R7, 2r2
  const euroMatch = /^(-?\d+)([fpnuµmkKMGT]|Meg|MEG|[Rr])(\d+)$/.exec(cleaned);
  if (euroMatch) {
    const sym = euroMatch[2]!;
    const scale = sym === "R" || sym === "r" ? 1 : (SI_SUFFIX[sym] ?? 1);
    return Number.parseFloat(`${euroMatch[1]}.${euroMatch[3]}`) * scale;
  }

  const m = /^(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(Meg|MEG|[fpnuµmkKMGT])?/.exec(cleaned);
  if (!m) return null;
  const num = Number.parseFloat(m[1]!);
  if (!Number.isFinite(num)) return null;
  const scale = m[2] ? (SI_SUFFIX[m[2]] ?? 1) : 1;
  return num * scale;
}

/**
 * Formats a KiCad component value into a SPICE-compatible value literal
 * (converting KiCad `10M` -> `10Meg`, `4k7` -> `4.7k`, `4R7` -> `4.7`, `100µF` -> `100u`).
 */
export function formatSpiceValue(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/(?:[Ωω]|Ohm|ohm|Hz|V|A|F|H)$/, "")
    .replace(/µ/g, "u")
    .trim();
  if (!cleaned) return "1k";

  const euroMatch = /^(-?\d+)([fpnumkKMGT]|Meg|MEG|[Rr])(\d+)$/.exec(cleaned);
  if (euroMatch) {
    const sym = euroMatch[2]!;
    if (sym === "R" || sym === "r") return `${euroMatch[1]}.${euroMatch[3]}`;
    const spSuffix = sym === "M" ? "Meg" : sym;
    return `${euroMatch[1]}.${euroMatch[3]}${spSuffix}`;
  }

  const m = /^(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(Meg|MEG|[fpnumkKMGT])?$/.exec(cleaned);
  if (m) {
    const suffix = m[2] === "M" ? "Meg" : (m[2] ?? "");
    return `${m[1]}${suffix}`;
  }
  return raw.trim() || "1k";
}

function resolveTwoPinOrder(
  sym: KiCadSymbolInstance,
  devKind: "R" | "C" | "L" | "V" | "I" | "D",
): [KiCadSymbolPinInstance, KiCadSymbolPinInstance] {
  const p0 = sym.pins[0]!;
  const p1 = sym.pins[1]!;
  if (devKind !== "D") return [p0, p1];

  if (sym.simPins) {
    const pinMap = new Map<string, string>();
    for (const tok of sym.simPins.split(/[\s,;]+/)) {
      const m = /^([^=]+)=([^=]+)$/.exec(tok.trim());
      if (m) pinMap.set(m[1]!.trim(), m[2]!.trim().toUpperCase());
    }
    const role0 = pinMap.get(p0.number);
    const role1 = pinMap.get(p1.number);
    if (
      (role0 === "K" || role0 === "CATHODE" || role0 === "2") &&
      (role1 === "A" || role1 === "ANODE" || role1 === "1")
    ) {
      return [p1, p0];
    }
    if (
      (role0 === "A" || role0 === "ANODE" || role0 === "1") &&
      (role1 === "K" || role1 === "CATHODE" || role1 === "2")
    ) {
      return [p0, p1];
    }
  }

  const n0 = p0.name.trim().toUpperCase();
  const n1 = p1.name.trim().toUpperCase();
  const isAnode = (n: string) => n === "A" || n === "ANODE" || n === "+";
  const isCathode = (n: string) => n === "K" || n === "CATHODE" || n === "-";
  if ((isCathode(n0) && isAnode(n1)) || (isCathode(n0) && !isAnode(n0)) || (isAnode(n1) && !isCathode(n1))) {
    return [p1, p0];
  }
  if (isAnode(n0) || isCathode(n1)) {
    return [p0, p1];
  }
  if (p0.number === "1" && p1.number === "2" && (n0 === "~" || n1 === "~")) {
    return [p1, p0];
  }
  return [p0, p1];
}

function sanitizeIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, "_");
}

type KiCadSpiceDeviceKind = "R" | "C" | "L" | "V" | "I" | "D" | "Q" | "M" | "J" | "X";

function classifyDevice(sym: KiCadSymbolInstance): KiCadSpiceDeviceKind | null {
  const sim = (sym.simDevice ?? "").toUpperCase();
  if (
    sim === "R" ||
    sim === "C" ||
    sim === "L" ||
    sim === "V" ||
    sim === "I" ||
    sim === "D" ||
    sim === "Q" ||
    sim === "M" ||
    sim === "J" ||
    sim === "X"
  ) {
    return sim;
  }
  if (sim === "VDC" || sim === "VSOURCE") return "V";
  if (sim === "IDC" || sim === "ISOURCE") return "I";
  if (sim === "BJT" || sim === "NPN" || sim === "PNP") return "Q";
  if (sim === "MOSFET" || sim === "NMOS" || sim === "PMOS") return "M";
  if (sim === "JFET" || sim === "NJF" || sim === "PJF") return "J";
  if (sim === "SUBCKT") return "X";

  const lib = sym.libId.toLowerCase();
  if (lib.endsWith(":r") || lib.includes("device:r_")) return "R";
  if (lib.endsWith(":c") || lib.includes("device:c_")) return "C";
  if (lib.endsWith(":l") || lib.includes("device:l_")) return "L";
  if (lib.endsWith(":d") || lib.includes("device:d_") || lib.includes("led")) return "D";
  if (lib.includes("vdc") || lib.includes("vsource")) return "V";
  if (lib.includes("idc") || lib.includes("isource")) return "I";
  if (lib.includes("transistor_bjt") || lib.includes(":q_") || lib.includes("npn") || lib.includes("pnp")) return "Q";
  if (lib.includes("transistor_fet") || lib.includes("nmos") || lib.includes("pmos") || lib.includes("mosfet"))
    return "M";
  if (lib.includes("jfet") || lib.includes("njf") || lib.includes("pjf")) return "J";

  if (sym.simName && sym.simLibrary) return "X";

  const prefix = sym.refDes.charAt(0).toUpperCase();
  if (
    prefix === "R" ||
    prefix === "C" ||
    prefix === "L" ||
    prefix === "V" ||
    prefix === "I" ||
    prefix === "D" ||
    prefix === "Q" ||
    prefix === "M" ||
    prefix === "J" ||
    prefix === "X"
  ) {
    return prefix;
  }
  return null;
}

function parseSimPinsMap(simPins: string | undefined): Map<string, string> {
  const pinMap = new Map<string, string>();
  if (!simPins) return pinMap;
  for (const tok of simPins.split(/[\s,;]+/)) {
    const m = /^([^=]+)=([^=]+)$/.exec(tok.trim());
    if (m) pinMap.set(m[1]!.trim(), m[2]!.trim().toUpperCase());
  }
  return pinMap;
}

function resolveMultiPinOrder(
  sym: KiCadSymbolInstance,
  roles: readonly string[],
  aliases: Record<string, readonly string[]>,
): KiCadSymbolPinInstance[] {
  const simPinMap = parseSimPinsMap(sym.simPins);
  const used = new Set<number>();
  const resolved: (KiCadSymbolPinInstance | undefined)[] = new Array(roles.length).fill(undefined);

  // 1. Match via Sim.Pins
  for (let ri = 0; ri < roles.length; ri++) {
    const role = roles[ri]!;
    const allowed = new Set([role, ...(aliases[role] ?? []), String(ri + 1)]);
    const idx = sym.pins.findIndex((p, i) => !used.has(i) && allowed.has(simPinMap.get(p.number) ?? ""));
    if (idx >= 0) {
      resolved[ri] = sym.pins[idx];
      used.add(idx);
    }
  }

  // 2. Match via pin names
  for (let ri = 0; ri < roles.length; ri++) {
    if (resolved[ri]) continue;
    const role = roles[ri]!;
    const allowed = new Set([role, ...(aliases[role] ?? [])]);
    const idx = sym.pins.findIndex((p, i) => !used.has(i) && allowed.has(p.name.trim().toUpperCase()));
    if (idx >= 0) {
      resolved[ri] = sym.pins[idx];
      used.add(idx);
    }
  }

  // 3. Fill remaining slots positionally
  for (let ri = 0; ri < roles.length; ri++) {
    if (resolved[ri]) continue;
    const idx = sym.pins.findIndex((_, i) => !used.has(i));
    if (idx >= 0) {
      resolved[ri] = sym.pins[idx];
      used.add(idx);
    }
  }

  return resolved.filter((p): p is KiCadSymbolPinInstance => p !== undefined);
}

function formatSourceFromSimParams(simParams: string | undefined, fallbackVal: number): string | null {
  if (!simParams || !simParams.trim()) return null;
  const raw = simParams.trim();
  const explicitFn = /\b(SIN|PULSE|PWL|EXP|SFFM)\s*\([^)]*\)/i.exec(raw);
  if (explicitFn) return explicitFn[0].toUpperCase();
  if (/^AC\s+/i.test(raw)) return `DC ${fallbackVal} ${raw.toUpperCase()}`;

  const kv = new Map<string, string>();
  const kvRe = /([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|([^\s,;]+))/g;
  let match: RegExpExecArray | null;
  while ((match = kvRe.exec(raw)) !== null) {
    kv.set(match[1]!.toLowerCase(), (match[2] ?? match[3] ?? "").trim());
  }
  const type = (kv.get("type") ?? "").toLowerCase();
  if (type === "sin") {
    const off = formatSpiceValue(kv.get("offset") ?? "0");
    const amp = formatSpiceValue(kv.get("amplitude") ?? kv.get("amp") ?? String(fallbackVal));
    const freq = formatSpiceValue(kv.get("freq") ?? kv.get("frequency") ?? "1k");
    const td = kv.get("td") ? ` ${formatSpiceValue(kv.get("td")!)}` : "";
    return `SIN(${off} ${amp} ${freq}${td})`;
  }
  if (type === "pulse") {
    const v1 = formatSpiceValue(kv.get("v1") ?? kv.get("low") ?? "0");
    const v2 = formatSpiceValue(kv.get("v2") ?? kv.get("high") ?? String(fallbackVal));
    const td = formatSpiceValue(kv.get("td") ?? "0");
    const tr = formatSpiceValue(kv.get("tr") ?? "1n");
    const tf = formatSpiceValue(kv.get("tf") ?? "1n");
    const pw = formatSpiceValue(kv.get("pw") ?? kv.get("width") ?? "1m");
    const per = formatSpiceValue(kv.get("per") ?? kv.get("period") ?? "2m");
    return `PULSE(${v1} ${v2} ${td} ${tr} ${tf} ${pw} ${per})`;
  }
  if (type === "dc" || type === "ac" || kv.has("ac") || kv.has("dc")) {
    const dcVal = formatSpiceValue(kv.get("dc") ?? String(fallbackVal));
    const acVal = kv.get("ac") ? ` AC ${formatSpiceValue(kv.get("ac")!)}` : type === "ac" ? " AC 1" : "";
    return `DC ${dcVal}${acVal}`;
  }
  return null;
}

function detectGroundNet(nets: string[], override?: string): string {
  if (override) return override;
  const candidates = ["GND", "0", "VSS", "AGND", "DGND", "GNDD", "GNDA"];
  for (const c of candidates) {
    const match = nets.find((n) => n.toUpperCase() === c);
    if (match) return match;
  }
  return nets[0] ?? "GND";
}

function buildKiCadDaeArena(
  sch: KiCadSchematic,
  options?: KiCadDaeOptions,
  board?: KiCadBoard,
): KiCadDaeResult & { parasiticNetCount: number } {
  const arena = new DAEBuilder();
  const interner = new StringInterner();
  const diagnostics: KiCadDiagnostic[] = [];
  const netlistResult = extractSchematicNetlist(sch);

  const netNames = netlistResult.netlist.nets.map((n) => n.id);
  const groundNet = detectGroundNet(netNames, options?.groundNet);

  const zeroExpr = arena.addRealLiteral(0.0);
  const nodeVarExpr = new Map<string, number>();
  const kclTerms = new Map<string, number[]>();

  // 1. Allocate node voltage variables
  for (const net of netNames) {
    const vName = `v_${sanitizeIdent(net)}`;
    const vNameId = interner.intern(vName);
    arena.addVariable(vNameId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
    const vExpr = arena.addExpression(ExprKind.Name, vNameId);
    nodeVarExpr.set(net, vExpr);
    kclTerms.set(net, []);
  }

  // Reference ground equation: v_GND = 0.0
  const gndExpr = nodeVarExpr.get(groundNet);
  if (gndExpr !== undefined) {
    arena.addEquation(EqKind.Simple, gndExpr, zeroExpr);
  }

  const addKcl = (net: string, expr: number) => {
    if (net === groundNet) return;
    kclTerms.get(net)?.push(expr);
  };

  let loweredComponentCount = 0;

  // 2. Lower 2-pin electrical primitives
  for (const sym of sch.symbols) {
    if (sym.refDes.startsWith("#PWR") || sym.refDes.startsWith("#FLG") || sym.libId.startsWith("power:")) {
      continue;
    }
    const devKind = classifyDevice(sym);
    if (!devKind || devKind === "Q" || devKind === "M" || devKind === "J" || devKind === "X") continue;
    if (sym.pins.length < 2) {
      diagnostics.push({
        code: "K5002",
        severity: "warning",
        message: `Component '${sym.refDes}' has fewer than 2 resolved pins; skipping DAE lowering.`,
      });
      continue;
    }

    const [pinP, pinN] = resolveTwoPinOrder(sym, devKind);
    const netP = netlistResult.pinNetMap.get(`${sym.refDes}.${pinP.number}`);
    const netN = netlistResult.pinNetMap.get(`${sym.refDes}.${pinN.number}`);
    if (!netP || !netN) continue;

    const vP = nodeVarExpr.get(netP) ?? zeroExpr;
    const vN = nodeVarExpr.get(netN) ?? zeroExpr;
    const val = devKind === "D" ? 1e-14 : parseEngineeringValue(sym.value);
    if (val === null) {
      diagnostics.push({
        code: "K5003",
        severity: "warning",
        message: `Component '${sym.refDes}' has non-numeric value '${sym.value}'; skipping DAE lowering.`,
      });
      continue;
    }

    const id = sanitizeIdent(sym.refDes);
    const iNameId = interner.intern(`i_${id}`);
    arena.addVariable(iNameId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
    const iExpr = arena.addExpression(ExprKind.Name, iNameId);
    const vDiff = arena.addBinaryExpr(BinOp.Sub, vP, vN);

    const pNameId = interner.intern(`${devKind}_${id}`);
    arena.addVariable(pNameId, VarType.Real, Variability.Parameter, Causality.Local, val, 0);
    const pExpr = arena.addExpression(ExprKind.Name, pNameId);

    switch (devKind) {
      case "R": {
        const rhs = arena.addBinaryExpr(BinOp.Mul, pExpr, iExpr);
        arena.addEquation(EqKind.Simple, vDiff, rhs);
        break;
      }
      case "C": {
        const vcNameId = interner.intern(`v_C_${id}`);
        arena.addVariable(vcNameId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
        const vcExpr = arena.addExpression(ExprKind.Name, vcNameId);
        arena.addEquation(EqKind.Simple, vcExpr, vDiff);
        const derVc = arena.addCallExpr("der", [vcExpr]);
        arena.addEquation(EqKind.Simple, iExpr, arena.addBinaryExpr(BinOp.Mul, pExpr, derVc));
        break;
      }
      case "L": {
        const derI = arena.addCallExpr("der", [iExpr]);
        arena.addEquation(EqKind.Simple, vDiff, arena.addBinaryExpr(BinOp.Mul, pExpr, derI));
        break;
      }
      case "V": {
        arena.addEquation(EqKind.Simple, vDiff, pExpr);
        break;
      }
      case "I": {
        arena.addEquation(EqKind.Simple, iExpr, pExpr);
        break;
      }
      case "D": {
        // Shockley diode: i_D = Is * (exp(vDiff / 0.02585) - 1)
        const vtExpr = arena.addRealLiteral(0.02585);
        const expTerm = arena.addCallExpr("exp", [arena.addBinaryExpr(BinOp.Div, vDiff, vtExpr)]);
        const rhs = arena.addBinaryExpr(
          BinOp.Mul,
          pExpr,
          arena.addBinaryExpr(BinOp.Sub, expTerm, arena.addRealLiteral(1.0)),
        );
        arena.addEquation(EqKind.Simple, iExpr, rhs);
        break;
      }
    }

    // KCL: current leaves positive node, enters negative node
    addKcl(netP, iExpr);
    addKcl(netN, arena.addBinaryExpr(BinOp.Sub, zeroExpr, iExpr));
    loweredComponentCount++;
  }

  // 2b. Optional PCB trace RLGC parasitic parameters & KCL-coupled differential equations
  let parasiticNetCount = 0;
  if (board) {
    const parasitics = extractBoardParasitics(board);
    const schNetExact = new Set<string>();
    const schNetByUpper = new Map<string, string>();
    if (options?.injectTraceEquations) {
      for (const net of netlistResult.netlist.nets) {
        schNetExact.add(net.id);
        const upper = net.id.toUpperCase();
        if (!schNetByUpper.has(upper)) {
          schNetByUpper.set(upper, net.id);
        }
      }
    }

    for (const [netName, summary] of Object.entries(parasitics.nets)) {
      if (netName === "__UNASSIGNED__") continue;
      const id = sanitizeIdent(netName);
      const rNameId = interner.intern(`R_trace_${id}`);
      const lNameId = interner.intern(`L_trace_${id}`);
      const cNameId = interner.intern(`C_trace_${id}`);

      arena.addVariable(rNameId, VarType.Real, Variability.Parameter, Causality.Local, summary.totalResistanceOhm, 0);
      arena.addVariable(
        lNameId,
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        summary.totalInductanceNH * 1e-9,
        0,
      );
      arena.addVariable(
        cNameId,
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        summary.totalCapacitancePF * 1e-12,
        0,
      );

      if (options?.injectTraceEquations) {
        const matchedNet = schNetExact.has(netName) ? netName : schNetByUpper.get(netName.toUpperCase());
        if (matchedNet && matchedNet !== groundNet) {
          const vNodeExpr = nodeVarExpr.get(matchedNet)!;

          const iTraceNameId = interner.intern(`i_trace_${id}`);
          arena.addVariable(iTraceNameId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
          const iTraceExpr = arena.addExpression(ExprKind.Name, iTraceNameId);

          const vTraceNameId = interner.intern(`v_trace_${id}`);
          arena.addVariable(vTraceNameId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
          const vTraceExpr = arena.addExpression(ExprKind.Name, vTraceNameId);

          const rTraceExpr = arena.addExpression(ExprKind.Name, rNameId);
          const lTraceExpr = arena.addExpression(ExprKind.Name, lNameId);
          const cTraceExpr = arena.addExpression(ExprKind.Name, cNameId);

          // v_<id> - v_trace_<id> = R_trace_<id> * i_trace_<id> + L_trace_<id> * der(i_trace_<id>)
          const vDiff = arena.addBinaryExpr(BinOp.Sub, vNodeExpr, vTraceExpr);
          const rTerm = arena.addBinaryExpr(BinOp.Mul, rTraceExpr, iTraceExpr);
          const derITrace = arena.addCallExpr("der", [iTraceExpr]);
          const lTerm = arena.addBinaryExpr(BinOp.Mul, lTraceExpr, derITrace);
          const rlSum = arena.addBinaryExpr(BinOp.Add, rTerm, lTerm);
          arena.addEquation(EqKind.Simple, vDiff, rlSum);

          // i_trace_<id> = C_trace_<id> * der(v_trace_<id>)
          const derVTrace = arena.addCallExpr("der", [vTraceExpr]);
          const cTerm = arena.addBinaryExpr(BinOp.Mul, cTraceExpr, derVTrace);
          arena.addEquation(EqKind.Simple, iTraceExpr, cTerm);

          // Couple trace branch current into the node's KCL conservation sum
          addKcl(matchedNet, iTraceExpr);
        }
      }

      parasiticNetCount++;
    }
  }

  // 3. Emit KCL equations at every non-ground node
  for (const [net, terms] of kclTerms) {
    if (net === groundNet || terms.length === 0) continue;
    let sum = terms[0]!;
    for (let i = 1; i < terms.length; i++) {
      sum = arena.addBinaryExpr(BinOp.Add, sum, terms[i]!);
    }
    arena.addEquation(EqKind.Simple, sum, zeroExpr);
  }

  return {
    arena,
    interner,
    netlistResult,
    groundNet,
    nodeCount: netNames.length,
    loweredComponentCount,
    diagnostics,
    parasiticNetCount,
  };
}

/**
 * Lowers a parsed `KiCadSchematic` directly into a `DAEBuilder` arena using
 * Modified Nodal Analysis (MNA).
 */
export function lowerKiCadSchematicToDAE(sch: KiCadSchematic, options?: KiCadDaeOptions): KiCadDaeResult {
  const { parasiticNetCount: _unused, ...res } = buildKiCadDaeArena(sch, options);
  return res;
}

/**
 * Lowers a KiCad schematic coupled with layout-extracted PCB trace RLGC
 * parasitics (registering `R_trace_<net>`, `L_trace_<net>`, `C_trace_<net>`
 * parameters into the DAE arena for post-layout SI/PI verification).
 */
export function lowerKiCadSchematicWithParasitics(
  sch: KiCadSchematic,
  board: KiCadBoard,
  options?: KiCadDaeOptions,
): KiCadDaeResult & { parasiticNetCount: number } {
  return buildKiCadDaeArena(sch, options, board);
}

function resolveLibraryContent(libName: string, libraries: Record<string, string> | undefined): string | undefined {
  if (!libraries || !libName) return undefined;
  if (libraries[libName] !== undefined) return libraries[libName];
  const base = libName.split(/[/\\]/).pop() ?? libName;
  if (libraries[base] !== undefined) return libraries[base];
  const baseLower = base.toLowerCase();
  for (const [k, v] of Object.entries(libraries)) {
    const kBase = (k.split(/[/\\]/).pop() ?? k).toLowerCase();
    if (kBase === baseLower) return v;
  }
  return undefined;
}

function hasCustomSpiceModel(
  modelName: string | undefined,
  libText: string | undefined,
  emitIncludes: boolean | undefined,
  simLibrary: string | undefined,
): modelName is string {
  if (!modelName) return false;
  if (libText) {
    const escaped = modelName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`^\\s*\\.MODEL\\s+${escaped}\\b`, "im").test(libText)) return true;
  }
  return Boolean(emitIncludes && simLibrary);
}

function resolveSubcktPins(sym: KiCadSymbolInstance): KiCadSymbolPinInstance[] {
  if (!sym.simPins) return sym.pins;
  const pinByNum = new Map(sym.pins.map((p) => [p.number, p]));
  const pairs: Array<[string, string]> = [];
  for (const tok of sym.simPins.split(/[\s,;]+/)) {
    const m = /^([^=]+)=([^=]+)$/.exec(tok.trim());
    if (m) pairs.push([m[1]!.trim(), m[2]!.trim()]);
  }
  if (pairs.length === 0) return sym.pins;

  let leftMatches = 0;
  let rightMatches = 0;
  for (const [l, r] of pairs) {
    if (pinByNum.has(l)) leftMatches++;
    if (pinByNum.has(r)) rightMatches++;
  }

  const ordered: KiCadSymbolPinInstance[] = [];
  if (leftMatches >= rightMatches) {
    const sorted = [...pairs].sort((a, b) => Number.parseFloat(a[1]) - Number.parseFloat(b[1]));
    for (const [schPin] of sorted) {
      const p = pinByNum.get(schPin);
      if (p) ordered.push(p);
    }
  } else {
    const sorted = [...pairs].sort((a, b) => Number.parseFloat(a[0]) - Number.parseFloat(b[0]));
    for (const [, schPin] of sorted) {
      const p = pinByNum.get(schPin);
      if (p) ordered.push(p);
    }
  }
  return ordered.length > 0 ? ordered : sym.pins;
}

/**
 * Projects a parsed KiCad schematic into a standard Berkeley SPICE `.cir`
 * netlist suitable for `@modelscript/spice` solvers (.OP, .TRAN, .AC).
 *
 * When `options.board` is provided, layout-extracted trace RLGC parasitics
 * (`R_trace_*`, `L_trace_*`, `C_trace_*`) are spliced into matching non-ground
 * nets so post-layout IR drop, RC delay, and LC ringing appear in waveforms.
 */
export function exportKiCadSchematicToSpice(
  sch: KiCadSchematic,
  title = "KiCad Export",
  options?: KiCadSpiceExportOptions,
): string {
  const netRes = extractSchematicNetlist(sch);
  const netNames = netRes.netlist.nets.map((n) => n.id);
  const ground = detectGroundNet(netNames);
  const mapNetBase = (n: string) => (n === ground ? "0" : sanitizeIdent(n));

  // Build map of parasitic nets from optional paired board (case-insensitive lookup)
  const parasiticByUpper = new Map<
    string,
    { resistanceOhm: number; inductanceH: number; capacitanceF: number; lengthMm: number }
  >();
  if (options?.board) {
    const report = extractBoardParasitics(options.board);
    for (const [netName, summary] of Object.entries(report.nets)) {
      if (netName === "__UNASSIGNED__" || summary.totalLengthMm <= 0) continue;
      parasiticByUpper.set(netName.toUpperCase(), {
        resistanceOhm: Math.max(summary.totalResistanceOhm, 1e-3),
        inductanceH: Math.max(summary.totalInductanceNH * 1e-9, 1e-11),
        capacitanceF: Math.max(summary.totalCapacitancePF * 1e-12, 1e-13),
        lengthMm: summary.totalLengthMm,
      });
    }
  }

  // Pre-select the best driver pin for each parasitic net (V/I source > output/power_out > first pin)
  const bestDriverByBase = new Map<string, { score: number; pinKey: string }>();
  for (let symIdx = 0; symIdx < sch.symbols.length; symIdx++) {
    const sym = sch.symbols[symIdx]!;
    if (sym.refDes.startsWith("#PWR") || sym.refDes.startsWith("#FLG") || sym.libId.startsWith("power:")) continue;
    const kind = classifyDevice(sym);
    if (!kind) continue;
    for (const pin of sym.pins) {
      const rawNet = netRes.pinNetMap.get(`${sym.refDes}.${pin.number}`);
      if (!rawNet) continue;
      const base = mapNetBase(rawNet);
      if (base === "0" || !parasiticByUpper.has(rawNet.toUpperCase())) continue;
      let score = 1;
      if (kind === "V" || kind === "I") score = 3;
      else if (pin.electricalType === "output" || pin.electricalType === "power_out") score = 2;
      const pinKey = `${symIdx}:${pin.number}`;
      const prev = bestDriverByBase.get(base);
      if (!prev || score > prev.score) {
        bestDriverByBase.set(base, { score, pinKey });
      }
    }
  }

  const splicedNets = new Map<
    string,
    { id: string; resistanceOhm: number; inductanceH: number; capacitanceF: number; lengthMm: number }
  >();

  const mapPinNet = (rawNet: string, pinKey: string): string => {
    const base = mapNetBase(rawNet);
    if (base === "0") return "0";
    const para = parasiticByUpper.get(rawNet.toUpperCase());
    if (!para) return base;
    if (bestDriverByBase.get(base)?.pinKey === pinKey) {
      splicedNets.set(base, { id: base, ...para });
      return `${base}_drv`;
    }
    return base;
  };

  const stopTime = options?.stopTime ?? 1e-3;
  const tstep = options?.tstep ?? Math.max(stopTime / 200, 1e-9);

  const lines: string[] = [`* ${title} (generated by @modelscript/kicad)`];
  const neededModels = new Set<string>();
  const referencedLibs = new Set<string>();

  for (let symIdx = 0; symIdx < sch.symbols.length; symIdx++) {
    const sym = sch.symbols[symIdx]!;
    if (sym.refDes.startsWith("#PWR") || sym.refDes.startsWith("#FLG") || sym.libId.startsWith("power:")) continue;
    const kind = classifyDevice(sym);
    if (!kind) continue;

    const libText = sym.simLibrary ? resolveLibraryContent(sym.simLibrary, options?.libraries) : undefined;
    if (sym.simLibrary) referencedLibs.add(sym.simLibrary);

    if (kind === "X") {
      const orderedPins = resolveSubcktPins(sym);
      const pinNets: string[] = [];
      let missingPin = false;
      for (const pin of orderedPins) {
        const net = netRes.pinNetMap.get(`${sym.refDes}.${pin.number}`);
        if (!net) {
          missingPin = true;
          break;
        }
        pinNets.push(mapPinNet(net, `${symIdx}:${pin.number}`));
      }
      if (missingPin || pinNets.length === 0) continue;
      const ref = sym.refDes.toUpperCase().startsWith("X") ? sym.refDes : `X${sym.refDes}`;
      const subcktName = sym.simName?.trim() || sym.value?.trim() || "SUBCKT_DEFAULT";
      lines.push(`${ref} ${pinNets.join(" ")} ${subcktName}`);
      continue;
    }

    if (kind === "Q" || kind === "M" || kind === "J") {
      if (sym.pins.length < 3) continue;
      const hint = `${sym.libId} ${sym.value} ${sym.simDevice ?? ""}`.toUpperCase();
      if (kind === "Q") {
        const [cPin, bPin, ePin] = resolveMultiPinOrder(sym, ["C", "B", "E"], {
          C: ["COLLECTOR", "1"],
          B: ["BASE", "2"],
          E: ["EMITTER", "3"],
        });
        if (!cPin || !bPin || !ePin) continue;
        const nc = netRes.pinNetMap.get(`${sym.refDes}.${cPin.number}`);
        const nb = netRes.pinNetMap.get(`${sym.refDes}.${bPin.number}`);
        const ne = netRes.pinNetMap.get(`${sym.refDes}.${ePin.number}`);
        if (!nc || !nb || !ne) continue;
        const useCustom = hasCustomSpiceModel(sym.simName, libText, options?.emitIncludeDirectives, sym.simLibrary);
        const modelName = useCustom ? sym.simName! : hint.includes("PNP") ? "QPNP_DEFAULT" : "QNPN_DEFAULT";
        if (!useCustom) neededModels.add(modelName);
        lines.push(
          `${sym.refDes} ${mapPinNet(nc, `${symIdx}:${cPin.number}`)} ${mapPinNet(nb, `${symIdx}:${bPin.number}`)} ${mapPinNet(ne, `${symIdx}:${ePin.number}`)} ${modelName}`,
        );
      } else if (kind === "M") {
        const [dPin, gPin, sPin, bPin] = resolveMultiPinOrder(sym, ["D", "G", "S", "B"], {
          D: ["DRAIN", "1"],
          G: ["GATE", "2"],
          S: ["SOURCE", "3"],
          B: ["BULK", "SUB", "BODY", "4"],
        });
        if (!dPin || !gPin || !sPin) continue;
        const nd = netRes.pinNetMap.get(`${sym.refDes}.${dPin.number}`);
        const ng = netRes.pinNetMap.get(`${sym.refDes}.${gPin.number}`);
        const ns = netRes.pinNetMap.get(`${sym.refDes}.${sPin.number}`);
        if (!nd || !ng || !ns) continue;
        const nb = bPin ? netRes.pinNetMap.get(`${sym.refDes}.${bPin.number}`) : undefined;
        const useCustom = hasCustomSpiceModel(sym.simName, libText, options?.emitIncludeDirectives, sym.simLibrary);
        const modelName = useCustom
          ? sym.simName!
          : hint.includes("PMOS") || hint.includes("P_CH") || hint.includes("PCH")
            ? "MPMOS_DEFAULT"
            : "MNMOS_DEFAULT";
        if (!useCustom) neededModels.add(modelName);
        const sMapped = mapPinNet(ns, `${symIdx}:${sPin.number}`);
        const bMapped = nb && bPin ? mapPinNet(nb, `${symIdx}:${bPin.number}`) : sMapped;
        lines.push(
          `${sym.refDes} ${mapPinNet(nd, `${symIdx}:${dPin.number}`)} ${mapPinNet(ng, `${symIdx}:${gPin.number}`)} ${sMapped} ${bMapped} ${modelName}`,
        );
      } else {
        const [dPin, gPin, sPin] = resolveMultiPinOrder(sym, ["D", "G", "S"], {
          D: ["DRAIN", "1"],
          G: ["GATE", "2"],
          S: ["SOURCE", "3"],
        });
        if (!dPin || !gPin || !sPin) continue;
        const nd = netRes.pinNetMap.get(`${sym.refDes}.${dPin.number}`);
        const ng = netRes.pinNetMap.get(`${sym.refDes}.${gPin.number}`);
        const ns = netRes.pinNetMap.get(`${sym.refDes}.${sPin.number}`);
        if (!nd || !ng || !ns) continue;
        const useCustom = hasCustomSpiceModel(sym.simName, libText, options?.emitIncludeDirectives, sym.simLibrary);
        const modelName = useCustom
          ? sym.simName!
          : hint.includes("PJF") || hint.includes("P_CH") || hint.includes("PCH")
            ? "JPJF_DEFAULT"
            : "JNJF_DEFAULT";
        if (!useCustom) neededModels.add(modelName);
        lines.push(
          `${sym.refDes} ${mapPinNet(nd, `${symIdx}:${dPin.number}`)} ${mapPinNet(ng, `${symIdx}:${gPin.number}`)} ${mapPinNet(ns, `${symIdx}:${sPin.number}`)} ${modelName}`,
        );
      }
      continue;
    }

    if (sym.pins.length < 2) continue;
    const [pinP, pinN] = resolveTwoPinOrder(sym, kind);
    const n1 = netRes.pinNetMap.get(`${sym.refDes}.${pinP.number}`);
    const n2 = netRes.pinNetMap.get(`${sym.refDes}.${pinN.number}`);
    if (!n1 || !n2) continue;

    const p1 = mapPinNet(n1, `${symIdx}:${pinP.number}`);
    const p2 = mapPinNet(n2, `${symIdx}:${pinN.number}`);

    if (kind === "D") {
      const useCustom = hasCustomSpiceModel(sym.simName, libText, options?.emitIncludeDirectives, sym.simLibrary);
      const modelName = useCustom ? sym.simName! : "DDEFAULT";
      if (!useCustom) neededModels.add("DDEFAULT");
      lines.push(`${sym.refDes} ${p1} ${p2} ${modelName}`);
    } else if (kind === "V" || kind === "I") {
      const val = parseEngineeringValue(sym.value) ?? (kind === "V" ? 5 : 1e-3);
      const simSpec = formatSourceFromSimParams(sym.simParams, val);
      if (simSpec) {
        lines.push(`${sym.refDes} ${p1} ${p2} ${simSpec}`);
      } else if (kind === "V" && options?.transient && options?.stepSources) {
        const tr = Math.max(stopTime * 1e-3, 1e-9);
        const td = tr * 2;
        lines.push(
          `${sym.refDes} ${p1} ${p2} PULSE(0 ${val} ${td.toExponential(3)} ${tr.toExponential(3)} ${tr.toExponential(3)} ${stopTime.toExponential(3)} ${(stopTime * 2).toExponential(3)})`,
        );
      } else {
        lines.push(`${sym.refDes} ${p1} ${p2} DC ${val}`);
      }
    } else {
      lines.push(`${sym.refDes} ${p1} ${p2} ${formatSpiceValue(sym.value || "1k")}`);
    }
  }

  // Emit spliced layout trace RLGC elements for coupled post-layout simulation
  for (const { id, resistanceOhm, inductanceH, capacitanceF, lengthMm } of splicedNets.values()) {
    const mid = `${id}_tr_mid`;
    lines.push(`* Coupled PCB trace parasitics for net '${id}' (${lengthMm.toFixed(1)} mm)`);
    lines.push(`R_trace_${id} ${id}_drv ${mid} ${resistanceOhm.toExponential(4)}`);
    lines.push(`L_trace_${id} ${mid} ${id} ${inductanceH.toExponential(4)}`);
    lines.push(`C_trace_${id}_a ${id}_drv 0 ${(capacitanceF * 0.5).toExponential(4)}`);
    lines.push(`C_trace_${id}_b ${id} 0 ${(capacitanceF * 0.5).toExponential(4)}`);
  }

  // Inline or include referenced SPICE libraries
  for (const libName of referencedLibs) {
    const content = resolveLibraryContent(libName, options?.libraries);
    if (content) {
      lines.push(`* Inlined SPICE library: ${libName}`);
      lines.push(content.trim());
    } else if (options?.emitIncludeDirectives) {
      lines.push(`.INCLUDE "${libName}"`);
    }
  }

  if (neededModels.has("DDEFAULT")) lines.push(`.MODEL DDEFAULT D(IS=1e-14 N=1.0)`);
  if (neededModels.has("QNPN_DEFAULT")) lines.push(`.MODEL QNPN_DEFAULT NPN(IS=1e-14 BF=100)`);
  if (neededModels.has("QPNP_DEFAULT")) lines.push(`.MODEL QPNP_DEFAULT PNP(IS=1e-14 BF=100)`);
  if (neededModels.has("MNMOS_DEFAULT")) lines.push(`.MODEL MNMOS_DEFAULT NMOS(LEVEL=1 VTO=1.0 KP=1e-3)`);
  if (neededModels.has("MPMOS_DEFAULT")) lines.push(`.MODEL MPMOS_DEFAULT PMOS(LEVEL=1 VTO=-1.0 KP=1e-3)`);
  if (neededModels.has("JNJF_DEFAULT")) lines.push(`.MODEL JNJF_DEFAULT NJF(VTO=-2.0 BETA=1e-3)`);
  if (neededModels.has("JPJF_DEFAULT")) lines.push(`.MODEL JPJF_DEFAULT PJF(VTO=2.0 BETA=1e-3)`);
  if (options?.transient) {
    lines.push(`.TRAN ${tstep.toExponential(4)} ${stopTime.toExponential(4)}`);
  } else {
    lines.push(`.OP`);
  }
  lines.push(`.END`);
  return lines.join("\n");
}
