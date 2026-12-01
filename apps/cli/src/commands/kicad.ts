// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DesignRules, Point2D } from "@modelscript/cad/ecad";
import fs from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";

interface KiCadLintArgs {
  file: string;
  format: "pretty" | "json";
  maxSkew?: number | undefined;
}

interface KiCadParasiticsArgs {
  file: string;
  tempRise: number;
  format: "table" | "json";
}

interface KiCadConsistencyArgs {
  schematic: string;
  pcb: string;
  format: "pretty" | "json";
}

interface KiCadConvertArgs {
  file: string;
  out?: string | undefined;
}

interface KiCadDrcArgs {
  file: string;
  project?: string | undefined;
  dru?: string | undefined;
  maxSkew?: number | undefined;
  solderMaskBridge?: number | undefined;
  format: "pretty" | "json";
}

interface KiCadBomArgs {
  file: string;
  format?: "csv" | "json" | undefined;
  output?: string | undefined;
  excludeDnp?: boolean | undefined;
}

interface KiCadPosArgs {
  file: string;
  format?: "csv" | "json" | undefined;
  output?: string | undefined;
}

interface KiCadGerberArgs {
  file: string;
  outputDir?: string | undefined;
  json?: boolean | undefined;
}

interface KiCadPlotArgs {
  file: string;
  output?: string | undefined;
  theme?: "dark" | "light" | undefined;
  width?: number | undefined;
  height?: number | undefined;
  showCourtyards?: boolean | undefined;
  silkscreen?: boolean | undefined;
}

interface KiCadFillZonesArgs {
  file: string;
  output?: string | undefined;
  clearance?: number | undefined;
  keepIslands?: boolean | undefined;
  json?: boolean | undefined;
}

interface KiCadVerifyArgs {
  file: string;
  targetZ0?: number | undefined;
  z0Tol?: number | undefined;
  maxSkew?: number | undefined;
  maxCrosstalk?: number | undefined;
  format: "pretty" | "json";
}

interface KiCadEcoArgs {
  schematic: string;
  pcb: string;
  output?: string | undefined;
  modelicaPrefix?: string | undefined;
  json?: boolean | undefined;
}

interface KiCadTouchstoneArgs {
  file: string;
  netA?: string | undefined;
  netB?: string | undefined;
  zref?: number | undefined;
  fstart?: number | undefined;
  fstop?: number | undefined;
  points?: number | undefined;
  output?: string | undefined;
  json?: boolean | undefined;
}

interface KiCadThermalArgs {
  file: string;
  ambient?: number | undefined;
  current?: number | undefined;
  format: "pretty" | "json";
}

interface KiCadStlArgs {
  file: string;
  driveV?: number | undefined;
  minHighV?: number | undefined;
  maxOvershootV?: number | undefined;
  powerV?: number | undefined;
  maxDroopV?: number | undefined;
  format: "pretty" | "json";
}

interface KiCadDatasetArgs {
  file: string;
  mode: "hypergraph" | "fault-repair";
  schematic?: string | undefined;
  seed?: number | undefined;
  count?: number | undefined;
  output?: string | undefined;
}

interface KiCadRepairArgs {
  file: string;
  output?: string | undefined;
  targetZ0?: number | undefined;
  z0Tol?: number | undefined;
  maxSkew?: number | undefined;
  maxCrosstalk?: number | undefined;
  minTraceWidth?: number | undefined;
  maxIterations?: number | undefined;
  pourZones?: boolean | undefined;
  format: "pretty" | "json";
}

function readRequiredFile(rawPath: string): { filePath: string; content: string } {
  const filePath = path.resolve(process.cwd(), rawPath);
  if (!fs.existsSync(filePath)) {
    console.error(`Error: file not found: ${filePath}`);
    process.exit(1);
  }
  return { filePath, content: fs.readFileSync(filePath, "utf-8") };
}

export const KiCadLintCommand: CommandModule<{}, KiCadLintArgs> = {
  command: "lint <file>",
  describe: "Run ECAD / ERC lints on a KiCad .kicad_pcb or .kicad_sch file",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb or .kicad_sch", type: "string" })
      .option("max-skew", {
        default: 0.5,
        description: "Maximum differential pair length skew in mm (K5002)",
        type: "number",
      })
      .option("format", {
        alias: "f",
        choices: ["pretty", "json"],
        default: "pretty",
        type: "string",
      }) as unknown as Argv<KiCadLintArgs>,
  handler: async (args) => {
    const { parseKiCadDocument, lintKiCadBoard, lintKiCadSchematic, checkKiCadDiffPairSkew } =
      await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const doc = parseKiCadDocument(content);
    const maxSkew = args.maxSkew ?? 0.5;
    const diags =
      doc.kind === "kicad_pcb"
        ? [...lintKiCadBoard(doc), ...checkKiCadDiffPairSkew(doc, maxSkew)]
        : doc.kind === "kicad_sch"
          ? lintKiCadSchematic(doc)
          : doc.diagnostics;

    if (args.format === "json") {
      console.log(JSON.stringify({ kind: doc.kind, diagnostics: diags }, null, 2));
    } else if (diags.length === 0) {
      console.log(`✓ No issues found (${doc.kind})`);
    } else {
      for (const d of diags) {
        console.log(`[${d.severity.toUpperCase()}] [${d.code}] ${d.message}`);
      }
    }
    if (diags.some((d) => d.severity === "error")) {
      process.exitCode = 1;
    }
  },
};

export const KiCadParasiticsCommand: CommandModule<{}, KiCadParasiticsArgs> = {
  command: "parasitics <file>",
  describe: "Extract trace RLGC parasitics, microstrip/stripline Z0, and IPC-2221 ampacity from .kicad_pcb",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("temp-rise", {
        default: 10,
        description: "Allowed temperature rise (deg C) for IPC-2221",
        type: "number",
      })
      .option("format", {
        alias: "f",
        choices: ["table", "json"],
        default: "table",
        type: "string",
      }) as unknown as Argv<KiCadParasiticsArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, extractBoardParasitics } = await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const board = parseKiCadBoard(content);
    const report = extractBoardParasitics(board, { tempRiseC: args.tempRise });

    if (args.format === "json") {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log("Net | Segs | Length (mm) | R (ohm) | L (nH) | C (pF) | Z0 (ohm) | Imax (A)");
    for (const summary of Object.values(report.nets)) {
      console.log(
        `${summary.net} | ${summary.segmentCount} | ${summary.totalLengthMm.toFixed(2)} | ${summary.totalResistanceOhm.toFixed(4)} | ${summary.totalInductanceNH.toFixed(2)} | ${summary.totalCapacitancePF.toFixed(2)} | ${summary.minImpedanceOhm.toFixed(1)}-${summary.maxImpedanceOhm.toFixed(1)} | ${summary.minMaxCurrentA.toFixed(2)}`,
      );
    }
  },
};

export const KiCadConsistencyCommand: CommandModule<{}, KiCadConsistencyArgs> = {
  command: "consistency <schematic> <pcb>",
  describe: "Verify schematic (.kicad_sch) ↔ PCB (.kicad_pcb) component, value, footprint, and net consistency",
  builder: (yargs) =>
    yargs
      .positional("schematic", { demandOption: true, description: "Path to .kicad_sch", type: "string" })
      .positional("pcb", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("format", {
        alias: "f",
        choices: ["pretty", "json"],
        default: "pretty",
        type: "string",
      }) as unknown as Argv<KiCadConsistencyArgs>,
  handler: async (args) => {
    const { parseKiCadSchematic, parseKiCadBoard, verifySchematicPcbConsistency } = await import("@modelscript/kicad");
    const sch = parseKiCadSchematic(readRequiredFile(args.schematic).content);
    const board = parseKiCadBoard(readRequiredFile(args.pcb).content);
    const diags = verifySchematicPcbConsistency(sch, board);

    if (args.format === "json") {
      console.log(JSON.stringify({ diagnostics: diags }, null, 2));
    } else if (diags.length === 0) {
      console.log("✓ Schematic and PCB are consistent");
    } else {
      for (const d of diags) {
        console.log(`[${d.severity.toUpperCase()}] [${d.code}] ${d.message}`);
      }
    }
    if (diags.some((d) => d.severity === "error")) {
      process.exitCode = 1;
    }
  },
};

export const KiCadToIpc2581Command: CommandModule<{}, KiCadConvertArgs> = {
  command: "to-ipc2581 <file>",
  describe: "Export a KiCad .kicad_pcb board to IPC-2581C XML",
  builder: (yargs) =>
    yargs.positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" }).option("out", {
      alias: "o",
      description: "Output IPC-2581 XML path",
      type: "string",
    }) as unknown as Argv<KiCadConvertArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, kicadBoardToPcbLayout } = await import("@modelscript/kicad");
    const { compileToIPC2581 } = await import("@modelscript/cad/ecad");
    const { filePath, content } = readRequiredFile(args.file);
    const layout = kicadBoardToPcbLayout(parseKiCadBoard(content));
    const xml = compileToIPC2581(layout, { assemblyName: path.basename(filePath, path.extname(filePath)) });

    if (args.out) {
      fs.writeFileSync(path.resolve(process.cwd(), args.out), xml, "utf-8");
      console.log(`Exported IPC-2581C XML to ${args.out}`);
    } else {
      console.log(xml);
    }
  },
};

export const KiCadFromIpc2581Command: CommandModule<{}, KiCadConvertArgs> = {
  command: "from-ipc2581 <file>",
  describe: "Convert an IPC-2581B/C XML board (Altium, Cadence, Siemens, KiCad) to KiCad 8 .kicad_pcb",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to IPC-2581 .xml/.cvg file", type: "string" })
      .option("out", {
        alias: "o",
        description: "Output .kicad_pcb path",
        type: "string",
      }) as unknown as Argv<KiCadConvertArgs>,
  handler: async (args) => {
    const { exportToKiCadPcb } = await import("@modelscript/kicad");
    const { parseIPC2581 } = await import("@modelscript/cad/ecad");
    const { content } = readRequiredFile(args.file);
    const parsed = parseIPC2581(content);
    const pcbText = exportToKiCadPcb(parsed.layout);

    if (args.out) {
      fs.writeFileSync(path.resolve(process.cwd(), args.out), pcbText, "utf-8");
      console.log(`Exported KiCad 8 board to ${args.out}`);
    } else {
      console.log(pcbText);
    }
  },
};

function tessellateTraceArc(
  p0: [number, number],
  pMid: [number, number],
  p1: [number, number],
  segments = 8,
): Point2D[] {
  const [ax, ay] = p0;
  const [bx, by] = pMid;
  const [cx, cy] = p1;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-8) {
    return [
      { x: ax, y: ay },
      { x: bx, y: by },
      { x: cx, y: cy },
    ];
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  const ang0 = Math.atan2(ay - uy, ax - ux);
  const angM = Math.atan2(by - uy, bx - ux);
  const ang1 = Math.atan2(cy - uy, cx - ux);
  const normPos = (a: number): number => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const sweepCcw = normPos(ang1 - ang0);
  const midCcw = normPos(angM - ang0);
  const totalSweep = midCcw <= sweepCcw ? sweepCcw : sweepCcw - Math.PI * 2;
  const pts: Point2D[] = [];
  for (let i = 0; i <= segments; i++) {
    const a = ang0 + (totalSweep * i) / segments;
    pts.push({ x: ux + Math.cos(a) * r, y: uy + Math.sin(a) * r });
  }
  return pts;
}

export const KiCadDrcCommand: CommandModule<{}, KiCadDrcArgs> = {
  command: "drc <file>",
  describe: "Run ModelScript PCB Design Rule Checks (DRC) on a .kicad_pcb or IPC-2581 XML board",
  builder: (yargs) =>
    yargs
      .positional("file", {
        demandOption: true,
        description: "Path to .kicad_pcb or IPC-2581 .xml/.cvg",
        type: "string",
      })
      .option("project", {
        alias: "p",
        description: "Optional path to .kicad_pro project file (auto-detected if sibling exists)",
        type: "string",
      })
      .option("dru", {
        description: "Optional path to .kicad_dru custom rules file (auto-detected if sibling exists)",
        type: "string",
      })
      .option("max-skew", {
        default: 0.5,
        description: "Maximum differential pair length skew in mm (K5002)",
        type: "number",
      })
      .option("solder-mask-bridge", {
        description: "Minimum solder mask bridge/web width between adjacent same-layer pads in mm",
        type: "number",
      })
      .option("format", {
        alias: "f",
        choices: ["pretty", "json"],
        default: "pretty",
        type: "string",
      }) as unknown as Argv<KiCadDrcArgs>,
  handler: async (args) => {
    const {
      parseKiCadBoard,
      kicadBoardToPcbLayout,
      kicadLayerToCanonical,
      parseKiCadProject,
      kicadProjectToDesignRules,
      parseKiCadDru,
      applyKiCadDruToDesignRules,
      resolveKiCadDruRulesForContext,
      resolveKiCadDruPairwiseClearance,
      checkKiCadDiffPairSkew,
    } = await import("@modelscript/kicad");
    const { DEFAULT_DESIGN_RULES, pairwiseNetKey, parseIPC2581, runDRC } = await import("@modelscript/cad/ecad");
    const { filePath, content } = readRequiredFile(args.file);
    const isXml = content.trimStart().startsWith("<");
    const parsedBoard = isXml ? null : parseKiCadBoard(content);
    const layout = isXml ? parseIPC2581(content).layout : kicadBoardToPcbLayout(parsedBoard!);

    let designRules = DEFAULT_DESIGN_RULES;
    let solderMaskMinBridgeMm: number | undefined =
      typeof args.solderMaskBridge === "number" && Number.isFinite(args.solderMaskBridge)
        ? args.solderMaskBridge
        : undefined;
    const perNetRules = new Map<string, Partial<DesignRules>>();
    const pairwiseClearances = new Map<string, number>();
    const netClassByNet = new Map<string, string>();
    const baseNoExt = path.join(path.dirname(filePath), path.basename(filePath, path.extname(filePath)));
    const siblingPro = `${baseNoExt}.kicad_pro`;
    const proPath = args.project
      ? path.resolve(process.cwd(), args.project)
      : fs.existsSync(siblingPro)
        ? siblingPro
        : null;
    if (proPath && fs.existsSync(proPath)) {
      const proContent = fs.readFileSync(proPath, "utf-8");
      const proj = parseKiCadProject(proContent);
      designRules = kicadProjectToDesignRules(proj, designRules);
      if (solderMaskMinBridgeMm === undefined) {
        try {
          const rawPro = JSON.parse(proContent) as Record<string, unknown>;
          const boardObj = rawPro["board"];
          const designSettings =
            boardObj && typeof boardObj === "object" && !Array.isArray(boardObj)
              ? (boardObj as Record<string, unknown>)["design_settings"]
              : undefined;
          const rawRules =
            designSettings && typeof designSettings === "object" && !Array.isArray(designSettings)
              ? (designSettings as Record<string, unknown>)["rules"]
              : undefined;
          const solderMaskMinWidth =
            rawRules && typeof rawRules === "object" && !Array.isArray(rawRules)
              ? (rawRules as Record<string, unknown>)["solder_mask_min_width"]
              : undefined;
          if (typeof solderMaskMinWidth === "number" && Number.isFinite(solderMaskMinWidth) && solderMaskMinWidth > 0) {
            solderMaskMinBridgeMm = solderMaskMinWidth;
          }
        } catch {
          // Invalid JSON is already reported in proj.diagnostics
        }
      }
      if (proj.netClasses.length > 0) {
        const classByName = new Map(proj.netClasses.map((nc) => [nc.name, nc]));
        for (const net of layout.netlist.nets) {
          const nc = classByName.get(net.id);
          if (!nc) continue;
          netClassByNet.set(net.id, nc.name);
          const override: Partial<DesignRules> = {};
          if (nc.clearance !== undefined) override.minClearance = nc.clearance;
          if (nc.trackWidth !== undefined) override.minTraceWidth = nc.trackWidth;
          if (nc.viaDrill !== undefined) override.minViaDrill = nc.viaDrill;
          if (nc.viaDiameter !== undefined && nc.viaDrill !== undefined) {
            override.minAnnularRing = Math.max(0, (nc.viaDiameter - nc.viaDrill) * 0.5);
          }
          if (Object.keys(override).length > 0) {
            perNetRules.set(net.id, override);
          }
        }
      }
    }
    const siblingDru = `${baseNoExt}.kicad_dru`;
    const druPath = args.dru ? path.resolve(process.cwd(), args.dru) : fs.existsSync(siblingDru) ? siblingDru : null;
    if (druPath && fs.existsSync(druPath)) {
      const dru = parseKiCadDru(fs.readFileSync(druPath, "utf-8"));
      designRules = applyKiCadDruToDesignRules(dru, designRules);
      if (dru.rules.some((r) => Boolean(r.condition))) {
        for (const net of layout.netlist.nets) {
          const netClass = netClassByNet.get(net.id);
          const ctxRules = resolveKiCadDruRulesForContext(
            dru,
            { netName: net.id, ...(netClass !== undefined ? { netClass } : {}) },
            designRules,
          );
          const prev = perNetRules.get(net.id) ?? {};
          const merged: Partial<DesignRules> = { ...prev };
          if (ctxRules.minClearance > (merged.minClearance ?? designRules.minClearance)) {
            merged.minClearance = ctxRules.minClearance;
          }
          if (ctxRules.minTraceWidth > (merged.minTraceWidth ?? designRules.minTraceWidth)) {
            merged.minTraceWidth = ctxRules.minTraceWidth;
          }
          if (Object.keys(merged).length > 0) perNetRules.set(net.id, merged);
        }
        if (dru.rules.some((r) => Boolean(r.condition?.includes("B.")))) {
          const nets = layout.netlist.nets;
          for (let i = 0; i < nets.length; i++) {
            const netA = nets[i]!;
            const ncA = netClassByNet.get(netA.id);
            const ctxA = { netName: netA.id, ...(ncA !== undefined ? { netClass: ncA } : {}) };
            for (let j = i + 1; j < nets.length; j++) {
              const netB = nets[j]!;
              const ncB = netClassByNet.get(netB.id);
              const ctxB = { netName: netB.id, ...(ncB !== undefined ? { netClass: ncB } : {}) };
              const res = resolveKiCadDruPairwiseClearance(dru, ctxA, ctxB, designRules.minClearance);
              if (res.severity !== "ignore" && res.clearanceMm > designRules.minClearance) {
                pairwiseClearances.set(pairwiseNetKey(netA.id, netB.id), res.clearanceMm);
              }
            }
          }
        }
      }
    }

    const keepoutZones =
      parsedBoard?.keepoutZones?.map((kz) => ({
        layer: kicadLayerToCanonical(kz.layer),
        layers: kz.layers.map(kicadLayerToCanonical),
        vertices: kz.vertices.map(([x, y]) => ({ x, y })),
        noTracks: kz.noTracks,
        noVias: kz.noVias,
      })) ?? [];

    const courtyards =
      parsedBoard?.footprints
        .filter((fp) => fp.courtyardBbox !== undefined)
        .map((fp) => ({
          component: fp.refDes || fp.libId,
          layer: kicadLayerToCanonical(fp.layer),
          minX: fp.courtyardBbox![0],
          minY: fp.courtyardBbox![1],
          maxX: fp.courtyardBbox![2],
          maxY: fp.courtyardBbox![3],
        })) ?? [];

    const compPinsByRef = new Map(layout.netlist.components.map((c) => [c.name, c.pins]));
    const padIdxByComp = new Map<string, number>();

    const traces = [
      ...layout.traces.map((t) => ({
        points: [
          { x: t.start[0], y: t.start[1] },
          { x: t.end[0], y: t.end[1] },
        ],
        width: t.width,
        layer: t.layer,
        netId: t.net,
        selected: false,
      })),
      ...(layout.arcs ?? []).map((a) => ({
        points: tessellateTraceArc(a.start, a.mid, a.end, 8),
        width: a.width,
        layer: a.layer,
        netId: a.net,
        selected: false,
      })),
    ];

    const outlineHoles = (layout.outline?.holes ?? []).map((h) => h.map(([x, y]) => ({ x, y })));

    const silkscreenLayers = new Set([
      "F.SilkS",
      "B.SilkS",
      "F.Silkscreen",
      "B.Silkscreen",
      "TopSilkscreen",
      "BottomSilkscreen",
    ]);
    const silkscreenSegments: Array<{ layer: string; start: Point2D; end: Point2D; width: number }> = [];
    for (const line of parsedBoard?.graphicLines ?? layout.graphicLines ?? []) {
      if (!silkscreenLayers.has(line.layer)) continue;
      silkscreenSegments.push({
        layer: kicadLayerToCanonical(line.layer),
        start: { x: line.start[0], y: line.start[1] },
        end: { x: line.end[0], y: line.end[1] },
        width: line.width,
      });
    }
    for (const poly of parsedBoard?.graphicPolys ?? layout.graphicPolys ?? []) {
      if (!silkscreenLayers.has(poly.layer) || poly.vertices.length < 2) continue;
      const canonicalLayer = kicadLayerToCanonical(poly.layer);
      const count = poly.vertices.length;
      const edgeCount = count >= 3 ? count : 1;
      for (let i = 0; i < edgeCount; i++) {
        const a = poly.vertices[i]!;
        const b = poly.vertices[(i + 1) % count]!;
        silkscreenSegments.push({
          layer: canonicalLayer,
          start: { x: a[0], y: a[1] },
          end: { x: b[0], y: b[1] },
          width: 0.15,
        });
      }
    }

    const flatKiCadPads = parsedBoard ? parsedBoard.footprints.flatMap((fp) => fp.pads) : [];

    const drc = runDRC({
      traces,
      pads: layout.pads.map((p, idx) => {
        const compIdx = padIdxByComp.get(p.component) ?? 0;
        padIdxByComp.set(p.component, compIdx + 1);
        const pinLabel = compPinsByRef.get(p.component)?.[compIdx] ?? String(compIdx + 1);
        const rawPad = flatKiCadPads[idx];
        const padType = rawPad?.padType ?? (p.plated === false ? "np_thru_hole" : p.drill > 0 ? "thru_hole" : "smd");
        const layers =
          p.layers ?? (rawPad && rawPad.layers.length > 0 ? rawPad.layers.map(kicadLayerToCanonical) : undefined);
        const plated = p.plated !== undefined ? p.plated : rawPad ? rawPad.padType !== "np_thru_hole" : undefined;
        const solderMaskMargin = rawPad?.solderMaskMargin;
        return {
          center: { x: p.center[0], y: p.center[1] },
          width: p.width,
          height: p.height,
          shape: p.shape,
          layer: p.layer,
          netId: p.net,
          component: p.component,
          pinName: `${p.component}.${pinLabel}`,
          selected: false,
          type: padType,
          ...(solderMaskMargin !== undefined ? { solderMaskMargin } : {}),
          ...(layers !== undefined ? { layers } : {}),
          ...(plated !== undefined ? { plated } : {}),
        };
      }),
      vias: layout.vias.map((v) => ({
        center: { x: v.center[0], y: v.center[1] },
        outerRadius: v.drill / 2 + v.annularRing,
        drillRadius: v.drill / 2,
        netId: v.net,
        selected: false,
      })),
      boardOutline: (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
      outlineHoles,
      ...(keepoutZones.length > 0 ? { keepoutZones } : {}),
      ...(courtyards.length > 0 ? { courtyards } : {}),
      ...(silkscreenSegments.length > 0 ? { silkscreenSegments } : {}),
      ...(solderMaskMinBridgeMm !== undefined && solderMaskMinBridgeMm > 0 ? { solderMaskMinBridgeMm } : {}),
      ...(pairwiseClearances.size > 0 ? { pairwiseClearances } : {}),
      perNetRules: perNetRules.size > 0 ? perNetRules : undefined,
      rules: designRules,
      expectedNets: new Map(layout.netlist.nets.map((n) => [n.id, n.pins.map((p) => p.name)])),
    });

    if (parsedBoard) {
      const skewDiags = checkKiCadDiffPairSkew(parsedBoard, args.maxSkew ?? 0.5);
      drc.totalChecks += 1;
      for (const diag of skewDiags) {
        drc.violations.push({
          id: `kicad-${diag.code.toLowerCase()}-${drc.violations.length + 1}`,
          rule: diag.code,
          severity: diag.severity,
          message: diag.message,
          position: { x: 0, y: 0 },
          affectedObjects: [],
        });
      }
      if (skewDiags.length > 0 && drc.totalChecks > 0) {
        drc.passRate = Math.max(0, (drc.totalChecks - drc.violations.length) / drc.totalChecks);
      }
    }

    if (args.format === "json") {
      console.log(JSON.stringify(drc, null, 2));
    } else if (drc.violations.length === 0) {
      console.log(`✓ DRC passed (${drc.totalChecks} checks)`);
    } else {
      for (const v of drc.violations) {
        console.log(`[${v.severity.toUpperCase()}] [${v.rule}] ${v.message}`);
      }
    }
    if (drc.violations.some((v) => v.severity === "error")) {
      process.exitCode = 1;
    }
  },
};

export const KiCadToIdxCommand: CommandModule<{}, KiCadConvertArgs> = {
  command: "to-idx <file>",
  describe: "Export a KiCad .kicad_pcb board to ProSTEP iViP IDX v4.0 ECAD-MCAD XML",
  builder: (yargs) =>
    yargs.positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" }).option("out", {
      alias: "o",
      description: "Output IDX .idx/.xml path",
      type: "string",
    }) as unknown as Argv<KiCadConvertArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, kicadBoardToPcbLayout } = await import("@modelscript/kicad");
    const { exportToIdx } = await import("@modelscript/cad/ecad");
    const { filePath, content } = readRequiredFile(args.file);
    const layout = kicadBoardToPcbLayout(parseKiCadBoard(content));
    const xml = exportToIdx(layout, { designName: path.basename(filePath, path.extname(filePath)) });

    if (args.out) {
      fs.writeFileSync(path.resolve(process.cwd(), args.out), xml, "utf-8");
      console.log(`Exported IDX v4.0 XML to ${args.out}`);
    } else {
      console.log(xml);
    }
  },
};

export const KiCadToSpecctraCommand: CommandModule<{}, KiCadConvertArgs> = {
  command: "to-specctra <file>",
  describe: "Export a KiCad .kicad_pcb board to Specctra .dsn autorouter format",
  builder: (yargs) =>
    yargs.positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" }).option("out", {
      alias: "o",
      description: "Output Specctra .dsn path",
      type: "string",
    }) as unknown as Argv<KiCadConvertArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, kicadBoardToPcbLayout } = await import("@modelscript/kicad");
    const { exportToSpecctraDsn } = await import("@modelscript/cad/ecad");
    const { filePath, content } = readRequiredFile(args.file);
    const layout = kicadBoardToPcbLayout(parseKiCadBoard(content));
    const dsn = exportToSpecctraDsn(layout, { designName: path.basename(filePath, path.extname(filePath)) });

    if (args.out) {
      fs.writeFileSync(path.resolve(process.cwd(), args.out), dsn, "utf-8");
      console.log(`Exported Specctra DSN to ${args.out}`);
    } else {
      console.log(dsn);
    }
  },
};

export const KiCadToSpiceCommand: CommandModule<{}, KiCadConvertArgs> = {
  command: "to-spice <file>",
  describe: "Export a KiCad .kicad_sch schematic to a SPICE .cir netlist",
  builder: (yargs) =>
    yargs.positional("file", { demandOption: true, description: "Path to .kicad_sch", type: "string" }).option("out", {
      alias: "o",
      description: "Output SPICE .cir path",
      type: "string",
    }) as unknown as Argv<KiCadConvertArgs>,
  handler: async (args) => {
    const { parseKiCadSchematic, exportKiCadSchematicToSpice } = await import("@modelscript/kicad");
    const { filePath, content } = readRequiredFile(args.file);
    const cir = exportKiCadSchematicToSpice(parseKiCadSchematic(content), path.basename(filePath));

    if (args.out) {
      fs.writeFileSync(path.resolve(process.cwd(), args.out), cir, "utf-8");
      console.log(`Exported SPICE netlist to ${args.out}`);
    } else {
      console.log(cir);
    }
  },
};

export const KiCadBomCommand: CommandModule<{}, KiCadBomArgs> = {
  command: "bom <file>",
  describe: "Extract Bill of Materials (BOM) from a KiCad .kicad_pcb or .kicad_sch file",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb or .kicad_sch", type: "string" })
      .option("format", {
        alias: "f",
        choices: ["csv", "json"],
        default: "csv",
        type: "string",
      })
      .option("output", {
        alias: "o",
        description: "Output BOM file path",
        type: "string",
      })
      .option("exclude-dnp", {
        default: false,
        description: "Exclude Do-Not-Populate (DNP) components",
        type: "boolean",
      }) as unknown as Argv<KiCadBomArgs>,
  handler: async (args) => {
    const { parseKiCadDocument, extractKiCadBom, formatKiCadBomCsv } = await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const doc = parseKiCadDocument(content);
    if (doc.kind !== "kicad_pcb" && doc.kind !== "kicad_sch") {
      console.error(`Error: expected .kicad_pcb or .kicad_sch, got ${doc.kind}`);
      process.exitCode = 1;
      return;
    }
    const rows = extractKiCadBom(doc, { excludeDnp: Boolean(args.excludeDnp) });
    const outText = (args.format ?? "csv") === "json" ? JSON.stringify(rows, null, 2) : formatKiCadBomCsv(rows);

    if (args.output) {
      fs.writeFileSync(path.resolve(process.cwd(), args.output), outText, "utf-8");
      console.log(`Exported BOM (${rows.length} rows) to ${args.output}`);
    } else {
      console.log(outText);
    }
  },
};

export const KiCadPosCommand: CommandModule<{}, KiCadPosArgs> = {
  command: "pos <file>",
  describe: "Export Pick-and-Place (POS) centroid table from a KiCad .kicad_pcb board",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("format", {
        alias: "f",
        choices: ["csv", "json"],
        default: "csv",
        type: "string",
      })
      .option("output", {
        alias: "o",
        description: "Output pick-and-place file path",
        type: "string",
      }) as unknown as Argv<KiCadPosArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, extractKiCadPos, formatKiCadPosCsv } = await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const board = parseKiCadBoard(content);
    const rows = extractKiCadPos(board);
    const outText = (args.format ?? "csv") === "json" ? JSON.stringify(rows, null, 2) : formatKiCadPosCsv(rows);

    if (args.output) {
      fs.writeFileSync(path.resolve(process.cwd(), args.output), outText, "utf-8");
      console.log(`Exported POS (${rows.length} components) to ${args.output}`);
    } else {
      console.log(outText);
    }
  },
};

export const KiCadGerberCommand: CommandModule<{}, KiCadGerberArgs> = {
  command: "gerber <file>",
  describe: "Generate RS-274X Gerber and Excellon drill manufacturing files from a KiCad .kicad_pcb board",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("output-dir", {
        alias: "o",
        description: "Directory to write generated Gerber/Excellon files",
        type: "string",
      })
      .option("json", {
        default: false,
        description: "Output JSON manifest summary",
        type: "boolean",
      }) as unknown as Argv<KiCadGerberArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, kicadBoardToPcbLayout } = await import("@modelscript/kicad");
    const { generateManufacturingFiles } = await import("@modelscript/cad/ecad");
    const { content } = readRequiredFile(args.file);
    const layout = kicadBoardToPcbLayout(parseKiCadBoard(content));
    const files = generateManufacturingFiles(layout);
    const manifest = files.map((f) => ({
      filename: f.filename,
      layer: f.layer,
      format: f.filename.endsWith(".xln") ? "Excellon" : "RS-274X",
      bytes: Buffer.byteLength(f.content, "utf-8"),
    }));

    if (args.outputDir) {
      const outDir = path.resolve(process.cwd(), args.outputDir);
      fs.mkdirSync(outDir, { recursive: true });
      for (const f of files) {
        fs.writeFileSync(path.join(outDir, f.filename), f.content, "utf-8");
      }
      if (args.json) {
        console.log(JSON.stringify({ outputDir: outDir, files: manifest }, null, 2));
      } else {
        console.log(`Exported ${files.length} manufacturing files to ${args.outputDir}`);
      }
      return;
    }

    if (args.json) {
      console.log(JSON.stringify({ files: manifest }, null, 2));
    } else {
      console.log("Filename | Layer | Format | Bytes");
      for (const entry of manifest) {
        console.log(`${entry.filename} | ${entry.layer} | ${entry.format} | ${entry.bytes}`);
      }
    }
  },
};

export const KiCadPlotCommand: CommandModule<{}, KiCadPlotArgs> = {
  command: "plot <file>",
  describe: "Render a KiCad .kicad_pcb board or .kicad_sch schematic to SVG",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb or .kicad_sch", type: "string" })
      .option("output", {
        alias: "o",
        description: "Output SVG file path",
        type: "string",
      })
      .option("theme", {
        choices: ["dark", "light"],
        default: "dark",
        description: "SVG color theme",
        type: "string",
      })
      .option("width", {
        description: "SVG viewport width in px",
        type: "number",
      })
      .option("height", {
        description: "SVG viewport height in px",
        type: "number",
      })
      .option("show-courtyards", {
        default: false,
        description: "Include F.CrtYd/B.CrtYd courtyard boxes",
        type: "boolean",
      })
      .option("silkscreen", {
        default: true,
        description: "Include silkscreen layer graphics and reference designators",
        type: "boolean",
      }) as unknown as Argv<KiCadPlotArgs>,
  handler: async (args) => {
    const { parseKiCadDocument, plotKiCadBoardSvg, plotKiCadSchematicSvg } = await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const doc = parseKiCadDocument(content);
    const opts = {
      ...(args.theme !== undefined ? { theme: args.theme } : {}),
      ...(args.width !== undefined ? { widthPx: args.width } : {}),
      ...(args.height !== undefined ? { heightPx: args.height } : {}),
      ...(args.showCourtyards ? { showCourtyards: true } : {}),
      ...(args.silkscreen === false ? { showSilkscreen: false } : {}),
    };
    let svg: string;
    if (doc.kind === "kicad_pcb") {
      svg = plotKiCadBoardSvg(doc, opts);
    } else if (doc.kind === "kicad_sch") {
      svg = plotKiCadSchematicSvg(doc, opts);
    } else {
      console.error(`Error: unsupported file format for plot (${doc.kind}): ${args.file}`);
      process.exitCode = 1;
      return;
    }

    if (args.output) {
      const outPath = path.resolve(process.cwd(), args.output);
      fs.writeFileSync(outPath, svg, "utf-8");
      console.log(`Exported SVG plot (${svg.length} bytes) to ${args.output}`);
    } else {
      console.log(svg);
    }
  },
};

export const KiCadFillZonesCommand: CommandModule<{}, KiCadFillZonesArgs> = {
  command: "fill-zones <file>",
  describe: "Pour unpoured copper zones (.Cu) on a KiCad .kicad_pcb board with clearances and thermal reliefs",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("output", {
        alias: "o",
        description: "Output .kicad_pcb path for the poured board",
        type: "string",
      })
      .option("clearance", {
        description: "Zone clearance override in mm",
        type: "number",
      })
      .option("keep-islands", {
        default: false,
        description: "Keep isolated copper islands not anchored to the zone net",
        type: "boolean",
      })
      .option("json", {
        default: false,
        description: "Output JSON summary",
        type: "boolean",
      }) as unknown as Argv<KiCadFillZonesArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, pourBoardCopperZones, kicadBoardToPcbLayout, exportToKiCadPcb } =
      await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const board = parseKiCadBoard(content);
    const poured = pourBoardCopperZones(board, {
      ...(args.clearance !== undefined ? { clearanceMm: args.clearance } : {}),
      ...(args.keepIslands !== undefined ? { keepIslands: args.keepIslands } : {}),
    });
    const copperZones = poured.zones.filter((z) => z.layer.endsWith(".Cu") && z.vertices.length >= 3);
    const totalPolygons = copperZones.reduce((acc, z) => acc + (z.filledPolygons?.length ?? 0), 0);

    if (args.output) {
      const exported = exportToKiCadPcb(kicadBoardToPcbLayout(poured));
      fs.writeFileSync(path.resolve(process.cwd(), args.output), exported, "utf-8");
    }

    const summary = {
      zonesPoured: copperZones.length,
      totalPolygons,
      ...(args.output ? { outputPath: args.output } : {}),
    };
    if (args.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else if (args.output) {
      console.log(`Poured ${copperZones.length} copper zones (${totalPolygons} polygons) -> ${args.output}`);
    } else {
      console.log(`Poured ${copperZones.length} copper zones (${totalPolygons} polygons)`);
    }
  },
};

export const KiCadVerifyCommand: CommandModule<{}, KiCadVerifyArgs> = {
  command: "verify <file>",
  describe: "Run Nelson-Oppen 8-corner formal ECAD verification and repair synthesis on a .kicad_pcb board",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("target-z0", {
        description: "Target single-ended characteristic impedance in ohm",
        type: "number",
      })
      .option("z0-tol", {
        description: "Allowed Z0 tolerance in ohm",
        type: "number",
      })
      .option("max-skew", {
        description: "Maximum differential pair length skew in mm",
        type: "number",
      })
      .option("max-crosstalk", {
        description: "Maximum allowed NEXT crosstalk coefficient",
        type: "number",
      })
      .option("format", {
        alias: "f",
        choices: ["pretty", "json"],
        default: "pretty",
        type: "string",
      }) as unknown as Argv<KiCadVerifyArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, verifyKiCadBoardFormal } = await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const board = parseKiCadBoard(content);
    const spec = {
      ...(args.targetZ0 !== undefined ? { targetZ0Ohm: args.targetZ0 } : {}),
      ...(args.z0Tol !== undefined ? { z0TolOhm: args.z0Tol } : {}),
      ...(args.maxSkew !== undefined ? { maxSkewMm: args.maxSkew } : {}),
      ...(args.maxCrosstalk !== undefined ? { maxCrosstalkNext: args.maxCrosstalk } : {}),
    };
    const report = verifyKiCadBoardFormal(board, spec);

    if (args.format === "json") {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(report.summary);
      for (const cert of report.certificates) {
        const status = cert.certified ? "PASS" : "FAIL";
        console.log(
          `  [${status}] ${cert.net} (${cert.layer}): Z0=[${cert.z0MinOhm.toFixed(2)}, ${cert.z0MaxOhm.toFixed(2)}] ohm, Imax=${cert.maxCurrentMinA.toFixed(3)} A, NEXT=${cert.crosstalkMaxNext.toFixed(4)}`,
        );
      }
      if (report.repairs.length > 0) {
        console.log("Synthesized repairs:");
        for (const r of report.repairs) {
          console.log(`  - [${r.kind}] ${r.target}: ${r.rationale}`);
        }
      }
    }
    if (!report.sat) {
      process.exitCode = 1;
    }
  },
};

export const KiCadEcoCommand: CommandModule<{}, KiCadEcoArgs> = {
  command: "eco <schematic> <pcb>",
  describe: "Compute schematic-to-PCB ECO delta, build TGG correspondences, and optionally apply ECO to PCB",
  builder: (yargs) =>
    yargs
      .positional("schematic", { demandOption: true, description: "Path to .kicad_sch", type: "string" })
      .positional("pcb", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("output", {
        alias: "o",
        description: "Output .kicad_pcb path after applying ECO",
        type: "string",
      })
      .option("modelica-prefix", {
        description: "Prefix for projected Modelica parameter bindings",
        type: "string",
      })
      .option("json", {
        default: false,
        description: "Output JSON summary",
        type: "boolean",
      }) as unknown as Argv<KiCadEcoArgs>,
  handler: async (args) => {
    const {
      parseKiCadSchematic,
      parseKiCadBoard,
      computeKiCadSchematicToBoardEco,
      buildKiCadTggCorrespondences,
      applyKiCadEcoToBoard,
      kicadBoardToPcbLayout,
      exportToKiCadPcb,
    } = await import("@modelscript/kicad");
    const { content: schContent } = readRequiredFile(args.schematic);
    const { content: pcbContent } = readRequiredFile(args.pcb);
    const sch = parseKiCadSchematic(schContent);
    const board = parseKiCadBoard(pcbContent);

    const eco = computeKiCadSchematicToBoardEco(sch, board);
    const thread = buildKiCadTggCorrespondences({
      schematic: sch,
      board,
      ...(args.modelicaPrefix !== undefined ? { modelicaPrefix: args.modelicaPrefix } : {}),
    });

    if (args.output) {
      const updated = applyKiCadEcoToBoard(board, eco);
      const outPcb = exportToKiCadPcb(kicadBoardToPcbLayout(updated));
      fs.writeFileSync(path.resolve(process.cwd(), args.output), outPcb, "utf-8");
    }

    const threadSummary = {
      links: thread.links,
      unlinkedSchematicRefs: thread.unlinkedSchematicRefs,
      unlinkedBoardRefs: thread.unlinkedBoardRefs,
      modelicaBindings: thread.modelicaBindings,
      mcadAnchors: thread.mcadAnchors,
    };

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            eco,
            thread: threadSummary,
            ...(args.output ? { outputPath: args.output } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `ECO delta: +${eco.addFootprints.length} footprints, -${eco.removeFootprints.length} footprints, ${eco.updateValues.length} value updates, ${eco.updateFootprints.length} footprint updates, ${eco.netChanges.length} net changes`,
      );
      console.log(
        `TGG thread: ${thread.links.length} links, ${thread.modelicaBindings.length} Modelica bindings, ${thread.mcadAnchors.length} MCAD anchors`,
      );
      if (args.output) {
        console.log(`Applied ECO -> ${args.output}`);
      }
    }
  },
};

export const KiCadTouchstoneCommand: CommandModule<{}, KiCadTouchstoneArgs> = {
  command: "touchstone <file>",
  describe: "Export 2-port (.s2p) or 4-port (.s4p) Touchstone S-parameters from a KiCad .kicad_pcb board",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("net-a", {
        description: "Primary signal net name",
        type: "string",
      })
      .option("net-b", {
        description: "Coupled victim/aggressor net name for 4-port .s4p export",
        type: "string",
      })
      .option("zref", {
        description: "Port reference impedance in ohm",
        type: "number",
      })
      .option("fstart", {
        description: "Start frequency in Hz",
        type: "number",
      })
      .option("fstop", {
        description: "Stop frequency in Hz",
        type: "number",
      })
      .option("points", {
        description: "Number of frequency points",
        type: "number",
      })
      .option("output", {
        alias: "o",
        description: "Output .s2p or .s4p Touchstone file path",
        type: "string",
      })
      .option("json", {
        default: false,
        description: "Output JSON summary",
        type: "boolean",
      }) as unknown as Argv<KiCadTouchstoneArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, exportBoardTouchstone } = await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const board = parseKiCadBoard(content);
    const opts = {
      ...(args.netA !== undefined ? { netA: args.netA } : {}),
      ...(args.netB !== undefined ? { netB: args.netB } : {}),
      ...(args.zref !== undefined ? { zRefOhm: args.zref } : {}),
      ...(args.fstart !== undefined ? { fStartHz: args.fstart } : {}),
      ...(args.fstop !== undefined ? { fStopHz: args.fstop } : {}),
      ...(args.points !== undefined ? { points: args.points } : {}),
    };
    const result = exportBoardTouchstone(board, opts);

    if (args.output) {
      fs.writeFileSync(path.resolve(process.cwd(), args.output), result.content, "utf-8");
    }

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            ...result,
            ...(args.output ? { outputPath: args.output } : {}),
          },
          null,
          2,
        ),
      );
    } else if (args.output) {
      console.log(
        `Exported ${result.format.toUpperCase()} Touchstone (${result.frequenciesHz.length} points, netA=${result.netA}${result.netB ? `, netB=${result.netB}` : ""}) -> ${args.output}`,
      );
    } else {
      console.log(result.content);
    }
  },
};

export const KiCadThermalCommand: CommandModule<{}, KiCadThermalArgs> = {
  command: "thermal <file>",
  describe: "Solve coupled 2D steady-state electro-thermal co-simulation on a KiCad .kicad_pcb board",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("ambient", {
        description: "Ambient temperature in deg C",
        type: "number",
      })
      .option("current", {
        description: "Default signal net current in A",
        type: "number",
      })
      .option("format", {
        alias: "f",
        choices: ["pretty", "json"],
        default: "pretty",
        type: "string",
      }) as unknown as Argv<KiCadThermalArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, solveBoardElectroThermal } = await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const board = parseKiCadBoard(content);
    const opts = {
      ...(args.ambient !== undefined ? { ambientTempC: args.ambient } : {}),
      ...(args.current !== undefined ? { defaultCurrentA: args.current } : {}),
    };
    const result = solveBoardElectroThermal(board, opts);

    if (args.format === "json") {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Electro-Thermal (${result.gridNx}x${result.gridNy}, converged=${result.converged}, iterations=${result.iterations}): ambient=${result.ambientTempC.toFixed(1)} C, max=${result.maxTempC.toFixed(2)} C`,
      );
      if (result.perNet.length > 0) {
        console.log("Net | Current (A) | R_cold (ohm) | R_hot (ohm) | Power (W) | Temp (C) | dT (C)");
        for (const n of result.perNet) {
          console.log(
            `${n.net} | ${n.currentA.toFixed(3)} | ${n.resistanceColdOhm.toFixed(4)} | ${n.resistanceHotOhm.toFixed(4)} | ${n.powerW.toFixed(4)} | ${n.tempC.toFixed(2)} | ${n.deltaTC.toFixed(2)}`,
          );
        }
      }
    }
  },
};

export const KiCadStlCommand: CommandModule<{}, KiCadStlArgs> = {
  command: "stl <file>",
  describe: "Verify post-layout SI/PI transient waveforms against Signal Temporal Logic (STL) specs",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("drive-v", {
        description: "Signal driver voltage in V",
        type: "number",
      })
      .option("min-high-v", {
        description: "Minimum settled signal high voltage in V",
        type: "number",
      })
      .option("max-overshoot-v", {
        description: "Maximum allowed signal overshoot voltage in V",
        type: "number",
      })
      .option("power-v", {
        description: "Nominal PDN supply voltage in V",
        type: "number",
      })
      .option("max-droop-v", {
        description: "Maximum allowed PDN voltage droop in V",
        type: "number",
      })
      .option("format", {
        alias: "f",
        choices: ["pretty", "json"],
        default: "pretty",
        type: "string",
      }) as unknown as Argv<KiCadStlArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, evaluateBoardSiPiStl } = await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const board = parseKiCadBoard(content);
    const opts = {
      ...(args.driveV !== undefined ? { driveVoltageV: args.driveV } : {}),
      ...(args.minHighV !== undefined ? { minHighV: args.minHighV } : {}),
      ...(args.maxOvershootV !== undefined ? { maxOvershootV: args.maxOvershootV } : {}),
      ...(args.powerV !== undefined ? { powerVoltageV: args.powerV } : {}),
      ...(args.maxDroopV !== undefined ? { maxDroopV: args.maxDroopV } : {}),
    };
    const res = evaluateBoardSiPiStl(board, opts);

    if (args.format === "json") {
      const jsonPayload = {
        allSatisfied: res.allSatisfied,
        minRobustness: res.minRobustness,
        results: res.results,
        trace: {
          time: Array.from(res.trace.time),
          signals: Object.fromEntries(Object.entries(res.trace.signals).map(([k, v]) => [k, Array.from(v)])),
        },
      };
      console.log(JSON.stringify(jsonPayload, null, 2));
    } else {
      for (const r of res.results) {
        const tag = r.satisfied ? "PASS" : "FAIL";
        console.log(`[${tag}] ${r.id} (robustness=${r.robustness.toFixed(4)}): ${r.description}`);
      }
      console.log(`STL summary: allSatisfied=${res.allSatisfied}, minRobustness=${res.minRobustness.toFixed(4)}`);
    }
    if (!res.allSatisfied) {
      process.exitCode = 1;
    }
  },
};

export const KiCadDatasetCommand: CommandModule<{}, KiCadDatasetArgs> = {
  command: "dataset <file>",
  describe: "Compile a KiCad multi-domain training hypergraph or synthetic fault-repair dataset",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("mode", {
        choices: ["hypergraph", "fault-repair"],
        default: "hypergraph",
        description: "Dataset generation mode",
        type: "string",
      })
      .option("schematic", {
        description: "Optional paired .kicad_sch path for hypergraph sch_pcb_link edges",
        type: "string",
      })
      .option("seed", {
        description: "Deterministic PRNG seed for fault-repair dataset generation",
        type: "number",
      })
      .option("count", {
        description: "Number of synthetic fault-repair samples to generate",
        type: "number",
      })
      .option("output", {
        alias: "o",
        description: "Output JSON file path",
        type: "string",
      }) as unknown as Argv<KiCadDatasetArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, parseKiCadSchematic, compileKiCadHypergraph, generateKiCadFaultRepairDataset } =
      await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const board = parseKiCadBoard(content);

    let payload: unknown;
    if (args.mode === "fault-repair") {
      const opts = {
        ...(args.seed !== undefined ? { seed: args.seed } : {}),
        ...(args.count !== undefined ? { count: args.count } : {}),
      };
      payload = generateKiCadFaultRepairDataset(board, opts);
    } else {
      const schematic =
        args.schematic !== undefined ? parseKiCadSchematic(readRequiredFile(args.schematic).content) : undefined;
      payload = schematic !== undefined ? compileKiCadHypergraph(board, schematic) : compileKiCadHypergraph(board);
    }

    const outJson = JSON.stringify(payload, null, 2);
    if (args.output) {
      fs.writeFileSync(path.resolve(process.cwd(), args.output), outJson, "utf-8");
      console.log(`Exported ${args.mode} dataset -> ${args.output}`);
    } else {
      console.log(outJson);
    }
  },
};

export const KiCadRepairCommand: CommandModule<{}, KiCadRepairArgs> = {
  command: "repair <file>",
  describe: "Run closed-loop CEGIS auto-repair on a KiCad .kicad_pcb board and certify against DRC/formal specs",
  builder: (yargs) =>
    yargs
      .positional("file", { demandOption: true, description: "Path to .kicad_pcb", type: "string" })
      .option("output", {
        alias: "o",
        description: "Output repaired .kicad_pcb path",
        type: "string",
      })
      .option("target-z0", {
        description: "Target single-ended impedance in ohm",
        type: "number",
      })
      .option("z0-tol", {
        description: "Impedance tolerance band in ohm",
        type: "number",
      })
      .option("max-skew", {
        description: "Maximum differential pair skew in mm",
        type: "number",
      })
      .option("max-crosstalk", {
        description: "Maximum NEXT crosstalk coupling ratio",
        type: "number",
      })
      .option("min-trace-width", {
        description: "Minimum DRC copper trace width floor in mm",
        type: "number",
      })
      .option("max-iterations", {
        description: "Maximum CEGIS repair iterations",
        type: "number",
      })
      .option("pour-zones", {
        default: true,
        description: "Pour unpoured copper zones during repair",
        type: "boolean",
      })
      .option("format", {
        alias: "f",
        choices: ["pretty", "json"],
        default: "pretty",
        type: "string",
      }) as unknown as Argv<KiCadRepairArgs>,
  handler: async (args) => {
    const { parseKiCadBoard, repairKiCadBoard } = await import("@modelscript/kicad");
    const { content } = readRequiredFile(args.file);
    const board = parseKiCadBoard(content);
    const spec = {
      ...(args.targetZ0 !== undefined ? { targetZ0Ohm: args.targetZ0 } : {}),
      ...(args.z0Tol !== undefined ? { z0TolOhm: args.z0Tol } : {}),
      ...(args.maxSkew !== undefined ? { maxSkewMm: args.maxSkew } : {}),
      ...(args.maxCrosstalk !== undefined ? { maxCrosstalkNext: args.maxCrosstalk } : {}),
    };
    const opts = {
      ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
      ...(args.minTraceWidth !== undefined ? { minTraceWidthMm: args.minTraceWidth } : {}),
      ...(args.pourZones !== undefined ? { pourZones: args.pourZones } : {}),
    };
    const result = repairKiCadBoard(board, spec, opts);

    if (args.output) {
      fs.writeFileSync(path.resolve(process.cwd(), args.output), result.repairedSource, "utf-8");
    }

    if (args.format === "json") {
      console.log(
        JSON.stringify(
          {
            converged: result.converged,
            appliedRepairs: result.appliedRepairs,
            iterations: result.iterations,
            initialSat: result.initialReport.sat,
            finalSat: result.finalReport.sat,
            proofManifest: result.proofManifest,
            ...(args.output ? { outputPath: args.output } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `${result.converged ? "✓" : "✗"} CEGIS repair ${result.converged ? "converged" : "incomplete"} in ${result.iterations.length} iteration(s)`,
      );
      for (const action of result.appliedRepairs) {
        console.log(`  - ${action}`);
      }
      if (args.output) {
        console.log(`Exported repaired board -> ${args.output}`);
      }
    }
    if (!result.converged) {
      process.exitCode = 1;
    }
  },
};

export const KiCad: CommandModule = {
  command: "kicad <action>",
  describe:
    "KiCad ECAD (.kicad_pcb, .kicad_sch) linting, ERC, DRC, formal verification, CEGIS auto-repair, ECO/TGG, Touchstone, electro-thermal, STL, dataset generation, zone pouring, SVG plotting, RLGC parasitics, consistency, BOM/POS/Gerber manufacturing, and IPC-2581/IDX/Specctra/SPICE translation",
  builder: (yargs) =>
    yargs
      .command(KiCadLintCommand)
      .command(KiCadParasiticsCommand)
      .command(KiCadConsistencyCommand)
      .command(KiCadDrcCommand)
      .command(KiCadVerifyCommand)
      .command(KiCadRepairCommand)
      .command(KiCadEcoCommand)
      .command(KiCadTouchstoneCommand)
      .command(KiCadThermalCommand)
      .command(KiCadStlCommand)
      .command(KiCadDatasetCommand)
      .command(KiCadFillZonesCommand)
      .command(KiCadPlotCommand)
      .command(KiCadBomCommand)
      .command(KiCadPosCommand)
      .command(KiCadGerberCommand)
      .command(KiCadToIpc2581Command)
      .command(KiCadFromIpc2581Command)
      .command(KiCadToIdxCommand)
      .command(KiCadToSpecctraCommand)
      .command(KiCadToSpiceCommand)
      .demandCommand(
        1,
        "Please specify an action (lint, parasitics, consistency, drc, verify, repair, eco, touchstone, thermal, stl, dataset, fill-zones, plot, bom, pos, gerber, to-ipc2581, from-ipc2581, to-idx, to-specctra, or to-spice)",
      ),
  handler: () => {},
};
