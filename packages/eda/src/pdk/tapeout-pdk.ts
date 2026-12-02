// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiStructure } from "@modelscript/gdsii";
import { verifySynthesisEquivalence } from "../formal/lec.js";
import type { LibertyCell, LibertyLibrary } from "../formats/liberty.js";
import { routePlacedDesign } from "../pnr/cts-route.js";
import { deriveBeolRulesFromPdk } from "../pnr/detailed-route.js";
import { placeGateNetlist } from "../pnr/floorplan-place.js";
import { CLEANROOM_STDCELLS, type StdCellMacro } from "../pnr/stdcells.js";
import {
  SKY130A_ROUTING_GDS_LAYER_MAP,
  assembleTapeoutFromPlacement,
  type TapeoutOptions,
  type TapeoutResult,
} from "../pnr/tapeout.js";
import { runAffineSetBasedSta, type AffineStaResult } from "../sta/affine-sta.js";
import {
  detectRtlLanguage,
  synthesizeVerilogToGateNetlist,
  synthesizeVhdlToGateNetlist,
  type StdCellKind,
} from "../synth/synthesize.js";
import type { PdkTrackFootprints } from "./binary-codecs.js";
import type { PdkTrackManifest } from "./manifest.js";
import type { PdkCacheStats, PdkProvider } from "./provider.js";

export interface PdkTapeoutOptions extends TapeoutOptions {
  trackId?: string | undefined;
  cornerId?: string | undefined;
  clockPeriodNs?: number | undefined;
}

export interface PdkTapeoutResult {
  tapeout: TapeoutResult;
  sta: AffineStaResult;
  pdkId: string;
  trackId: string;
  cornerId: string;
  cacheStats: PdkCacheStats;
  streamedCellsCount: number;
  pass: 1 | 2;
}

function buildMacroRecordFromFootprints(
  footprints: PdkTrackFootprints,
  track: PdkTrackManifest,
): Record<string, StdCellMacro> {
  const out: Record<string, StdCellMacro> = {};

  const makeProxyStructure = (name: string, widthDb: number, heightDb: number): GdsiiStructure => ({
    name,
    elements: [
      {
        kind: "boundary",
        layer: 5,
        datatype: 0,
        xy: [
          { x: 0, y: 0 },
          { x: widthDb, y: 0 },
          { x: widthDb, y: heightDb },
          { x: 0, y: heightDb },
          { x: 0, y: 0 },
        ],
      },
    ],
  });

  for (const [canonKey, cleanMacro] of Object.entries(CLEANROOM_STDCELLS)) {
    const mapped = track.stdCellMap[canonKey as StdCellKind | "FILL_X1" | "IO_PAD"];
    const foundryName = mapped?.foundryCell ?? canonKey;
    const fp = footprints.cells[foundryName] ?? footprints.cells[canonKey];
    if (!fp) {
      out[canonKey] = cleanMacro;
      continue;
    }

    const pins: StdCellMacro["pins"] = { ...fp.pins };
    if (mapped?.pinMap) {
      for (const [canonPin, foundryPin] of Object.entries(mapped.pinMap)) {
        const hit = fp.pins[foundryPin] ?? fp.pins[canonPin];
        if (hit) pins[canonPin] = hit;
      }
    }

    out[canonKey] = {
      name: foundryName,
      widthDb: fp.widthDb,
      heightDb: fp.heightDb,
      areaUm2: fp.areaUm2,
      pins,
      structure: makeProxyStructure(foundryName, fp.widthDb, fp.heightDb),
    };
  }

  for (const [fName, fp] of Object.entries(footprints.cells)) {
    if (out[fName]) continue;
    out[fName] = {
      name: fName,
      widthDb: fp.widthDb,
      heightDb: fp.heightDb,
      areaUm2: fp.areaUm2,
      pins: { ...fp.pins },
      structure: makeProxyStructure(fName, fp.widthDb, fp.heightDb),
    };
  }

  return out;
}

function remapLibertyToCanonical(streamedLib: LibertyLibrary, track: PdkTrackManifest): LibertyLibrary {
  const cells: Record<string, LibertyCell> = { ...streamedLib.cells };
  for (const [canonKey, mapping] of Object.entries(track.stdCellMap)) {
    if (!mapping) continue;
    const found = streamedLib.cells[mapping.foundryCell] ?? streamedLib.cells[canonKey];
    if (!found) continue;
    const remappedPins = { ...found.pins };
    if (mapping.pinMap) {
      for (const [canonPin, foundryPin] of Object.entries(mapping.pinMap)) {
        const fPin = found.pins[foundryPin] ?? found.pins[canonPin];
        if (fPin) {
          remappedPins[canonPin] = { ...fPin, name: canonPin };
        }
      }
    }
    cells[canonKey] = { ...found, pins: remappedPins };
  }
  return { ...streamedLib, cells };
}

/**
 * Runs Tier-1 immediate layout followed by Tier-2 lazy streamed foundry cell GDSII + Liberty timing,
 * invoking `onPass1` right after fast floorplan/routing before streaming completes.
 */
export async function runProgressiveTapeoutWithPdk(
  rtlSource: string,
  provider: PdkProvider,
  options?: PdkTapeoutOptions,
  onPass1?: (pass1Result: PdkTapeoutResult) => void,
): Promise<PdkTapeoutResult> {
  const manifest = await provider.getManifest();
  const track = manifest.tracks.find((t) => t.id === options?.trackId) ?? manifest.tracks[0];
  if (!track) throw new Error(`No tracks declared in PDK '${manifest.id}'.`);
  const corner = track.corners.find((c) => c.id === options?.cornerId) ?? track.corners[0];
  if (!corner) throw new Error(`No corners declared in track '${track.id}'.`);

  // Pass 1: Tier 1 footprints (.mslef) + RTL Synthesis + SAT LEC + Floorplan & Route
  const footprints = await provider.getFootprints(track.id);
  const lang = options?.language ?? detectRtlLanguage(rtlSource);
  // Foundry PDKs (e.g. sky130A) do not ship native PLA_ROM cells, so default inferPla to false
  // unless explicitly opted in; decoders synthesize into real foundry stdcells while keeping regions & bit-slices.
  const isCleanroomPdk = manifest.id === "cleanroom-180";
  const synthOpts = {
    topModule: options?.topModule,
    extraSources: options?.extraSources,
    inferPla: options?.inferPla ?? isCleanroomPdk,
  };
  const { aig, netlist } =
    lang === "vhdl"
      ? synthesizeVhdlToGateNetlist(rtlSource, options?.topModule, synthOpts)
      : synthesizeVerilogToGateNetlist(rtlSource, synthOpts);
  const lec = options?.verifyLec !== false ? verifySynthesisEquivalence(aig, netlist) : null;

  const proxyMacros = buildMacroRecordFromFootprints(footprints, track);
  const tapCellName =
    manifest.id === "sky130A" && proxyMacros["sky130_fd_sc_hd__tapvpwrvgnd_1"]
      ? "sky130_fd_sc_hd__tapvpwrvgnd_1"
      : undefined;
  const placement = placeGateNetlist(netlist, {
    utilization:
      options?.utilization ?? (manifest.id === "sky130A" ? (netlist.cells.length > 1200 ? 0.35 : 0.5) : undefined),
    aspectRatio: options?.aspectRatio,
    placerMode: options?.placerMode,
    structuredFloorplan: options?.structuredFloorplan,
    regions: options?.regions,
    bitSliceAlignment: options?.bitSliceAlignment,
    bitSliceAxis: options?.bitSliceAxis,
    routingChannelRows: options?.routingChannelRows,
    busGroupedIo: options?.busGroupedIo,
    ioPinConstraints: options?.ioPinConstraints,
    tapCellName,
    tapCellPitchDb: 14000,
    cellMacros: proxyMacros,
    siteWidthDb: footprints.siteWidthDb,
    rowHeightDb: footprints.rowHeightDb,
  });
  const isFoundryCellLib = manifest.id !== "sky130A" || Boolean(footprints.cells["sky130_fd_sc_hd__tapvpwrvgnd_1"]);
  const beolRules = isFoundryCellLib
    ? deriveBeolRulesFromPdk(manifest.id, footprints.siteWidthDb, manifest.layers)
    : undefined;
  const routing = routePlacedDesign(placement, {
    busBundledRouting: options?.busBundledRouting,
    techProfile: options?.techProfile,
    trackPitchDb: footprints.siteWidthDb,
    padlessMacro: options?.padlessMacro,
    ...(beolRules
      ? {
          layerWireWidthsDb: [
            beolRules.metals[0].widthDb,
            beolRules.metals[1].widthDb,
            beolRules.metals[2].widthDb,
            beolRules.metals[3].widthDb,
          ] as const,
          layerTrackStrides: [
            beolRules.metals[0].trackStride,
            beolRules.metals[1].trackStride,
            beolRules.metals[2].trackStride,
            beolRules.metals[3].trackStride,
          ] as const,
          blockM1PowerRails: beolRules.blockM1PowerRails,
          beolRules,
        }
      : {}),
  });
  const fillerName = track.stdCellMap.FILL_X1?.foundryCell ?? "FILL_X1";
  const ioPadName = track.stdCellMap.IO_PAD?.foundryCell ?? "IO_PAD";

  const macroByFoundryName: Record<string, StdCellMacro> = {};
  for (const m of Object.values(proxyMacros)) {
    macroByFoundryName[m.name] = m;
  }

  const gdsLayerMap = manifest.id === "sky130A" ? SKY130A_ROUTING_GDS_LAYER_MAP : undefined;
  const clockPeriodNs = options?.clockPeriodNs ?? 2.5;
  if (onPass1) {
    const pass1Tapeout = assembleTapeoutFromPlacement(netlist, lec, placement, routing, {
      cellMacros: macroByFoundryName,
      fillerName,
      ioPadName,
      dbUnitInMeters: footprints.dbUnitToUm * 1e-6,
      gdsLayerMap,
      techProfile: options?.techProfile,
      padlessMacro: options?.padlessMacro,
      beolRules,
      renderPng: false,
    });
    const pass1Sta = runAffineSetBasedSta(netlist, { clockPeriodNs });
    onPass1({
      tapeout: pass1Tapeout,
      sta: pass1Sta,
      pdkId: manifest.id,
      trackId: track.id,
      cornerId: corner.id,
      cacheStats: await provider.getCacheStats(),
      streamedCellsCount: 0,
      pass: 1,
    });
  }

  // Pass 2: Tier 2 cell-scoped streaming (.mslib + .msgds for used cells ONLY)
  const usedFoundryCells = new Set<string>([fillerName, ioPadName]);
  for (const c of placement.cells) usedFoundryCells.add(c.macro.name);
  if (placement.tapCells) {
    for (const tap of placement.tapCells) usedFoundryCells.add(tap.name);
  }
  const queryList = [...usedFoundryCells];

  const [streamedLib, streamedMacros] = await Promise.all([
    provider.getCellTiming(track.id, corner.id, queryList),
    provider.getCellGdsMacros(track.id, queryList),
  ]);

  const finalMacrosByName: Record<string, StdCellMacro> = { ...macroByFoundryName };
  for (const [fName, gdsStruct] of Object.entries(streamedMacros)) {
    const base = finalMacrosByName[fName];
    if (base) {
      finalMacrosByName[fName] = { ...base, structure: gdsStruct };
    } else {
      finalMacrosByName[fName] = {
        name: fName,
        widthDb: footprints.cells[fName]?.widthDb ?? footprints.siteWidthDb,
        heightDb: footprints.cells[fName]?.heightDb ?? footprints.rowHeightDb,
        areaUm2: footprints.cells[fName]?.areaUm2 ?? 1.0,
        pins: footprints.cells[fName]?.pins ?? {},
        structure: gdsStruct,
      };
    }
  }

  const finalTapeout = assembleTapeoutFromPlacement(netlist, lec, placement, routing, {
    cellMacros: finalMacrosByName,
    fillerName,
    ioPadName,
    dbUnitInMeters: footprints.dbUnitToUm * 1e-6,
    gdsLayerMap,
    techProfile: options?.techProfile,
    padlessMacro: options?.padlessMacro,
    beolRules,
    renderPng: options?.renderPng,
    dieStyle: options?.dieStyle,
    dieImageSize: options?.dieImageSize,
  });

  const canonicalLiberty = remapLibertyToCanonical(streamedLib, track);
  const finalSta = runAffineSetBasedSta(netlist, {
    liberty: Object.keys(canonicalLiberty.cells).length > 0 ? canonicalLiberty : undefined,
    clockPeriodNs,
  });

  return {
    tapeout: finalTapeout,
    sta: finalSta,
    pdkId: manifest.id,
    trackId: track.id,
    cornerId: corner.id,
    cacheStats: await provider.getCacheStats(),
    streamedCellsCount: Object.keys(streamedMacros).length,
    pass: 2,
  };
}

/** Async PDK-backed RTL-to-GDSII tapeout entrypoint. */
export async function runRtlToGdsiiTapeoutWithPdk(
  rtlSource: string,
  provider: PdkProvider,
  options?: PdkTapeoutOptions,
): Promise<PdkTapeoutResult> {
  return runProgressiveTapeoutWithPdk(rtlSource, provider, options);
}
