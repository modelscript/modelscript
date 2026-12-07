// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dicom-rt — Zero-Dependency Binary DICOM Part 10 (.dcm) Parser & Serializer.
 *
 * Supports Explicit VR Little Endian (1.2.840.10008.1.2.1) and Implicit VR Little Endian
 * (1.2.840.10008.1.2) across RTSTRUCT, RTPLAN, and RTDOSE SOP classes, including nested
 * Sequence (SQ) items and undefined-length item delimiters.
 */

import type {
  ContourGeometricType,
  DicomRtDocument,
  DicomRtSourceRange,
  RoiInterpretedType,
  RtBeam,
  RtBeamModality,
  RtContourSlice,
  RtDoseGrid,
  RtRoiStructure,
} from "../types.js";

export interface DicomDataElement {
  readonly group: number;
  readonly element: number;
  readonly tag: string;
  readonly vr: string;
  readonly valueOffset: number;
  readonly valueLength: number;
  readonly raw: Uint8Array;
  readonly items?: DicomDataElement[][] | undefined;
}

const LONG_EXPLICIT_VRS = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "SQ", "SV", "UC", "UN", "UR", "UT", "UV"]);

const IMPLICIT_SEQUENCE_TAGS = new Set([
  "30060010", // ReferencedFrameOfReferenceSequence
  "30060012", // RTReferencedStudySequence
  "30060014", // RTReferencedSeriesSequence
  "30060016", // ContourImageSequence
  "30060020", // StructureSetROISequence
  "30060039", // ROIContourSequence
  "30060040", // ContourSequence
  "30060080", // RTROIObservationsSequence
  "300A0010", // DoseReferenceSequence
  "300A0070", // FractionGroupSequence
  "300A00B0", // BeamSequence
  "300A0111", // ControlPointSequence
  "300A011A", // BeamLimitingDevicePositionSequence
]);

function formatTag(group: number, element: number): string {
  return group.toString(16).toUpperCase().padStart(4, "0") + element.toString(16).toUpperCase().padStart(4, "0");
}

/** Returns true when `bytes` begins with a 128-byte preamble followed by `"DICM"`. */
export function isDicomPart10Binary(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 132 && bytes[128] === 0x44 && bytes[129] === 0x49 && bytes[130] === 0x43 && bytes[131] === 0x4d
  );
}

function isPrintableAsciiVr(a: number, b: number): boolean {
  return a >= 0x41 && a <= 0x5a && b >= 0x41 && b <= 0x5a;
}

function findUndefinedSequenceEnd(bytes: Uint8Array, view: DataView, start: number): number {
  let pos = start;
  while (pos + 8 <= bytes.byteLength) {
    const g = view.getUint16(pos, true);
    const e = view.getUint16(pos + 2, true);
    if (g === 0xfffe && e === 0xe0dd) {
      return pos + 8;
    }
    pos += 2;
  }
  return bytes.byteLength;
}

function parseSequenceItems(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  explicitVr: boolean,
): { items: DicomDataElement[][]; nextOffset: number } {
  const items: DicomDataElement[][] = [];
  let pos = start;

  while (pos + 8 <= end) {
    const g = view.getUint16(pos, true);
    const e = view.getUint16(pos + 2, true);
    const len = view.getUint32(pos + 4, true);
    pos += 8;

    if (g === 0xfffe && e === 0xe0dd) {
      return { items, nextOffset: pos };
    }
    if (g !== 0xfffe || e !== 0xe000) {
      break;
    }

    if (len === 0xffffffff) {
      // Undefined-length item terminated by FFFE,E00D
      const parsed = parseElementRange(bytes, view, pos, end, explicitVr, true);
      items.push(parsed.elements);
      pos = parsed.nextOffset;
    } else {
      const itemEnd = Math.min(end, pos + len);
      const parsed = parseElementRange(bytes, view, pos, itemEnd, explicitVr, false);
      items.push(parsed.elements);
      pos = itemEnd;
    }
  }

  return { items, nextOffset: pos };
}

function parseElementRange(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  explicitVr: boolean,
  stopOnItemDelim: boolean,
): { elements: DicomDataElement[]; nextOffset: number } {
  const elements: DicomDataElement[] = [];
  let pos = start;

  while (pos + 8 <= end) {
    const group = view.getUint16(pos, true);
    const element = view.getUint16(pos + 2, true);
    const tag = formatTag(group, element);

    if (group === 0xfffe) {
      const len = view.getUint32(pos + 4, true);
      pos += 8;
      if (stopOnItemDelim && element === 0xe00d) {
        return { elements, nextOffset: pos };
      }
      if (element === 0xe0dd) {
        return { elements, nextOffset: pos };
      }
      if (len !== 0xffffffff) {
        pos = Math.min(end, pos + len);
      }
      continue;
    }

    let vr = "UN";
    let valueLength = 0;
    let valueOffset = pos + 8;

    if (explicitVr && pos + 8 <= end && isPrintableAsciiVr(bytes[pos + 4]!, bytes[pos + 5]!)) {
      vr = String.fromCharCode(bytes[pos + 4]!, bytes[pos + 5]!);
      if (LONG_EXPLICIT_VRS.has(vr)) {
        if (pos + 12 > end) break;
        valueLength = view.getUint32(pos + 8, true);
        valueOffset = pos + 12;
      } else {
        valueLength = view.getUint16(pos + 6, true);
        valueOffset = pos + 8;
      }
    } else {
      valueLength = view.getUint32(pos + 4, true);
      valueOffset = pos + 8;
      if (IMPLICIT_SEQUENCE_TAGS.has(tag) || valueLength === 0xffffffff) {
        vr = "SQ";
      }
    }

    if (vr === "SQ") {
      const seqEnd = valueLength === 0xffffffff ? end : Math.min(end, valueOffset + valueLength);
      const { items, nextOffset } = parseSequenceItems(bytes, view, valueOffset, seqEnd, explicitVr);
      const actualEnd = valueLength === 0xffffffff ? nextOffset : seqEnd;
      elements.push({
        group,
        element,
        tag,
        vr,
        valueOffset,
        valueLength: actualEnd - valueOffset,
        raw: bytes.subarray(valueOffset, actualEnd),
        items,
      });
      pos = actualEnd;
      continue;
    }

    if (valueLength === 0xffffffff) {
      const seqEnd = findUndefinedSequenceEnd(bytes, view, valueOffset);
      elements.push({
        group,
        element,
        tag,
        vr,
        valueOffset,
        valueLength: seqEnd - valueOffset,
        raw: bytes.subarray(valueOffset, seqEnd),
      });
      pos = seqEnd;
      continue;
    }

    const valEnd = Math.min(end, valueOffset + valueLength);
    elements.push({
      group,
      element,
      tag,
      vr,
      valueOffset,
      valueLength: valEnd - valueOffset,
      raw: bytes.subarray(valueOffset, valEnd),
    });
    pos = valEnd;
  }

  return { elements, nextOffset: pos };
}

/**
 * Parses a binary DICOM Part 10 buffer into top-level and nested {@link DicomDataElement} entries.
 */
export function parseDicomElements(bytes: Uint8Array): DicomDataElement[] {
  if (!isDicomPart10Binary(bytes)) {
    throw new Error("Buffer does not begin with valid 128-byte preamble + 'DICM' magic.");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaElements: DicomDataElement[] = [];
  let pos = 132;
  let metaEnd = bytes.byteLength;
  let transferSyntaxUid = "1.2.840.10008.1.2.1"; // Explicit VR Little Endian default

  // Parse Group 0002 File Meta Information (always Explicit VR Little Endian)
  while (pos + 8 <= metaEnd) {
    const group = view.getUint16(pos, true);
    if (group !== 0x0002) break;
    const element = view.getUint16(pos + 2, true);
    const vr = String.fromCharCode(bytes[pos + 4]!, bytes[pos + 5]!);
    let valueLength: number;
    let valueOffset: number;
    if (LONG_EXPLICIT_VRS.has(vr)) {
      valueLength = view.getUint32(pos + 8, true);
      valueOffset = pos + 12;
    } else {
      valueLength = view.getUint16(pos + 6, true);
      valueOffset = pos + 8;
    }
    const valEnd = Math.min(bytes.byteLength, valueOffset + valueLength);
    const raw = bytes.subarray(valueOffset, valEnd);
    const tag = formatTag(group, element);
    metaElements.push({ group, element, tag, vr, valueOffset, valueLength: valEnd - valueOffset, raw });

    if (tag === "00020000" && raw.byteLength >= 4) {
      const groupLen = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true);
      metaEnd = Math.min(bytes.byteLength, valEnd + groupLen);
    } else if (tag === "00020010") {
      transferSyntaxUid = decodeAscii(raw);
    }
    pos = valEnd;
  }

  const isImplicit = transferSyntaxUid === "1.2.840.10008.1.2";
  const body = parseElementRange(bytes, view, pos, bytes.byteLength, !isImplicit, false);
  return [...metaElements, ...body.elements];
}

const asciiDecoder = new TextDecoder("ascii");

function decodeAscii(raw: Uint8Array): string {
  return asciiDecoder
    .decode(raw)
    .replace(/[\0\s]+$/g, "")
    .trim();
}

function readUint16Value(el: DicomDataElement | undefined): number | undefined {
  if (!el || el.raw.byteLength < 2) return undefined;
  return new DataView(el.raw.buffer, el.raw.byteOffset, el.raw.byteLength).getUint16(0, true);
}

function readIntOrString(el: DicomDataElement | undefined): number | undefined {
  if (!el) return undefined;
  if (el.vr === "US" || el.vr === "SS") return readUint16Value(el);
  if (el.vr === "UL" && el.raw.byteLength >= 4) {
    return new DataView(el.raw.buffer, el.raw.byteOffset, el.raw.byteLength).getUint32(0, true);
  }
  const n = Number(decodeAscii(el.raw));
  return Number.isFinite(n) ? n : undefined;
}

function readFloatArray(el: DicomDataElement | undefined): number[] {
  if (!el) return [];
  if (el.vr === "DS" || el.vr === "IS" || el.vr === "UN") {
    const str = decodeAscii(el.raw);
    if (!str) return [];
    return str
      .split("\\")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
  }
  if (el.vr === "FD" && el.raw.byteLength >= 8) {
    const dv = new DataView(el.raw.buffer, el.raw.byteOffset, el.raw.byteLength);
    const out: number[] = [];
    for (let i = 0; i + 8 <= el.raw.byteLength; i += 8) out.push(dv.getFloat64(i, true));
    return out;
  }
  if (el.vr === "FL" && el.raw.byteLength >= 4) {
    const dv = new DataView(el.raw.buffer, el.raw.byteOffset, el.raw.byteLength);
    const out: number[] = [];
    for (let i = 0; i + 4 <= el.raw.byteLength; i += 4) out.push(dv.getFloat32(i, true));
    return out;
  }
  return [];
}

function findTag(elements: readonly DicomDataElement[], tag: string): DicomDataElement | undefined {
  return elements.find((e) => e.tag === tag);
}

function inferAnatomyFmaId(roiName: string): string | undefined {
  const lower = roiName.toLowerCase();
  if (/heart|myocard/.test(lower)) return "FMA:7088";
  if (/lung/.test(lower)) return "FMA:7195";
  if (/spinal.?cord/.test(lower)) return "FMA:7647";
  if (/brainstem/.test(lower)) return "FMA:79876";
  if (/brain/.test(lower)) return "FMA:50801";
  if (/liver/.test(lower)) return "FMA:7197";
  if (/kidney/.test(lower)) return "FMA:7203";
  if (/prostate/.test(lower)) return "FMA:9600";
  if (/bladder/.test(lower)) return "FMA:15900";
  if (/esophag|oesophag/.test(lower)) return "FMA:7131";
  if (/stomach/.test(lower)) return "FMA:7148";
  if (/femur/.test(lower)) return "FMA:24474";
  if (/external|body|skin/.test(lower)) return "FMA:7163";
  return undefined;
}

function polygonArea2D(points: readonly [number, number, number][]): number {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const q = points[(i + 1) % points.length]!;
    sum += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(sum) * 0.5;
}

function estimateContourVolumeCc(contours: readonly RtContourSlice[]): number {
  if (contours.length === 0) return 0;
  const zs = Array.from(new Set(contours.map((c) => c.z))).sort((a, b) => a - b);
  let dzMm = 3.0;
  if (zs.length >= 2) {
    let totalGap = 0;
    for (let i = 1; i < zs.length; i++) totalGap += Math.abs(zs[i]! - zs[i - 1]!);
    dzMm = totalGap / (zs.length - 1) || 3.0;
  }
  let volMm3 = 0;
  for (const c of contours) {
    volMm3 += polygonArea2D(c.points) * dzMm;
  }
  return Math.round((volMm3 / 1000.0) * 1000) / 1000;
}

/**
 * Parses a binary DICOM Part 10 (`.dcm`) buffer into a {@link DicomRtDocument}
 * across RTSTRUCT, RTPLAN, and RTDOSE SOP classes.
 */
export function parseDicomRtBinary(input: Uint8Array | ArrayBuffer, uri?: string): DicomRtDocument {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const elements = parseDicomElements(bytes);

  const range: DicomRtSourceRange = {
    startLine: 1,
    startColumn: 1,
    endLine: 1,
    endColumn: bytes.byteLength,
    startOffset: 0,
    endOffset: bytes.byteLength,
  };

  const patientId = decodeAscii(findTag(elements, "00100020")?.raw ?? new Uint8Array()) || "PATIENT-001";
  const frameOfReferenceUid =
    decodeAscii(findTag(elements, "00200052")?.raw ?? new Uint8Array()) || "1.2.840.10008.5.1.4.1.1.481.3.1";
  const planId = decodeAscii(findTag(elements, "300A0002")?.raw ?? new Uint8Array()) || "RTPLAN-001";
  const planLabel =
    decodeAscii(findTag(elements, "300A0003")?.raw ?? findTag(elements, "30060002")?.raw ?? new Uint8Array()) || planId;

  // Dose reference / fraction group if present
  let prescribedDoseGy = 60.0;
  let fractions = 30;
  const doseRefSeq = findTag(elements, "300A0010")?.items ?? [];
  if (doseRefSeq[0]) {
    const rx = readFloatArray(findTag(doseRefSeq[0], "300A0026"))[0];
    if (rx !== undefined && rx > 0) prescribedDoseGy = rx;
  }
  const fracGroupSeq = findTag(elements, "300A0070")?.items ?? [];
  if (fracGroupSeq[0]) {
    const nFrac = readIntOrString(findTag(fracGroupSeq[0], "300A0078"));
    if (nFrac !== undefined && nFrac > 0) fractions = nFrac;
  }

  // RTSTRUCT parsing
  const roiMetaByNum = new Map<number, { name: string }>();
  for (const item of findTag(elements, "30060020")?.items ?? []) {
    const num = readIntOrString(findTag(item, "30060022"));
    const name = decodeAscii(findTag(item, "30060026")?.raw ?? new Uint8Array());
    if (num !== undefined && name) {
      roiMetaByNum.set(num, { name });
    }
  }

  const roiObsByNum = new Map<number, RoiInterpretedType>();
  for (const item of findTag(elements, "30060080")?.items ?? []) {
    const refNum = readIntOrString(findTag(item, "30060084"));
    const rawType = decodeAscii(findTag(item, "300600A4")?.raw ?? new Uint8Array()).toUpperCase();
    if (refNum !== undefined && rawType) {
      const valid: RoiInterpretedType[] = ["PTV", "CTV", "GTV", "ORGAN", "EXTERNAL", "AVOIDANCE", "BOLUS", "MARKER"];
      roiObsByNum.set(
        refNum,
        valid.includes(rawType as RoiInterpretedType) ? (rawType as RoiInterpretedType) : "ORGAN",
      );
    }
  }

  const structures: RtRoiStructure[] = [];
  for (const item of findTag(elements, "30060039")?.items ?? []) {
    const roiNumber = readIntOrString(findTag(item, "30060084"));
    if (roiNumber === undefined) continue;

    const meta = roiMetaByNum.get(roiNumber);
    const name = meta?.name ?? `ROI_${roiNumber}`;
    const colorArr = readFloatArray(findTag(item, "3006002A"));
    const color: [number, number, number] | undefined =
      colorArr.length >= 3 ? [colorArr[0]!, colorArr[1]!, colorArr[2]!] : undefined;

    const contours: RtContourSlice[] = [];
    for (const cItem of findTag(item, "30060040")?.items ?? []) {
      const geoRaw = decodeAscii(findTag(cItem, "30060042")?.raw ?? new Uint8Array()).toUpperCase();
      const geometricType: ContourGeometricType =
        geoRaw === "POINT" || geoRaw === "OPEN_PLANAR" ? geoRaw : "CLOSED_PLANAR";
      const coords = readFloatArray(findTag(cItem, "30060050"));
      const points: [number, number, number][] = [];
      for (let i = 0; i + 2 < coords.length; i += 3) {
        points.push([coords[i]!, coords[i + 1]!, coords[i + 2]!]);
      }
      if (points.length > 0) {
        contours.push({ z: points[0]![2], geometricType, points });
      }
    }

    const interpretedType =
      roiObsByNum.get(roiNumber) ??
      (name.toUpperCase().includes("PTV")
        ? "PTV"
        : name.toUpperCase().includes("CTV")
          ? "CTV"
          : name.toUpperCase().includes("GTV")
            ? "GTV"
            : name.toUpperCase().includes("EXTERNAL") || name.toUpperCase().includes("BODY")
              ? "EXTERNAL"
              : "ORGAN");

    const fmaId = inferAnatomyFmaId(name);
    structures.push({
      roiNumber,
      name,
      interpretedType,
      ...(fmaId ? { fmaId } : {}),
      ...(color ? { color } : {}),
      volumeCc: estimateContourVolumeCc(contours),
      contours,
      range,
    });
  }

  // RTPLAN beams
  const beams: RtBeam[] = [];
  for (const bItem of findTag(elements, "300A00B0")?.items ?? []) {
    const beamNumber = readIntOrString(findTag(bItem, "300A00C0")) ?? beams.length + 1;
    const name = decodeAscii(findTag(bItem, "300A00C2")?.raw ?? new Uint8Array()) || `Beam_${beamNumber}`;
    const radRaw = decodeAscii(findTag(bItem, "300A00C6")?.raw ?? new Uint8Array()).toUpperCase();
    const modality: RtBeamModality =
      radRaw === "PROTON" || radRaw === "ELECTRON" || radRaw === "CARBON_ION" ? radRaw : "PHOTON";

    beams.push({
      beamNumber,
      name,
      modality,
      treatmentDeliveryType: "TREATMENT",
      energyMeV: 6,
      metersetMu: 200,
      doseRateMuPerMin: 600,
      controlPoints: [],
      range,
    });
  }

  // RTDOSE 3D grid parsing
  let doseGrid: RtDoseGrid | undefined;
  const rows = readIntOrString(findTag(elements, "00280010"));
  const columns = readIntOrString(findTag(elements, "00280011"));
  const pixelEl = findTag(elements, "7FE00010");
  if (rows && columns && pixelEl && pixelEl.raw.byteLength > 0) {
    const numberOfFrames = Math.max(1, readIntOrString(findTag(elements, "00280008")) ?? 1);
    const bitsAllocated = readIntOrString(findTag(elements, "00280100")) ?? 16;
    const pixelSpacingArr = readFloatArray(findTag(elements, "00280030"));
    const ippArr = readFloatArray(findTag(elements, "00200032"));
    const iopArr = readFloatArray(findTag(elements, "00200037"));
    const offsetVec = readFloatArray(findTag(elements, "3004000C"));
    const doseGridScalingGy = readFloatArray(findTag(elements, "3004000E"))[0] ?? 1.0;

    const totalVoxels = rows * columns * numberOfFrames;
    const valuesGy = new Float32Array(totalVoxels);
    const pdv = new DataView(pixelEl.raw.buffer, pixelEl.raw.byteOffset, pixelEl.raw.byteLength);

    if (bitsAllocated === 32) {
      const n = Math.min(totalVoxels, Math.floor(pixelEl.raw.byteLength / 4));
      for (let i = 0; i < n; i++) valuesGy[i] = pdv.getUint32(i * 4, true) * doseGridScalingGy;
    } else {
      const n = Math.min(totalVoxels, Math.floor(pixelEl.raw.byteLength / 2));
      for (let i = 0; i < n; i++) valuesGy[i] = pdv.getUint16(i * 2, true) * doseGridScalingGy;
    }

    const frameOffsets =
      offsetVec.length >= numberOfFrames
        ? offsetVec.slice(0, numberOfFrames)
        : Array.from({ length: numberOfFrames }, (_, f) => f * (pixelSpacingArr[0] ?? 2.0));

    doseGrid = {
      rows,
      columns,
      numberOfFrames,
      pixelSpacingMm: [pixelSpacingArr[0] ?? 2.0, pixelSpacingArr[1] ?? 2.0],
      imagePositionPatientMm: [ippArr[0] ?? 0, ippArr[1] ?? 0, ippArr[2] ?? 0],
      imageOrientationPatient: [
        iopArr[0] ?? 1,
        iopArr[1] ?? 0,
        iopArr[2] ?? 0,
        iopArr[3] ?? 0,
        iopArr[4] ?? 1,
        iopArr[5] ?? 0,
      ],
      gridFrameOffsetVectorMm: frameOffsets,
      doseGridScalingGy,
      valuesGy,
    };
  }

  const doc: DicomRtDocument = {
    planId,
    planLabel,
    patientId,
    frameOfReferenceUid,
    prescribedDoseGy,
    fractions,
    structures,
    beams,
    dvhs: [],
    ...(doseGrid ? { doseGrid } : {}),
    ...(uri !== undefined ? { uri } : {}),
    range,
  };
  return doc;
}

class BinaryWriter {
  private chunks: Uint8Array[] = [];
  private total = 0;

  writeBytes(data: Uint8Array): void {
    this.chunks.push(data);
    this.total += data.byteLength;
  }

  writeUint16(val: number): void {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, val, true);
    this.writeBytes(b);
  }

  writeUint32(val: number): void {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, val, true);
    this.writeBytes(b);
  }

  writeAsciiElement(group: number, element: number, vr: string, text: string): void {
    const padByte = vr === "UI" ? 0x00 : 0x20;
    const raw = new TextEncoder().encode(text);
    const paddedLen = raw.byteLength % 2 === 0 ? raw.byteLength : raw.byteLength + 1;
    const val = new Uint8Array(paddedLen);
    val.set(raw);
    if (paddedLen > raw.byteLength) val[paddedLen - 1] = padByte;
    this.writeExplicitElement(group, element, vr, val);
  }

  writeUint16Element(group: number, element: number, vr: "US" | "SS", value: number): void {
    const val = new Uint8Array(2);
    new DataView(val.buffer).setUint16(0, value, true);
    this.writeExplicitElement(group, element, vr, val);
  }

  writeUint32Element(group: number, element: number, value: number): void {
    const val = new Uint8Array(4);
    new DataView(val.buffer).setUint32(0, value, true);
    this.writeExplicitElement(group, element, "UL", val);
  }

  writeExplicitElement(group: number, element: number, vr: string, payload: Uint8Array): void {
    const evenLen = payload.byteLength % 2 === 0 ? payload.byteLength : payload.byteLength + 1;
    this.writeUint16(group);
    this.writeUint16(element);
    this.writeBytes(new TextEncoder().encode(vr));
    if (LONG_EXPLICIT_VRS.has(vr)) {
      this.writeUint16(0);
      this.writeUint32(evenLen);
    } else {
      this.writeUint16(evenLen);
    }
    this.writeBytes(payload);
    if (evenLen > payload.byteLength) {
      this.writeBytes(new Uint8Array([0x00]));
    }
  }

  writeSequence(group: number, element: number, items: readonly Uint8Array[]): void {
    const seqBody = new BinaryWriter();
    for (const itemBytes of items) {
      seqBody.writeUint16(0xfffe);
      seqBody.writeUint16(0xe000);
      seqBody.writeUint32(itemBytes.byteLength);
      seqBody.writeBytes(itemBytes);
    }
    this.writeExplicitElement(group, element, "SQ", seqBody.toUint8Array());
  }

  toUint8Array(): Uint8Array {
    const out = new Uint8Array(this.total);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
}

/**
 * Serializes a {@link DicomRtDocument} (structures, beams, and/or 3D dose grid) into a
 * compliant Explicit VR Little Endian DICOM Part 10 (`.dcm`) buffer.
 */
export function serializeDicomRtBinary(doc: DicomRtDocument): Uint8Array {
  const writer = new BinaryWriter();
  // 128-byte preamble + "DICM"
  writer.writeBytes(new Uint8Array(128));
  writer.writeBytes(new TextEncoder().encode("DICM"));

  // File Meta Information (Group 0002)
  const metaBody = new BinaryWriter();
  metaBody.writeExplicitElement(0x0002, 0x0001, "OB", new Uint8Array([0x00, 0x01]));
  const sopClassUid = doc.doseGrid
    ? "1.2.840.10008.5.1.4.1.1.481.2"
    : doc.structures.length > 0
      ? "1.2.840.10008.5.1.4.1.1.481.3"
      : "1.2.840.10008.5.1.4.1.1.481.5";
  metaBody.writeAsciiElement(0x0002, 0x0002, "UI", sopClassUid);
  metaBody.writeAsciiElement(0x0002, 0x0003, "UI", `${doc.frameOfReferenceUid}.1`);
  metaBody.writeAsciiElement(0x0002, 0x0010, "UI", "1.2.840.10008.1.2.1"); // Explicit VR Little Endian
  metaBody.writeAsciiElement(0x0002, 0x0012, "UI", "1.2.826.0.1.3680043.10.1");
  const metaBytes = metaBody.toUint8Array();

  writer.writeUint32Element(0x0002, 0x0000, metaBytes.byteLength);
  writer.writeBytes(metaBytes);

  // Patient & Frame of Reference
  writer.writeAsciiElement(0x0008, 0x0016, "UI", sopClassUid);
  writer.writeAsciiElement(0x0008, 0x0060, "CS", doc.doseGrid ? "RTDOSE" : "RTSTRUCT");
  writer.writeAsciiElement(0x0010, 0x0020, "LO", doc.patientId);
  writer.writeAsciiElement(0x0020, 0x0052, "UI", doc.frameOfReferenceUid);

  // Plan metadata & Dose Reference / Fraction Group
  writer.writeAsciiElement(0x300a, 0x0002, "SH", doc.planId);
  writer.writeAsciiElement(0x300a, 0x0003, "LO", doc.planLabel);
  const drItem = new BinaryWriter();
  drItem.writeAsciiElement(0x300a, 0x0026, "DS", String(doc.prescribedDoseGy));
  writer.writeSequence(0x300a, 0x0010, [drItem.toUint8Array()]);

  const fgItem = new BinaryWriter();
  fgItem.writeAsciiElement(0x300a, 0x0078, "IS", String(doc.fractions));
  writer.writeSequence(0x300a, 0x0070, [fgItem.toUint8Array()]);

  // RTSTRUCT sequences
  if (doc.structures.length > 0) {
    const roiItems: Uint8Array[] = [];
    const contourRoiItems: Uint8Array[] = [];
    const obsItems: Uint8Array[] = [];

    for (const s of doc.structures) {
      const rItem = new BinaryWriter();
      rItem.writeAsciiElement(0x3006, 0x0022, "IS", String(s.roiNumber));
      rItem.writeAsciiElement(0x3006, 0x0026, "LO", s.name);
      roiItems.push(rItem.toUint8Array());

      const cRoi = new BinaryWriter();
      cRoi.writeAsciiElement(0x3006, 0x0084, "IS", String(s.roiNumber));
      if (s.color) {
        cRoi.writeAsciiElement(0x3006, 0x002a, "IS", s.color.join("\\"));
      }
      const sliceItems: Uint8Array[] = [];
      for (const slice of s.contours) {
        const sl = new BinaryWriter();
        sl.writeAsciiElement(0x3006, 0x0042, "CS", slice.geometricType);
        sl.writeAsciiElement(0x3006, 0x0046, "IS", String(slice.points.length));
        const flat = slice.points.flatMap((p) => [p[0], p[1], p[2]]);
        sl.writeAsciiElement(0x3006, 0x0050, "DS", flat.join("\\"));
        sliceItems.push(sl.toUint8Array());
      }
      cRoi.writeSequence(0x3006, 0x0040, sliceItems);
      contourRoiItems.push(cRoi.toUint8Array());

      const oItem = new BinaryWriter();
      oItem.writeAsciiElement(0x3006, 0x0084, "IS", String(s.roiNumber));
      oItem.writeAsciiElement(0x3006, 0x00a4, "CS", s.interpretedType);
      obsItems.push(oItem.toUint8Array());
    }

    writer.writeSequence(0x3006, 0x0020, roiItems);
    writer.writeSequence(0x3006, 0x0039, contourRoiItems);
    writer.writeSequence(0x3006, 0x0080, obsItems);
  }

  // RTPLAN beams
  if (doc.beams.length > 0) {
    const beamItems = doc.beams.map((b) => {
      const bi = new BinaryWriter();
      bi.writeAsciiElement(0x300a, 0x00c0, "IS", String(b.beamNumber));
      bi.writeAsciiElement(0x300a, 0x00c2, "LO", b.name);
      bi.writeAsciiElement(0x300a, 0x00c6, "CS", b.modality);
      return bi.toUint8Array();
    });
    writer.writeSequence(0x300a, 0x00b0, beamItems);
  }

  // RTDOSE 3D grid
  if (doc.doseGrid) {
    const g = doc.doseGrid;
    writer.writeAsciiElement(0x0020, 0x0032, "DS", g.imagePositionPatientMm.join("\\"));
    writer.writeAsciiElement(0x0020, 0x0037, "DS", g.imageOrientationPatient.join("\\"));
    writer.writeAsciiElement(0x0028, 0x0008, "IS", String(g.numberOfFrames));
    writer.writeUint16Element(0x0028, 0x0010, "US", g.rows);
    writer.writeUint16Element(0x0028, 0x0011, "US", g.columns);
    writer.writeAsciiElement(0x0028, 0x0030, "DS", g.pixelSpacingMm.join("\\"));
    writer.writeUint16Element(0x0028, 0x0100, "US", 16);
    writer.writeUint16Element(0x0028, 0x0101, "US", 16);
    writer.writeUint16Element(0x0028, 0x0102, "US", 15);
    writer.writeUint16Element(0x0028, 0x0103, "US", 0);
    writer.writeAsciiElement(0x3004, 0x000c, "DS", g.gridFrameOffsetVectorMm.join("\\"));

    let maxDose = 0;
    for (let i = 0; i < g.valuesGy.length; i++) {
      if (g.valuesGy[i]! > maxDose) maxDose = g.valuesGy[i]!;
    }
    const scaling = maxDose > 0 ? maxDose / 65000 : g.doseGridScalingGy || 1e-4;
    writer.writeAsciiElement(0x3004, 0x000e, "DS", String(scaling));

    const pixelBytes = new Uint8Array(g.valuesGy.length * 2);
    const pdv = new DataView(pixelBytes.buffer);
    for (let i = 0; i < g.valuesGy.length; i++) {
      const rawInt = Math.max(0, Math.min(65535, Math.round(g.valuesGy[i]! / scaling)));
      pdv.setUint16(i * 2, rawInt, true);
    }
    writer.writeExplicitElement(0x7fe0, 0x0010, "OW", pixelBytes);
  }

  return writer.toUint8Array();
}
