// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RoutingResult } from "../pnr/cts-route.js";
import type { PlacementResult } from "../pnr/floorplan-place.js";

export interface LefLayer {
  name: string;
  type: string;
  direction?: "HORIZONTAL" | "VERTICAL" | undefined;
  pitchUm?: number | undefined;
  widthUm?: number | undefined;
  spacingUm?: number | undefined;
}

export interface LefPinRect {
  layer: string;
  x0Um: number;
  y0Um: number;
  x1Um: number;
  y1Um: number;
}

export interface LefMacro {
  name: string;
  className?: string | undefined;
  widthUm: number;
  heightUm: number;
  pins: string[];
  pinRects?: Record<string, LefPinRect[]> | undefined;
}

export interface LefLibrary {
  databaseMicrons: number;
  layers: LefLayer[];
  macros: Record<string, LefMacro>;
}

/**
 * Parses a Cadence LEF (`.lef`) technology and macro cell library.
 */
export function parseLef(text: string): LefLibrary {
  const dbMatch = /DATABASE\s+MICRONS\s+([0-9.]+)/i.exec(text);
  const databaseMicrons = dbMatch ? Number.parseFloat(dbMatch[1]!) : 1000;

  const layers: LefLayer[] = [];
  const layerRe = /^\s*LAYER\s+(\S+)\s*\n([\s\S]*?)^\s*END\s+\1\b/gim;
  let lm: RegExpExecArray | null;
  while ((lm = layerRe.exec(text)) !== null) {
    const name = lm[1]!;
    const body = lm[2]!;
    const typeM = /\bTYPE\s+(\S+)/i.exec(body);
    const dirM = /\bDIRECTION\s+(HORIZONTAL|VERTICAL)/i.exec(body);
    const pitchM = /\bPITCH\s+([0-9.]+)/i.exec(body);
    const widthM = /\bWIDTH\s+([0-9.]+)/i.exec(body);
    const spacingM = /\bSPACING\s+([0-9.]+)/i.exec(body);
    layers.push({
      name,
      type: typeM?.[1]?.toUpperCase() ?? "ROUTING",
      direction: dirM?.[1]?.toUpperCase() as "HORIZONTAL" | "VERTICAL" | undefined,
      pitchUm: pitchM ? Number.parseFloat(pitchM[1]!) : undefined,
      widthUm: widthM ? Number.parseFloat(widthM[1]!) : undefined,
      spacingUm: spacingM ? Number.parseFloat(spacingM[1]!) : undefined,
    });
  }

  const macros: Record<string, LefMacro> = {};
  const macroRe = /^\s*MACRO\s+(\S+)\s*\n([\s\S]*?)^\s*END\s+\1\b/gim;
  let mm: RegExpExecArray | null;
  while ((mm = macroRe.exec(text)) !== null) {
    const name = mm[1]!;
    const body = mm[2]!;
    const clsM = /\bCLASS\s+(\S+)/i.exec(body);
    const sizeM = /\bSIZE\s+([0-9.]+)\s+BY\s+([0-9.]+)/i.exec(body);
    const pins: string[] = [];
    const pinRects: Record<string, LefPinRect[]> = {};
    const pinBlockRe = /^\s*PIN\s+(\S+)\s*\n([\s\S]*?)^\s*END\s+\1\b/gim;
    let pm: RegExpExecArray | null;
    while ((pm = pinBlockRe.exec(body)) !== null) {
      const pinName = pm[1]!;
      const pinBody = pm[2]!;
      pins.push(pinName);
      const rects: LefPinRect[] = [];
      const portRe = /\bPORT\b([\s\S]*?)\bEND\b/gi;
      let ptm: RegExpExecArray | null;
      while ((ptm = portRe.exec(pinBody)) !== null) {
        let curLayer = "li1";
        const tokens = ptm[1]!.split(/\n+/);
        for (const line of tokens) {
          const layM = /\bLAYER\s+(\S+)/i.exec(line);
          if (layM) curLayer = layM[1]!;
          const rectRe = /\bRECT\s+(-?[0-9.]+)\s+(-?[0-9.]+)\s+(-?[0-9.]+)\s+(-?[0-9.]+)/gi;
          let rm: RegExpExecArray | null;
          while ((rm = rectRe.exec(line)) !== null) {
            rects.push({
              layer: curLayer,
              x0Um: Number.parseFloat(rm[1]!),
              y0Um: Number.parseFloat(rm[2]!),
              x1Um: Number.parseFloat(rm[3]!),
              y1Um: Number.parseFloat(rm[4]!),
            });
          }
        }
      }
      if (rects.length > 0) pinRects[pinName] = rects;
    }
    if (pins.length === 0) {
      pins.push(...[...body.matchAll(/^\s*PIN\s+(\S+)/gim)].map((m) => m[1]!));
    }
    macros[name] = {
      name,
      className: clsM?.[1],
      widthUm: sizeM ? Number.parseFloat(sizeM[1]!) : 0,
      heightUm: sizeM ? Number.parseFloat(sizeM[2]!) : 0,
      pins,
      ...(Object.keys(pinRects).length > 0 ? { pinRects } : {}),
    };
  }

  return { databaseMicrons, layers, macros };
}

export interface DefComponent {
  name: string;
  macro: string;
  xDb: number;
  yDb: number;
  orient: string;
}

export interface DefDesign {
  designName: string;
  dbUnitsPerMicron: number;
  dieArea: [number, number, number, number];
  components: DefComponent[];
  pins: string[];
  netCount: number;
}

/**
 * Exports a placed (and optionally routed) design into Cadence DEF 5.8 format.
 */
export function exportDef(placement: PlacementResult, routing?: RoutingResult): string {
  const lines: string[] = [];
  lines.push("VERSION 5.8 ;");
  lines.push('DIVIDERCHAR "/" ;');
  lines.push('BUSBITCHARS "[]" ;');
  lines.push(`DESIGN ${placement.netlist.moduleName || "TOP"} ;`);
  lines.push("UNITS DISTANCE MICRONS 1000 ;");
  lines.push(`DIEAREA ( 0 0 ) ( ${placement.dieWidthDb} ${placement.dieHeightDb} ) ;`);
  lines.push("");

  for (let r = 0; r < placement.numRows; r++) {
    const y = placement.coreY0Db + r * 2800;
    const orient = r % 2 === 1 ? "FS" : "N";
    const sites = Math.max(1, Math.floor(placement.coreWidthDb / 400));
    lines.push(`ROW ROW_${r} unit ${placement.coreX0Db} ${y} ${orient} DO ${sites} BY 1 STEP 400 0 ;`);
  }
  lines.push("");

  lines.push(`COMPONENTS ${placement.cells.length} ;`);
  for (const c of placement.cells) {
    const orient = c.reflectX ? "FS" : "N";
    lines.push(`  - ${c.id} ${c.macro.name} + PLACED ( ${c.xDb} ${c.yDb} ) ${orient} ;`);
  }
  lines.push("END COMPONENTS");
  lines.push("");

  lines.push(`PINS ${placement.ioPins.length} ;`);
  for (const io of placement.ioPins) {
    const dir = io.direction === "input" ? "INPUT" : "OUTPUT";
    lines.push(
      `  - ${io.name} + NET ${io.name} + DIRECTION ${dir} + LAYER met2 ( -120 -120 ) ( 120 120 ) + PLACED ( ${io.xDb} ${io.yDb} ) N ;`,
    );
  }
  lines.push("END PINS");
  lines.push("");

  const netConns = new Map<string, string[]>();
  for (const io of placement.ioPins) {
    netConns.set(io.name, [`( PIN ${io.name} )`]);
  }
  for (const c of placement.cells) {
    for (const [pin, net] of [...Object.entries(c.inputs), ...Object.entries(c.outputs)]) {
      const arr = netConns.get(net) ?? [];
      arr.push(`( ${c.id} ${pin} )`);
      netConns.set(net, arr);
    }
  }

  lines.push(`NETS ${netConns.size} ;`);
  for (const [net, conns] of netConns) {
    const segs = routing?.wires.filter((w) => w.net === net) ?? [];
    const routedStr =
      segs.length > 0
        ? " + ROUTED " +
          segs
            .map((w) => {
              const ptsStr = w.points.map((p) => `( ${Math.round(p.x)} ${Math.round(p.y)} )`).join(" ");
              return `M${w.layer} ${ptsStr}`;
            })
            .join(" NEW ")
        : "";
    lines.push(`  - ${net} ${conns.join(" ")}${routedStr} ;`);
  }
  lines.push("END NETS");
  lines.push("END DESIGN");
  return lines.join("\n") + "\n";
}

/**
 * Parses a Cadence DEF file into `DefDesign`.
 */
export function parseDef(text: string): DefDesign {
  const designM = /\bDESIGN\s+(\S+)\s*;/.exec(text);
  const unitsM = /\bUNITS\s+DISTANCE\s+MICRONS\s+([0-9.]+)\s*;/.exec(text);
  const dieM = /\bDIEAREA\s*\(\s*([0-9.-]+)\s+([0-9.-]+)\s*\)\s*\(\s*([0-9.-]+)\s+([0-9.-]+)\s*\)\s*;/.exec(text);

  const components: DefComponent[] = [];
  const compSec = /\bCOMPONENTS\s+\d+\s*;([\s\S]*?)\bEND\s+COMPONENTS\b/.exec(text);
  if (compSec?.[1]) {
    const compRe = /-\s+(\S+)\s+(\S+)\s+\+\s+(?:PLACED|FIXED)\s*\(\s*([0-9.-]+)\s+([0-9.-]+)\s*\)\s*(\S+)/g;
    let cm: RegExpExecArray | null;
    while ((cm = compRe.exec(compSec[1])) !== null) {
      components.push({
        name: cm[1]!,
        macro: cm[2]!,
        xDb: Number.parseFloat(cm[3]!),
        yDb: Number.parseFloat(cm[4]!),
        orient: cm[5]!,
      });
    }
  }

  const pins: string[] = [];
  const pinSec = /\bPINS\s+\d+\s*;([\s\S]*?)\bEND\s+PINS\b/.exec(text);
  if (pinSec?.[1]) {
    for (const pm of pinSec[1].matchAll(/-\s+(\S+)/g)) {
      pins.push(pm[1]!);
    }
  }

  const netsM = /\bNETS\s+(\d+)\s*;/.exec(text);
  return {
    designName: designM?.[1] ?? "TOP",
    dbUnitsPerMicron: unitsM ? Number.parseFloat(unitsM[1]!) : 1000,
    dieArea: dieM
      ? [
          Number.parseFloat(dieM[1]!),
          Number.parseFloat(dieM[2]!),
          Number.parseFloat(dieM[3]!),
          Number.parseFloat(dieM[4]!),
        ]
      : [0, 0, 0, 0],
    components,
    pins,
    netCount: netsM ? Number.parseInt(netsM[1]!, 10) : 0,
  };
}
