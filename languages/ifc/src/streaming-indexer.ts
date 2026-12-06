// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — Large-File O(N) Streaming SPF Indexer & Lazy Storey Compiler.
 *
 * Scans multi-chunk ISO 10303-21 IFC SPF streams in a single O(N) character pass
 * across arbitrary chunk boundaries without retaining intermediate line arrays or
 * eagerly parsing entity parameter trees.
 *
 * - `feedChunk(chunk)` / `finalize()`: builds a compact offset/type index
 *   (`id -> { startOffset, endOffset, type }`), `entitiesByType`, header metadata,
 *   unit scales, and spatial storey membership.
 * - `getEntity(id)`: slices and parses a single entity record on demand from the
 *   retained chunk buffers.
 * - `compileStoreyLazy(storeyId, options)`: extracts only the elements belonging to
 *   `storeyId` plus their transitive geometry/placement/void dependencies into a
 *   minimal `IfcDocumentIndex` and compiles only that storey via `compileIfcToMeshes`.
 */

import { type CompileIfcOptions, compileIfcToMeshes } from "@modelscript/cad/ifc-compiler";
import {
  extractParamList,
  extractParamNumber,
  extractParamRef,
  extractParamString,
  parseSpfArgs,
} from "./ifc-utils.js";
import { isSubtypeOf, parseIfcHeader } from "./schema.js";
import type {
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcHeaderMetadata,
  IfcParamValue,
  IfcSerializedMesh,
  IfcSpatialNode,
  IfcUnitScale,
} from "./types.js";

// ── Public Types ────────────────────────────────────────────────────────

/** Compact byte/character offset metadata stored per entity during streaming. */
export interface StreamingEntityOffset {
  id: number;
  startOffset: number;
  endOffset: number;
  argsStartOffset: number;
  argsEndOffset: number;
  line: number;
  type: string;
}

/** Summary produced by `StreamingIfcIndexer.finalize()`. */
export interface StreamingIfcSummary {
  schema: string;
  header: IfcHeaderMetadata;
  entityCount: number;
  totalChars: number;
  offsetsById: Map<number, StreamingEntityOffset>;
  entitiesByType: Map<string, number[]>;
  spatialTree: IfcSpatialNode[];
  containedInStoreyByElementId: Map<number, number>;
  elementIdsByStoreyId: Map<number, number[]>;
  voidsByElementId: Map<number, number[]>;
  fillsByOpeningId: Map<number, number[]>;
  units: IfcUnitScale;
}

// ── Unit Scale Helpers ──────────────────────────────────────────────────

const SI_PREFIX_FACTORS: Record<string, number> = {
  EXA: 1e18,
  PETA: 1e15,
  TERA: 1e12,
  GIGA: 1e9,
  MEGA: 1e6,
  KILO: 1e3,
  HECTO: 1e2,
  DECA: 1e1,
  DECI: 1e-1,
  CENTI: 1e-2,
  MILLI: 1e-3,
  MICRO: 1e-6,
  NANO: 1e-9,
  PICO: 1e-12,
  FEMTO: 1e-15,
  ATTO: 1e-18,
};

const FALLBACK_CONVERSION_FACTORS: Record<string, number> = {
  FOOT: 0.3048,
  FEET: 0.3048,
  FT: 0.3048,
  INCH: 0.0254,
  INCHES: 0.0254,
  IN: 0.0254,
  YARD: 0.9144,
  YARDS: 0.9144,
  YD: 0.9144,
  MILE: 1609.344,
  DEGREE: Math.PI / 180,
  DEGREES: Math.PI / 180,
  DEG: Math.PI / 180,
  GRAD: Math.PI / 200,
};

function pushMapArray<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

function collectParamRefs(val: IfcParamValue | undefined, out: number[]): void {
  if (!val) return;
  if (val.kind === "ref") {
    out.push(val.id);
    return;
  }
  if (val.kind === "typed") {
    collectParamRefs(val.value, out);
    return;
  }
  if (val.kind === "list") {
    for (let i = 0; i < val.items.length; i++) {
      collectParamRefs(val.items[i], out);
    }
  }
}

// ── Streaming Lexer States ──────────────────────────────────────────────

const enum ScanState {
  OUTSIDE = 0,
  ENTITY_ID = 1,
  EXPECT_EQ = 2,
  EXPECT_TYPE = 3,
  ENTITY_TYPE = 4,
  EXPECT_OPEN_PAREN = 5,
  IN_ARGS = 6,
  EXPECT_SEMI = 7,
}

const SPATIAL_ENTITY_TYPES = new Set([
  "IFCPROJECT",
  "IFCPROJECTLIBRARY",
  "IFCSITE",
  "IFCBUILDING",
  "IFCBUILDINGSTOREY",
  "IFCSPACE",
  "IFCFACILITY",
  "IFCBRIDGE",
  "IFCBRIDGEPART",
  "IFCROAD",
  "IFCROADPART",
  "IFCRAILWAY",
  "IFCRAILWAYPART",
  "IFCMARINEFACILITY",
  "IFCFACILITYPARTCOMMON",
]);

const MAX_HEADER_CAPTURE_CHARS = 262_144;

// ── StreamingIfcIndexer ─────────────────────────────────────────────────

/**
 * Streaming O(N) IFC STEP Physical File (SPF) indexer supporting arbitrary chunk
 * boundaries, on-demand entity parsing (`getEntity`), and per-storey lazy 3D
 * geometry compilation (`compileStoreyLazy`).
 */
export class StreamingIfcIndexer {
  private readonly chunks: string[] = [];
  private readonly chunkStarts: number[] = [];
  private totalChars = 0;

  private readonly offsetsById = new Map<number, StreamingEntityOffset>();
  private readonly entitiesByType = new Map<string, number[]>();

  // Streaming lexer state across chunk boundaries
  private state: ScanState = ScanState.OUTSIDE;
  private line = 1;
  private inComment = false;
  private prevSlash = false;
  private prevStar = false;
  private inOutsideString = false;
  private pendingOutsideQuote = false;
  private inArgString = false;
  private pendingArgQuote = false;

  private entStart = 0;
  private entLine = 1;
  private idBuf = "";
  private currentId = 0;
  private typeBuf = "";
  private currentType = "";
  private parenDepth = 0;
  private argsStart = 0;
  private argsEnd = 0;

  private headerBuffer = "";
  private dataSectionReached = false;

  private cachedSummary: StreamingIfcSummary | null = null;

  /**
   * Feeds a raw SPF text chunk into the streaming scanner in O(chunk.length) time.
   */
  feedChunk(chunk: string): void {
    if (chunk.length === 0) return;

    const chunkBaseOffset = this.totalChars;
    this.chunks.push(chunk);
    this.chunkStarts.push(chunkBaseOffset);
    this.totalChars += chunk.length;
    this.cachedSummary = null;

    if (!this.dataSectionReached && this.headerBuffer.length < MAX_HEADER_CAPTURE_CHARS) {
      const remaining = MAX_HEADER_CAPTURE_CHARS - this.headerBuffer.length;
      this.headerBuffer += chunk.length <= remaining ? chunk : chunk.slice(0, remaining);
      const upper = this.headerBuffer.toUpperCase();
      const dataIdx = upper.indexOf("DATA;");
      if (dataIdx !== -1) {
        this.headerBuffer = this.headerBuffer.slice(0, dataIdx);
        this.dataSectionReached = true;
      }
    }

    const len = chunk.length;
    let i = 0;

    while (i < len) {
      const ch = chunk.charCodeAt(i);
      const globalOffset = chunkBaseOffset + i;

      // Block comment handling across chunk boundaries
      if (this.inComment) {
        if (ch === 10) this.line++;
        if (this.prevStar && ch === 47 /* / */) {
          this.inComment = false;
          this.prevStar = false;
        } else {
          this.prevStar = ch === 42; /* * */
        }
        i++;
        continue;
      }

      if (this.state === ScanState.OUTSIDE) {
        if (this.inOutsideString) {
          if (this.pendingOutsideQuote) {
            this.pendingOutsideQuote = false;
            if (ch === 39 /* ' */) {
              i++;
              continue;
            }
            this.inOutsideString = false;
            // Fall through to process current char outside string
          } else {
            if (ch === 10) this.line++;
            if (ch === 39 /* ' */) {
              this.pendingOutsideQuote = true;
            }
            i++;
            continue;
          }
        }

        if (this.prevSlash) {
          this.prevSlash = false;
          if (ch === 42 /* * */) {
            this.inComment = true;
            this.prevStar = false;
            i++;
            continue;
          }
        }

        if (ch === 47 /* / */) {
          this.prevSlash = true;
          i++;
          continue;
        }
        if (ch === 39 /* ' */) {
          this.inOutsideString = true;
          this.pendingOutsideQuote = false;
          i++;
          continue;
        }
        if (ch === 35 /* # */) {
          this.entStart = globalOffset;
          this.entLine = this.line;
          this.idBuf = "";
          this.typeBuf = "";
          this.parenDepth = 0;
          this.state = ScanState.ENTITY_ID;
          i++;
          continue;
        }
        if (ch === 10) this.line++;
        i++;
        continue;
      }

      if (this.state === ScanState.ENTITY_ID) {
        if (ch >= 48 && ch <= 57) {
          this.idBuf += chunk[i]!;
          i++;
          continue;
        }
        if (this.idBuf.length > 0 && ch <= 32) {
          this.currentId = Number.parseInt(this.idBuf, 10);
          this.state = ScanState.EXPECT_EQ;
          if (ch === 10) this.line++;
          i++;
          continue;
        }
        if (this.idBuf.length > 0 && ch === 61 /* = */) {
          this.currentId = Number.parseInt(this.idBuf, 10);
          this.state = ScanState.EXPECT_TYPE;
          i++;
          continue;
        }
        this.state = ScanState.OUTSIDE;
        continue;
      }

      if (this.state === ScanState.EXPECT_EQ) {
        if (ch <= 32) {
          if (ch === 10) this.line++;
          i++;
          continue;
        }
        if (ch === 61 /* = */) {
          this.state = ScanState.EXPECT_TYPE;
          i++;
          continue;
        }
        this.state = ScanState.OUTSIDE;
        continue;
      }

      if (this.state === ScanState.EXPECT_TYPE) {
        if (ch <= 32) {
          if (ch === 10) this.line++;
          i++;
          continue;
        }
        if (ch === 40 /* ( */) {
          this.currentType = "COMPLEX_ENTITY";
          this.parenDepth = 1;
          this.argsStart = globalOffset + 1;
          this.inArgString = false;
          this.pendingArgQuote = false;
          this.state = ScanState.IN_ARGS;
          i++;
          continue;
        }
        if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95) {
          this.typeBuf = chunk[i]!;
          this.state = ScanState.ENTITY_TYPE;
          i++;
          continue;
        }
        this.state = ScanState.OUTSIDE;
        continue;
      }

      if (this.state === ScanState.ENTITY_TYPE) {
        if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95) {
          this.typeBuf += chunk[i]!;
          i++;
          continue;
        }
        this.currentType = this.typeBuf.toUpperCase();
        if (ch <= 32) {
          this.state = ScanState.EXPECT_OPEN_PAREN;
          if (ch === 10) this.line++;
          i++;
          continue;
        }
        if (ch === 40 /* ( */) {
          this.parenDepth = 1;
          this.argsStart = globalOffset + 1;
          this.inArgString = false;
          this.pendingArgQuote = false;
          this.state = ScanState.IN_ARGS;
          i++;
          continue;
        }
        this.state = ScanState.OUTSIDE;
        continue;
      }

      if (this.state === ScanState.EXPECT_OPEN_PAREN) {
        if (ch <= 32) {
          if (ch === 10) this.line++;
          i++;
          continue;
        }
        if (ch === 40 /* ( */) {
          this.parenDepth = 1;
          this.argsStart = globalOffset + 1;
          this.inArgString = false;
          this.pendingArgQuote = false;
          this.state = ScanState.IN_ARGS;
          i++;
          continue;
        }
        this.state = ScanState.OUTSIDE;
        continue;
      }

      if (this.state === ScanState.IN_ARGS) {
        if (this.inArgString) {
          if (this.pendingArgQuote) {
            this.pendingArgQuote = false;
            if (ch === 39 /* ' */) {
              i++;
              continue;
            }
            this.inArgString = false;
            // Fall through to handle current char outside string
          } else {
            if (ch === 10) this.line++;
            if (ch === 39 /* ' */) {
              this.pendingArgQuote = true;
            }
            i++;
            continue;
          }
        }

        if (ch === 10) this.line++;
        if (ch === 39 /* ' */) {
          this.inArgString = true;
          this.pendingArgQuote = false;
          i++;
          continue;
        }
        if (ch === 40 /* ( */) {
          this.parenDepth++;
          i++;
          continue;
        }
        if (ch === 41 /* ) */) {
          this.parenDepth--;
          if (this.parenDepth === 0) {
            this.argsEnd = globalOffset;
            this.state = ScanState.EXPECT_SEMI;
          }
          i++;
          continue;
        }
        if (ch === 59 /* ; */) {
          this.argsEnd = globalOffset;
          this.recordOffsetEntry(globalOffset + 1);
          this.state = ScanState.OUTSIDE;
          i++;
          continue;
        }
        i++;
        continue;
      }

      if (this.state === ScanState.EXPECT_SEMI) {
        if (ch <= 32) {
          if (ch === 10) this.line++;
          i++;
          continue;
        }
        if (ch === 59 /* ; */) {
          this.recordOffsetEntry(globalOffset + 1);
          this.state = ScanState.OUTSIDE;
          i++;
          continue;
        }
        this.recordOffsetEntry(globalOffset);
        this.state = ScanState.OUTSIDE;
        continue;
      }
    }
  }

  private recordOffsetEntry(endOffset: number): void {
    const id = this.currentId;
    const type = this.currentType;
    if (!this.offsetsById.has(id)) {
      this.offsetsById.set(id, {
        id,
        startOffset: this.entStart,
        endOffset,
        argsStartOffset: this.argsStart,
        argsEndOffset: this.argsEnd,
        line: this.entLine,
        type,
      });
    }
    pushMapArray(this.entitiesByType, type, id);
  }

  private findChunkIndex(offset: number): number {
    let lo = 0;
    let hi = this.chunkStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const start = this.chunkStarts[mid]!;
      const len = this.chunks[mid]!.length;
      if (offset < start) {
        hi = mid - 1;
      } else if (offset >= start + len) {
        lo = mid + 1;
      } else {
        return mid;
      }
    }
    return Math.max(0, Math.min(this.chunks.length - 1, lo));
  }

  private sliceRange(startOffset: number, endOffset: number): string {
    if (startOffset >= endOffset || this.chunks.length === 0) return "";
    let ci = this.findChunkIndex(startOffset);
    const firstStart = this.chunkStarts[ci]!;
    const firstChunk = this.chunks[ci]!;
    if (endOffset <= firstStart + firstChunk.length) {
      return firstChunk.slice(startOffset - firstStart, endOffset - firstStart);
    }

    let out = firstChunk.slice(startOffset - firstStart);
    let cursor = firstStart + firstChunk.length;
    ci++;
    while (ci < this.chunks.length && cursor < endOffset) {
      const chStr = this.chunks[ci]!;
      const take = Math.min(chStr.length, endOffset - cursor);
      out += take === chStr.length ? chStr : chStr.slice(0, take);
      cursor += take;
      ci++;
    }
    return out;
  }

  /**
   * Parses and returns the full `IfcEntityRecord` for `#id` on demand by slicing
   * only its `[argsStartOffset, argsEndOffset]` span from the retained chunks.
   */
  getEntity(id: number): IfcEntityRecord | null {
    const entry = this.offsetsById.get(id);
    if (!entry) return null;
    const argsRaw = this.sliceRange(entry.argsStartOffset, entry.argsEndOffset);
    return {
      id: entry.id,
      rawId: `#${entry.id}`,
      type: entry.type,
      argsRaw,
      args: parseSpfArgs(argsRaw),
      startOffset: entry.startOffset,
      endOffset: entry.endOffset,
      line: entry.line,
    };
  }

  private resolveUnitFactor(
    unitEnt: IfcEntityRecord | null,
    visited = new Set<number>(),
  ): { unitType?: string | undefined; factor: number } {
    if (!unitEnt || visited.has(unitEnt.id)) return { factor: 1 };
    visited.add(unitEnt.id);

    if (unitEnt.type === "IFCSIUNIT") {
      const unitType = extractParamString(unitEnt.args[1]);
      const prefix = extractParamString(unitEnt.args[2]);
      const name = extractParamString(unitEnt.args[3]);
      const prefixScale = prefix ? (SI_PREFIX_FACTORS[prefix.toUpperCase()] ?? 1) : 1;
      if (unitType === "AREAUNIT" || name === "SQUARE_METRE") {
        return { unitType, factor: prefixScale * prefixScale };
      }
      if (unitType === "VOLUMEUNIT" || name === "CUBIC_METRE") {
        return { unitType, factor: prefixScale * prefixScale * prefixScale };
      }
      return { unitType, factor: prefixScale };
    }

    if (unitEnt.type === "IFCCONVERSIONBASEDUNIT" || unitEnt.type === "IFCCONVERSIONBASEDUNITWITHOFFSET") {
      const unitType = extractParamString(unitEnt.args[1]);
      const unitName = (extractParamString(unitEnt.args[2]) ?? "").toUpperCase();
      const convRef = extractParamRef(unitEnt.args[3]);
      if (convRef !== undefined) {
        const mw = this.getEntity(convRef);
        if (mw && mw.type === "IFCMEASUREWITHUNIT") {
          const val = extractParamNumber(mw.args[0]);
          const baseRef = extractParamRef(mw.args[1]);
          const baseFactor =
            baseRef !== undefined ? this.resolveUnitFactor(this.getEntity(baseRef), visited).factor : 1;
          if (val !== undefined) {
            return { unitType, factor: val * baseFactor };
          }
        }
      }
      const fallback = FALLBACK_CONVERSION_FACTORS[unitName];
      return { unitType, factor: fallback ?? 1 };
    }

    return { factor: 1 };
  }

  private extractUnits(): IfcUnitScale {
    const scale: IfcUnitScale = {
      lengthToMeter: 1,
      areaToSqMeter: 1,
      volumeToCubicMeter: 1,
      angleToRadian: 1,
    };

    let unitAssignment: IfcEntityRecord | null = null;
    for (const projId of this.entitiesByType.get("IFCPROJECT") ?? []) {
      const proj = this.getEntity(projId);
      const uaRef = proj ? extractParamRef(proj.args[8]) : undefined;
      if (uaRef !== undefined) {
        unitAssignment = this.getEntity(uaRef);
        if (unitAssignment) break;
      }
    }
    if (!unitAssignment) {
      const firstUa = (this.entitiesByType.get("IFCUNITASSIGNMENT") ?? [])[0];
      if (firstUa !== undefined) unitAssignment = this.getEntity(firstUa);
    }
    if (!unitAssignment) return scale;

    let hasArea = false;
    let hasVolume = false;
    for (const item of extractParamList(unitAssignment.args[0])) {
      const unitId = extractParamRef(item);
      if (unitId === undefined) continue;
      const resolved = this.resolveUnitFactor(this.getEntity(unitId));
      if (resolved.unitType === "LENGTHUNIT") {
        scale.lengthToMeter = resolved.factor;
      } else if (resolved.unitType === "AREAUNIT") {
        scale.areaToSqMeter = resolved.factor;
        hasArea = true;
      } else if (resolved.unitType === "VOLUMEUNIT") {
        scale.volumeToCubicMeter = resolved.factor;
        hasVolume = true;
      } else if (resolved.unitType === "PLANEANGLEUNIT") {
        scale.angleToRadian = resolved.factor;
      }
    }

    if (!hasArea && scale.lengthToMeter !== 1) {
      scale.areaToSqMeter = scale.lengthToMeter * scale.lengthToMeter;
    }
    if (!hasVolume && scale.lengthToMeter !== 1) {
      scale.volumeToCubicMeter = scale.lengthToMeter * scale.lengthToMeter * scale.lengthToMeter;
    }
    return scale;
  }

  /**
   * Finalizes the streaming pass and constructs header metadata, unit scales,
   * and spatial storey membership without eagerly parsing non-spatial entities.
   */
  finalize(): StreamingIfcSummary {
    if (this.state === ScanState.EXPECT_SEMI) {
      this.recordOffsetEntry(this.totalChars);
      this.state = ScanState.OUTSIDE;
    }
    if (this.cachedSummary) return this.cachedSummary;

    const header = parseIfcHeader(this.headerBuffer);
    const schema = header.schemas[0] ?? "IFC4";
    const units = this.extractUnits();

    const aggregatesChildren = new Map<number, number[]>();
    const aggregatesParent = new Map<number, number>();
    for (const relId of this.entitiesByType.get("IFCRELAGGREGATES") ?? []) {
      const rel = this.getEntity(relId);
      if (!rel) continue;
      const relatingId = extractParamRef(rel.args[4]);
      if (relatingId === undefined) continue;
      for (const item of extractParamList(rel.args[5])) {
        const childId = extractParamRef(item);
        if (childId === undefined) continue;
        pushMapArray(aggregatesChildren, relatingId, childId);
        if (!aggregatesParent.has(childId)) {
          aggregatesParent.set(childId, relatingId);
        }
      }
    }

    const findEnclosingStoreyId = (structureId: number): number | undefined => {
      let cur: number | undefined = structureId;
      const seen = new Set<number>();
      while (cur !== undefined && !seen.has(cur)) {
        seen.add(cur);
        const meta = this.offsetsById.get(cur);
        if (meta && meta.type === "IFCBUILDINGSTOREY") return cur;
        cur = aggregatesParent.get(cur);
      }
      return undefined;
    };

    const containedByStructure = new Map<number, number[]>();
    const containedInStoreyByElementId = new Map<number, number>();
    const elementIdsByStoreyId = new Map<number, number[]>();

    for (const relId of this.entitiesByType.get("IFCRELCONTAINEDINSPATIALSTRUCTURE") ?? []) {
      const rel = this.getEntity(relId);
      if (!rel) continue;
      const structureId = extractParamRef(rel.args[5]);
      if (structureId === undefined) continue;
      const storeyId = findEnclosingStoreyId(structureId);
      for (const item of extractParamList(rel.args[4])) {
        const elemId = extractParamRef(item);
        if (elemId === undefined) continue;
        pushMapArray(containedByStructure, structureId, elemId);
        if (storeyId !== undefined && !containedInStoreyByElementId.has(elemId)) {
          containedInStoreyByElementId.set(elemId, storeyId);
          pushMapArray(elementIdsByStoreyId, storeyId, elemId);
        }
      }
    }

    const voidsByElementId = new Map<number, number[]>();
    const voidToHost = new Map<number, number>();
    for (const relId of this.entitiesByType.get("IFCRELVOIDSELEMENT") ?? []) {
      const rel = this.getEntity(relId);
      if (!rel) continue;
      const hostId = extractParamRef(rel.args[4]);
      const openingId = extractParamRef(rel.args[5]);
      if (hostId !== undefined && openingId !== undefined) {
        pushMapArray(voidsByElementId, hostId, openingId);
        voidToHost.set(openingId, hostId);
      }
    }

    const fillsByOpeningId = new Map<number, number[]>();
    for (const relId of this.entitiesByType.get("IFCRELFILLSELEMENT") ?? []) {
      const rel = this.getEntity(relId);
      if (!rel) continue;
      const openingId = extractParamRef(rel.args[4]);
      const fillingId = extractParamRef(rel.args[5]);
      if (openingId !== undefined && fillingId !== undefined) {
        pushMapArray(fillsByOpeningId, openingId, fillingId);
        if (!containedInStoreyByElementId.has(fillingId)) {
          const hostId = voidToHost.get(openingId);
          const hostStorey = hostId !== undefined ? containedInStoreyByElementId.get(hostId) : undefined;
          if (hostStorey !== undefined) {
            containedInStoreyByElementId.set(fillingId, hostStorey);
            pushMapArray(elementIdsByStoreyId, hostStorey, fillingId);
          }
        }
      }
    }

    const isSpatialCandidate = (type: string): boolean =>
      SPATIAL_ENTITY_TYPES.has(type) || isSubtypeOf(type, "IFCSPATIALELEMENT");

    const buildSpatialNode = (id: number, branchVisited: Set<number>): IfcSpatialNode | null => {
      if (branchVisited.has(id)) return null;
      const meta = this.offsetsById.get(id);
      if (!meta || !isSpatialCandidate(meta.type)) return null;
      const ent = this.getEntity(id);
      if (!ent) return null;
      branchVisited.add(id);

      const children: IfcSpatialNode[] = [];
      for (const childId of aggregatesChildren.get(id) ?? []) {
        const child = buildSpatialNode(childId, branchVisited);
        if (child) children.push(child);
      }

      let rawElev: number | undefined;
      if (ent.type === "IFCBUILDINGSTOREY") rawElev = extractParamNumber(ent.args[9]);
      else if (ent.type === "IFCSPACE") rawElev = extractParamNumber(ent.args[10]);
      else if (ent.type === "IFCSITE") rawElev = extractParamNumber(ent.args[11]);
      else if (ent.type === "IFCBUILDING") rawElev = extractParamNumber(ent.args[9]);

      const longName =
        ent.type === "IFCPROJECT" || ent.type === "IFCPROJECTLIBRARY"
          ? extractParamString(ent.args[5])
          : isSubtypeOf(ent.type, "IFCSPATIALELEMENT")
            ? extractParamString(ent.args[7])
            : undefined;

      return {
        id: ent.id,
        globalId: extractParamString(ent.args[0]),
        ifcType: ent.type,
        name: extractParamString(ent.args[2]) ?? ent.rawId,
        longName,
        elevationM: rawElev !== undefined ? rawElev * units.lengthToMeter : undefined,
        children,
        containedElementIds: containedByStructure.get(id) ?? [],
      };
    };

    const spatialTree: IfcSpatialNode[] = [];
    const projIds = this.entitiesByType.get("IFCPROJECT") ?? [];
    if (projIds.length > 0) {
      for (const projId of projIds) {
        const node = buildSpatialNode(projId, new Set<number>());
        if (node) spatialTree.push(node);
      }
    } else {
      for (const [id, meta] of this.offsetsById) {
        if (isSpatialCandidate(meta.type) && !aggregatesParent.has(id)) {
          const node = buildSpatialNode(id, new Set<number>());
          if (node) spatialTree.push(node);
        }
      }
    }

    this.cachedSummary = {
      schema,
      header,
      entityCount: this.offsetsById.size,
      totalChars: this.totalChars,
      offsetsById: this.offsetsById,
      entitiesByType: this.entitiesByType,
      spatialTree,
      containedInStoreyByElementId,
      elementIdsByStoreyId,
      voidsByElementId,
      fillsByOpeningId,
      units,
    };
    return this.cachedSummary;
  }

  /**
   * Extracts only the entities belonging to `storeyId` and their transitive geometry,
   * placement, and opening dependencies into a minimal `IfcDocumentIndex`, then compiles
   * 3D meshes solely for that storey.
   */
  compileStoreyLazy(storeyId: number, options: CompileIfcOptions = {}): IfcSerializedMesh[] {
    const summary = this.finalize();
    const applyVoids = options.applyVoids !== false;
    const includeSpaces = options.includeSpaces === true;

    const storeyElements = [...(summary.elementIdsByStoreyId.get(storeyId) ?? [])];

    // Find the spatial node for storeyId (to optionally include IFCSPACE children)
    let storeyNode: IfcSpatialNode | null = null;
    const findStoreyNode = (nodes: readonly IfcSpatialNode[]): void => {
      for (let i = 0; i < nodes.length && !storeyNode; i++) {
        const n = nodes[i]!;
        if (n.id === storeyId) {
          storeyNode = n;
          return;
        }
        findStoreyNode(n.children);
      }
    };
    findStoreyNode(summary.spatialTree);

    if (includeSpaces && storeyNode) {
      const collectSpaces = (node: IfcSpatialNode): void => {
        for (const child of node.children) {
          if (child.ifcType === "IFCSPACE") {
            storeyElements.push(child.id);
          }
          collectSpaces(child);
        }
      };
      collectSpaces(storeyNode);
    }

    if (storeyElements.length === 0) return [];

    const visited = new Set<number>();
    const queue: number[] = [];
    for (let i = 0; i < storeyElements.length; i++) {
      const id = storeyElements[i]!;
      if (!visited.has(id)) {
        visited.add(id);
        queue.push(id);
      }
      if (applyVoids) {
        for (const openingId of summary.voidsByElementId.get(id) ?? []) {
          if (!visited.has(openingId)) {
            visited.add(openingId);
            queue.push(openingId);
          }
        }
      }
    }

    const subsetEntities: IfcEntityRecord[] = [];
    const subsetById = new Map<number, IfcEntityRecord>();
    const subsetByType = new Map<string, IfcEntityRecord[]>();
    const refScratch: number[] = [];

    let qHead = 0;
    while (qHead < queue.length) {
      const id = queue[qHead++]!;
      const ent = this.getEntity(id);
      if (!ent) continue;

      subsetEntities.push(ent);
      subsetById.set(ent.id, ent);
      pushMapArray(subsetByType, ent.type, ent);

      refScratch.length = 0;
      for (let a = 0; a < ent.args.length; a++) {
        collectParamRefs(ent.args[a], refScratch);
      }
      for (let r = 0; r < refScratch.length; r++) {
        const refId = refScratch[r]!;
        if (!visited.has(refId)) {
          visited.add(refId);
          queue.push(refId);
        }
      }
    }

    const subsetContained = new Map<number, number>();
    const subsetVoids = new Map<number, number[]>();
    const subsetFills = new Map<number, number[]>();
    for (let i = 0; i < storeyElements.length; i++) {
      const elemId = storeyElements[i]!;
      subsetContained.set(elemId, storeyId);
      const openings = summary.voidsByElementId.get(elemId);
      if (openings && openings.length > 0) {
        subsetVoids.set(elemId, openings);
        for (const opId of openings) {
          const fills = summary.fillsByOpeningId.get(opId);
          if (fills && fills.length > 0) subsetFills.set(opId, fills);
        }
      }
    }

    const minimalIndex: IfcDocumentIndex = {
      schema: summary.schema,
      header: summary.header,
      entities: subsetEntities,
      entitiesById: subsetById,
      entitiesByGuid: new Map(),
      entitiesByType: subsetByType,
      spatialTree: storeyNode ? [storeyNode] : [],
      containedInStoreyByElementId: subsetContained,
      propertySetsByElementId: new Map(),
      quantitiesByElementId: new Map(),
      voidsByElementId: subsetVoids,
      fillsByOpeningId: subsetFills,
      spaceBoundaries: [],
      portConnections: [],
      systemsByElementId: new Map(),
      materialsByElementId: new Map(),
      classificationsByElementId: new Map(),
      units: summary.units,
    };

    return compileIfcToMeshes(minimalIndex, options);
  }
}
