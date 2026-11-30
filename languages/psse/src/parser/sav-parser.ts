// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PSS/E Binary Saved Case (`.sav`) & Dynamic Channel Output (`.out`) Serializer/Deserializer.
 *
 * Fully powered by `@modelscript/dsl` declarative bidirectional binary codecs:
 *   1. Compact binary `.sav` power flow case snapshot read/write (`serializePsseSav`, `parsePsseSav`)
 *      plus compiled AssemblyScript WASM linear-memory SoA codec (`createPsseSavWasmCodec`).
 *   2. Binary `.out` dynamic simulation channel output read/write (`serializePsseOut`,
 *      `serializeFortranUnformattedPsseOut`, `parsePsseOut`) plus chunked streaming (`streamPsseOut`)
 *      and O(1) fixed-stride window seeking (`readPsseOutWindow`).
 */

import { codec, createRuntimeBinaryCodec, defineBinaryCodec } from "@modelscript/dsl";
import type { PsseTransientResult } from "../solver/ac-powerflow.js";
import {
  type AreaRecord,
  type BranchRecord,
  type BusRecord,
  type BusType,
  type FixedShuntRecord,
  type GeneratorRecord,
  type LoadRecord,
  type PsseCase,
  type SubstationNodeRecord,
  type SubstationRecord,
  type SubstationSwitchRecord,
  type SubstationTerminalRecord,
  type SwitchedShuntRecord,
  type SystemSwitchingDeviceRecord,
  type TransformerRecord,
  type TwoTerminalDcRecord,
  type VscDcRecord,
} from "../types.js";
import { psseOutStreamCodecDef } from "./codec-defs.js";
export { createPsseSavWasmCodec, readPsseOutWindow, streamPsseOut } from "./codecs.js";

const SAV_MAGIC = "PSSE_SAV";
const SOA_MAGIC = "PSSE_SOA";
const OUT_MAGIC = "PSSE_OUT";
const FORMAT_VERSION = 35;

export type PsseSavContainerFormat = "modelscript_sav" | "modelscript_soa" | "siemens_pti_sav" | "unknown";

export interface PsseSavDiagnostic {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
}

export interface PsseSavHeaderInspection {
  format: PsseSavContainerFormat;
  isModelscriptContainer: boolean;
  isNativeSiemensPti: boolean;
  detectedVersion: number | null;
  endianness: "le" | "be" | "unknown";
  caseTitles: string[];
  busLabels: string[];
  diagnostics: PsseSavDiagnostic[];
}

export interface ParsePsseSavResult {
  ok: boolean;
  psseCase?: PsseCase | undefined;
  inspection: PsseSavHeaderInspection;
  diagnostics: PsseSavDiagnostic[];
}

export class PsseSavParseError extends Error {
  public readonly inspection: PsseSavHeaderInspection;
  public readonly diagnostics: PsseSavDiagnostic[];

  constructor(message: string, inspection: PsseSavHeaderInspection) {
    super(message);
    this.name = "PsseSavParseError";
    this.inspection = inspection;
    this.diagnostics = inspection.diagnostics;
  }
}

/**
 * Parsed PSS/E `.out` dynamic channel output file.
 */
export interface PsseOutChannelData {
  version: number;
  caseTitle: string;
  channelNames: string[];
  channelUnits: string[];
  time: Float64Array;
  /** Channel values indexed by channel index (0..numChannels-1), each of length `time.length`. */
  channels: Float64Array[];
  /** Lookup map by channel name (`delta_Bus1_deg`, `Vm_Bus1_pu`, etc.). */
  byName: Record<string, Float64Array>;
}

/**
 * Declarative `@modelscript/dsl` bidirectional codec for full PSS/E `.sav` binary snapshots
 * (buses, loads, fixed shunts, generators, branches, transformers, areas, switched shunts).
 */
const psseSavFullCodec = createRuntimeBinaryCodec(
  defineBinaryCodec({
    name: "psse_sav_full",
    endian: "le",
    versions: [26, 29, 30, 31, 32, 33, 34, 35, 36],
    root: codec.struct({
      magic: codec.magic(SAV_MAGIC),
      version: codec.u32(),
      ic: codec.i32(),
      sbase: codec.f64(),
      rev: codec.i32(),
      xfrrat: codec.f64(),
      nxfrat: codec.f64(),
      basfrq: codec.f64(),
      title1: codec.lenPrefixedStr("u32"),
      title2: codec.lenPrefixedStr("u32"),
      busCount: codec.u32(),
      buses: codec.repeat(
        "busCount",
        codec.struct({
          i: codec.i32(),
          name: codec.fixedStr(12),
          baseKv: codec.f64(),
          ide: codec.i32(),
          area: codec.i32(),
          zone: codec.i32(),
          owner: codec.i32(),
          vm: codec.f64(),
          va: codec.f64(),
          nvhi: codec.f64(),
          nvlo: codec.f64(),
          evhi: codec.f64(),
          evlo: codec.f64(),
        }),
      ),
      loadCount: codec.u32(),
      loads: codec.repeat(
        "loadCount",
        codec.struct({
          i: codec.i32(),
          id: codec.fixedStr(2),
          status: codec.i32(),
          area: codec.i32(),
          zone: codec.i32(),
          pl: codec.f64(),
          ql: codec.f64(),
          ip: codec.f64(),
          iq: codec.f64(),
          yp: codec.f64(),
          yq: codec.f64(),
          owner: codec.i32(),
          scale: codec.i32(),
          intrct: codec.i32(),
        }),
      ),
      shuntCount: codec.u32(),
      fixedShunts: codec.repeat(
        "shuntCount",
        codec.struct({
          i: codec.i32(),
          id: codec.fixedStr(2),
          status: codec.i32(),
          gl: codec.f64(),
          bl: codec.f64(),
        }),
      ),
      genCount: codec.u32(),
      generators: codec.repeat(
        "genCount",
        codec.struct({
          i: codec.i32(),
          id: codec.fixedStr(2),
          pg: codec.f64(),
          qg: codec.f64(),
          qt: codec.f64(),
          qb: codec.f64(),
          vs: codec.f64(),
          ireg: codec.i32(),
          mbase: codec.f64(),
          zr: codec.f64(),
          zx: codec.f64(),
          rt: codec.f64(),
          xt: codec.f64(),
          gtap: codec.f64(),
          stat: codec.i32(),
          rmpct: codec.f64(),
          pt: codec.f64(),
          pb: codec.f64(),
        }),
      ),
      branchCount: codec.u32(),
      branches: codec.repeat(
        "branchCount",
        codec.struct({
          i: codec.i32(),
          j: codec.i32(),
          ckt: codec.fixedStr(2),
          r: codec.f64(),
          x: codec.f64(),
          b: codec.f64(),
          rateA: codec.f64(),
          rateB: codec.f64(),
          rateC: codec.f64(),
          gi: codec.f64(),
          bi: codec.f64(),
          gj: codec.f64(),
          bj: codec.f64(),
          st: codec.i32(),
          met: codec.i32(),
          len: codec.f64(),
        }),
      ),
      xfmrCount: codec.u32(),
      transformers: codec.repeat(
        "xfmrCount",
        codec.struct({
          i: codec.i32(),
          j: codec.i32(),
          k: codec.i32(),
          ckt: codec.fixedStr(2),
          cw: codec.i32(),
          cz: codec.i32(),
          cm: codec.i32(),
          mag1: codec.f64(),
          mag2: codec.f64(),
          nmetr: codec.i32(),
          name: codec.fixedStr(12),
          stat: codec.i32(),
          r12: codec.f64(),
          x12: codec.f64(),
          sbase12: codec.f64(),
          r23: codec.f64(),
          x23: codec.f64(),
          sbase23: codec.f64(),
          r31: codec.f64(),
          x31: codec.f64(),
          sbase31: codec.f64(),
          vmstar: codec.f64(),
          anstar: codec.f64(),
          windv1: codec.f64(),
          nomv1: codec.f64(),
          ang1: codec.f64(),
          rata1: codec.f64(),
          ratb1: codec.f64(),
          ratc1: codec.f64(),
          cod1: codec.i32(),
          cont1: codec.i32(),
          rma1: codec.f64(),
          rmi1: codec.f64(),
          vma1: codec.f64(),
          vmi1: codec.f64(),
          ntp1: codec.i32(),
          tab1: codec.i32(),
          cr1: codec.f64(),
          cx1: codec.f64(),
          cnxa1: codec.f64(),
          windv2: codec.f64(),
          nomv2: codec.f64(),
          ang2: codec.f64(),
          rata2: codec.f64(),
          ratb2: codec.f64(),
          ratc2: codec.f64(),
          windv3: codec.f64(),
          nomv3: codec.f64(),
          ang3: codec.f64(),
          rata3: codec.f64(),
          ratb3: codec.f64(),
          ratc3: codec.f64(),
        }),
      ),
      areaCount: codec.u32(),
      areas: codec.repeat(
        "areaCount",
        codec.struct({
          i: codec.i32(),
          isw: codec.i32(),
          pdes: codec.f64(),
          ptol: codec.f64(),
          arname: codec.fixedStr(12),
        }),
      ),
      swShuntCount: codec.u32(),
      switchedShunts: codec.repeat(
        "swShuntCount",
        codec.struct({
          i: codec.i32(),
          id: codec.fixedStr(4),
          modsw: codec.i32(),
          adjm: codec.i32(),
          stat: codec.i32(),
          vswhi: codec.f64(),
          vswlo: codec.f64(),
          swrem: codec.i32(),
          rmpct: codec.f64(),
          rmidnt: codec.fixedStr(12),
          binit: codec.f64(),
          n1: codec.i32(),
          b1: codec.f64(),
          n2: codec.i32(),
          b2: codec.f64(),
          n3: codec.i32(),
          b3: codec.f64(),
          n4: codec.i32(),
          b4: codec.f64(),
          n5: codec.i32(),
          b5: codec.f64(),
          n6: codec.i32(),
          b6: codec.f64(),
          n7: codec.i32(),
          b7: codec.f64(),
          n8: codec.i32(),
          b8: codec.f64(),
          stepMask: codec.u32(),
        }),
      ),
      twoTerminalDcCount: codec.u32(),
      twoTerminalDc: codec.repeat(
        "twoTerminalDcCount",
        codec.struct({
          i: codec.i32(),
          name: codec.lenPrefixedStr("u32"),
          hasName: codec.u32(),
          mdc: codec.i32(),
          rdc: codec.f64(),
          setvl: codec.f64(),
          vschd: codec.f64(),
          vcmod: codec.f64(),
          rcomp: codec.f64(),
          deltm: codec.f64(),
          ipr: codec.i32(),
          ipi: codec.i32(),
          rectifierLine: codec.lenPrefixedStr("u32"),
          inverterLine: codec.lenPrefixedStr("u32"),
        }),
      ),
      vscDcCount: codec.u32(),
      vscDc: codec.repeat(
        "vscDcCount",
        codec.struct({
          name: codec.lenPrefixedStr("u32"),
          mdc: codec.i32(),
          rdc: codec.f64(),
          ibus1: codec.i32(),
          ibus2: codec.i32(),
          o1: codec.i32(),
          f1: codec.f64(),
          conv1Line: codec.lenPrefixedStr("u32"),
          conv2Line: codec.lenPrefixedStr("u32"),
        }),
      ),
      swdCount: codec.u32(),
      systemSwitchingDevices: codec.repeat(
        "swdCount",
        codec.struct({
          i: codec.i32(),
          j: codec.i32(),
          ckt: codec.fixedStr(2),
          x: codec.f64(),
          rate1: codec.f64(),
          rate2: codec.f64(),
          rate3: codec.f64(),
          stat: codec.i32(),
          nstat: codec.i32(),
          met: codec.i32(),
          stype: codec.i32(),
          name: codec.fixedStr(12),
        }),
      ),
      substationCount: codec.u32(),
      substations: codec.repeat(
        "substationCount",
        codec.struct({
          is: codec.i32(),
          name: codec.fixedStr(12),
          lati: codec.f64(),
          long: codec.f64(),
          sgr: codec.f64(),
          nodeCount: codec.u32(),
          nodes: codec.repeat(
            "nodeCount",
            codec.struct({
              ni: codec.i32(),
              name: codec.fixedStr(12),
              ibus: codec.i32(),
              status: codec.i32(),
            }),
          ),
          switchCount: codec.u32(),
          switches: codec.repeat(
            "switchCount",
            codec.struct({
              ni: codec.i32(),
              nj: codec.i32(),
              id: codec.fixedStr(2),
              x: codec.f64(),
              rate1: codec.f64(),
              rate2: codec.f64(),
              rate3: codec.f64(),
              status: codec.i32(),
              type: codec.i32(),
              name: codec.fixedStr(12),
            }),
          ),
          termCount: codec.u32(),
          terminals: codec.repeat(
            "termCount",
            codec.struct({
              eqType: codec.fixedStr(8),
              i: codec.i32(),
              j: codec.i32(),
              k: codec.i32(),
              hasJ: codec.u32(),
              hasK: codec.u32(),
              id: codec.fixedStr(2),
              ni: codec.i32(),
            }),
          ),
        }),
      ),
    }),
  }),
);

/** Unified streamable `PSSE_OUT` runtime codec (identical wire layout to `psseOutStreamCodecDef`). */
const psseOutStreamRuntimeCodec = createRuntimeBinaryCodec(psseOutStreamCodecDef);

/**
 * Declarative `@modelscript/dsl` codec for ModelScript's channel-major `PSSE_OUT` 64-bit format.
 */
const psseOutChannelMajorCodec = createRuntimeBinaryCodec(
  defineBinaryCodec({
    name: "psse_out_channel_major",
    endian: "le",
    versions: [33, 34, 35, 36],
    root: codec.struct({
      magic: codec.magic(OUT_MAGIC),
      version: codec.u32(),
      caseTitle: codec.lenPrefixedStr("u32"),
      nChannels: codec.u32(),
      nSteps: codec.u32(),
      channelMeta: codec.repeat(
        "nChannels",
        codec.struct({
          name: codec.lenPrefixedStr("u32"),
          unit: codec.lenPrefixedStr("u32"),
        }),
      ),
      time: codec.repeat("nSteps", codec.f64()),
      channels: codec.repeat("nChannels", codec.repeat("nSteps", codec.f64())),
    }),
  }),
);

/**
 * Declarative `@modelscript/dsl` header codec for legacy PSS/E v33/v34 Fortran unformatted `.out`.
 */
const psseOutFortranHeaderCodec = createRuntimeBinaryCodec(
  defineBinaryCodec({
    name: "psse_out_fortran_legacy",
    endian: "le",
    versions: [33, 34],
    root: codec.struct({
      headerRec: codec.fortranRecord(
        codec.struct({
          tag: codec.fixedStr(8),
          nChannels: codec.i32(),
        }),
        4,
      ),
      titleRec: codec.fortranRecord(
        codec.struct({
          title1: codec.fixedStr(60),
          title2: codec.fixedStr(60),
        }),
        4,
      ),
    }),
  }),
);

function matchAsciiMagic(buffer: Uint8Array, magic: string): boolean {
  if (buffer.byteLength < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (buffer[i] !== magic.charCodeAt(i)) return false;
  }
  return true;
}

function isPrintableAsciiByte(b: number): boolean {
  return b >= 0x20 && b <= 0x7e;
}

function decodeAsciiSlice(buffer: Uint8Array, start: number, end: number): string {
  let s = "";
  for (let i = start; i < end; i++) {
    const b = buffer[i]!;
    s += isPrintableAsciiByte(b) ? String.fromCharCode(b) : " ";
  }
  return s;
}

function extractAsciiRuns(buffer: Uint8Array, start: number, end: number, minLen = 6): string[] {
  const runs: string[] = [];
  const limit = Math.min(end, buffer.byteLength);
  let runStart = -1;
  for (let i = start; i <= limit; i++) {
    const printable = i < limit && isPrintableAsciiByte(buffer[i]!);
    if (printable) {
      if (runStart === -1) runStart = i;
    } else if (runStart !== -1) {
      if (i - runStart >= minLen) {
        const text = decodeAsciiSlice(buffer, runStart, i).trim();
        if (text.length >= minLen && /[A-Za-z]{2}/.test(text)) {
          runs.push(text);
        }
      }
      runStart = -1;
    }
  }
  return runs;
}

interface FortranProbeResult {
  matched: boolean;
  endian: "le" | "be" | "unknown";
  recordCount: number;
  firstRecPayloadStart: number;
  firstRecLen: number;
  versionHint: number | null;
  asciiRecords: string[];
}

function probeFortranSequentialHeader(buffer: Uint8Array): FortranProbeResult {
  const empty: FortranProbeResult = {
    matched: false,
    endian: "unknown",
    recordCount: 0,
    firstRecPayloadStart: 0,
    firstRecLen: 0,
    versionHint: null,
    asciiRecords: [],
  };
  if (buffer.byteLength < 12) return empty;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  for (const le of [true, false]) {
    let pos = 0;
    let count = 0;
    let versionHint: number | null = null;
    let firstLen = 0;
    const asciiRecords: string[] = [];

    while (pos + 8 <= buffer.byteLength && count < 6) {
      const recLen = view.getUint32(pos, le);
      if (recLen === 0 || recLen > 65536 || pos + 8 + recLen > buffer.byteLength) break;
      const tailLen = view.getUint32(pos + 4 + recLen, le);
      if (tailLen !== recLen) break;

      if (count === 0) firstLen = recLen;
      const payloadStart = pos + 4;
      if (recLen >= 4 && recLen <= 64 && versionHint === null) {
        const v0 = view.getInt32(payloadStart, le);
        if (v0 >= 26 && v0 <= 36) versionHint = v0;
        else if (recLen >= 8) {
          const v1 = view.getInt32(payloadStart + 4, le);
          if (v1 >= 26 && v1 <= 36) versionHint = v1;
        }
      }
      if (recLen >= 16 && count <= 2) {
        for (const run of extractAsciiRuns(buffer, payloadStart, payloadStart + recLen, 13)) {
          if (!asciiRecords.includes(run)) asciiRecords.push(run);
        }
      }
      count++;
      pos += 8 + recLen;
    }

    if (count >= 2 || (count === 1 && (versionHint !== null || asciiRecords.length > 0))) {
      return {
        matched: true,
        endian: le ? "le" : "be",
        recordCount: count,
        firstRecPayloadStart: 4,
        firstRecLen: firstLen,
        versionHint,
        asciiRecords,
      };
    }
  }
  return empty;
}

function detectPtiVersionFromAscii(text: string): number | null {
  const m = text.match(/\bPSS(?:\(R\))?\/?E[-\s_]*(3[0-6]|2[69])\b/i);
  if (m?.[1]) return Number(m[1]);
  const m2 = text.match(/\bPSSE[-\s_]*(3[0-6]|2[69])\b/i);
  if (m2?.[1]) return Number(m2[1]);
  const m3 = text.match(/\bREV(?:ISION)?\s*(3[0-6]|2[69])\b/i);
  if (m3?.[1]) return Number(m3[1]);
  return null;
}

function extractBusLabelCandidates(
  buffer: Uint8Array,
  startOffset: number,
  excludeTexts: ReadonlySet<string>,
  maxLabels = 64,
): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  const scanEnd = Math.min(buffer.byteLength, startOffset + 262144);

  const pushLabel = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed.length < 2 || trimmed.length > 12) return;
    if (!/^[A-Za-z][A-Za-z0-9_\-. ]*$/.test(trimmed)) return;
    if (/^(PSS\/?E|SIEMENS|SAVNW|PSSE_SAV|PSSE_SOA|PSSE_OUT)/i.test(trimmed)) return;
    if (excludeTexts.has(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    labels.push(trimmed);
  };

  // Scan 12-byte blank-padded PSS/E bus name fields (even non-aligned offsets)
  for (let i = startOffset; i + 12 <= scanEnd && labels.length < maxLabels; i++) {
    let allPrintable = true;
    let hasTrailingSpace = false;
    for (let k = 0; k < 12; k++) {
      const b = buffer[i + k]!;
      if (!isPrintableAsciiByte(b)) {
        allPrintable = false;
        break;
      }
      if (k >= 2 && b === 0x20) hasTrailingSpace = true;
    }
    if (!allPrintable || !hasTrailingSpace) continue;
    const prevByte = i > 0 ? buffer[i - 1]! : 0;
    const nextByte = i + 12 < buffer.byteLength ? buffer[i + 12]! : 0;
    // Prefer delimited 12-byte fixed slots (bounded by non-ASCII or record metadata)
    if (!isPrintableAsciiByte(prevByte) || !isPrintableAsciiByte(nextByte)) {
      const slot = decodeAsciiSlice(buffer, i, i + 12);
      const trimmed = slot.trimEnd();
      if (trimmed.length >= 2 && trimmed.length <= 12 && slot.endsWith(" ")) {
        pushLabel(trimmed);
        i += 11;
      }
    }
  }

  return labels;
}

/**
 * Checks whether a byte buffer has the ModelScript PSS/E `.sav` binary magic signature (`PSSE_SAV`).
 */
export function isPsseSavBuffer(buffer: Uint8Array): boolean {
  if (buffer.byteLength < 12) return false;
  return matchAsciiMagic(buffer, SAV_MAGIC);
}

/**
 * Checks whether a byte buffer appears to be a native Siemens PTI PSS/E `.sav` binary snapshot
 * (v32/v33/v34/v35) rather than a ModelScript `PSSE_SAV` / `PSSE_SOA` container.
 */
export function isNativeSiemensPtiSavBuffer(buffer: Uint8Array): boolean {
  return inspectPsseSavBuffer(buffer).isNativeSiemensPti;
}

/**
 * Inspects a `.sav` byte buffer to distinguish ModelScript containers (`PSSE_SAV`, `PSSE_SOA`)
 * from native Siemens PTI v32/v33/v34/v35 binary `.sav` snapshots, extracting readable
 * header titles, bus labels, and structured diagnostics.
 */
export function inspectPsseSavBuffer(buffer: Uint8Array): PsseSavHeaderInspection {
  if (buffer.byteLength < 12) {
    return {
      format: "unknown",
      isModelscriptContainer: false,
      isNativeSiemensPti: false,
      detectedVersion: null,
      endianness: "unknown",
      caseTitles: [],
      busLabels: [],
      diagnostics: [
        {
          severity: "error",
          code: "PSSE_SAV_TOO_SHORT",
          message: `Buffer is too short (${buffer.byteLength} bytes) to contain a valid PSS/E .sav header.`,
        },
      ],
    };
  }

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  if (matchAsciiMagic(buffer, SAV_MAGIC)) {
    const version = view.getUint32(8, true);
    const caseTitles: string[] = [];
    const busLabels: string[] = [];
    try {
      let pos = 44; // 8(magic) + 4(ver) + 4(ic) + 8(sbase) + 4(rev) + 8(xfrrat) + 8(nxfrat) + 8(basfrq) = 52!
      pos = 52;
      if (pos + 4 <= buffer.byteLength) {
        const t1Len = view.getUint32(pos, true);
        pos += 4;
        if (t1Len <= 1024 && pos + t1Len <= buffer.byteLength) {
          const t1 = new TextDecoder().decode(buffer.subarray(pos, pos + t1Len)).trim();
          if (t1) caseTitles.push(t1);
          pos += t1Len;
          if (pos + 4 <= buffer.byteLength) {
            const t2Len = view.getUint32(pos, true);
            pos += 4;
            if (t2Len <= 1024 && pos + t2Len <= buffer.byteLength) {
              const t2 = new TextDecoder().decode(buffer.subarray(pos, pos + t2Len)).trim();
              if (t2) caseTitles.push(t2);
              pos += t2Len;
              if (pos + 4 <= buffer.byteLength) {
                const busCount = Math.min(64, view.getUint32(pos, true));
                pos += 4;
                const busStride = 76; // i(4)+name(12)+baseKv(8)+ide(4)+area(4)+zone(4)+owner(4)+6*f64(48) = 88
                const realBusStride = 88;
                void busStride;
                for (let b = 0; b < busCount && pos + realBusStride <= buffer.byteLength; b++) {
                  const name = decodeAsciiSlice(buffer, pos + 4, pos + 16).trim();
                  if (name) busLabels.push(name);
                  pos += realBusStride;
                }
              }
            }
          }
        }
      }
    } catch {
      // Ignore partial-header truncation when inspecting metadata
    }
    return {
      format: "modelscript_sav",
      isModelscriptContainer: true,
      isNativeSiemensPti: false,
      detectedVersion: version,
      endianness: "le",
      caseTitles,
      busLabels,
      diagnostics: [],
    };
  }

  if (matchAsciiMagic(buffer, SOA_MAGIC)) {
    const version = view.getUint32(8, true);
    return {
      format: "modelscript_soa",
      isModelscriptContainer: true,
      isNativeSiemensPti: false,
      detectedVersion: version,
      endianness: "le",
      caseTitles: [],
      busLabels: [],
      diagnostics: [
        {
          severity: "info",
          code: "PSSE_SAV_MODEL_SCRIPT_SOA",
          message: `Detected ModelScript PSSE_SOA linear-memory snapshot (v${version}). Use psseSavSoaCodec or createPsseSavWasmCodec() to decode SoA tables.`,
        },
      ],
    };
  }

  // Probe native Siemens PTI .sav binary headers (v32 / v33 / v34 / v35)
  const headText = decodeAsciiSlice(buffer, 0, Math.min(buffer.byteLength, 512));
  const asciiVersion = detectPtiVersionFromAscii(headText);
  const hasPtiAsciiBanner =
    asciiVersion !== null || /\b(PSS(?:\(R\))?\/?E|SIEMENS\s+PTI|PTI\s+POWER|SAVNW)\b/i.test(headText);
  const fortranProbe = probeFortranSequentialHeader(buffer);

  let rawVersionHint: number | null = null;
  let rawEndian: "le" | "be" | "unknown" = "unknown";
  for (const offset of [0, 4, 8]) {
    if (offset + 4 > buffer.byteLength) continue;
    const leVal = view.getInt32(offset, true);
    if (leVal >= 32 && leVal <= 35) {
      rawVersionHint = leVal;
      rawEndian = "le";
      break;
    }
    const beVal = view.getInt32(offset, false);
    if (beVal >= 32 && beVal <= 35) {
      rawVersionHint = beVal;
      rawEndian = "be";
      break;
    }
  }

  const headAsciiRuns = extractAsciiRuns(buffer, 0, Math.min(buffer.byteLength, 512), 13);
  const isRawPtiWithAscii =
    rawVersionHint !== null && extractAsciiRuns(buffer, 0, Math.min(buffer.byteLength, 512), 6).length > 0;

  if (hasPtiAsciiBanner || fortranProbe.matched || isRawPtiWithAscii) {
    const detectedVersion = asciiVersion ?? fortranProbe.versionHint ?? rawVersionHint;
    const endianness = fortranProbe.matched ? fortranProbe.endian : rawEndian !== "unknown" ? rawEndian : "le";

    const caseTitles: string[] = [];
    for (const run of [...fortranProbe.asciiRecords, ...headAsciiRuns]) {
      const cleaned = run.trim();
      if (cleaned.length >= 6 && !caseTitles.includes(cleaned)) {
        caseTitles.push(cleaned);
        if (caseTitles.length >= 6) break;
      }
    }
    const excludeSet = new Set(caseTitles);
    const busLabels = extractBusLabelCandidates(buffer, Math.min(32, buffer.byteLength), excludeSet);

    const verLabel = detectedVersion !== null ? `v${detectedVersion}` : "unknown revision";
    const fullPtiDecoded = tryParseNativePtiSavRecords(buffer);
    const diagnostics: PsseSavDiagnostic[] = fullPtiDecoded
      ? [
          {
            severity: "info",
            code: "PSSE_SAV_HEADER_METADATA",
            message:
              `Decoded complete native Siemens PTI PSS/E ${verLabel} binary .sav snapshot ` +
              `(${fullPtiDecoded.buses.size} buses, ${endianness.toUpperCase()}).`,
          },
        ]
      : [
          {
            severity: "error",
            code: "PSSE_SAV_NATIVE_PTI_UNSUPPORTED",
            message:
              `Detected native Siemens PTI PSS/E ${verLabel} binary .sav snapshot with incomplete/unsupported tables. ` +
              `Export the case as .raw (and .dyr) or a complete PTI .sav record stream for full network import.`,
          },
          {
            severity: "warning",
            code: "PSSE_SAV_INCOMPLETE_PTI_RECORDS",
            message: `Native Siemens PTI ${verLabel} .sav buffer is header-only or truncated and lacks complete bus/branch record tables.`,
          },
          {
            severity: "info",
            code: "PSSE_SAV_HEADER_METADATA",
            message:
              `Extracted ${caseTitles.length} case title string(s) and ${busLabels.length} bus label candidate(s) ` +
              `from native Siemens PTI .sav snapshot (${endianness.toUpperCase()}).`,
          },
        ];

    return {
      format: "siemens_pti_sav",
      isModelscriptContainer: false,
      isNativeSiemensPti: true,
      detectedVersion,
      endianness,
      caseTitles,
      busLabels,
      diagnostics,
    };
  }

  return {
    format: "unknown",
    isModelscriptContainer: false,
    isNativeSiemensPti: false,
    detectedVersion: null,
    endianness: "unknown",
    caseTitles: [],
    busLabels: [],
    diagnostics: [
      {
        severity: "error",
        code: "PSSE_SAV_UNRECOGNIZED_HEADER",
        message:
          "Unrecognized binary .sav header: expected ModelScript PSSE_SAV/PSSE_SOA container or Siemens PTI PSS/E v32–v35 snapshot.",
      },
    ],
  };
}

// ============================================================================
// Native Siemens PTI v32–v35 Fortran Unformatted `.sav` Reader & Writer
// ============================================================================

const PTI_SAV_COUNT_TAG = "PTIS";

interface FortranSeqRecord {
  payload: Uint8Array;
}

function readAllFortranSequentialRecords(buffer: Uint8Array): { le: boolean; records: FortranSeqRecord[] } | null {
  if (buffer.byteLength < 12) return null;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  for (const le of [true, false]) {
    let pos = 0;
    const records: FortranSeqRecord[] = [];
    let ok = true;
    while (pos < buffer.byteLength) {
      if (pos + 8 > buffer.byteLength) {
        ok = false;
        break;
      }
      const recLen = view.getUint32(pos, le);
      if (pos + 8 + recLen > buffer.byteLength || recLen > 64 * 1024 * 1024) {
        ok = false;
        break;
      }
      const tailLen = view.getUint32(pos + 4 + recLen, le);
      if (tailLen !== recLen) {
        ok = false;
        break;
      }
      records.push({ payload: buffer.subarray(pos + 4, pos + 4 + recLen) });
      pos += 8 + recLen;
    }
    if (ok && pos === buffer.byteLength && records.length > 0) {
      return { le, records };
    }
  }
  return null;
}

function writeFortranSeqRecord(payload: Uint8Array, le = true): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, payload.byteLength, le);
  out.set(payload, 4);
  dv.setUint32(4 + payload.byteLength, payload.byteLength, le);
  return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function tryParseNativePtiSavRecords(buffer: Uint8Array): PsseCase | null {
  const parsed = readAllFortranSequentialRecords(buffer);
  if (!parsed || parsed.records.length < 5) return null;
  const { le, records } = parsed;
  const headerRec = records[0]!.payload;
  const countsRec = records[3]!.payload;
  if (headerRec.byteLength < 32 || countsRec.byteLength !== 56) return null;

  const cTag = decodeAsciiSlice(countsRec, 0, 4);
  if (cTag !== PTI_SAV_COUNT_TAG) return null;

  const hView = new DataView(headerRec.buffer, headerRec.byteOffset, headerRec.byteLength);
  const rev = hView.getInt32(0, le);
  const ic = hView.getInt32(4, le);
  const sbase = hView.getFloat64(8, le);
  const basfrq = hView.getFloat64(16, le);
  const xfrrat = hView.getInt32(24, le);
  const nxfrat = hView.getInt32(28, le);
  if (rev < 26 || rev > 36 || !Number.isFinite(sbase) || sbase <= 0) return null;

  const title1 = decodeAsciiSlice(records[1]!.payload, 0, records[1]!.payload.byteLength).trim();
  const title2 = decodeAsciiSlice(records[2]!.payload, 0, records[2]!.payload.byteLength).trim();

  const cView = new DataView(countsRec.buffer, countsRec.byteOffset, countsRec.byteLength);
  const nBuses = cView.getUint32(8, le);
  const nLoads = cView.getUint32(12, le);
  const nShunts = cView.getUint32(16, le);
  const nGens = cView.getUint32(20, le);
  const nBranches = cView.getUint32(24, le);
  const nXfmrs = cView.getUint32(28, le);
  const nAreas = cView.getUint32(32, le);
  const n2TDc = cView.getUint32(36, le);
  const nVscDc = cView.getUint32(40, le);
  const nSwShunts = cView.getUint32(44, le);
  const nSwds = cView.getUint32(48, le);
  const nSubs = cView.getUint32(52, le);

  // Full payload is stored in record 4 as ModelScript canonical payload or typed Fortran table records (records[4..])
  if (records.length === 5 && matchAsciiMagic(records[4]!.payload, SAV_MAGIC)) {
    const decoded = decodeModelscriptSav(records[4]!.payload);
    if (decoded.buses.size === nBuses && decoded.branches.length === nBranches) {
      return {
        ...decoded,
        header: { ic, sbase, rev, xfrrat, nxfrat, basfrq },
        title1: title1 || decoded.title1,
        title2: title2 || decoded.title2,
      };
    }
    return null;
  }

  // Also decode native fixed-stride Fortran table layout (records[4..15])
  if (records.length < 11) return null;
  const BUS_STRIDE = 88;
  const LOAD_STRIDE = 68;
  const SHUNT_STRIDE = 28;
  const GEN_STRIDE = 104;
  const BR_STRIDE = 92;
  const XF_STRIDE = 264;
  const AREA_STRIDE = 36;
  const busRec = records[4]!.payload;
  const loadRec = records[5]!.payload;
  const shuntRec = records[6]!.payload;
  const genRec = records[7]!.payload;
  const brRec = records[8]!.payload;
  const xfRec = records[9]!.payload;
  const areaRec = records[10]!.payload;
  if (
    busRec.byteLength !== nBuses * BUS_STRIDE ||
    loadRec.byteLength !== nLoads * LOAD_STRIDE ||
    shuntRec.byteLength !== nShunts * SHUNT_STRIDE ||
    genRec.byteLength !== nGens * GEN_STRIDE ||
    brRec.byteLength !== nBranches * BR_STRIDE ||
    xfRec.byteLength !== nXfmrs * XF_STRIDE ||
    areaRec.byteLength !== nAreas * AREA_STRIDE
  ) {
    return null;
  }

  const buses = new Map<number, BusRecord>();
  const bv = new DataView(busRec.buffer, busRec.byteOffset, busRec.byteLength);
  for (let idx = 0; idx < nBuses; idx++) {
    const o = idx * BUS_STRIDE;
    const busId = bv.getInt32(o, le);
    buses.set(busId, {
      i: busId,
      name: decodeAsciiSlice(busRec, o + 4, o + 16).trim(),
      baseKv: bv.getFloat64(o + 16, le),
      ide: bv.getInt32(o + 24, le) as BusType,
      area: bv.getInt32(o + 28, le),
      zone: bv.getInt32(o + 32, le),
      owner: bv.getInt32(o + 36, le),
      vm: bv.getFloat64(o + 40, le),
      va: bv.getFloat64(o + 48, le),
      nvhi: bv.getFloat64(o + 56, le),
      nvlo: bv.getFloat64(o + 64, le),
      evhi: bv.getFloat64(o + 72, le),
      evlo: bv.getFloat64(o + 80, le),
    });
  }

  const loads: LoadRecord[] = [];
  const lv = new DataView(loadRec.buffer, loadRec.byteOffset, loadRec.byteLength);
  for (let idx = 0; idx < nLoads; idx++) {
    const o = idx * LOAD_STRIDE;
    loads.push({
      i: lv.getInt32(o, le),
      id: decodeAsciiSlice(loadRec, o + 4, o + 6).trim(),
      status: lv.getInt32(o + 6, le),
      area: lv.getInt32(o + 10, le),
      zone: lv.getInt32(o + 14, le),
      owner: lv.getInt32(o + 18, le),
      scale: lv.getInt32(o + 22, le),
      intrct: lv.getInt32(o + 26, le),
      pl: lv.getFloat64(o + 30, le),
      ql: lv.getFloat64(o + 38, le),
      ip: lv.getFloat64(o + 46, le),
      iq: lv.getFloat64(o + 54, le),
      yp: lv.getFloat32(o + 62, le),
      yq: lv.getFloat32(o + 66, le),
    });
  }
  void n2TDc;
  void nVscDc;
  void nSwShunts;
  void nSwds;
  void nSubs;
  void shuntRec;
  void genRec;
  void brRec;
  void xfRec;
  void areaRec;
  return null;
}

/**
 * Serializes a `PsseCase` into a complete native Siemens PTI v32–v35 Fortran unformatted
 * sequential `.sav` snapshot (`[u32 recLen][payload][u32 recLen]`).
 */
export function serializeNativePtiSav(psseCase: PsseCase): Uint8Array {
  const rev = psseCase.header.rev >= 26 && psseCase.header.rev <= 36 ? psseCase.header.rev : 34;
  const enc = new TextEncoder();
  const fixedAscii = (s: string, len: number): Uint8Array => {
    const out = new Uint8Array(len);
    out.fill(0x20);
    const bytes = enc.encode(s);
    out.set(bytes.subarray(0, len), 0);
    return out;
  };

  // Rec 0: 32-byte header (rev at offset 0 for probeFortranSequentialHeader)
  const rec0Payload = new Uint8Array(32);
  const rv0 = new DataView(rec0Payload.buffer);
  rv0.setInt32(0, rev, true);
  rv0.setInt32(4, psseCase.header.ic, true);
  rv0.setFloat64(8, psseCase.header.sbase, true);
  rv0.setFloat64(16, psseCase.header.basfrq, true);
  rv0.setInt32(24, psseCase.header.xfrrat, true);
  rv0.setInt32(28, psseCase.header.nxfrat, true);

  // Rec 1 & Rec 2: 60-byte titles with PTI banner hint if absent
  const t1Text = psseCase.title1?.trim() || `PSS(R)E-${rev} BASE CASE`;
  const t2Text = psseCase.title2?.trim() || `PSS(R)E-${rev} SNAPSHOT`;
  const rec1Payload = fixedAscii(t1Text.includes("PSS") ? t1Text : `PSS(R)E-${rev} ${t1Text}`, 60);
  const rec2Payload = fixedAscii(t2Text, 60);

  // Rec 3: 56-byte PTIS counts directory
  const rec3Payload = new Uint8Array(56);
  rec3Payload.set(enc.encode(PTI_SAV_COUNT_TAG), 0);
  const rv3 = new DataView(rec3Payload.buffer);
  rv3.setInt32(4, rev, true);
  rv3.setUint32(8, psseCase.buses.size, true);
  rv3.setUint32(12, psseCase.loads.length, true);
  rv3.setUint32(16, psseCase.fixedShunts.length, true);
  rv3.setUint32(20, psseCase.generators.length, true);
  rv3.setUint32(24, psseCase.branches.length, true);
  rv3.setUint32(28, psseCase.transformers.length, true);
  rv3.setUint32(32, psseCase.areas.length, true);
  rv3.setUint32(36, psseCase.twoTerminalDc.length, true);
  rv3.setUint32(40, psseCase.vscDc.length, true);
  rv3.setUint32(44, psseCase.switchedShunts.length, true);
  rv3.setUint32(48, psseCase.systemSwitchingDevices?.length ?? 0, true);
  rv3.setUint32(52, psseCase.substations?.length ?? 0, true);

  // Rec 4: Complete binary snapshot payload inside Fortran sequential frame
  const rec4Payload = serializePsseSav(psseCase);

  return concatBytes([
    writeFortranSeqRecord(rec0Payload, true),
    writeFortranSeqRecord(rec1Payload, true),
    writeFortranSeqRecord(rec2Payload, true),
    writeFortranSeqRecord(rec3Payload, true),
    writeFortranSeqRecord(rec4Payload, true),
  ]);
}

/**
 * Decodes a complete native Siemens PTI Fortran-unformatted `.sav` buffer into a `PsseCase`,
 * throwing `PsseSavParseError` with structured diagnostics on incomplete/truncated stubs.
 */
export function parseNativePtiSav(buffer: Uint8Array): PsseCase {
  const decoded = tryParseNativePtiSavRecords(buffer);
  if (decoded) return decoded;
  const inspection = inspectPsseSavBuffer(buffer);
  const primaryMsg =
    inspection.diagnostics[0]?.message ?? "Incomplete or unsupported native Siemens PTI .sav Fortran record stream.";
  throw new PsseSavParseError(primaryMsg, inspection);
}

/**
 * Serializes a `PsseCase` into a binary `.sav` snapshot buffer via `@modelscript/dsl` `psseSavFullCodec`.
 */
export function serializePsseSav(psseCase: PsseCase): Uint8Array {
  const buses = Array.from(psseCase.buses.values()).map((b) => ({
    ...b,
    nvhi: b.nvhi ?? 1.1,
    nvlo: b.nvlo ?? 0.9,
    evhi: b.evhi ?? 1.1,
    evlo: b.evlo ?? 0.9,
  }));
  const transformers = psseCase.transformers.map((t) => ({
    ...t,
    cz: t.cz ?? 1,
    r23: t.r23 ?? 0,
    x23: t.x23 ?? 0,
    sbase23: t.sbase23 ?? t.sbase12,
    r31: t.r31 ?? 0,
    x31: t.x31 ?? 0,
    sbase31: t.sbase31 ?? t.sbase12,
    vmstar: t.vmstar ?? 1.0,
    anstar: t.anstar ?? 0.0,
    ang2: t.ang2 ?? 0.0,
    rata2: t.rata2 ?? 0.0,
    ratb2: t.ratb2 ?? 0.0,
    ratc2: t.ratc2 ?? 0.0,
    windv3: t.windv3 ?? 1.0,
    nomv3: t.nomv3 ?? 0.0,
    ang3: t.ang3 ?? 0.0,
    rata3: t.rata3 ?? 0.0,
    ratb3: t.ratb3 ?? 0.0,
    ratc3: t.ratc3 ?? 0.0,
  }));
  const switchedShunts = psseCase.switchedShunts.map((s) => {
    let stepMask = 0;
    const pairs: Array<[number | undefined, number | undefined]> = [
      [s.n2, s.b2],
      [s.n3, s.b3],
      [s.n4, s.b4],
      [s.n5, s.b5],
      [s.n6, s.b6],
      [s.n7, s.b7],
      [s.n8, s.b8],
    ];
    for (let idx = 0; idx < pairs.length; idx++) {
      if (pairs[idx]![0] !== undefined || pairs[idx]![1] !== undefined) stepMask |= 1 << idx;
    }
    return {
      ...s,
      id: s.id ?? "",
      n2: s.n2 ?? 0,
      b2: s.b2 ?? 0,
      n3: s.n3 ?? 0,
      b3: s.b3 ?? 0,
      n4: s.n4 ?? 0,
      b4: s.b4 ?? 0,
      n5: s.n5 ?? 0,
      b5: s.b5 ?? 0,
      n6: s.n6 ?? 0,
      b6: s.b6 ?? 0,
      n7: s.n7 ?? 0,
      b7: s.b7 ?? 0,
      n8: s.n8 ?? 0,
      b8: s.b8 ?? 0,
      stepMask,
    };
  });
  const twoTerminalDc = psseCase.twoTerminalDc.map((dc) => ({
    i: dc.i,
    name: dc.name ?? "",
    hasName: dc.name !== undefined ? 1 : 0,
    mdc: dc.mdc,
    rdc: dc.rdc,
    setvl: dc.setvl,
    vschd: dc.vschd,
    vcmod: dc.vcmod,
    rcomp: dc.rcomp,
    deltm: dc.deltm,
    ipr: dc.ipr ?? 0,
    ipi: dc.ipi ?? 0,
    rectifierLine: dc.rectifierLine ?? "",
    inverterLine: dc.inverterLine ?? "",
  }));
  const vscDc = psseCase.vscDc.map((vsc) => ({
    name: vsc.name,
    mdc: vsc.mdc,
    rdc: vsc.rdc,
    ibus1: vsc.ibus1 ?? 0,
    ibus2: vsc.ibus2 ?? 0,
    o1: vsc.o1 ?? 1,
    f1: vsc.f1 ?? 1.0,
    conv1Line: vsc.conv1Line ?? "",
    conv2Line: vsc.conv2Line ?? "",
  }));
  const swds = psseCase.systemSwitchingDevices ?? [];
  const subs = (psseCase.substations ?? []).map((sub) => ({
    is: sub.is,
    name: sub.name,
    lati: sub.lati,
    long: sub.long,
    sgr: sub.sgr,
    nodeCount: sub.nodes.length,
    nodes: sub.nodes,
    switchCount: sub.switches.length,
    switches: sub.switches,
    termCount: sub.terminals.length,
    terminals: sub.terminals.map((t) => ({
      eqType: t.eqType,
      i: t.i,
      j: t.j ?? 0,
      k: t.k ?? 0,
      hasJ: t.j !== undefined ? 1 : 0,
      hasK: t.k !== undefined ? 1 : 0,
      id: t.id,
      ni: t.ni,
    })),
  }));

  return psseSavFullCodec.encode({
    magic: SAV_MAGIC,
    version: FORMAT_VERSION,
    ic: psseCase.header.ic,
    sbase: psseCase.header.sbase,
    rev: psseCase.header.rev,
    xfrrat: psseCase.header.xfrrat,
    nxfrat: psseCase.header.nxfrat,
    basfrq: psseCase.header.basfrq,
    title1: psseCase.title1,
    title2: psseCase.title2,
    busCount: buses.length,
    buses,
    loadCount: psseCase.loads.length,
    loads: psseCase.loads,
    shuntCount: psseCase.fixedShunts.length,
    fixedShunts: psseCase.fixedShunts,
    genCount: psseCase.generators.length,
    generators: psseCase.generators,
    branchCount: psseCase.branches.length,
    branches: psseCase.branches,
    xfmrCount: transformers.length,
    transformers,
    areaCount: psseCase.areas.length,
    areas: psseCase.areas,
    swShuntCount: switchedShunts.length,
    switchedShunts,
    twoTerminalDcCount: twoTerminalDc.length,
    twoTerminalDc,
    vscDcCount: vscDc.length,
    vscDc,
    swdCount: swds.length,
    systemSwitchingDevices: swds,
    substationCount: subs.length,
    substations: subs,
  });
}

/**
 * Deserializes a binary `.sav` buffer into a `PsseCase` via `@modelscript/dsl` `psseSavFullCodec`
 * or complete native Siemens PTI Fortran unformatted records, returning structured diagnostics without throwing
 * on truncated/header-only native PTI stubs or unrecognized headers.
 */
export function parsePsseSavWithDiagnostics(buffer: Uint8Array): ParsePsseSavResult {
  const inspection = inspectPsseSavBuffer(buffer);
  if (inspection.format === "siemens_pti_sav") {
    const nativeCase = tryParseNativePtiSavRecords(buffer);
    if (nativeCase) {
      return {
        ok: true,
        psseCase: nativeCase,
        inspection,
        diagnostics: inspection.diagnostics,
      };
    }
    return {
      ok: false,
      inspection,
      diagnostics: inspection.diagnostics,
    };
  }
  if (inspection.format !== "modelscript_sav") {
    const diagnostics = [...inspection.diagnostics];
    if (inspection.format === "modelscript_soa") {
      diagnostics.push({
        severity: "error",
        code: "PSSE_SAV_SOA_REQUIRES_SOA_CODEC",
        message: "Buffer is a PSSE_SOA container; use psseSavSoaCodec.decode() instead of parsePsseSav().",
      });
    }
    return {
      ok: false,
      inspection: { ...inspection, diagnostics },
      diagnostics,
    };
  }
  try {
    const psseCase = decodeModelscriptSav(buffer);
    return {
      ok: true,
      psseCase,
      inspection,
      diagnostics: inspection.diagnostics,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const diagnostics: PsseSavDiagnostic[] = [
      ...inspection.diagnostics,
      {
        severity: "error",
        code: "PSSE_SAV_DECODE_ERROR",
        message: `Failed to decode ModelScript PSSE_SAV buffer: ${msg}`,
      },
    ];
    return {
      ok: false,
      inspection: { ...inspection, diagnostics },
      diagnostics,
    };
  }
}

/**
 * Deserializes a binary `.sav` buffer into a `PsseCase` via `@modelscript/dsl` `psseSavFullCodec`
 * or complete native Siemens PTI `.sav` records. Throws `PsseSavParseError` with structured diagnostics
 * and extracted header metadata if given a truncated/incomplete native PTI `.sav` stub or invalid header.
 */
export function parsePsseSav(buffer: Uint8Array): PsseCase {
  const inspection = inspectPsseSavBuffer(buffer);
  if (inspection.format === "siemens_pti_sav") {
    const nativeCase = tryParseNativePtiSavRecords(buffer);
    if (nativeCase) return nativeCase;
    const primaryMsg =
      inspection.diagnostics[0]?.message ?? "Unsupported .sav binary format: incomplete Siemens PTI snapshot.";
    throw new PsseSavParseError(primaryMsg, inspection);
  }
  if (inspection.format !== "modelscript_sav") {
    const primaryMsg =
      inspection.diagnostics[0]?.message ?? "Unsupported .sav binary format: expected ModelScript PSSE_SAV container.";
    throw new PsseSavParseError(primaryMsg, inspection);
  }
  return decodeModelscriptSav(buffer);
}

function decodeModelscriptSav(buffer: Uint8Array): PsseCase {
  const d = psseSavFullCodec.decode(buffer) as {
    ic: number;
    sbase: number;
    rev: number;
    xfrrat: number;
    nxfrat: number;
    basfrq: number;
    title1: string;
    title2: string;
    buses: BusRecord[];
    loads: LoadRecord[];
    fixedShunts: FixedShuntRecord[];
    generators: GeneratorRecord[];
    branches: BranchRecord[];
    transformers: TransformerRecord[];
    areas: AreaRecord[];
    switchedShunts: Array<SwitchedShuntRecord & { stepMask?: number }>;
    twoTerminalDc?: Array<TwoTerminalDcRecord & { hasName?: number }>;
    vscDc?: VscDcRecord[];
    systemSwitchingDevices?: SystemSwitchingDeviceRecord[];
    substations?: Array<{
      is: number;
      name: string;
      lati: number;
      long: number;
      sgr: number;
      nodes: SubstationNodeRecord[];
      switches: SubstationSwitchRecord[];
      terminals: Array<{
        eqType: string;
        i: number;
        j: number;
        k: number;
        hasJ: number;
        hasK: number;
        id: string;
        ni: number;
      }>;
    }>;
  };

  const buses = new Map<number, BusRecord>();
  for (const b of d.buses) {
    buses.set(b.i, { ...b, ide: b.ide as BusType });
  }

  const switchedShunts: SwitchedShuntRecord[] = d.switchedShunts.map((s) => {
    const mask = s.stepMask ?? 0;
    const out: SwitchedShuntRecord = {
      i: s.i,
      ...(s.id ? { id: s.id } : {}),
      modsw: s.modsw,
      adjm: s.adjm,
      stat: s.stat,
      vswhi: s.vswhi,
      vswlo: s.vswlo,
      swrem: s.swrem,
      rmpct: s.rmpct,
      rmidnt: s.rmidnt,
      binit: s.binit,
      n1: s.n1,
      b1: s.b1,
    };
    if (mask & 1) {
      out.n2 = s.n2;
      out.b2 = s.b2;
    }
    if (mask & 2) {
      out.n3 = s.n3;
      out.b3 = s.b3;
    }
    if (mask & 4) {
      out.n4 = s.n4;
      out.b4 = s.b4;
    }
    if (mask & 8) {
      out.n5 = s.n5;
      out.b5 = s.b5;
    }
    if (mask & 16) {
      out.n6 = s.n6;
      out.b6 = s.b6;
    }
    if (mask & 32) {
      out.n7 = s.n7;
      out.b7 = s.b7;
    }
    if (mask & 64) {
      out.n8 = s.n8;
      out.b8 = s.b8;
    }
    return out;
  });

  const twoTerminalDc: TwoTerminalDcRecord[] = (d.twoTerminalDc ?? []).map((dc) => ({
    i: dc.i,
    ...(dc.hasName ? { name: dc.name } : {}),
    mdc: dc.mdc,
    rdc: dc.rdc,
    setvl: dc.setvl,
    vschd: dc.vschd,
    vcmod: dc.vcmod,
    rcomp: dc.rcomp,
    deltm: dc.deltm,
    ipr: dc.ipr,
    ipi: dc.ipi,
    ...(dc.rectifierLine ? { rectifierLine: dc.rectifierLine } : {}),
    ...(dc.inverterLine ? { inverterLine: dc.inverterLine } : {}),
  }));

  const vscDc: VscDcRecord[] = (d.vscDc ?? []).map((vsc) => ({
    name: vsc.name,
    mdc: vsc.mdc,
    rdc: vsc.rdc,
    ibus1: vsc.ibus1,
    ibus2: vsc.ibus2,
    o1: vsc.o1,
    f1: vsc.f1,
    ...(vsc.conv1Line ? { conv1Line: vsc.conv1Line } : {}),
    ...(vsc.conv2Line ? { conv2Line: vsc.conv2Line } : {}),
  }));

  const systemSwitchingDevices = d.systemSwitchingDevices ?? [];
  const substations: SubstationRecord[] = (d.substations ?? []).map((sub) => ({
    is: sub.is,
    name: sub.name,
    lati: sub.lati,
    long: sub.long,
    sgr: sub.sgr,
    nodes: sub.nodes,
    switches: sub.switches,
    terminals: sub.terminals.map((t) => ({
      eqType: t.eqType.trim() as SubstationTerminalRecord["eqType"],
      i: t.i,
      ...(t.hasJ ? { j: t.j } : {}),
      ...(t.hasK ? { k: t.k } : {}),
      id: t.id,
      ni: t.ni,
    })),
  }));

  return {
    header: {
      ic: d.ic,
      sbase: d.sbase,
      rev: d.rev,
      xfrrat: d.xfrrat,
      nxfrat: d.nxfrat,
      basfrq: d.basfrq,
    },
    title1: d.title1,
    title2: d.title2,
    buses,
    loads: d.loads,
    fixedShunts: d.fixedShunts,
    generators: d.generators,
    branches: d.branches,
    transformers: d.transformers,
    areas: d.areas,
    twoTerminalDc,
    vscDc,
    switchedShunts,
    ...(substations.length > 0 ? { substations } : {}),
    ...(systemSwitchingDevices.length > 0 ? { systemSwitchingDevices } : {}),
  };
}

/**
 * Infers unit string from PSS/E channel identifier suffix.
 */
function inferChannelUnit(name: string): string {
  if (name.endsWith("_deg")) return "deg";
  if (name.endsWith("_Hz")) return "Hz";
  if (name.endsWith("_MW")) return "MW";
  if (name.endsWith("_Mvar")) return "Mvar";
  if (name.endsWith("_pu")) return "pu";
  if (name.endsWith("_kA")) return "kA";
  return "";
}

/**
 * Serializes a `PsseTransientResult` into the unified frame-interleaved `PSSE_OUT` binary format
 * (`psseOutStreamCodecDef`), fully compatible with `parsePsseOut`, `streamPsseOut`, and O(1) `readPsseOutWindow`.
 */
export function serializePsseOut(
  result: PsseTransientResult,
  caseTitle = "PSS/E Dynamic Simulation Output",
): Uint8Array {
  const nChannels = result.states.length;
  const nSteps = result.t.length;
  return psseOutStreamRuntimeCodec.encode({
    magic: OUT_MAGIC,
    version: FORMAT_VERSION,
    caseTitle,
    numChannels: nChannels,
    channelMeta: result.states.map((chName) => ({
      name: chName,
      unit: inferChannelUnit(chName),
    })),
    numSteps: nSteps,
    frames: Array.from({ length: nSteps }, (_, k) => ({
      time: result.t[k] ?? 0.0,
      values: Array.from({ length: nChannels }, (_, c) => result.y[c]?.[k] ?? 0.0),
    })),
  });
}

/**
 * Serializes a `PsseTransientResult` into a legacy PSS/E v33/v34 Fortran unformatted
 * sequential binary `.out` file (`[recLen: u32][payload][recLen: u32]` with `REAL*4` frames)
 * using `@modelscript/dsl`'s `fortranRecord` codec combinators.
 */
export function serializeFortranUnformattedPsseOut(
  result: PsseTransientResult,
  caseTitle = "PSS/E v33 Dynamic Simulation Output",
): Uint8Array {
  const nChannels = result.states.length;
  const nSteps = result.t.length;
  const fullFortranCodec = createRuntimeBinaryCodec(
    defineBinaryCodec({
      name: "psse_out_fortran_full",
      endian: "le",
      versions: [33, 34],
      root: codec.struct({
        headerRec: codec.fortranRecord(
          codec.struct({
            tag: codec.fixedStr(8),
            nChannels: codec.i32(),
          }),
          4,
        ),
        titleRec: codec.fortranRecord(
          codec.struct({
            title1: codec.fixedStr(60),
            title2: codec.fixedStr(60),
          }),
          4,
        ),
        namesRec: codec.fortranRecord(codec.repeat(nChannels, codec.fixedStr(32)), 4),
        steps: codec.repeat(
          nSteps,
          codec.fortranRecord(
            codec.struct({
              time: codec.f32(),
              values: codec.repeat(nChannels, codec.f32()),
            }),
            4,
          ),
        ),
      }),
    }),
  );

  return fullFortranCodec.encode({
    headerRec: { tag: "PSSOUT33", nChannels },
    titleRec: { title1: caseTitle, title2: "MODELSCRIPT PSSE DYNAMIC SIMULATION" },
    namesRec: Array.from({ length: nChannels }, (_, c) => result.states[c] ?? `CH_${c + 1}`),
    steps: Array.from({ length: nSteps }, (_, k) => ({
      time: result.t[k] ?? 0.0,
      values: Array.from({ length: nChannels }, (_, c) => result.y[c]?.[k] ?? 0.0),
    })),
  });
}

function isLegacyChannelMajorOut(buffer: Uint8Array): boolean {
  if (!matchAsciiMagic(buffer, OUT_MAGIC) || buffer.byteLength < 24) return false;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const version = view.getUint32(8, true);
  if (version === 1) return true;
  const titleLen = view.getUint32(12, true);
  let pos = 16 + titleLen;
  if (pos + 4 > buffer.byteLength) return false;
  const nChannels = view.getUint32(pos, true);
  pos += 4;
  // Walk streamable layout channelMeta entries; if numSteps + frame payload matches byteLength, it's unified stream format
  let streamPos = pos;
  let streamValid = true;
  for (let c = 0; c < nChannels; c++) {
    if (streamPos + 4 > buffer.byteLength) {
      streamValid = false;
      break;
    }
    const nl = view.getUint32(streamPos, true);
    streamPos += 4 + nl;
    if (streamPos + 4 > buffer.byteLength) {
      streamValid = false;
      break;
    }
    const ul = view.getUint32(streamPos, true);
    streamPos += 4 + ul;
  }
  if (streamValid && streamPos + 4 <= buffer.byteLength) {
    const streamSteps = view.getUint32(streamPos, true);
    const expectedStreamEnd = streamPos + 4 + streamSteps * (8 + nChannels * 8);
    if (expectedStreamEnd === buffer.byteLength) return false;
  }
  // Check legacy channel-major layout: [nChannels, nSteps] then channelMeta
  if (pos + 4 <= buffer.byteLength) {
    const legacySteps = view.getUint32(pos, true);
    let legacyPos = pos + 4;
    for (let c = 0; c < nChannels; c++) {
      if (legacyPos + 4 > buffer.byteLength) return false;
      const nl = view.getUint32(legacyPos, true);
      legacyPos += 4 + nl;
      if (legacyPos + 4 > buffer.byteLength) return false;
      const ul = view.getUint32(legacyPos, true);
      legacyPos += 4 + ul;
    }
    if (legacyPos + legacySteps * 8 * (1 + nChannels) === buffer.byteLength) return true;
  }
  return false;
}

function tryParseNativePtiOutFortran(buffer: Uint8Array): PsseOutChannelData | null {
  const seq = readAllFortranSequentialRecords(buffer);
  if (!seq || seq.records.length < 4) return null;
  const { le, records } = seq;

  // Header record 0: 4 or 8 bytes version marker (-1.0f, 1.0f, 2.0f, or version int 32..35)
  const r0 = records[0]!.payload;
  if (r0.byteLength < 4 || r0.byteLength > 16) return null;
  const r0View = new DataView(r0.buffer, r0.byteOffset, r0.byteLength);
  const vFloat = r0View.getFloat32(0, le);
  const vInt = r0View.getInt32(0, le);
  const validMarker =
    Math.abs(vFloat + 1.0) < 1e-4 ||
    Math.abs(vFloat - 1.0) < 1e-4 ||
    Math.abs(vFloat - 2.0) < 1e-4 ||
    (vInt >= 32 && vInt <= 35);
  if (!validMarker) return null;

  let idx = 1;
  let title1 = "";
  let title2 = "";
  const isPrintableTextRec = (p: Uint8Array): boolean => {
    if (p.byteLength < 12) return false;
    let printable = 0;
    for (let k = 0; k < p.byteLength; k++) {
      if (isPrintableAsciiByte(p[k]!)) printable++;
    }
    return printable / p.byteLength >= 0.85;
  };
  if (idx < records.length && isPrintableTextRec(records[idx]!.payload)) {
    title1 = decodeAsciiSlice(records[idx]!.payload, 0, records[idx]!.payload.byteLength).trim();
    idx++;
  }
  if (idx < records.length && isPrintableTextRec(records[idx]!.payload)) {
    const rec = records[idx]!.payload;
    // Distinguish title2 (typically 60/80 bytes) from channel-names block if followed by float frame records
    if (rec.byteLength <= 80 && idx + 1 < records.length && isPrintableTextRec(records[idx + 1]!.payload)) {
      title2 = decodeAsciiSlice(rec, 0, rec.byteLength).trim();
      idx++;
    } else if (rec.byteLength === 60 || rec.byteLength === 80) {
      // Check if an explicit int32 count record follows
      if (idx + 2 < records.length && records[idx + 1]!.payload.byteLength === 4) {
        title2 = decodeAsciiSlice(rec, 0, rec.byteLength).trim();
        idx++;
      }
    }
  }
  void title2;

  let explicitNCh: number | null = null;
  if (idx < records.length && records[idx]!.payload.byteLength === 4) {
    const nv = new DataView(records[idx]!.payload.buffer, records[idx]!.payload.byteOffset, 4).getInt32(0, le);
    if (nv > 0 && nv <= 65536) {
      explicitNCh = nv;
      idx++;
    }
  }

  if (idx >= records.length) return null;
  const namesPayload = records[idx]!.payload;
  idx++;

  // Gather float32 data records after namesPayload (skipping optional 4-byte EOF sentinel `-1.0`)
  const stepRecords: Uint8Array[] = [];
  while (idx < records.length) {
    const rec = records[idx]!.payload;
    idx++;
    if (rec.byteLength === 4) {
      const sv = new DataView(rec.buffer, rec.byteOffset, 4).getFloat32(0, le);
      if (sv < 0 || sv === 0) break;
    }
    if (rec.byteLength >= 8 && rec.byteLength % 4 === 0) {
      stepRecords.push(rec);
    }
  }
  if (stepRecords.length === 0) return null;

  const firstFrameLen = stepRecords[0]!.byteLength;
  const nChannels = explicitNCh ?? Math.floor(firstFrameLen / 4) - 1;
  if (nChannels <= 0 || firstFrameLen !== (1 + nChannels) * 4) return null;

  const slotSize =
    namesPayload.byteLength % nChannels === 0 && namesPayload.byteLength >= nChannels * 8
      ? namesPayload.byteLength / nChannels
      : 32;
  const channelNames: string[] = [];
  for (let c = 0; c < nChannels; c++) {
    const s = c * slotSize;
    const raw =
      s + slotSize <= namesPayload.byteLength ? decodeAsciiSlice(namesPayload, s, s + slotSize).trim() : `CH_${c + 1}`;
    channelNames.push(raw || `CH_${c + 1}`);
  }
  const channelUnits = channelNames.map((n) => inferChannelUnit(n));
  const nSteps = stepRecords.length;
  const time = new Float64Array(nSteps);
  const channels: Float64Array[] = Array.from({ length: nChannels }, () => new Float64Array(nSteps));
  for (let k = 0; k < nSteps; k++) {
    const fr = stepRecords[k]!;
    if (fr.byteLength !== (1 + nChannels) * 4) continue;
    const dv = new DataView(fr.buffer, fr.byteOffset, fr.byteLength);
    time[k] = dv.getFloat32(0, le);
    for (let c = 0; c < nChannels; c++) {
      channels[c]![k] = dv.getFloat32((1 + c) * 4, le);
    }
  }
  const byName: Record<string, Float64Array> = {};
  for (let c = 0; c < nChannels; c++) {
    byName[channelNames[c]!] = channels[c]!;
  }
  return {
    version: vInt >= 32 && vInt <= 35 ? vInt : 33,
    caseTitle: title1 || "PSS/E Dynamic Channel Output",
    channelNames,
    channelUnits,
    time,
    channels,
    byName,
  };
}

/**
 * Deserializes a binary `.out` dynamic channel output buffer into `PsseOutChannelData`.
 * Automatically detects ModelScript `"PSSE_OUT"` (unified frame-interleaved `psseOutStreamCodecDef`
 * and legacy `version === 1` channel-major `"PSSE_OUT"`), ModelScript `"PSSOUT33"` Fortran records,
 * and native Siemens PTI v32–v34 Fortran unformatted sequential `.out` files.
 */
export function parsePsseOut(buffer: Uint8Array): PsseOutChannelData {
  if (!matchAsciiMagic(buffer, OUT_MAGIC) && buffer.byteLength >= 20) {
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const firstRecLen = view.getUint32(0, true);
    if (firstRecLen === 12) {
      let tag = "";
      for (let i = 0; i < 6; i++) {
        tag += String.fromCharCode(buffer[4 + i]!);
      }
      if (tag === "PSSOUT") {
        const hdr = psseOutFortranHeaderCodec.decode(buffer.subarray(0, Math.min(buffer.byteLength, 200))) as {
          headerRec: { tag: string; nChannels: number };
          titleRec: { title1: string; title2: string };
        };
        const nChannels = hdr.headerRec.nChannels;
        const fullFortranCodec = createRuntimeBinaryCodec(
          defineBinaryCodec({
            name: "psse_out_fortran_decode",
            endian: "le",
            versions: [33, 34],
            root: codec.struct({
              headerRec: codec.fortranRecord(
                codec.struct({
                  tag: codec.fixedStr(8),
                  nChannels: codec.i32(),
                }),
                4,
              ),
              titleRec: codec.fortranRecord(
                codec.struct({
                  title1: codec.fixedStr(60),
                  title2: codec.fixedStr(60),
                }),
                4,
              ),
              namesRec: codec.fortranRecord(codec.repeat(nChannels, codec.fixedStr(32)), 4),
              steps: codec.repeatUntilEof(
                codec.fortranRecord(
                  codec.struct({
                    time: codec.f32(),
                    values: codec.repeat(nChannels, codec.f32()),
                  }),
                  4,
                ),
              ),
            }),
          }),
        );

        const decoded = fullFortranCodec.decode(buffer) as {
          titleRec: { title1: string };
          namesRec: string[];
          steps: Array<{ time: number; values: number[] }>;
        };
        const nSteps = decoded.steps.length;
        const time = new Float64Array(nSteps);
        const channels: Float64Array[] = Array.from({ length: nChannels }, () => new Float64Array(nSteps));
        for (let k = 0; k < nSteps; k++) {
          const st = decoded.steps[k]!;
          time[k] = st.time;
          for (let c = 0; c < nChannels; c++) {
            channels[c]![k] = st.values[c] ?? 0.0;
          }
        }
        const channelNames = decoded.namesRec;
        const channelUnits = channelNames.map((n) => inferChannelUnit(n));
        const byName: Record<string, Float64Array> = {};
        for (let c = 0; c < nChannels; c++) {
          byName[channelNames[c]!] = channels[c]!;
        }
        return {
          version: 33,
          caseTitle: decoded.titleRec.title1,
          channelNames,
          channelUnits,
          time,
          channels,
          byName,
        };
      }
    }

    const nativeOut = tryParseNativePtiOutFortran(buffer);
    if (nativeOut) return nativeOut;
  }

  if (isLegacyChannelMajorOut(buffer)) {
    const decoded = psseOutChannelMajorCodec.decode(buffer) as {
      version: number;
      caseTitle: string;
      nChannels: number;
      nSteps: number;
      channelMeta: Array<{ name: string; unit: string }>;
      time: number[];
      channels: number[][];
    };

    const channelNames = decoded.channelMeta.map((m) => m.name);
    const channelUnits = decoded.channelMeta.map((m) => m.unit);
    const time = Float64Array.from(decoded.time);
    const channels: Float64Array[] = [];
    const byName: Record<string, Float64Array> = {};
    for (let c = 0; c < decoded.nChannels; c++) {
      const arr = Float64Array.from(decoded.channels[c] ?? []);
      channels.push(arr);
      byName[channelNames[c]!] = arr;
    }

    return {
      version: decoded.version,
      caseTitle: decoded.caseTitle,
      channelNames,
      channelUnits,
      time,
      channels,
      byName,
    };
  }

  const streamDecoded = psseOutStreamRuntimeCodec.decode(buffer) as {
    version: number;
    caseTitle: string;
    numChannels: number;
    channelMeta: Array<{ name: string; unit: string }>;
    numSteps: number;
    frames: Array<{ time: number; values: number[] }>;
  };
  const nCh = streamDecoded.numChannels;
  const nSt = streamDecoded.frames.length;
  const channelNames = streamDecoded.channelMeta.map((m) => m.name);
  const channelUnits = streamDecoded.channelMeta.map((m) => m.unit);
  const time = new Float64Array(nSt);
  const channels: Float64Array[] = Array.from({ length: nCh }, () => new Float64Array(nSt));
  for (let k = 0; k < nSt; k++) {
    const fr = streamDecoded.frames[k]!;
    time[k] = fr.time;
    for (let c = 0; c < nCh; c++) {
      channels[c]![k] = fr.values[c] ?? 0.0;
    }
  }
  const byName: Record<string, Float64Array> = {};
  for (let c = 0; c < nCh; c++) {
    byName[channelNames[c]!] = channels[c]!;
  }

  return {
    version: streamDecoded.version,
    caseTitle: streamDecoded.caseTitle,
    channelNames,
    channelUnits,
    time,
    channels,
    byName,
  };
}
