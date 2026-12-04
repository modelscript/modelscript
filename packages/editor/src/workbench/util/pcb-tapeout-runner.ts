// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Browser-safe PCB Auto-Layout, 3D PCBA Scene, CameraTour, and Manufacturing
 * Tapeout runner for `kicad`, `atopile`, and `gerber` inside `@modelscript/editor`.
 */

import type { CadComponent, CalloutPin3D, CameraTour } from "@modelscript/cad-viewer";
import {
  autoPlaceNetlist,
  autoRouteLayout,
  buildGerber3dScene,
  buildPcb3dScene,
  runPcbTapeout,
  type PCBLayout,
  type Pcb3dSceneResult,
  type PcbDetailLevel,
  type PcbSolderMaskColor,
  type PcbTapeoutOptions,
  type PcbTapeoutResult,
} from "@modelscript/cad/ecad";

export type PcbDialect = "kicad" | "atopile" | "gerber";

export interface GerberInspectionSummary {
  traceCount: number;
  padCount: number;
  arcCount: number;
  regionCount: number;
  traceLengthMm: number;
  copperAreaMm2: number;
  boardWidthMm: number;
  boardHeightMm: number;
  strokes: Array<{ start: { x: number; y: number }; end: { x: number; y: number }; widthMm: number }>;
  flashes: Array<{ center: { x: number; y: number }; widthMm: number; heightMm: number; shape: string }>;
  diagnostics: Array<{ code: string; severity: string; message: string }>;
}

export interface PcbDialectSceneAndTapeout {
  dialect: PcbDialect;
  components: CadComponent[];
  tour: CameraTour | null;
  callouts: CalloutPin3D[];
  tapeout: PcbTapeoutResult | null;
  gerberSummary: GerberInspectionSummary | null;
}

function toCadScene(scene: Pcb3dSceneResult): {
  components: CadComponent[];
  tour: CameraTour | null;
  callouts: CalloutPin3D[];
} {
  return {
    components: scene.components as unknown as CadComponent[],
    tour: scene.tour as unknown as CameraTour | null,
    callouts: scene.callouts as unknown as CalloutPin3D[],
  };
}

function normalizeHeatmapScores(raw: Record<string, number>): Record<string, number> {
  const entries = Object.entries(raw).filter(([, v]) => Number.isFinite(v) && v > 0);
  if (entries.length === 0) return {};
  let min = Infinity;
  let max = -Infinity;
  for (const [, v] of entries) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const out: Record<string, number> = {};
  const span = max - min;
  for (const [k, v] of entries) {
    out[k] = span <= 1e-12 ? 0.6 : (v - min) / span;
  }
  return out;
}

function computeLayoutHeatmap(layout: PCBLayout): Record<string, number> {
  const raw: Record<string, number> = {};
  for (const seg of layout.traces) {
    if (!seg.net) continue;
    const len = Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]);
    const w = Math.max(0.05, seg.width);
    raw[seg.net] = (raw[seg.net] ?? 0) + len / w;
  }
  for (const arc of layout.arcs ?? []) {
    if (!arc.net) continue;
    const len =
      Math.hypot(arc.mid[0] - arc.start[0], arc.mid[1] - arc.start[1]) +
      Math.hypot(arc.end[0] - arc.mid[0], arc.end[1] - arc.mid[1]);
    const w = Math.max(0.05, arc.width);
    raw[arc.net] = (raw[arc.net] ?? 0) + len / w;
  }
  return normalizeHeatmapScores(raw);
}

let kicadWasmPreloadPromise: Promise<void> | null = null;

/**
 * Runs parsing, auto-layout (when needed), DRC/LVS signoff, Gerber/IPC-2581/ODB++/CPL
 * generation, and procedural 3D PCBA + CameraTour synthesis for `kicad`, `atopile`, or `gerber`.
 */
export async function runPcbDialectPipeline(
  dialect: PcbDialect,
  source: string,
  options?: {
    projectFiles?: Record<string, string> | undefined;
    activeFileName?: string | undefined;
    drcPreset?: "standard" | "hdi" | undefined;
    autoRoute?: boolean | undefined;
    solderMaskColor?: PcbSolderMaskColor | undefined;
    detailLevel?: PcbDetailLevel | undefined;
    heatmapEnabled?: boolean | undefined;
    layerPeelMm?: number | undefined;
    includeVrSignoffOverlays?: boolean | undefined;
    sceneOnly?: boolean | undefined;
  },
): Promise<PcbDialectSceneAndTapeout> {
  const boardName = options?.activeFileName?.replace(/\.[^.]+$/, "") || "PCB_Board";
  const heatmapEnabled = Boolean(options?.heatmapEnabled);
  const layerPeelMm = options?.layerPeelMm ?? 0;
  const includeVrSignoffOverlays = Boolean(options?.includeVrSignoffOverlays);
  const sceneOnly = Boolean(options?.sceneOnly);
  const tapeoutOpts: PcbTapeoutOptions = {
    boardName,
    drcPreset: options?.drcPreset ?? "standard",
    autoRoute: options?.autoRoute ?? true,
    solderMaskColor: options?.solderMaskColor ?? "green",
    detailLevel: options?.detailLevel ?? "high",
    modelAssets: options?.projectFiles,
  };

  if (dialect === "kicad") {
    const [
      { createKiCadWasmParser, parseKiCadBoard, parseKiCadSchematic },
      { kicadBoardToPcbLayout },
      { extractSchematicNetlist },
      { extractHierarchicalNetlist, extractSheetRefs },
      { extractBoardParasitics },
      { applyLayerPeelTo3dComponents, buildKiCadVrSignoffOverlays },
    ] = await Promise.all([
      import("@modelscript/kicad/parser"),
      import("@modelscript/kicad/cad-bridge"),
      import("@modelscript/kicad/schematic-netlist"),
      import("@modelscript/kicad/hierarchy"),
      import("@modelscript/kicad/parasitics"),
      import("@modelscript/kicad/vr-overlays"),
    ]);

    if (typeof window !== "undefined") {
      if (!kicadWasmPreloadPromise) {
        const origin = window.location?.origin && window.location.origin !== "null" ? window.location.origin : "";
        kicadWasmPreloadPromise = createKiCadWasmParser(`${origin}/lsp/server/dist/modelscript-core.wasm`, {
          tablesBlob: `${origin}/lsp/server/dist/kicad.tables.bin`,
        })
          .then(() => undefined)
          .catch(() => {
            kicadWasmPreloadPromise = null;
          });
      }
      await kicadWasmPreloadPromise;
    }

    const trimmed = source.trimStart();
    const isSchematic = trimmed.startsWith("(kicad_sch");

    if (isSchematic) {
      const sch = parseKiCadSchematic(source);
      const sheetRefs = extractSheetRefs(source);
      let netlist = extractSchematicNetlist(sch).netlist;
      if (sheetRefs.length > 0 && options?.projectFiles) {
        const subSheets: Record<string, ReturnType<typeof parseKiCadSchematic>> = {};
        const subSheetSources: Record<string, string> = {};
        for (const [filePath, text] of Object.entries(options.projectFiles)) {
          if (!filePath.endsWith(".kicad_sch") || filePath === options.activeFileName || !text.trim()) continue;
          const parsedSub = parseKiCadSchematic(text);
          const baseName = filePath.split("/").pop() ?? filePath;
          subSheets[filePath] = parsedSub;
          subSheets[baseName] = parsedSub;
          subSheetSources[filePath] = text;
          subSheetSources[baseName] = text;
        }
        if (Object.keys(subSheets).length > 0) {
          netlist = extractHierarchicalNetlist(source, sch, subSheets, subSheetSources);
        }
      }
      let tapeout: PcbTapeoutResult;
      if (heatmapEnabled) {
        const placed = autoPlaceNetlist(netlist, undefined, tapeoutOpts);
        const routed = tapeoutOpts.autoRoute !== false ? autoRouteLayout(placed, tapeoutOpts).layout : placed;
        const netHeatmap = computeLayoutHeatmap(routed);
        tapeout = runPcbTapeout(routed, {
          ...tapeoutOpts,
          autoRoute: false,
          netHeatmap,
          sourceFormat: "KiCad Schematic (Auto-Layout)",
        });
      } else {
        tapeout = runPcbTapeout({ netlist }, { ...tapeoutOpts, sourceFormat: "KiCad Schematic (Auto-Layout)" });
      }
      const { components, tour, callouts } = toCadScene(tapeout.scene3d);
      return { dialect, components, tour, callouts, tapeout, gerberSummary: null };
    }

    const board = parseKiCadBoard(source);
    const layout = kicadBoardToPcbLayout(board);
    let netHeatmap: Record<string, number> | undefined;
    if (heatmapEnabled) {
      const report = extractBoardParasitics(board);
      const rawScores: Record<string, number> = {};
      for (const [netName, summary] of Object.entries(report.nets)) {
        if (!netName) continue;
        const iMax = Math.max(0.05, Number.isFinite(summary.minMaxCurrentA) ? summary.minMaxCurrentA : 0.5);
        const score = summary.totalResistanceOhm / (iMax * iMax);
        if (Number.isFinite(score) && score > 0) {
          rawScores[netName] = score;
        }
      }
      netHeatmap = Object.keys(rawScores).length > 0 ? normalizeHeatmapScores(rawScores) : computeLayoutHeatmap(layout);
    }
    if (sceneOnly && !includeVrSignoffOverlays) {
      const scene3d = buildPcb3dScene(layout, {
        solderMaskColor: tapeoutOpts.solderMaskColor,
        detailLevel: tapeoutOpts.detailLevel,
        netHeatmap,
        modelAssets: options?.projectFiles,
      });
      const sceneConverted = toCadScene(scene3d);
      const peeledComponents =
        layerPeelMm > 0
          ? applyLayerPeelTo3dComponents(sceneConverted.components, layerPeelMm)
          : sceneConverted.components;
      return {
        dialect,
        components: peeledComponents,
        tour: sceneConverted.tour,
        callouts: sceneConverted.callouts,
        tapeout: null,
        gerberSummary: null,
      };
    }

    const tapeout = runPcbTapeout(layout, { ...tapeoutOpts, netHeatmap, sourceFormat: "KiCad PCB" });
    const sceneConverted = toCadScene(tapeout.scene3d);
    const peeledComponents =
      layerPeelMm > 0
        ? applyLayerPeelTo3dComponents(sceneConverted.components, layerPeelMm)
        : sceneConverted.components;
    let mergedCallouts = sceneConverted.callouts;
    if (includeVrSignoffOverlays) {
      try {
        const vrOverlays = buildKiCadVrSignoffOverlays(board, { maxPins: 32 });
        const overlayCallouts: CalloutPin3D[] = vrOverlays.pins.map((pin) => ({
          id: pin.id,
          code: pin.kind.toUpperCase(),
          label: pin.title,
          detail: pin.detail,
          anchor: pin.position,
          labelOffset: [0, 1.8, 0] as const,
          accentColor: pin.color,
          ...((pin.refDes ?? pin.netName) ? { subsystemId: pin.refDes ?? pin.netName } : {}),
        }));
        mergedCallouts = [...mergedCallouts, ...overlayCallouts];
      } catch {
        // Keep base scene callouts if signoff overlay synthesis throws on partial input
      }
    }
    return {
      dialect,
      components: peeledComponents,
      tour: sceneConverted.tour,
      callouts: mergedCallouts,
      tapeout,
      gerberSummary: null,
    };
  }

  if (dialect === "atopile") {
    const [{ parseAtopile }, { elaborateAtopileProject }] = await Promise.all([
      import("@modelscript/atopile/parser"),
      import("@modelscript/atopile/netlist"),
    ]);

    const rootFile = parseAtopile(source);
    const importedFiles: Record<string, ReturnType<typeof parseAtopile>> = {};
    if (options?.projectFiles) {
      for (const [path, text] of Object.entries(options.projectFiles)) {
        if (path.endsWith(".ato") && path !== options.activeFileName && text.trim().length > 0) {
          try {
            importedFiles[path] = parseAtopile(text);
          } catch {
            // Skip unparseable companion files
          }
        }
      }
    }

    const elab = elaborateAtopileProject(rootFile, importedFiles);
    let tapeout: PcbTapeoutResult;
    if (heatmapEnabled) {
      const placed = autoPlaceNetlist(elab.netlist, elab.bom, tapeoutOpts);
      const routed = tapeoutOpts.autoRoute !== false ? autoRouteLayout(placed, tapeoutOpts).layout : placed;
      const netHeatmap = computeLayoutHeatmap(routed);
      tapeout = runPcbTapeout(routed, {
        ...tapeoutOpts,
        autoRoute: false,
        netHeatmap,
        boardName: elab.entryModule || boardName,
        sourceFormat: "atopile Auto-Layout",
      });
    } else {
      tapeout = runPcbTapeout(
        { netlist: elab.netlist, bom: elab.bom },
        { ...tapeoutOpts, boardName: elab.entryModule || boardName, sourceFormat: "atopile Auto-Layout" },
      );
    }
    const { components, tour, callouts } = toCadScene(tapeout.scene3d);
    return { dialect, components, tour, callouts, tapeout, gerberSummary: null };
  }

  // Gerber RS-274X
  const [{ parseGerber }, { lowerGerberToGeometry }, { lintGerber }] = await Promise.all([
    import("@modelscript/gerber/parser"),
    import("@modelscript/gerber/cad"),
    import("@modelscript/gerber/lints"),
  ]);

  const doc = parseGerber(source);
  const geom = lowerGerberToGeometry(doc);
  const diags = lintGerber(doc);
  const strokes = geom.strokes.map((st) => ({
    start: st.start,
    end: st.end,
    widthMm: st.widthMm,
  }));
  const flashes = geom.flashes.map((fl) => ({
    center: fl.center,
    widthMm: fl.widthMm,
    heightMm: fl.heightMm,
    shape: fl.shape,
  }));
  let gerberHeatmap: Record<string, number> | undefined;
  if (heatmapEnabled && strokes.length > 0) {
    const rawScores: Record<string, number> = {};
    for (let idx = 0; idx < strokes.length; idx++) {
      const st = strokes[idx]!;
      const len = Math.hypot(st.end.x - st.start.x, st.end.y - st.start.y);
      rawScores[`GBR_NET_${idx}`] = len / Math.max(0.05, st.widthMm);
    }
    gerberHeatmap = normalizeHeatmapScores(rawScores);
  }
  const scene = buildGerber3dScene(
    {
      strokes,
      flashes,
      regions: geom.regions.map((r) => ({
        points: r.contours.flatMap((c) => c.map((seg) => seg.start)),
      })),
      bbox: geom.boundingBox,
    },
    {
      title: `${boardName} — 3D Copper Stackup`,
      solderMaskColor: options?.solderMaskColor ?? "green",
      detailLevel: options?.detailLevel ?? "high",
      netHeatmap: gerberHeatmap,
    },
  );
  const { components, tour, callouts } = toCadScene(scene);

  return {
    dialect,
    components,
    tour,
    callouts,
    tapeout: null,
    gerberSummary: {
      traceCount: geom.traceCount,
      padCount: geom.padCount,
      arcCount: geom.arcCount,
      regionCount: geom.regionCount,
      traceLengthMm: Number(geom.traceLengthMm.toFixed(1)),
      copperAreaMm2: Number(geom.copperAreaMm2.toFixed(2)),
      boardWidthMm: scene.stats.boardWidthMm,
      boardHeightMm: scene.stats.boardHeightMm,
      strokes,
      flashes,
      diagnostics: diags.map((d) => ({
        code: String(d.code),
        severity: String(d.severity),
        message: d.message,
      })),
    },
  };
}
