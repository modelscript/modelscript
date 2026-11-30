// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiStructure } from "@modelscript/gdsii";
import { DEFAULT_CLEANROOM_LIBERTY, type LibertyCell, type LibertyLibrary } from "../formats/liberty.js";
import { CLEANROOM_STDCELLS, DB_UNIT_TO_UM, ROW_HEIGHT_DB, SITE_WIDTH_DB } from "../pnr/stdcells.js";
import { decodeMsgdsCellChunk, decodeMslef, decodeMslibCellChunk, type PdkTrackFootprints } from "./binary-codecs.js";
import { CLEANROOM_180_MANIFEST, type PdkManifest } from "./manifest.js";

export interface PdkCacheStats {
  cachedBytes: number;
  remoteBytes: number;
  cachedChunks: number;
  hits: number;
  misses: number;
  backend: "memory" | "opfs" | "fs" | "builtin";
}

export interface PdkProvider {
  getManifest(): Promise<PdkManifest>;
  getFootprints(trackId: string): Promise<PdkTrackFootprints>;
  getCellTiming(trackId: string, cornerId: string, cellNames: readonly string[]): Promise<LibertyLibrary>;
  getCellGdsMacros(trackId: string, cellNames: readonly string[]): Promise<Record<string, GdsiiStructure>>;
  getCacheStats(): Promise<PdkCacheStats>;
  clearCache(): Promise<void>;
  pinTrackOffline?(trackId: string, cornerId?: string): Promise<{ downloadedBytes: number; chunks: number }>;
}

/** Built-in zero-download 180nm Cleanroom PDK provider wrapping embedded standard cells and NLDM timing. */
export class CleanroomPdkProvider implements PdkProvider {
  public async getManifest(): Promise<PdkManifest> {
    return CLEANROOM_180_MANIFEST;
  }

  public async getFootprints(_trackId: string): Promise<PdkTrackFootprints> {
    const cells: PdkTrackFootprints["cells"] = {};
    for (const macro of Object.values(CLEANROOM_STDCELLS)) {
      cells[macro.name] = {
        name: macro.name,
        widthDb: macro.widthDb,
        heightDb: macro.heightDb,
        areaUm2: macro.areaUm2,
        pins: macro.pins,
      };
    }
    return {
      siteWidthDb: SITE_WIDTH_DB,
      rowHeightDb: ROW_HEIGHT_DB,
      dbUnitToUm: DB_UNIT_TO_UM,
      cells,
    };
  }

  public async getCellTiming(
    _trackId: string,
    cornerId: string,
    cellNames: readonly string[],
  ): Promise<LibertyLibrary> {
    const requested = new Set(cellNames);
    const cells: Record<string, LibertyCell> = {};
    for (const [name, cell] of Object.entries(DEFAULT_CLEANROOM_LIBERTY.cells)) {
      if (requested.size === 0 || requested.has(name)) {
        cells[name] = cell;
      }
    }
    const corner = CLEANROOM_180_MANIFEST.tracks[0]?.corners.find((c) => c.id === cornerId);
    return {
      ...DEFAULT_CLEANROOM_LIBERTY,
      name: `${DEFAULT_CLEANROOM_LIBERTY.name}_${corner?.process ?? "tt"}`,
      nominalVoltageV: corner?.voltageV ?? DEFAULT_CLEANROOM_LIBERTY.nominalVoltageV,
      nominalTempC: corner?.tempC ?? DEFAULT_CLEANROOM_LIBERTY.nominalTempC,
      cells,
    };
  }

  public async getCellGdsMacros(
    _trackId: string,
    cellNames: readonly string[],
  ): Promise<Record<string, GdsiiStructure>> {
    const requested = new Set(cellNames);
    const out: Record<string, GdsiiStructure> = {};
    for (const macro of Object.values(CLEANROOM_STDCELLS)) {
      if (requested.size === 0 || requested.has(macro.name)) {
        out[macro.name] = macro.structure;
      }
    }
    return out;
  }

  public async getCacheStats(): Promise<PdkCacheStats> {
    return { cachedBytes: 0, remoteBytes: 0, cachedChunks: 0, hits: 0, misses: 0, backend: "builtin" };
  }

  public async clearCache(): Promise<void> {
    // Built-in provider holds no mutable cache
  }
}

export interface MemoryPdkBundle {
  manifest: PdkManifest;
  mslefByTrack: Record<string, Uint8Array>;
  mslibByTrackCorner: Record<string, Uint8Array>;
  msgdsByTrack: Record<string, Uint8Array>;
}

/**
 * In-memory binary-sliced PDK provider backed by `.mslef`, `.mslib`, and `.msgds` buffers.
 * Exercises identical byte-range decoding paths as `HttpRangePdkProvider` for tests and self-checks.
 */
export class MemoryPdkProvider implements PdkProvider {
  private hits = 0;
  private misses = 0;

  constructor(private readonly bundle: MemoryPdkBundle) {}

  public async getManifest(): Promise<PdkManifest> {
    return this.bundle.manifest;
  }

  public async getFootprints(trackId: string): Promise<PdkTrackFootprints> {
    const track = this.bundle.manifest.tracks.find((t) => t.id === trackId) ?? this.bundle.manifest.tracks[0];
    if (!track) throw new Error(`No tracks declared in manifest '${this.bundle.manifest.id}'.`);
    const bytes = this.bundle.mslefByTrack[track.id];
    if (!bytes) throw new Error(`Missing .mslef buffer for track '${track.id}'.`);
    this.hits++;
    return decodeMslef(bytes);
  }

  public async getCellTiming(trackId: string, cornerId: string, cellNames: readonly string[]): Promise<LibertyLibrary> {
    const track = this.bundle.manifest.tracks.find((t) => t.id === trackId) ?? this.bundle.manifest.tracks[0];
    if (!track) throw new Error(`No tracks found in manifest '${this.bundle.manifest.id}'.`);
    const corner = track.corners.find((c) => c.id === cornerId) ?? track.corners[0];
    if (!corner) throw new Error(`No corners found for track '${track.id}'.`);
    const key = `${track.id}:${corner.id}`;
    const blob = this.bundle.mslibByTrackCorner[key];
    if (!blob) throw new Error(`Missing .mslib buffer for '${key}'.`);

    const cells: Record<string, LibertyCell> = {};
    const namesToLoad = cellNames.length > 0 ? cellNames : Object.keys(corner.cellRanges);
    for (const cName of namesToLoad) {
      const range = corner.cellRanges[cName];
      if (!range) {
        this.misses++;
        continue;
      }
      this.hits++;
      const slice = blob.subarray(range.offset, range.offset + range.length);
      cells[cName] = decodeMslibCellChunk(slice);
    }

    return {
      name: `${this.bundle.manifest.id}_${track.id}_${corner.id}`,
      timeUnitNs: 1,
      capUnitFf: 1,
      nominalVoltageV: corner.voltageV,
      nominalTempC: corner.tempC,
      cells,
    };
  }

  public async getCellGdsMacros(
    trackId: string,
    cellNames: readonly string[],
  ): Promise<Record<string, GdsiiStructure>> {
    const track = this.bundle.manifest.tracks.find((t) => t.id === trackId) ?? this.bundle.manifest.tracks[0];
    if (!track) throw new Error(`No tracks found in manifest '${this.bundle.manifest.id}'.`);
    const blob = this.bundle.msgdsByTrack[track.id];
    if (!blob) throw new Error(`Missing .msgds buffer for track '${track.id}'.`);

    const out: Record<string, GdsiiStructure> = {};
    const namesToLoad = cellNames.length > 0 ? cellNames : Object.keys(track.cellGdsRanges);
    for (const cName of namesToLoad) {
      const range = track.cellGdsRanges[cName];
      if (!range) {
        this.misses++;
        continue;
      }
      this.hits++;
      const slice = blob.subarray(range.offset, range.offset + range.length);
      out[cName] = decodeMsgdsCellChunk(slice);
    }
    return out;
  }

  public async getCacheStats(): Promise<PdkCacheStats> {
    let cachedBytes = 0;
    for (const b of Object.values(this.bundle.mslefByTrack)) cachedBytes += b.byteLength;
    for (const b of Object.values(this.bundle.mslibByTrackCorner)) cachedBytes += b.byteLength;
    for (const b of Object.values(this.bundle.msgdsByTrack)) cachedBytes += b.byteLength;
    return {
      cachedBytes,
      remoteBytes: this.bundle.manifest.totalRemoteBytes || cachedBytes,
      cachedChunks:
        Object.keys(this.bundle.mslefByTrack).length +
        Object.keys(this.bundle.mslibByTrackCorner).length +
        Object.keys(this.bundle.msgdsByTrack).length,
      hits: this.hits,
      misses: this.misses,
      backend: "memory",
    };
  }

  public async clearCache(): Promise<void> {
    this.hits = 0;
    this.misses = 0;
  }
}
