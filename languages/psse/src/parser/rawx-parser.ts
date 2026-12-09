// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  AreaRecord,
  BranchRecord,
  BusRecord,
  BusType,
  CaseIdentification,
  FixedShuntRecord,
  GeneratorRecord,
  LoadRecord,
  PsseCase,
  SubstationNodeRecord,
  SubstationRecord,
  SubstationSwitchRecord,
  SubstationTerminalRecord,
  SwitchedShuntRecord,
  SystemSwitchingDeviceRecord,
  TransformerRecord,
  TwoTerminalDcRecord,
  VscDcRecord,
} from "../types.js";
import { tokenizeRawLine } from "./raw-parser.js";

const RAWX_KNOWN_SECTION_KEYS = new Set([
  "caseid",
  "bus",
  "load",
  "fxshunt",
  "gen",
  "acline",
  "transformer",
  "area",
  "twotermdc",
  "vscdc",
  "impcor",
  "ntermdc",
  "mtermdc",
  "multisec",
  "zone",
  "iatrans",
  "owner",
  "facts",
  "swshunt",
  "gne",
  "sub",
  "subnode",
  "subswd",
  "subterm",
  "indmach",
  "sysswd",
]);

const RAWX_MODELED_SECTION_KEYS = new Set([
  "caseid",
  "bus",
  "load",
  "fxshunt",
  "gen",
  "acline",
  "transformer",
  "area",
  "twotermdc",
  "vscdc",
  "swshunt",
  "sub",
  "subnode",
  "subswd",
  "subterm",
  "sysswd",
]);

const RAWX_TO_CANONICAL_SECTION: Record<string, string> = {
  impcor: "impedanceCorrection",
  ntermdc: "multiTerminalDc",
  mtermdc: "multiTerminalDc",
  multisec: "multiSectionLine",
  zone: "zone",
  iatrans: "interAreaTransfer",
  owner: "owner",
  facts: "facts",
  gne: "gne",
  indmach: "inductionMachine",
};

const CANONICAL_TO_RAWX_SECTION: Record<string, string> = {
  impedanceCorrection: "impcor",
  multiTerminalDc: "ntermdc",
  multiSectionLine: "multisec",
  zone: "zone",
  interAreaTransfer: "iatrans",
  owner: "owner",
  facts: "facts",
  gne: "gne",
  inductionMachine: "indmach",
};

const RAWX_PREFIX = "rawx:";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Returns `true` if `text` is a valid PSS/E v35+ `.rawx` JSON document.
 */
export function isRawxJson(text: string): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;
  const net = parsed["network"];
  if (!isPlainObject(net)) return false;
  for (const key of Object.keys(net)) {
    if (RAWX_KNOWN_SECTION_KEYS.has(key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

interface RowView {
  get(names: string | readonly string[]): unknown;
  has(names: string | readonly string[]): boolean;
}

function makeArrayRowView(colIndex: Map<string, number>, row: unknown[]): RowView {
  return {
    get(names: string | readonly string[]): unknown {
      const list = typeof names === "string" ? [names] : names;
      for (const name of list) {
        const idx = colIndex.get(name);
        if (idx !== undefined) {
          const val = row[idx];
          if (val !== undefined && val !== null) return val;
        }
      }
      return undefined;
    },
    has(names: string | readonly string[]): boolean {
      const list = typeof names === "string" ? [names] : names;
      for (const name of list) {
        const idx = colIndex.get(name);
        if (idx !== undefined && row[idx] !== undefined && row[idx] !== null) return true;
      }
      return false;
    },
  };
}

function makeObjectRowView(obj: Record<string, unknown>): RowView {
  const lower = new Map<string, unknown>();
  for (const [k, v] of Object.entries(obj)) {
    lower.set(k.trim().toLowerCase(), v);
  }
  return {
    get(names: string | readonly string[]): unknown {
      const list = typeof names === "string" ? [names] : names;
      for (const name of list) {
        const val = lower.get(name);
        if (val !== undefined && val !== null) return val;
      }
      return undefined;
    },
    has(names: string | readonly string[]): boolean {
      const list = typeof names === "string" ? [names] : names;
      for (const name of list) {
        const val = lower.get(name);
        if (val !== undefined && val !== null) return true;
      }
      return false;
    },
  };
}

function extractSectionRows(secName: string, rawSec: unknown, allowSingleObject = false): RowView[] {
  if (rawSec === undefined || rawSec === null) return [];
  if (Array.isArray(rawSec)) {
    const out: RowView[] = [];
    for (const item of rawSec) {
      if (!isPlainObject(item)) {
        throw new Error(`Invalid RAWX section '${secName}': expected row object in array`);
      }
      out.push(makeObjectRowView(item));
    }
    return out;
  }
  if (isPlainObject(rawSec)) {
    // Case-insensitive lookup for `fields` and `data`
    let fieldsVal: unknown;
    let dataVal: unknown;
    for (const [k, v] of Object.entries(rawSec)) {
      const lk = k.toLowerCase();
      if (lk === "fields") fieldsVal = v;
      else if (lk === "data") dataVal = v;
    }
    if (fieldsVal !== undefined || dataVal !== undefined) {
      if (!Array.isArray(fieldsVal) || !Array.isArray(dataVal)) {
        throw new Error(`Invalid RAWX section '${secName}': 'fields' and 'data' must both be arrays`);
      }
      const colIndex = new Map<string, number>();
      for (let i = 0; i < fieldsVal.length; i++) {
        const f = String(fieldsVal[i] ?? "")
          .trim()
          .toLowerCase();
        if (f.length > 0 && !colIndex.has(f)) colIndex.set(f, i);
      }
      const out: RowView[] = [];
      for (const r of dataVal) {
        if (!Array.isArray(r)) {
          throw new Error(`Invalid RAWX section '${secName}': each entry in 'data' must be an array`);
        }
        out.push(makeArrayRowView(colIndex, r));
      }
      return out;
    }
    if (allowSingleObject) {
      return [makeObjectRowView(rawSec)];
    }
  }
  throw new Error(`Invalid RAWX section '${secName}': expected { fields, data } or array of row objects`);
}

function readNumVal(val: unknown, def: number): number {
  if (val === undefined || val === null || val === "") return def;
  if (typeof val === "number") return Number.isFinite(val) ? val : def;
  if (typeof val === "boolean") return val ? 1 : 0;
  const s = String(val).trim();
  if (s === "") return def;
  const norm = s.includes("D") || s.includes("d") ? s.replace(/[dD]/g, "e") : s;
  const n = Number(norm);
  return Number.isFinite(n) ? n : def;
}

function num(row: RowView, names: string | readonly string[], def = 0): number {
  return readNumVal(row.get(names), def);
}

function optNum(row: RowView, names: string | readonly string[]): number | undefined {
  const val = row.get(names);
  if (val === undefined || val === null || val === "") return undefined;
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  if (typeof val === "boolean") return val ? 1 : 0;
  const s = String(val).trim();
  if (s === "") return undefined;
  const norm = s.includes("D") || s.includes("d") ? s.replace(/[dD]/g, "e") : s;
  const n = Number(norm);
  return Number.isFinite(n) ? n : undefined;
}

function str(row: RowView, names: string | readonly string[], def = ""): string {
  const val = row.get(names);
  if (val === undefined || val === null) return def;
  const trimmed = String(val).trim();
  if (trimmed === "") return def;
  if (
    trimmed.length >= 2 &&
    ((trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") ||
      (trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"'))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function formatCsvCell(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = String(v);
  return `'${s.replaceAll("'", "''")}'`;
}

function rawxSectionToCsvLines(rawSec: unknown): string[] {
  if (Array.isArray(rawSec)) {
    const lines: string[] = [];
    for (const item of rawSec) {
      if (isPlainObject(item)) {
        lines.push(Object.values(item).map(formatCsvCell).join(", "));
      } else if (Array.isArray(item)) {
        lines.push(item.map(formatCsvCell).join(", "));
      } else {
        lines.push(String(item));
      }
    }
    return lines;
  }
  if (isPlainObject(rawSec)) {
    let dataVal: unknown;
    for (const [k, v] of Object.entries(rawSec)) {
      if (k.toLowerCase() === "data") {
        dataVal = v;
        break;
      }
    }
    if (Array.isArray(dataVal)) {
      return dataVal.map((r) => (Array.isArray(r) ? r.map(formatCsvCell).join(", ") : String(r)));
    }
  }
  return [JSON.stringify(rawSec)];
}

/**
 * Parses a Siemens PSS/E v35+ `.rawx` JSON document into a `PsseCase`.
 */
export function parseRawx(text: string): PsseCase {
  if (typeof text !== "string" || text.trim() === "") {
    throw new Error("Invalid PSS/E RAWX JSON: input is empty");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid PSS/E RAWX JSON: ${msg}`, { cause: err });
  }
  if (!isPlainObject(parsed)) {
    throw new Error("Invalid PSS/E RAWX JSON: expected root JSON object");
  }
  const networkRaw = parsed["network"];
  if (!isPlainObject(networkRaw)) {
    throw new Error("Invalid PSS/E RAWX JSON: missing 'network' object");
  }

  // Case-insensitive index of all sections under `network`
  const sections = new Map<string, { originalKey: string; value: unknown }>();
  for (const [originalKey, value] of Object.entries(networkRaw)) {
    sections.set(originalKey.toLowerCase(), { originalKey, value });
  }

  // 1. Case Identification (`caseid`)
  const caseidRows = extractSectionRows("caseid", sections.get("caseid")?.value, true);
  const cid = caseidRows[0];
  const header: CaseIdentification = {
    ic: cid ? num(cid, "ic", 0) : 0,
    sbase: cid ? num(cid, "sbase", 100.0) : 100.0,
    rev: cid ? num(cid, "rev", 35) : 35,
    xfrrat: cid ? num(cid, "xfrrat", 0) : 0,
    nxfrat: cid ? num(cid, "nxfrat", 0) : 0,
    basfrq: cid ? num(cid, "basfrq", 60.0) : 60.0,
  };
  const title1 = cid
    ? str(cid, "title1", typeof networkRaw["title1"] === "string" ? networkRaw["title1"] : "")
    : typeof networkRaw["title1"] === "string"
      ? networkRaw["title1"]
      : "";
  const title2 = cid
    ? str(cid, "title2", typeof networkRaw["title2"] === "string" ? networkRaw["title2"] : "")
    : typeof networkRaw["title2"] === "string"
      ? networkRaw["title2"]
      : "";

  // 2. Bus Data (`bus`)
  const buses = new Map<number, BusRecord>();
  for (const row of extractSectionRows("bus", sections.get("bus")?.value)) {
    const busNum = num(row, ["ibus", "i"], 0);
    if (busNum <= 0) continue;
    buses.set(busNum, {
      i: busNum,
      name: str(row, "name", `BUS ${busNum}`),
      baseKv: num(row, ["baskv", "basekv"], 0),
      ide: (num(row, "ide", 1) as BusType) || 1,
      area: num(row, "area", 1),
      zone: num(row, "zone", 1),
      owner: num(row, "owner", 1),
      vm: num(row, "vm", 1.0),
      va: num(row, "va", 0.0),
      nvhi: optNum(row, "nvhi"),
      nvlo: optNum(row, "nvlo"),
      evhi: optNum(row, "evhi"),
      evlo: optNum(row, "evlo"),
    });
  }

  // 3. Load Data (`load`)
  const loads: LoadRecord[] = [];
  for (const row of extractSectionRows("load", sections.get("load")?.value)) {
    const busNum = num(row, ["ibus", "i"], 0);
    if (busNum <= 0) continue;
    loads.push({
      i: busNum,
      id: str(row, ["loadid", "id"], "1"),
      status: num(row, ["stat", "status"], 1),
      area: num(row, "area", 1),
      zone: num(row, "zone", 1),
      pl: num(row, "pl", 0.0),
      ql: num(row, "ql", 0.0),
      ip: num(row, "ip", 0.0),
      iq: num(row, "iq", 0.0),
      yp: num(row, "yp", 0.0),
      yq: num(row, "yq", 0.0),
      owner: num(row, "owner", 1),
      scale: num(row, "scale", 1),
      intrct: num(row, ["intrpt", "intrct"], 1),
    });
  }

  // 4. Fixed Shunt Data (`fxshunt`)
  const fixedShunts: FixedShuntRecord[] = [];
  for (const row of extractSectionRows("fxshunt", sections.get("fxshunt")?.value)) {
    const busNum = num(row, ["ibus", "i"], 0);
    if (busNum <= 0) continue;
    fixedShunts.push({
      i: busNum,
      id: str(row, ["shntid", "id"], "1"),
      status: num(row, ["stat", "status"], 1),
      gl: num(row, "gl", 0.0),
      bl: num(row, "bl", 0.0),
    });
  }

  // 5. Generator Data (`gen`)
  const generators: GeneratorRecord[] = [];
  for (const row of extractSectionRows("gen", sections.get("gen")?.value)) {
    const busNum = num(row, ["ibus", "i"], 0);
    if (busNum <= 0) continue;
    generators.push({
      i: busNum,
      id: str(row, ["machid", "id"], "1"),
      pg: num(row, "pg", 0.0),
      qg: num(row, "qg", 0.0),
      qt: num(row, "qt", 9999.0),
      qb: num(row, "qb", -9999.0),
      vs: num(row, "vs", 1.0),
      ireg: num(row, "ireg", 0),
      mbase: num(row, "mbase", header.sbase),
      zr: num(row, "zr", 0.0),
      zx: num(row, "zx", 1.0),
      rt: num(row, "rt", 0.0),
      xt: num(row, "xt", 0.0),
      gtap: num(row, "gtap", 1.0),
      stat: num(row, "stat", 1),
      rmpct: num(row, "rmpct", 100.0),
      pt: num(row, "pt", 9999.0),
      pb: num(row, "pb", -9999.0),
      o1: optNum(row, ["o1", "owner1"]),
      f1: optNum(row, ["f1", "frac1"]),
    });
  }

  // 6. AC Branch Data (`acline`)
  const branches: BranchRecord[] = [];
  for (const row of extractSectionRows("acline", sections.get("acline")?.value)) {
    const iBus = num(row, ["ibus", "i"], 0);
    const jBus = num(row, ["jbus", "j"], 0);
    if (iBus <= 0 || jBus === 0) continue;
    branches.push({
      i: iBus,
      j: jBus,
      ckt: str(row, "ckt", "1"),
      r: num(row, ["rpu", "r"], 0.0),
      x: num(row, ["xpu", "x"], 0.0001),
      b: num(row, ["bpu", "b"], 0.0),
      rateA: num(row, ["rate1", "ratea"], 0.0),
      rateB: num(row, ["rate2", "rateb"], 0.0),
      rateC: num(row, ["rate3", "ratec"], 0.0),
      gi: num(row, "gi", 0.0),
      bi: num(row, "bi", 0.0),
      gj: num(row, "gj", 0.0),
      bj: num(row, "bj", 0.0),
      st: num(row, ["stat", "st"], 1),
      met: num(row, "met", 1),
      len: num(row, "len", 0.0),
      o1: optNum(row, ["o1", "owner1"]),
      f1: optNum(row, ["f1", "frac1"]),
    });
  }

  // 7. Transformer Data (`transformer`)
  const transformers: TransformerRecord[] = [];
  for (const row of extractSectionRows("transformer", sections.get("transformer")?.value)) {
    const iBus = num(row, ["ibus", "i"], 0);
    const jBus = num(row, ["jbus", "j"], 0);
    const kBus = num(row, ["kbus", "k"], 0);
    if (iBus <= 0 || jBus <= 0) continue;
    transformers.push({
      i: iBus,
      j: jBus,
      k: kBus,
      ckt: str(row, "ckt", "1"),
      cw: num(row, "cw", 1),
      cz: optNum(row, "cz") ?? 1,
      cm: num(row, "cm", 1),
      mag1: num(row, "mag1", 0.0),
      mag2: num(row, "mag2", 0.0),
      nmetr: num(row, "nmetr", 2),
      name: str(row, "name", ""),
      stat: num(row, "stat", 1),
      o1: optNum(row, ["o1", "owner1"]),
      f1: optNum(row, ["f1", "frac1"]),
      r12: num(row, ["r1_2", "r12"], 0.0),
      x12: num(row, ["x1_2", "x12"], 0.0001),
      sbase12: num(row, ["sbase1_2", "sbase12"], header.sbase),
      r23: kBus !== 0 ? num(row, ["r2_3", "r23"], 0.0) : undefined,
      x23: kBus !== 0 ? num(row, ["x2_3", "x23"], 0.0001) : undefined,
      sbase23: kBus !== 0 ? num(row, ["sbase2_3", "sbase23"], header.sbase) : undefined,
      r31: kBus !== 0 ? num(row, ["r3_1", "r31"], 0.0) : undefined,
      x31: kBus !== 0 ? num(row, ["x3_1", "x31"], 0.0001) : undefined,
      sbase31: kBus !== 0 ? num(row, ["sbase3_1", "sbase31"], header.sbase) : undefined,
      vmstar: kBus !== 0 ? num(row, "vmstar", 1.0) : undefined,
      anstar: kBus !== 0 ? num(row, "anstar", 0.0) : undefined,
      windv1: num(row, "windv1", 1.0),
      nomv1: num(row, "nomv1", 0.0),
      ang1: num(row, "ang1", 0.0),
      rata1: num(row, ["rate1_1", "rata1", "rate1"], 0.0),
      ratb1: num(row, ["rate1_2", "ratb1", "rate2"], 0.0),
      ratc1: num(row, ["rate1_3", "ratc1", "rate3"], 0.0),
      cod1: num(row, "cod1", 0),
      cont1: num(row, "cont1", 0),
      rma1: num(row, "rma1", 1.1),
      rmi1: num(row, "rmi1", 0.9),
      vma1: num(row, "vma1", 1.1),
      vmi1: num(row, "vmi1", 0.9),
      ntp1: num(row, "ntp1", 33),
      tab1: num(row, "tab1", 0),
      cr1: num(row, "cr1", 0.0),
      cx1: num(row, "cx1", 0.0),
      cnxa1: num(row, "cnxa1", 0.0),
      windv2: num(row, "windv2", 1.0),
      nomv2: num(row, "nomv2", 0.0),
      ang2: kBus !== 0 ? num(row, "ang2", 0.0) : optNum(row, "ang2"),
      rata2: kBus !== 0 ? num(row, ["rate2_1", "rata2"], 0.0) : optNum(row, ["rate2_1", "rata2"]),
      ratb2: kBus !== 0 ? num(row, ["rate2_2", "ratb2"], 0.0) : optNum(row, ["rate2_2", "ratb2"]),
      ratc2: kBus !== 0 ? num(row, ["rate2_3", "ratc2"], 0.0) : optNum(row, ["rate2_3", "ratc2"]),
      windv3: kBus !== 0 ? num(row, "windv3", 1.0) : undefined,
      nomv3: kBus !== 0 ? num(row, "nomv3", 0.0) : undefined,
      ang3: kBus !== 0 ? num(row, "ang3", 0.0) : undefined,
      rata3: kBus !== 0 ? num(row, ["rate3_1", "rata3"], 0.0) : undefined,
      ratb3: kBus !== 0 ? num(row, ["rate3_2", "ratb3"], 0.0) : undefined,
      ratc3: kBus !== 0 ? num(row, ["rate3_3", "ratc3"], 0.0) : undefined,
    });
  }

  // 8. Area Interchange Data (`area`)
  const areas: AreaRecord[] = [];
  for (const row of extractSectionRows("area", sections.get("area")?.value)) {
    const areaNum = num(row, ["iarea", "i"], 0);
    if (areaNum <= 0) continue;
    areas.push({
      i: areaNum,
      isw: num(row, "isw", 0),
      pdes: num(row, "pdes", 0.0),
      ptol: num(row, "ptol", 10.0),
      arname: str(row, ["arname", "name"], `AREA ${areaNum}`),
    });
  }

  // 9. Two-Terminal DC Data (`twotermdc`)
  const twoTerminalDc: TwoTerminalDcRecord[] = [];
  for (const row of extractSectionRows("twotermdc", sections.get("twotermdc")?.value)) {
    const rawName = row.get("name");
    const iNum = num(row, ["i", "idc"], twoTerminalDc.length + 1);
    const dcName = rawName !== undefined && String(rawName).trim() !== "" ? str(row, "name", "") : undefined;
    const ipr = optNum(row, "ipr");
    const ipi = optNum(row, "ipi");
    const line1Cols = ["meter", "dcvmin", "cccitmx", "cccacc"];
    const hasLine1Tail = line1Cols.some((c) => row.has(c));
    const line1Rest = hasLine1Tail
      ? [
          str(row, "meter", "R"),
          String(num(row, "dcvmin", 0)),
          String(num(row, "cccitmx", 20)),
          String(num(row, "cccacc", 1.0)),
        ]
      : undefined;
    const rectFields = [
      "ipr",
      "nbr",
      "anmxr",
      "anmnr",
      "rcr",
      "xcr",
      "ebasr",
      "trr",
      "tapr",
      "tmxr",
      "tmnr",
      "stpr",
      "icr",
      "ifr",
      "itr",
      "idr",
      "xcapr",
    ] as const;
    const invFields = [
      "ipi",
      "nbi",
      "anmxi",
      "anmni",
      "rci",
      "xci",
      "ebasi",
      "tri",
      "tapi",
      "tmxi",
      "tmni",
      "stpi",
      "ici",
      "ifi",
      "iti",
      "idi",
      "xcapi",
    ] as const;
    const rectifierLine =
      ipr !== undefined && rectFields.some((f) => f !== "ipr" && row.has(f))
        ? rectFields.map((f) => (f === "idr" ? formatCsvCell(str(row, f, "1")) : String(num(row, f, 0)))).join(", ")
        : undefined;
    const inverterLine =
      ipi !== undefined && invFields.some((f) => f !== "ipi" && row.has(f))
        ? invFields.map((f) => (f === "idi" ? formatCsvCell(str(row, f, "1")) : String(num(row, f, 0)))).join(", ")
        : undefined;

    twoTerminalDc.push({
      i: iNum,
      name: dcName,
      mdc: num(row, "mdc", 0),
      rdc: num(row, "rdc", 0.0),
      setvl: num(row, "setvl", 0.0),
      vschd: num(row, "vschd", 0.0),
      vcmod: num(row, "vcmod", 0.0),
      rcomp: num(row, "rcomp", 0.0),
      deltm: num(row, ["delti", "deltm"], 0.0),
      ipr,
      ipi,
      ...(line1Rest ? { line1Rest } : {}),
      ...(rectifierLine !== undefined ? { rectifierLine } : {}),
      ...(inverterLine !== undefined ? { inverterLine } : {}),
    });
  }

  // 10. VSC DC Data (`vscdc`)
  const vscDc: VscDcRecord[] = [];
  for (const row of extractSectionRows("vscdc", sections.get("vscdc")?.value)) {
    const name = str(row, "name", "");
    if (!name) continue;
    const ibus1 = optNum(row, "ibus1");
    const ibus2 = optNum(row, "ibus2");
    vscDc.push({
      name,
      mdc: num(row, "mdc", 1),
      rdc: num(row, "rdc", 0.0),
      ibus1,
      ibus2,
      o1: num(row, ["o1", "owner1"], 1),
      f1: num(row, ["f1", "frac1"], 1.0),
    });
  }

  // 11. Switched Shunt Data (`swshunt`)
  const switchedShunts: SwitchedShuntRecord[] = [];
  for (const row of extractSectionRows("swshunt", sections.get("swshunt")?.value)) {
    const busNum = num(row, ["ibus", "i"], 0);
    if (busNum <= 0) continue;
    const hasId = row.has(["shntid", "id"]);
    switchedShunts.push({
      i: busNum,
      ...(hasId ? { id: str(row, ["shntid", "id"], "1") } : {}),
      modsw: num(row, "modsw", 1),
      adjm: num(row, "adjm", 0),
      stat: num(row, "stat", 1),
      vswhi: num(row, "vswhi", 1.05),
      vswlo: num(row, "vswlo", 0.95),
      swrem: num(row, ["swreg", "swrem"], 0),
      rmpct: num(row, "rmpct", 100.0),
      rmidnt: str(row, "rmidnt", ""),
      binit: num(row, "binit", 0.0),
      n1: num(row, "n1", 0),
      b1: num(row, "b1", 0.0),
      n2: optNum(row, "n2"),
      b2: optNum(row, "b2"),
      n3: optNum(row, "n3"),
      b3: optNum(row, "b3"),
      n4: optNum(row, "n4"),
      b4: optNum(row, "b4"),
      n5: optNum(row, "n5"),
      b5: optNum(row, "b5"),
      n6: optNum(row, "n6"),
      b6: optNum(row, "b6"),
      n7: optNum(row, "n7"),
      b7: optNum(row, "b7"),
      n8: optNum(row, "n8"),
      b8: optNum(row, "b8"),
    });
  }

  // 12. System Switching Devices (`sysswd`)
  const systemSwitchingDevices: SystemSwitchingDeviceRecord[] = [];
  for (const row of extractSectionRows("sysswd", sections.get("sysswd")?.value)) {
    const iBus = num(row, ["ibus", "i"], 0);
    const jBus = num(row, ["jbus", "j"], 0);
    if (iBus <= 0 || jBus <= 0) continue;
    systemSwitchingDevices.push({
      i: iBus,
      j: jBus,
      ckt: str(row, "ckt", "1"),
      x: num(row, ["xpu", "x"], 0.0001),
      rate1: num(row, "rate1", 0.0),
      rate2: num(row, "rate2", 0.0),
      rate3: num(row, "rate3", 0.0),
      stat: num(row, "stat", 1),
      nstat: num(row, "nstat", 1),
      met: num(row, "met", 1),
      stype: num(row, "stype", 1),
      name: str(row, "name", ""),
    });
  }

  // 13. Substations (`sub`, `subnode`, `subswd`, `subterm`)
  const substations: SubstationRecord[] = [];
  const subById = new Map<number, SubstationRecord>();
  for (const row of extractSectionRows("sub", sections.get("sub")?.value)) {
    const is = num(row, ["is", "isub"], 0);
    if (is <= 0) continue;
    const nodes: SubstationNodeRecord[] = [];
    const switches: SubstationSwitchRecord[] = [];
    const terminals: SubstationTerminalRecord[] = [];

    const nestedNodes = row.get("nodes");
    if (Array.isArray(nestedNodes)) {
      for (const nr of extractSectionRows("sub.nodes", nestedNodes)) {
        const ni = num(nr, "ni", 0);
        if (ni > 0) {
          nodes.push({
            ni,
            name: str(nr, "name", `NODE ${ni}`),
            ibus: num(nr, "ibus", 0),
            status: num(nr, ["stat", "status"], 1),
          });
        }
      }
    }
    const nestedSwitches = row.get("switches");
    if (Array.isArray(nestedSwitches)) {
      for (const sr of extractSectionRows("sub.switches", nestedSwitches)) {
        const ni = num(sr, "ni", 0);
        const nj = num(sr, "nj", 0);
        if (ni > 0 && nj > 0) {
          switches.push({
            ni,
            nj,
            id: str(sr, ["swid", "id"], "1"),
            x: num(sr, ["xpu", "x"], 0.0001),
            rate1: num(sr, "rate1", 0),
            rate2: num(sr, "rate2", 0),
            rate3: num(sr, "rate3", 0),
            status: num(sr, ["stat", "status"], 1),
            type: num(sr, ["type", "stype"], 1),
            name: str(sr, "name", ""),
          });
        }
      }
    }
    const nestedTerminals = row.get("terminals");
    if (Array.isArray(nestedTerminals)) {
      for (const tr of extractSectionRows("sub.terminals", nestedTerminals)) {
        terminals.push(parseSubTerminalRow(tr));
      }
    }

    const subRec: SubstationRecord = {
      is,
      name: str(row, "name", `SUB ${is}`),
      lati: num(row, "lati", 0),
      long: num(row, "long", 0),
      sgr: num(row, "sgr", 0),
      nodes,
      switches,
      terminals,
    };
    substations.push(subRec);
    subById.set(is, subRec);
  }

  for (const row of extractSectionRows("subnode", sections.get("subnode")?.value)) {
    const is = num(row, ["is", "isub"], 0);
    const ni = num(row, "ni", 0);
    const sub = subById.get(is);
    if (sub && ni > 0) {
      sub.nodes.push({
        ni,
        name: str(row, "name", `NODE ${ni}`),
        ibus: num(row, "ibus", 0),
        status: num(row, ["stat", "status"], 1),
      });
    }
  }
  for (const row of extractSectionRows("subswd", sections.get("subswd")?.value)) {
    const is = num(row, ["is", "isub"], 0);
    const ni = num(row, "ni", 0);
    const nj = num(row, "nj", 0);
    const sub = subById.get(is);
    if (sub && ni > 0 && nj > 0) {
      sub.switches.push({
        ni,
        nj,
        id: str(row, ["swid", "id"], "1"),
        x: num(row, ["xpu", "x"], 0.0001),
        rate1: num(row, "rate1", 0),
        rate2: num(row, "rate2", 0),
        rate3: num(row, "rate3", 0),
        status: num(row, ["stat", "status"], 1),
        type: num(row, ["type", "stype"], 1),
        name: str(row, "name", ""),
      });
    }
  }
  for (const row of extractSectionRows("subterm", sections.get("subterm")?.value)) {
    const is = num(row, ["is", "isub"], 0);
    const sub = subById.get(is);
    if (sub) {
      sub.terminals.push(parseSubTerminalRow(row));
    }
  }

  // 14. Unmodeled & unknown sections preserved in `rawSections`
  const rawSections = new Map<string, string[]>();
  for (const [lowerKey, entry] of sections.entries()) {
    if (RAWX_MODELED_SECTION_KEYS.has(lowerKey)) continue;
    const canonicalKey = RAWX_TO_CANONICAL_SECTION[lowerKey];
    if (canonicalKey) {
      const csvLines = rawxSectionToCsvLines(entry.value);
      if (csvLines.length > 0) {
        rawSections.set(canonicalKey, csvLines);
      }
      rawSections.set(`${RAWX_PREFIX}${entry.originalKey}`, [JSON.stringify(entry.value)]);
    } else {
      const storeKey = rawSections.has(entry.originalKey) ? `${RAWX_PREFIX}${entry.originalKey}` : entry.originalKey;
      rawSections.set(storeKey, [JSON.stringify(entry.value)]);
    }
  }

  return {
    header,
    title1,
    title2,
    buses,
    loads,
    fixedShunts,
    generators,
    branches,
    transformers,
    areas,
    twoTerminalDc,
    vscDc,
    switchedShunts,
    ...(substations.length > 0 ? { substations } : {}),
    ...(systemSwitchingDevices.length > 0 ? { systemSwitchingDevices } : {}),
    ...(rawSections.size > 0 ? { rawSections } : {}),
  };
}

function parseSubTerminalRow(row: RowView): SubstationTerminalRecord {
  const rawEq = str(row, ["eqtype", "type"], "GEN").toUpperCase();
  const eqType: SubstationTerminalRecord["eqType"] =
    rawEq === "BUS" ||
    rawEq === "GEN" ||
    rawEq === "LOAD" ||
    rawEq === "SHUNT" ||
    rawEq === "SWSHUNT" ||
    rawEq === "BRANCH" ||
    rawEq === "XFMR" ||
    rawEq === "DC"
      ? rawEq
      : "GEN";
  const jRaw = optNum(row, ["jbus", "j"]);
  const kRaw = optNum(row, ["kbus", "k"]);
  return {
    eqType,
    i: num(row, ["ibus", "i"], 0),
    ...(jRaw !== undefined && jRaw !== 0 ? { j: jRaw } : {}),
    ...(kRaw !== undefined && kRaw !== 0 ? { k: kRaw } : {}),
    id: str(row, ["eqid", "id"], "1"),
    ni: num(row, "ni", 0),
  };
}

function parseCsvScalar(token: string): string | number {
  const trimmed = token.trim();
  if (trimmed === "") return "";
  if (
    trimmed.length >= 2 &&
    ((trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") ||
      (trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"'))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : trimmed;
}

function canonicalLinesToRawxTable(canonicalKey: string, lines: string[]): { fields: string[]; data: unknown[][] } {
  const defaultFields: Record<string, string[]> = {
    zone: ["izone", "zoname"],
    owner: ["iowner", "owname"],
    interAreaTransfer: ["arfrom", "arto", "trid", "ptran"],
    multiSectionLine: ["ibus", "jbus", "mslid", "met", "dum1", "dum2"],
  };
  const data = lines.map((line) => tokenizeRawLine(line).map(parseCsvScalar));
  const maxCols = data.reduce((m, r) => Math.max(m, r.length), 0);
  const preset = defaultFields[canonicalKey];
  const fields: string[] = [];
  for (let i = 0; i < maxCols; i++) {
    fields.push(preset?.[i] ?? `col${i + 1}`);
  }
  return { fields, data };
}

/**
 * Serializes a `PsseCase` into Siemens PSS/E v35+ `.rawx` JSON format.
 */
export function writeRawx(c: PsseCase): string {
  const rev = c.header.rev >= 35 ? c.header.rev : 35;

  const network: Record<string, unknown> = {
    caseid: {
      fields: ["ic", "sbase", "rev", "xfrrat", "nxfrat", "basfrq", "title1", "title2"],
      data: [[c.header.ic, c.header.sbase, rev, c.header.xfrrat, c.header.nxfrat, c.header.basfrq, c.title1, c.title2]],
    },
    bus: {
      fields: ["ibus", "name", "baskv", "ide", "area", "zone", "owner", "vm", "va", "nvhi", "nvlo", "evhi", "evlo"],
      data: Array.from(c.buses.values()).map((b) => [
        b.i,
        b.name,
        b.baseKv,
        b.ide,
        b.area,
        b.zone,
        b.owner,
        b.vm,
        b.va,
        b.nvhi ?? 1.1,
        b.nvlo ?? 0.9,
        b.evhi ?? 1.1,
        b.evlo ?? 0.9,
      ]),
    },
    load: {
      fields: [
        "ibus",
        "loadid",
        "stat",
        "area",
        "zone",
        "pl",
        "ql",
        "ip",
        "iq",
        "yp",
        "yq",
        "owner",
        "scale",
        "intrpt",
      ],
      data: c.loads.map((l) => [
        l.i,
        l.id,
        l.status,
        l.area,
        l.zone,
        l.pl,
        l.ql,
        l.ip,
        l.iq,
        l.yp,
        l.yq,
        l.owner,
        l.scale,
        l.intrct,
      ]),
    },
    fxshunt: {
      fields: ["ibus", "shntid", "stat", "gl", "bl"],
      data: c.fixedShunts.map((s) => [s.i, s.id, s.status, s.gl, s.bl]),
    },
    gen: {
      fields: [
        "ibus",
        "machid",
        "pg",
        "qg",
        "qt",
        "qb",
        "vs",
        "ireg",
        "nreg",
        "mbase",
        "zr",
        "zx",
        "rt",
        "xt",
        "gtap",
        "stat",
        "rmpct",
        "pt",
        "pb",
        "o1",
        "f1",
      ],
      data: c.generators.map((g) => [
        g.i,
        g.id,
        g.pg,
        g.qg,
        g.qt,
        g.qb,
        g.vs,
        g.ireg,
        0,
        g.mbase,
        g.zr,
        g.zx,
        g.rt,
        g.xt,
        g.gtap,
        g.stat,
        g.rmpct,
        g.pt,
        g.pb,
        g.o1 ?? 1,
        g.f1 ?? 1.0,
      ]),
    },
    acline: {
      fields: [
        "ibus",
        "jbus",
        "ckt",
        "rpu",
        "xpu",
        "bpu",
        "name",
        "rate1",
        "rate2",
        "rate3",
        "gi",
        "bi",
        "gj",
        "bj",
        "stat",
        "met",
        "len",
        "o1",
        "f1",
      ],
      data: c.branches.map((br) => [
        br.i,
        br.j,
        br.ckt,
        br.r,
        br.x,
        br.b,
        "",
        br.rateA,
        br.rateB,
        br.rateC,
        br.gi,
        br.bi,
        br.gj,
        br.bj,
        br.st,
        br.met,
        br.len,
        br.o1 ?? 1,
        br.f1 ?? 1.0,
      ]),
    },
    transformer: {
      fields: [
        "ibus",
        "jbus",
        "kbus",
        "ckt",
        "cw",
        "cz",
        "cm",
        "mag1",
        "mag2",
        "nmetr",
        "name",
        "stat",
        "o1",
        "f1",
        "r1_2",
        "x1_2",
        "sbase1_2",
        "r2_3",
        "x2_3",
        "sbase2_3",
        "r3_1",
        "x3_1",
        "sbase3_1",
        "vmstar",
        "anstar",
        "windv1",
        "nomv1",
        "ang1",
        "rate1_1",
        "rate1_2",
        "rate1_3",
        "cod1",
        "cont1",
        "rma1",
        "rmi1",
        "vma1",
        "vmi1",
        "ntp1",
        "tab1",
        "cr1",
        "cx1",
        "cnxa1",
        "windv2",
        "nomv2",
        "ang2",
        "rate2_1",
        "rate2_2",
        "rate2_3",
        "windv3",
        "nomv3",
        "ang3",
        "rate3_1",
        "rate3_2",
        "rate3_3",
      ],
      data: c.transformers.map((t) => [
        t.i,
        t.j,
        t.k,
        t.ckt,
        t.cw,
        t.cz ?? 1,
        t.cm,
        t.mag1,
        t.mag2,
        t.nmetr,
        t.name,
        t.stat,
        t.o1 ?? 1,
        t.f1 ?? 1.0,
        t.r12,
        t.x12,
        t.sbase12,
        t.r23 ?? 0,
        t.x23 ?? 0,
        t.sbase23 ?? 0,
        t.r31 ?? 0,
        t.x31 ?? 0,
        t.sbase31 ?? 0,
        t.vmstar ?? 1.0,
        t.anstar ?? 0.0,
        t.windv1,
        t.nomv1,
        t.ang1,
        t.rata1,
        t.ratb1,
        t.ratc1,
        t.cod1,
        t.cont1,
        t.rma1,
        t.rmi1,
        t.vma1,
        t.vmi1,
        t.ntp1,
        t.tab1,
        t.cr1,
        t.cx1,
        t.cnxa1,
        t.windv2,
        t.nomv2,
        t.ang2 ?? 0,
        t.rata2 ?? 0,
        t.ratb2 ?? 0,
        t.ratc2 ?? 0,
        t.windv3 ?? 1.0,
        t.nomv3 ?? 0,
        t.ang3 ?? 0,
        t.rata3 ?? 0,
        t.ratb3 ?? 0,
        t.ratc3 ?? 0,
      ]),
    },
    area: {
      fields: ["iarea", "isw", "pdes", "ptol", "arname"],
      data: c.areas.map((a) => [a.i, a.isw, a.pdes, a.ptol, a.arname]),
    },
    twotermdc: {
      fields: [
        "name",
        "mdc",
        "rdc",
        "setvl",
        "vschd",
        "vcmod",
        "rcomp",
        "delti",
        "meter",
        "dcvmin",
        "cccitmx",
        "cccacc",
        "ipr",
        "nbr",
        "anmxr",
        "anmnr",
        "rcr",
        "xcr",
        "ebasr",
        "trr",
        "tapr",
        "tmxr",
        "tmnr",
        "stpr",
        "icr",
        "ifr",
        "itr",
        "idr",
        "xcapr",
        "ipi",
        "nbi",
        "anmxi",
        "anmni",
        "rci",
        "xci",
        "ebasi",
        "tri",
        "tapi",
        "tmxi",
        "tmni",
        "stpi",
        "ici",
        "ifi",
        "iti",
        "idi",
        "xcapi",
      ],
      data: c.twoTerminalDc.map((dc) => {
        const l1 = dc.line1Rest ?? [];
        const rToks = dc.rectifierLine ? tokenizeRawLine(dc.rectifierLine) : [];
        const iToks = dc.inverterLine ? tokenizeRawLine(dc.inverterLine) : [];
        const rNum = (idx: number, def = 0): number => (rToks[idx] !== undefined ? readNumVal(rToks[idx], def) : def);
        const iNum = (idx: number, def = 0): number => (iToks[idx] !== undefined ? readNumVal(iToks[idx], def) : def);
        return [
          dc.name ?? String(dc.i),
          dc.mdc,
          dc.rdc,
          dc.setvl,
          dc.vschd,
          dc.vcmod,
          dc.rcomp,
          dc.deltm,
          l1[0] ? l1[0].replace(/^'|'$/g, "") : "R",
          l1[1] !== undefined ? readNumVal(l1[1], 0) : 0,
          l1[2] !== undefined ? readNumVal(l1[2], 20) : 20,
          l1[3] !== undefined ? readNumVal(l1[3], 1.0) : 1.0,
          dc.ipr ?? rNum(0, 0),
          rNum(1, 1),
          rNum(2, 0),
          rNum(3, 0),
          rNum(4, 0),
          rNum(5, 0),
          rNum(6, 0),
          rNum(7, 1),
          rNum(8, 1),
          rNum(9, 1.1),
          rNum(10, 0.9),
          rNum(11, 0.00625),
          rNum(12, 0),
          rNum(13, 0),
          rNum(14, 0),
          rToks[15] ? rToks[15].replace(/^'|'$/g, "") : "1",
          rNum(16, 0),
          dc.ipi ?? iNum(0, 0),
          iNum(1, 1),
          iNum(2, 0),
          iNum(3, 0),
          iNum(4, 0),
          iNum(5, 0),
          iNum(6, 0),
          iNum(7, 1),
          iNum(8, 1),
          iNum(9, 1.1),
          iNum(10, 0.9),
          iNum(11, 0.00625),
          iNum(12, 0),
          iNum(13, 0),
          iNum(14, 0),
          iToks[15] ? iToks[15].replace(/^'|'$/g, "") : "1",
          iNum(16, 0),
        ];
      }),
    },
    vscdc: {
      fields: ["name", "mdc", "rdc", "o1", "f1", "ibus1", "ibus2"],
      data: c.vscDc.map((vsc) => [
        vsc.name,
        vsc.mdc,
        vsc.rdc,
        vsc.o1 ?? 1,
        vsc.f1 ?? 1.0,
        vsc.ibus1 ?? 0,
        vsc.ibus2 ?? 0,
      ]),
    },
    swshunt: {
      fields: [
        "ibus",
        "shntid",
        "modsw",
        "adjm",
        "stat",
        "vswhi",
        "vswlo",
        "swreg",
        "rmpct",
        "rmidnt",
        "binit",
        "n1",
        "b1",
        "n2",
        "b2",
        "n3",
        "b3",
        "n4",
        "b4",
        "n5",
        "b5",
        "n6",
        "b6",
        "n7",
        "b7",
        "n8",
        "b8",
      ],
      data: c.switchedShunts.map((sw) => [
        sw.i,
        sw.id ?? "1",
        sw.modsw,
        sw.adjm,
        sw.stat,
        sw.vswhi,
        sw.vswlo,
        sw.swrem,
        sw.rmpct,
        sw.rmidnt,
        sw.binit,
        sw.n1,
        sw.b1,
        sw.n2 ?? 0,
        sw.b2 ?? 0,
        sw.n3 ?? 0,
        sw.b3 ?? 0,
        sw.n4 ?? 0,
        sw.b4 ?? 0,
        sw.n5 ?? 0,
        sw.b5 ?? 0,
        sw.n6 ?? 0,
        sw.b6 ?? 0,
        sw.n7 ?? 0,
        sw.b7 ?? 0,
        sw.n8 ?? 0,
        sw.b8 ?? 0,
      ]),
    },
  };

  if (c.systemSwitchingDevices && c.systemSwitchingDevices.length > 0) {
    network["sysswd"] = {
      fields: ["ibus", "jbus", "ckt", "xpu", "rate1", "rate2", "rate3", "stat", "nstat", "met", "stype", "name"],
      data: c.systemSwitchingDevices.map((swd) => [
        swd.i,
        swd.j,
        swd.ckt,
        swd.x,
        swd.rate1,
        swd.rate2,
        swd.rate3,
        swd.stat,
        swd.nstat,
        swd.met,
        swd.stype,
        swd.name,
      ]),
    };
  }

  if (c.substations && c.substations.length > 0) {
    const subRows: unknown[][] = [];
    const nodeRows: unknown[][] = [];
    const switchRows: unknown[][] = [];
    const termRows: unknown[][] = [];
    for (const sub of c.substations) {
      subRows.push([sub.is, sub.name, sub.lati, sub.long, sub.sgr]);
      for (const n of sub.nodes) {
        nodeRows.push([sub.is, n.ni, n.name, n.ibus, n.status]);
      }
      for (const sw of sub.switches) {
        switchRows.push([sub.is, sw.ni, sw.nj, sw.id, sw.x, sw.rate1, sw.rate2, sw.rate3, sw.status, sw.type, sw.name]);
      }
      for (const t of sub.terminals) {
        termRows.push([sub.is, t.eqType, t.i, t.j ?? 0, t.k ?? 0, t.id, t.ni]);
      }
    }
    network["sub"] = { fields: ["is", "name", "lati", "long", "sgr"], data: subRows };
    network["subnode"] = { fields: ["is", "ni", "name", "ibus", "stat"], data: nodeRows };
    network["subswd"] = {
      fields: ["is", "ni", "nj", "id", "xpu", "rate1", "rate2", "rate3", "stat", "type", "name"],
      data: switchRows,
    };
    network["subterm"] = { fields: ["is", "eqtype", "ibus", "jbus", "kbus", "id", "ni"], data: termRows };
  }

  // Forward-compatible support for Track D optional typed collections (impedanceCorrections / multiSectionLines)
  const ext = c as unknown as Record<string, unknown>;
  const emittedSections = new Set<string>(Object.keys(network));

  if (c.rawSections) {
    // Emit lossless rawx-prefixed entries first
    for (const [key, lines] of c.rawSections.entries()) {
      if (!key.startsWith(RAWX_PREFIX)) continue;
      const rawxKey = key.slice(RAWX_PREFIX.length);
      if (lines[0] !== undefined) {
        try {
          network[rawxKey] = JSON.parse(lines[0]);
          emittedSections.add(rawxKey.toLowerCase());
        } catch {
          network[rawxKey] = lines;
          emittedSections.add(rawxKey.toLowerCase());
        }
      }
    }
    // Emit canonical unmodeled or custom sections not already emitted via rawx:
    for (const [key, lines] of c.rawSections.entries()) {
      if (key.startsWith(RAWX_PREFIX) || lines.length === 0) continue;
      const mappedRawxKey = CANONICAL_TO_RAWX_SECTION[key];
      if (mappedRawxKey) {
        if (!emittedSections.has(mappedRawxKey.toLowerCase())) {
          network[mappedRawxKey] = canonicalLinesToRawxTable(key, lines);
          emittedSections.add(mappedRawxKey.toLowerCase());
        }
      } else if (!emittedSections.has(key.toLowerCase())) {
        if (lines.length === 1 && lines[0] !== undefined) {
          try {
            network[key] = JSON.parse(lines[0]);
          } catch {
            network[key] = lines;
          }
        } else {
          network[key] = lines;
        }
        emittedSections.add(key.toLowerCase());
      }
    }
  }

  if (
    !emittedSections.has("impcor") &&
    Array.isArray(ext["impedanceCorrections"]) &&
    ext["impedanceCorrections"].length > 0
  ) {
    network["impcor"] = ext["impedanceCorrections"];
  }
  if (
    !emittedSections.has("multisec") &&
    Array.isArray(ext["multiSectionLines"]) &&
    ext["multiSectionLines"].length > 0
  ) {
    network["multisec"] = ext["multiSectionLines"];
  }

  return JSON.stringify({ network }, null, 2) + "\n";
}
