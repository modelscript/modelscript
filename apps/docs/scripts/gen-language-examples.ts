// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Generates live code & diagram examples for every documented language in `LANGUAGES`.
//
//   npx tsx scripts/gen-language-examples.ts           # write outputs
//   npx tsx scripts/gen-language-examples.ts --check   # fail if outputs are stale
//
// Output:
//   docs/.vitepress/theme/data/language-examples.generated.json

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";

import { adaptX6Markup } from "@modelscript/diagram";
import { computeOrthogonalRoute, healOrthogonalVertices } from "@modelscript/diagram/port-router";
import type { DiagramData, DiagramEdge, DiagramNode, X6Markup } from "@modelscript/diagram/protocol";
import { renderPolyglotDiagramToSvg } from "@modelscript/diagram/svg";
import { x6MarkupToSvg } from "@modelscript/modelica/diagram";
import { createHighlighter, type Highlighter } from "shiki";
import {
  RETRO64_ATOPILE_CODE,
  RETRO64_GERBER_CODE,
  RETRO64_KICAD_PCB,
} from "../../../packages/editor/src/workbench/pcb-retro64-examples.js";
import { LANGUAGES } from "../docs/.vitepress/theme/data/languages.js";

// Seed Math.random deterministically so layout engines (e.g. ELK tie-breaking) produce identical SVGs across --check runs.
let _rngState = 0x12345678;
Math.random = () => {
  _rngState = (_rngState * 1664525 + 1013904223) >>> 0;
  return _rngState / 0x100000000;
};

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outputPath = path.resolve(__dirname, "../docs/.vitepress/theme/data/language-examples.generated.json");

import {
  buildXgoDuckScadExample,
  buildXgoDuckStepExample,
  buildXgoDuckUrdfExample,
  buildXgoDuckUsdExample,
} from "./xgoduck-meshes.js";

export interface CompanionFileSpec {
  filename: string;
  langSlug: string;
  code: string;
}

export interface LanguageExampleSpec {
  slug: string;
  filename: string;
  title: string;
  description: string;
  viewLabel: string;
  code: string;
  companionFiles?: CompanionFileSpec[];
}

export interface GeneratedLanguageExample extends LanguageExampleSpec {
  name: string;
  ext: string;
  lineCount: number;
  highlightedLines: string[];
  permalinkToken: string;
  svgDark: string;
  svgLight: string;
}

function encodePermalinkToken(slug: string, filename: string, code: string): string {
  const payload = {
    v: 1,
    lang: slug,
    dialect: slug,
    title: filename,
    code: code.trim(),
  };
  const compressed = zlib.deflateSync(Buffer.from(JSON.stringify(payload), "utf8"));
  return compressed.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function escapeXml(str: unknown): string {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Converts a dark-themed SVG string into a clean light-themed SVG string
 * for domain renderers that do not accept an explicit `{ theme: "light" }` option.
 */
function adaptSvgToLightTheme(svgDark: string): string {
  const colorMap: Record<string, string> = {
    "#070b14": "#f8fafc",
    "#0a0e17": "#f8fafc",
    "#0a0f1c": "#f8fafc",
    "#0b0f19": "#f8fafc",
    "#0b1120": "#f8fafc",
    "#0d1117": "#ffffff",
    "#0f172a": "#f8fafc",
    "#111827": "#f8fafc",
    "#161b22": "#ffffff",
    "#172033": "#f1f5f9",
    "#1e293b": "#ffffff",
    "#21262d": "#f1f5f9",
    "#30363d": "#cbd5e1",
    "#334155": "#cbd5e1",
    "#475569": "#94a3b8",
    "#f9fafb": "#0f172a",
    "#f8fafc": "#0f172a",
    "#f0f6fc": "#0f172a",
    "#f1f5f9": "#1e293b",
    "#e2e8f0": "#1e293b",
    "#cbd5e1": "#475569",
    "#9ca3af": "#475569",
    "#94a3b8": "#64748b",
  };
  let out = svgDark.replace(
    /#(070b14|0a0e17|0a0f1c|0b0f19|0b1120|0d1117|0f172a|111827|161b22|172033|1e293b|21262d|30363d|334155|475569|f9fafb|f8fafc|f0f6fc|f1f5f9|e2e8f0|cbd5e1|9ca3af|94a3b8)\b/gi,
    (match) => colorMap[match.toLowerCase()] ?? match,
  );
  // Dark-first renderers sometimes draw white text on dark backgrounds; convert text fills to dark ink in light mode.
  out = out.replace(/(<text\b[^>]*\bfill=")#(?:fff|ffffff)(")/gi, "$1#0f172a$2");
  return out;
}

/**
 * Strips XML prologs, normalizes 100% dimensions against viewBox, and namespaces internal `<defs>` IDs
 * so multiple inline SVGs on the same page never collide.
 */
function namespaceSvgIds(svg: string, prefix: string): string {
  let out = svg.replace(/^\s*<\?xml[^>]*\?>\s*/i, "").trim();

  // Replace width="100%" / height="100%" on root <svg> with explicit viewBox dimensions so intrinsic aspect ratio holds
  const vbMatch = /<svg\b[^>]*\bviewBox="([^"]+)"/i.exec(out);
  if (vbMatch?.[1]) {
    const parts = vbMatch[1]
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) {
      const vbW = String(parts[2]);
      const vbH = String(parts[3]);
      out = out.replace(/(<svg\b[^>]*\bwidth=")100%(")/i, `$1${vbW}$2`);
      out = out.replace(/(<svg\b[^>]*\bheight=")100%(")/i, `$1${vbH}$2`);
    }
  }

  const ids = new Set<string>();
  const defsMatch = /<defs\b[^>]*>([\s\S]*?)<\/defs>/gi;
  for (const dm of out.matchAll(defsMatch)) {
    for (const m of dm[1]!.matchAll(/\bid="([^"]+)"/g)) {
      ids.add(m[1]!);
    }
  }
  for (const m of out.matchAll(/\bid="([^"]+)"/g)) {
    const id = m[1]!;
    if (
      id.startsWith("marker") ||
      id.startsWith("grad") ||
      id.startsWith("shadow") ||
      id.startsWith("arrow") ||
      id.startsWith("glow") ||
      id.startsWith("grid") ||
      id.startsWith("clip") ||
      id.startsWith("filter")
    ) {
      ids.add(id);
    }
  }
  for (const id of ids) {
    const safeId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nextId = `${prefix}-${id}`;
    out = out
      .replace(new RegExp(`\\bid="${safeId}"`, "g"), `id="${nextId}"`)
      .replace(new RegExp(`url\\(#${safeId}\\)`, "g"), `url(#${nextId})`)
      .replace(new RegExp(`\\b(xlink:href|href)="#${safeId}"`, "g"), `$1="#${nextId}"`);
  }
  return out;
}

function makeNode(opts: {
  id: string;
  label: string;
  stereotype?: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  stroke?: string;
  fill?: string;
  sections?: { header: string; entries: string[] }[];
  ports?: { id: string; x: number; y: number; direction?: "in" | "out" | "inout" }[];
}): DiagramNode {
  const w = opts.width ?? 180;
  const h = opts.height ?? 72;
  return {
    id: opts.id,
    shape: "rect",
    x: opts.x,
    y: opts.y,
    width: w,
    height: h,
    angle: 0,
    opacity: 1,
    zIndex: 2,
    markup: [{ tagName: "rect", selector: "body" }],
    attrs: {
      body: {
        ...(opts.fill ? { fill: opts.fill } : {}),
        stroke: opts.stroke ?? "#38bdf8",
        strokeWidth: 1.8,
        rx: 8,
        ry: 8,
      },
      label: {
        text: opts.label,
      },
      ...(opts.stereotype
        ? {
            header: {
              text: `«${opts.stereotype}»`,
            },
          }
        : {}),
    },
    ports: {
      groups: {},
      items: (opts.ports ?? []).map((p) => ({
        id: p.id,
        group: p.direction ?? "inout",
        direction: p.direction ?? "inout",
        args: { x: p.x, y: p.y, angle: 0 },
        markup: { tagName: "circle", selector: "portBody" },
      })),
    },
    data: {
      ...(opts.stereotype ? { ruleName: opts.stereotype } : {}),
      ...(opts.sections ? { sections: opts.sections } : {}),
    },
  };
}

function makeEdge(opts: {
  id: string;
  source: string;
  sourcePort?: string;
  target: string;
  targetPort?: string;
  label?: string;
  stroke?: string;
  dash?: string;
  marker?: "classic" | "hollow-triangle" | "diamond";
  vertices?: { x: number; y: number }[];
}): DiagramEdge {
  return {
    id: opts.id,
    source: {
      cell: opts.source,
      port: opts.sourcePort ?? "out",
      anchor: "center",
      connectionPoint: { name: "boundary" },
    },
    target: {
      cell: opts.target,
      port: opts.targetPort ?? "in",
      anchor: "center",
      connectionPoint: { name: "boundary" },
    },
    ...(opts.vertices ? { vertices: opts.vertices } : {}),
    router: opts.vertices ? undefined : "manhattan",
    zIndex: 1,
    attrs: {
      line: {
        stroke: opts.stroke ?? "#38bdf8",
        strokeWidth: 1.8,
        ...(opts.dash ? { strokeDasharray: opts.dash } : {}),
        targetMarker: { name: opts.marker ?? "classic" },
        "vector-effect": "non-scaling-stroke",
        "pointer-events": "stroke",
      },
    },
    ...(opts.label
      ? {
          labels: [
            {
              attrs: {
                text: { text: opts.label },
              },
            },
          ],
        }
      : {}),
  };
}

const DEFAULT_COORDINATE_SYSTEM = { x: 0, y: 0, width: 800, height: 480 };

function renderBothThemesFromDiagramData(data: {
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  coordinateSystem?: DiagramData["coordinateSystem"] | null;
  diagramBackground?: DiagramData["diagramBackground"];
}): { svgDark: string; svgLight: string } {
  const fullData: DiagramData = {
    nodes: data.nodes,
    edges: data.edges,
    coordinateSystem: data.coordinateSystem ?? DEFAULT_COORDINATE_SYSTEM,
    diagramBackground: data.diagramBackground ?? null,
  };
  return {
    svgDark: renderPolyglotDiagramToSvg(fullData, { theme: "dark", padding: 36 }),
    svgLight: renderPolyglotDiagramToSvg(fullData, { theme: "light", padding: 36 }),
  };
}

const SYRIA_GRID_400KV_RAW = `0, 100.0, 35, 0, 1, 50.0 / Syrian 400/230 kV National Grid (Synthetic GeoJSON Topology)
SYRIAN ARAB REPUBLIC 400/230 KV BACKBONE & CROSS-BORDER INTERCONNECTIONS
APPROXIMATE SYNTHETIC MODEL FROM GEOJSON COORDINATES - NOT OPERATIONAL DATA
101, 'DEIR_ALI_400', 400.000, 3, 1, 1, 1, 1.02500, 0.0000, 1.05, 0.95, 1.10, 0.90
102, 'DAMASCUS_400', 400.000, 1, 1, 1, 1, 1.01500, 0.0000, 1.05, 0.95, 1.10, 0.90
103, 'ADRAA_400   ', 400.000, 2, 1, 1, 1, 1.02500, 0.0000, 1.05, 0.95, 1.10, 0.90
104, 'NASRIEH_400 ', 400.000, 2, 1, 1, 1, 1.02500, 0.0000, 1.05, 0.95, 1.10, 0.90
105, 'HOMS_400    ', 400.000, 1, 1, 1, 1, 1.01000, 0.0000, 1.05, 0.95, 1.10, 0.90
106, 'HAMA_400    ', 400.000, 1, 1, 1, 1, 1.01000, 0.0000, 1.05, 0.95, 1.10, 0.90
107, 'ZAYZOUN_400 ', 400.000, 2, 1, 1, 1, 1.02000, 0.0000, 1.05, 0.95, 1.10, 0.90
108, 'ALEPPO_400  ', 400.000, 1, 1, 1, 1, 1.00500, 0.0000, 1.05, 0.95, 1.10, 0.90
109, 'PALMYRA_400 ', 400.000, 1, 1, 1, 1, 1.00000, 0.0000, 1.05, 0.95, 1.10, 0.90
110, 'DEIRZOR_400 ', 400.000, 1, 1, 1, 1, 0.99000, 0.0000, 1.05, 0.95, 1.10, 0.90
201, 'DARAA_230   ', 230.000, 1, 1, 1, 1, 0.99500, 0.0000, 1.05, 0.95, 1.10, 0.90
202, 'DAMASCUS_230', 230.000, 1, 1, 1, 1, 1.01000, 0.0000, 1.05, 0.95, 1.10, 0.90
206, 'HAMA_230    ', 230.000, 1, 1, 1, 1, 1.00500, 0.0000, 1.05, 0.95, 1.10, 0.90
208, 'ALEPPO_230  ', 230.000, 1, 1, 1, 1, 1.00000, 0.0000, 1.05, 0.95, 1.10, 0.90
210, 'DEIRZOR_230 ', 230.000, 1, 1, 1, 1, 0.98500, 0.0000, 1.05, 0.95, 1.10, 0.90
211, 'BANIYAS_230 ', 230.000, 2, 1, 1, 1, 1.02000, 0.0000, 1.05, 0.95, 1.10, 0.90
212, 'TARTUS_230  ', 230.000, 1, 1, 1, 1, 1.00500, 0.0000, 1.05, 0.95, 1.10, 0.90
213, 'LATAKIA_230 ', 230.000, 1, 1, 1, 1, 1.00500, 0.0000, 1.05, 0.95, 1.10, 0.90
214, 'THAWRA_230  ', 230.000, 2, 1, 1, 1, 1.02000, 0.0000, 1.05, 0.95, 1.10, 0.90
215, 'RAQQA_230   ', 230.000, 1, 1, 1, 1, 0.99000, 0.0000, 1.05, 0.95, 1.10, 0.90
216, 'HASAKAH_230 ', 230.000, 1, 1, 1, 1, 0.96000, 0.0000, 1.05, 0.95, 1.10, 0.90
217, 'QAMISHLI_230', 230.000, 1, 1, 1, 1, 0.94500, 0.0000, 1.05, 0.95, 1.10, 0.90
218, 'SWEDIEH_230 ', 230.000, 2, 1, 1, 1, 0.98500, 0.0000, 1.05, 0.95, 1.10, 0.90
301, 'AMMAN_N_400 ', 400.000, 2, 2, 1, 1, 1.02000, 0.0000, 1.05, 0.95, 1.10, 0.90
302, 'IRBID_230   ', 230.000, 1, 2, 1, 1, 0.99500, 0.0000, 1.05, 0.95, 1.10, 0.90
401, 'BIRECIK_400 ', 400.000, 2, 3, 1, 1, 1.02000, 0.0000, 1.05, 0.95, 1.10, 0.90
501, 'ZAHLE_400   ', 400.000, 1, 4, 1, 1, 1.00000, 0.0000, 1.05, 0.95, 1.10, 0.90
502, 'TRIPOLI_230 ', 230.000, 1, 4, 1, 1, 0.99500, 0.0000, 1.05, 0.95, 1.10, 0.90
0 / END OF BUS DATA, BEGIN LOAD DATA
101, '1 ', 1, 1, 1, 40.000, 12.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
102, '1 ', 1, 1, 1, 240.000, 75.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
103, '1 ', 1, 1, 1, 55.000, 18.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
104, '1 ', 1, 1, 1, 30.000, 10.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
105, '1 ', 1, 1, 1, 250.000, 80.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
106, '1 ', 1, 1, 1, 110.000, 35.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
107, '1 ', 1, 1, 1, 35.000, 12.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
108, '1 ', 1, 1, 1, 310.000, 95.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
109, '1 ', 1, 1, 1, 65.000, 22.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
110, '1 ', 1, 1, 1, 90.000, 30.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
201, '1 ', 1, 1, 1, 95.000, 30.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
202, '1 ', 1, 1, 1, 210.000, 65.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
206, '1 ', 1, 1, 1, 130.000, 40.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
208, '1 ', 1, 1, 1, 210.000, 65.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
210, '1 ', 1, 1, 1, 110.000, 35.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
211, '1 ', 1, 1, 1, 45.000, 15.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
212, '1 ', 1, 1, 1, 115.000, 35.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
213, '1 ', 1, 1, 1, 155.000, 48.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
214, '1 ', 1, 1, 1, 30.000, 10.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
215, '1 ', 1, 1, 1, 135.000, 45.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
216, '1 ', 1, 1, 1, 145.000, 50.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
217, '1 ', 1, 1, 1, 155.000, 55.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
218, '1 ', 1, 1, 1, 40.000, 15.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
301, '1 ', 1, 2, 1, 180.000, 50.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
302, '1 ', 1, 2, 1, 45.000, 14.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
401, '1 ', 1, 3, 1, 160.000, 45.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
501, '1 ', 1, 4, 1, 90.000, 28.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
502, '1 ', 1, 4, 1, 65.000, 20.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
101, '1 ', 520.000, 0.000, 400.0, -250.0, 1.0250, 0, 0, 800.0, 0.0, 0.2000, 0.0, 0.0, 1.0, 1, 100.0, 750.0, 100.0, 1, 1.0
103, '1 ', 480.000, 0.000, 280.0, -180.0, 1.0250, 0, 0, 600.0, 0.0, 0.2000, 0.0, 0.0, 1.0, 1, 100.0, 550.0, 80.0, 1, 1.0
104, '1 ', 350.000, 0.000, 220.0, -140.0, 1.0250, 0, 0, 450.0, 0.0, 0.2000, 0.0, 0.0, 1.0, 1, 100.0, 420.0, 60.0, 1, 1.0
107, '1 ', 420.000, 0.000, 240.0, -150.0, 1.0200, 0, 0, 500.0, 0.0, 0.2000, 0.0, 0.0, 1.0, 1, 100.0, 480.0, 60.0, 1, 1.0
211, '1 ', 560.000, 0.000, 300.0, -180.0, 1.0200, 0, 0, 650.0, 0.0, 0.2000, 0.0, 0.0, 1.0, 1, 100.0, 620.0, 80.0, 1, 1.0
214, '1 ', 480.000, 0.000, 260.0, -150.0, 1.0200, 0, 0, 650.0, 0.0, 0.2000, 0.0, 0.0, 1.0, 1, 100.0, 600.0, 50.0, 1, 1.0
218, '1 ', 110.000, 0.000, 120.0, -40.0, 0.9950, 0, 0, 180.0, 0.0, 0.2000, 0.0, 0.0, 1.0, 1, 100.0, 150.0, 20.0, 1, 1.0
301, '1 ', 260.000, 0.000, 200.0, -120.0, 1.0200, 0, 0, 500.0, 0.0, 0.2000, 0.0, 0.0, 1.0, 1, 100.0, 450.0, 50.0, 1, 1.0
401, '1 ', 290.000, 0.000, 180.0, -100.0, 1.0200, 0, 0, 450.0, 0.0, 0.2000, 0.0, 0.0, 1.0, 1, 100.0, 400.0, 40.0, 1, 1.0
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
302, 201, '1 ', 0.00372, 0.01846, 0.04076, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 25.6, 1, 1.0
302, 201, '2 ', 0.00372, 0.01846, 0.04076, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 25.6, 1, 1.0
301, 101, '1 ', 0.00608, 0.03117, 0.92458, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 152.1, 1, 1.0
301, 101, '2 ', 0.00608, 0.03117, 0.92458, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 152.1, 1, 1.0
102, 101, '1 ', 0.00103, 0.00530, 0.15716, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 25.8, 1, 1.0
202, 201, '1 ', 0.01459, 0.07244, 0.15997, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 100.6, 1, 1.0
202, 201, '2 ', 0.01459, 0.07244, 0.15997, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 100.6, 1, 1.0
101, 103, '1 ', 0.00165, 0.00847, 0.25117, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 41.3, 1, 1.0
104, 103, '1 ', 0.00067, 0.00341, 0.10110, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 16.6, 1, 1.0
104, 103, '2 ', 0.00067, 0.00341, 0.10110, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 16.6, 1, 1.0
105, 103, '1 ', 0.00514, 0.02637, 0.78197, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 128.6, 1, 1.0
105, 102, '1 ', 0.00573, 0.02937, 0.87116, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 143.3, 1, 1.0
105, 109, '1 ', 0.00578, 0.02962, 0.87835, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 144.5, 1, 1.0
110, 109, '1 ', 0.00765, 0.03919, 1.16221, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 191.2, 1, 1.0
210, 215, '1 ', 0.01804, 0.08958, 0.19783, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 124.4, 1, 1.0
214, 215, '1 ', 0.00630, 0.03130, 0.06913, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 43.5, 1, 1.0
214, 215, '2 ', 0.00630, 0.03130, 0.06913, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 43.5, 1, 1.0
210, 216, '1 ', 0.02039, 0.10124, 0.22357, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 140.6, 1, 1.0
215, 216, '1 ', 0.02425, 0.12040, 0.26589, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 167.2, 1, 1.0
218, 216, '1 ', 0.01968, 0.09770, 0.21576, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 135.7, 1, 1.0
218, 217, '1 ', 0.01216, 0.06037, 0.13333, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 83.9, 1, 1.0
216, 217, '1 ', 0.01080, 0.05364, 0.11846, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 74.5, 1, 1.0
105, 106, '1 ', 0.00182, 0.00932, 0.27628, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 45.4, 1, 1.0
105, 106, '2 ', 0.00182, 0.00932, 0.27628, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 45.4, 1, 1.0
211, 206, '1 ', 0.01044, 0.05182, 0.11443, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 72.0, 1, 1.0
211, 206, '2 ', 0.01044, 0.05182, 0.11443, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 72.0, 1, 1.0
211, 212, '1 ', 0.00535, 0.02657, 0.05868, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 36.9, 1, 1.0
211, 212, '2 ', 0.00535, 0.02657, 0.05868, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 36.9, 1, 1.0
211, 213, '1 ', 0.00578, 0.02868, 0.06335, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 39.8, 1, 1.0
211, 213, '2 ', 0.00578, 0.02868, 0.06335, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 39.8, 1, 1.0
106, 107, '1 ', 0.00307, 0.01571, 0.46592, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 76.6, 1, 1.0
106, 108, '1 ', 0.00496, 0.02543, 0.75432, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 124.1, 1, 1.0
107, 108, '1 ', 0.00354, 0.01815, 0.53843, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 88.6, 1, 1.0
214, 208, '1 ', 0.02101, 0.10431, 0.23034, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 144.9, 1, 1.0
214, 208, '2 ', 0.02101, 0.10431, 0.23034, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 144.9, 1, 1.0
401, 108, '1 ', 0.00476, 0.02438, 0.72301, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 118.9, 1, 1.0
401, 108, '2 ', 0.00476, 0.02438, 0.72301, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 118.9, 1, 1.0
212, 502, '1 ', 0.00892, 0.04429, 0.09781, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 61.5, 1, 1.0
212, 502, '2 ', 0.00892, 0.04429, 0.09781, 320.0, 350.0, 385.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 61.5, 1, 1.0
102, 501, '1 ', 0.00212, 0.01089, 0.32289, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 53.1, 1, 1.0
102, 501, '2 ', 0.00212, 0.01089, 0.32289, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 53.1, 1, 1.0
0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA
102, 202, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'TX_DAMASCUS_400_230', 1, 1, 1.0
0.00080, 0.01500, 100.0
1.0000, 400.000, 0.0, 750.0, 825.0, 900.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0
1.0000, 230.000
102, 202, 0, '2 ', 1, 1, 1, 0.0, 0.0, 2, 'TX_DAMASCUS_400_230_B', 1, 1, 1.0
0.00080, 0.01500, 100.0
1.0000, 400.000, 0.0, 750.0, 825.0, 900.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0
1.0000, 230.000
106, 206, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'TX_HAMA_400_230', 1, 1, 1.0
0.00080, 0.01800, 100.0
1.0000, 400.000, 0.0, 600.0, 660.0, 720.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0
1.0000, 230.000
106, 206, 0, '2 ', 1, 1, 1, 0.0, 0.0, 2, 'TX_HAMA_400_230_B', 1, 1, 1.0
0.00080, 0.01800, 100.0
1.0000, 400.000, 0.0, 600.0, 660.0, 720.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0
1.0000, 230.000
108, 208, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'TX_ALEPPO_400_230', 1, 1, 1.0
0.00080, 0.01500, 100.0
1.0000, 400.000, 0.0, 750.0, 825.0, 900.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0
1.0000, 230.000
110, 210, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'TX_DEIRZOR_400_230', 1, 1, 1.0
0.00080, 0.02500, 100.0
1.0000, 400.000, 0.0, 450.0, 495.0, 540.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0
1.0000, 230.000
0 / END OF TRANSFORMER DATA, BEGIN AREA DATA
1, 101, 0.0, 10.0, 'SYRIA_GRID'
2, 301, 0.0, 10.0, 'JORDAN_NEPCO'
3, 401, 0.0, 10.0, 'TURKEY_TEIAS'
4, 501, 0.0, 10.0, 'LEBANON_EDL'
0 / END OF AREA DATA, BEGIN TWO-TERMINAL DC DATA
0 / END OF TWO-TERMINAL DC DATA, BEGIN VSC DC LINE DATA
0 / END OF VSC DC LINE DATA, BEGIN IMPEDANCE CORRECTION DATA
0 / END OF IMPEDANCE CORRECTION DATA, BEGIN MULTI-TERMINAL DC DATA
0 / END OF MULTI-TERMINAL DC DATA, BEGIN MULTI-SECTION LINE DATA
0 / END OF MULTI-SECTION LINE DATA, BEGIN ZONE DATA
1, 'SYRIA_BACKBONE'
0 / END OF ZONE DATA, BEGIN INTER-AREA TRANSFER DATA
0 / END OF INTER-AREA TRANSFER DATA, BEGIN OWNER DATA
1, 'PEET_SYRIA'
0 / END OF OWNER DATA, BEGIN FACTS DEVICE DATA
0 / END OF FACTS DEVICE DATA, BEGIN SWITCHED SHUNT DATA
109, 1, 2, 1, 1.030, 0.980, 0, 100.0, '', -60.0, 1, -30.0
0 / END OF SWITCHED SHUNT DATA, BEGIN GNE DATA
0 / END OF GNE DATA, BEGIN SUBSTATION DATA
1, 'Daraa', 32.6237, 36.1096, 100.0000
1, 'N_201', 201, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
2, 'Deir Ali', 33.2803, 36.3031, 100.0000
1, 'N_101', 101, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
3, 'Damascus', 33.5127, 36.3104, 100.0000
1, 'N_102', 102, 1
2, 'N_202', 202, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
4, 'Adraa', 33.6072, 36.5148, 100.0000
1, 'N_103', 103, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
5, 'Nasrieh', 33.7380, 36.6018, 100.0000
1, 'N_104', 104, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
6, 'Homs', 34.7273, 36.7156, 100.0000
1, 'N_105', 105, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
7, 'Palmyra', 34.5559, 38.2810, 100.0000
1, 'N_109', 109, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
8, 'Deir Ez-Zor', 35.3302, 40.1534, 100.0000
1, 'N_110', 110, 1
2, 'N_210', 210, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
9, 'Raqqa', 35.9516, 39.0084, 100.0000
1, 'N_215', 215, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
10, 'Thawra', 35.8573, 38.5594, 100.0000
1, 'N_214', 214, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
11, 'Al-Hasakah', 36.5009, 40.7440, 100.0000
1, 'N_216', 216, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
12, 'Swedieh', 36.9548, 42.1574, 100.0000
1, 'N_218', 218, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
13, 'Qamishli', 37.0514, 41.2208, 100.0000
1, 'N_217', 217, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
14, 'Hama', 35.1349, 36.7515, 100.0000
1, 'N_106', 106, 1
2, 'N_206', 206, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
15, 'Baniyas', 35.2213, 35.9667, 100.0000
1, 'N_211', 211, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
16, 'Tartus', 34.8959, 35.8865, 100.0000
1, 'N_212', 212, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
17, 'Latakia', 35.5169, 35.7867, 100.0000
1, 'N_213', 213, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
18, 'Zayzoun', 35.7382, 36.3607, 100.0000
1, 'N_107', 107, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
19, 'Aleppo', 36.1994, 37.1630, 100.0000
1, 'N_108', 108, 1
2, 'N_208', 208, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
20, 'Irbid', 32.5546, 35.8485, 100.0000
1, 'N_302', 302, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
21, 'Amman', 31.9507, 35.9231, 100.0000
1, 'N_301', 301, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
22, 'Birecik', 37.0282, 37.9791, 100.0000
1, 'N_401', 401, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
23, 'Tripoli', 34.4454, 35.8227, 100.0000
1, 'N_502', 502, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
24, 'Zahle', 33.8472, 35.9007, 100.0000
1, 'N_501', 501, 1
0 / END OF SUBSTATION NODE DATA
0 / END OF SWITCHING DEVICE DATA
0 / END OF SUBSTATION TERMINALS
0 / END OF SUBSTATION DATA, BEGIN INDUCTION MACHINE DATA
0 / END OF INDUCTION MACHINE DATA
Q`;

// ── Language Example Catalog (44 Languages) ────────────────────────────────

export const EXAMPLE_SPECS: Record<string, Omit<LanguageExampleSpec, "slug">> = {
  modelscript: {
    filename: "ServoDriveThread.msx",
    title: "Closed-Loop Electromechanical Servo Drive",
    description:
      "Couples a permanent-magnet DC motor, harmonic gear reducer, and proportional-derivative position controller with safety invariants.",
    viewLabel: "Multi-Domain Block & Physical Schematic",
    code: `model ServoDriveThread
  parameter Real J_load = 0.045 "Load moment of inertia [kg.m2]";
  parameter Real K_t = 0.82 "Motor torque constant [N.m/A]";
  parameter Real R_a = 1.25 "Armature resistance [Ohm]";
  parameter Real K_p = 48.0 "Proportional gain [V/rad]";
  parameter Real K_d = 6.5 "Derivative damping gain [V.s/rad]";
  parameter Real theta_ref = 1.5708 "Target step angle [rad]";

  Real theta(start = 0.0) "Output shaft angle [rad]";
  Real omega(start = 0.0) "Angular velocity [rad/s]";
  Real i_a(start = 0.0) "Armature current [A]";
  Real v_cmd "Controller voltage command [V]";
equation
  v_cmd = K_p * (theta_ref - theta) - K_d * omega;
  R_a * i_a + K_t * omega = v_cmd;
  J_load * der(omega) = K_t * i_a - 0.12 * omega;
  der(theta) = omega;
end ServoDriveThread;`,
  },

  modelica: {
    filename: "RoboticArmMultiBody.mo",
    title: "3-DOF MultiBody Robotic Soda Packing Cell (MSL 4.1)",
    description:
      "Closed-loop 3-DOF articulated robotic workcell combining 3-axis Modelica Standard Library PID servo drives (base yaw, shoulder pitch, elbow pitch), conveyor indexing, and live-animated 3D soda-can pick-and-place into a packing box.",
    viewLabel: "MSL 3-DOF Robotic Packing Cell & Live 3D Animation",
    code: `model RoboticArmMultiBody "3-DOF articulated robotic arm picking soda cans from a conveyor into a packing box"
  import SI = Modelica.Units.SI;

  parameter Real H_base = 0.35 "Pedestal height above floor [m]";
  parameter Real L1 = 0.55 "Upper arm link length [m]";
  parameter Real L2 = 0.45 "Forearm link length [m]";
  parameter Real L_tcp = 0.16 "Wrist-to-gripper-jaw reach [m]";
  parameter SI.Inertia J0 = 0.16 "Base slew yaw inertia [kg.m2]";
  parameter SI.Inertia J1 = 0.14 "Shoulder joint inertia [kg.m2]";
  parameter SI.Inertia J2 = 0.08 "Elbow joint inertia [kg.m2]";
  constant Real pi = 3.141592653589793 "Ratio of circumference to diameter";

  Real tau(start = 0.0) "Local 2-second pick-and-place cycle time [s]";
  Real q0Box(start = 1.401) "Target box slot yaw angle [rad]";
  Real tcpX(start = 0.709) "Gripper jaw center X [m]";
  Real tcpY(start = 0.969) "Gripper jaw center Y [m]";
  Real tcpZ(start = 0.0) "Gripper jaw center Z [m]";
  Real beltAdvance1(start = 0.0) "Conveyor feed advance for wave 1 [m]";
  Real beltAdvance2(start = 0.0) "Conveyor feed advance for wave 2 [m]";
  Real can1X(start = 0.65) "Can 1 X position [m]";
  Real can1Y(start = 0.28) "Can 1 Y position [m]";
  Real can1Z(start = 0.0) "Can 1 Z position [m]";
  Real can2X(start = 0.65) "Can 2 X position [m]";
  Real can2Y(start = 0.28) "Can 2 Y position [m]";
  Real can2Z(start = -0.32) "Can 2 Z position [m]";
  Real can3X(start = 0.65) "Can 3 X position [m]";
  Real can3Y(start = 0.28) "Can 3 Y position [m]";
  Real can3Z(start = -0.64) "Can 3 Z position [m]";

  Modelica.Blocks.Sources.RealExpression yawCmd(
    y = if tau < 0.70 then 0.0
        elseif tau < 1.15 then q0Box * 0.5 * (1.0 - cos(pi * (tau - 0.70) / 0.45))
        elseif tau < 1.75 then q0Box
        else q0Box * 0.5 * (1.0 + cos(pi * (tau - 1.75) / 0.25))) "Base slew pick-to-box yaw target [rad]"
    annotation(Placement(transformation(extent={{-160,65},{-140,85}})));

  Modelica.Blocks.Sources.RealExpression shoulderCmd(
    y = if tau < 0.30 then 1.38 - 0.31 * 0.5 * (1.0 - cos(pi * tau / 0.30))
        elseif tau < 0.45 then 1.07
        elseif tau < 0.70 then 1.07 + 0.31 * 0.5 * (1.0 - cos(pi * (tau - 0.45) / 0.25))
        elseif tau < 1.15 then 1.38
        elseif tau < 1.40 then 1.38 - 0.43 * 0.5 * (1.0 - cos(pi * (tau - 1.15) / 0.25))
        elseif tau < 1.55 then 0.95
        elseif tau < 1.75 then 0.95 + 0.43 * 0.5 * (1.0 - cos(pi * (tau - 1.55) / 0.20))
        else 1.38) "Shoulder pitch pick-and-place profile [rad]"
    annotation(Placement(transformation(extent={{-160,-10},{-140,10}})));

  Modelica.Blocks.Sources.RealExpression elbowCmd(
    y = if tau < 0.30 then -1.25 - 0.66 * 0.5 * (1.0 - cos(pi * tau / 0.30))
        elseif tau < 0.45 then -1.91
        elseif tau < 0.70 then -1.91 + 0.66 * 0.5 * (1.0 - cos(pi * (tau - 0.45) / 0.25))
        elseif tau < 1.15 then -1.25
        elseif tau < 1.40 then -1.25 - 0.64 * 0.5 * (1.0 - cos(pi * (tau - 1.15) / 0.25))
        elseif tau < 1.55 then -1.89
        elseif tau < 1.75 then -1.89 + 0.64 * 0.5 * (1.0 - cos(pi * (tau - 1.55) / 0.20))
        else -1.25) "Elbow pitch reach-and-fold profile [rad]"
    annotation(Placement(transformation(extent={{-160,-85},{-140,-65}})));

  Modelica.Blocks.Math.Feedback yawFb "Base slew error junction"
    annotation(Placement(transformation(extent={{-124,67},{-108,83}})));
  Modelica.Blocks.Math.Feedback shoulderFb "Shoulder pitch error junction"
    annotation(Placement(transformation(extent={{-124,-8},{-108,8}})));
  Modelica.Blocks.Math.Feedback elbowFb "Elbow pitch error junction"
    annotation(Placement(transformation(extent={{-124,-83},{-108,-67}})));

  Modelica.Blocks.Continuous.PID yawPid(
    k = 32.0,
    Ti = 0.45,
    Td = 0.14,
    Nd = 4.0) "Base yaw servo controller"
    annotation(Placement(transformation(extent={{-95,65},{-75,85}})));

  Modelica.Blocks.Continuous.PID shoulderPid(
    k = 28.0,
    Ti = 0.45,
    Td = 0.12,
    Nd = 4.0) "Shoulder servo controller"
    annotation(Placement(transformation(extent={{-95,-10},{-75,10}})));

  Modelica.Blocks.Continuous.PID elbowPid(
    k = 14.0,
    Ti = 0.45,
    Td = 0.10,
    Nd = 3.5) "Elbow servo controller"
    annotation(Placement(transformation(extent={{-95,-85},{-75,-65}})));

  Modelica.Mechanics.Rotational.Sources.Torque yawDrive "Base slew motor torque"
    annotation(Placement(transformation(extent={{-50,65},{-30,85}})));
  Modelica.Mechanics.Rotational.Sources.Torque shoulderDrive "Shoulder actuator torque"
    annotation(Placement(transformation(extent={{-50,-10},{-30,10}})));
  Modelica.Mechanics.Rotational.Sources.Torque elbowDrive "Elbow actuator torque"
    annotation(Placement(transformation(extent={{-50,-85},{-30,-65}})));

  Modelica.Mechanics.Rotational.Components.Inertia yawJoint(
    J = J0,
    phi(start = 0.0, fixed = true),
    w(start = 0.0, fixed = true)) "Base slew rotary inertia"
    annotation(Placement(transformation(extent={{0,65},{20,85}})));
  Modelica.Mechanics.Rotational.Components.Damper yawDamper(d = 0.9) "Slew bearing damping"
    annotation(Placement(transformation(extent={{0,96},{20,114}})));
  Modelica.Mechanics.Rotational.Components.Fixed yawMount "Base pedestal stator"
    annotation(Placement(transformation(extent={{45,96},{65,114}})));
  Modelica.Mechanics.Rotational.Sensors.AngleSensor yawEnc "Base yaw encoder"
    annotation(Placement(transformation(extent={{50,65},{70,85}})));

  Modelica.Mechanics.Rotational.Components.Inertia shoulderJoint(
    J = J1,
    phi(start = 1.38, fixed = true),
    w(start = 0.0, fixed = true)) "Shoulder joint inertia"
    annotation(Placement(transformation(extent={{0,-10},{20,10}})));
  Modelica.Mechanics.Rotational.Components.Damper shoulderDamper(d = 0.85) "Shoulder viscous damping"
    annotation(Placement(transformation(extent={{0,21},{20,39}})));
  Modelica.Mechanics.Rotational.Components.Fixed shoulderMount "Shoulder stator housing"
    annotation(Placement(transformation(extent={{45,21},{65,39}})));
  Modelica.Mechanics.Rotational.Sensors.AngleSensor shoulderEnc "Shoulder encoder"
    annotation(Placement(transformation(extent={{50,-10},{70,10}})));

  Modelica.Mechanics.Rotational.Components.Inertia elbowJoint(
    J = J2,
    phi(start = -1.25, fixed = true),
    w(start = 0.0, fixed = true)) "Elbow joint inertia"
    annotation(Placement(transformation(extent={{0,-85},{20,-65}})));
  Modelica.Mechanics.Rotational.Components.Damper elbowDamper(d = 0.65) "Elbow viscous damping"
    annotation(Placement(transformation(extent={{0,-54},{20,-36}})));
  Modelica.Mechanics.Rotational.Components.Fixed elbowMount "Elbow housing reference"
    annotation(Placement(transformation(extent={{45,-54},{65,-36}})));
  Modelica.Mechanics.Rotational.Sensors.AngleSensor elbowEnc "Elbow encoder"
    annotation(Placement(transformation(extent={{50,-85},{70,-65}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape baseFlange(
    shapeType = "modelica://ModelScript/Resources/RobotArm/base_flange.obj",
    r = {0.0, 0.0, 0.0},
    lengthDirection = {0, 1, 0},
    widthDirection = {1, 0, 0},
    length = H_base, width = H_base, height = H_base,
    color = {220, 62, 6}) "Bolted floor mounting flange"
    annotation(Placement(transformation(extent={{104,86},{122,104}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape slewRing(
    shapeType = "modelica://ModelScript/Resources/RobotArm/slew_ring.obj",
    r = {0.0, 0.0, 0.0},
    lengthDirection = {0, 1, 0},
    widthDirection = {cos(yawJoint.phi), 0.0, sin(yawJoint.phi)},
    length = H_base, width = H_base, height = H_base,
    color = {20, 22, 26}) "Slew bearing collar & servo motor"
    annotation(Placement(transformation(extent={{104,56},{122,74}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape shoulderTurret(
    shapeType = "modelica://ModelScript/Resources/RobotArm/shoulder_turret.obj",
    r = {0.0, 0.0, 0.0},
    lengthDirection = {0, 1, 0},
    widthDirection = {cos(yawJoint.phi), 0.0, sin(yawJoint.phi)},
    length = H_base, width = H_base, height = H_base,
    color = {220, 62, 6}) "Rotating shoulder turret housing"
    annotation(Placement(transformation(extent={{104,26},{122,44}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape upperArm(
    shapeType = "modelica://ModelScript/Resources/RobotArm/upper_arm.obj",
    r = {0.0, H_base, 0.0},
    lengthDirection = {cos(yawJoint.phi) * cos(shoulderJoint.phi), sin(shoulderJoint.phi), sin(yawJoint.phi) * cos(shoulderJoint.phi)},
    widthDirection = {-cos(yawJoint.phi) * sin(shoulderJoint.phi), cos(shoulderJoint.phi), -sin(yawJoint.phi) * sin(shoulderJoint.phi)},
    length = L1, width = L1, height = L1,
    color = {220, 62, 6}) "Sculpted upper arm casting"
    annotation(Placement(transformation(extent={{104,-4},{122,14}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape elbowMotor(
    shapeType = "modelica://ModelScript/Resources/RobotArm/elbow_motor.obj",
    r = {L1 * cos(shoulderJoint.phi) * cos(yawJoint.phi), H_base + L1 * sin(shoulderJoint.phi), L1 * cos(shoulderJoint.phi) * sin(yawJoint.phi)},
    lengthDirection = {cos(yawJoint.phi) * cos(shoulderJoint.phi), sin(shoulderJoint.phi), sin(yawJoint.phi) * cos(shoulderJoint.phi)},
    widthDirection = {-cos(yawJoint.phi) * sin(shoulderJoint.phi), cos(shoulderJoint.phi), -sin(yawJoint.phi) * sin(shoulderJoint.phi)},
    length = L2, width = L2, height = L2,
    color = {20, 22, 26}) "Elbow servo drive & seal cap"
    annotation(Placement(transformation(extent={{104,-34},{122,-16}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape forearm(
    shapeType = "modelica://ModelScript/Resources/RobotArm/forearm.obj",
    r = {L1 * cos(shoulderJoint.phi) * cos(yawJoint.phi), H_base + L1 * sin(shoulderJoint.phi), L1 * cos(shoulderJoint.phi) * sin(yawJoint.phi)},
    lengthDirection = {cos(yawJoint.phi) * cos(shoulderJoint.phi + elbowJoint.phi), sin(shoulderJoint.phi + elbowJoint.phi), sin(yawJoint.phi) * cos(shoulderJoint.phi + elbowJoint.phi)},
    widthDirection = {-cos(yawJoint.phi) * sin(shoulderJoint.phi + elbowJoint.phi), cos(shoulderJoint.phi + elbowJoint.phi), -sin(yawJoint.phi) * sin(shoulderJoint.phi + elbowJoint.phi)},
    length = L2, width = L2, height = L2,
    color = {220, 62, 6}) "Forearm & wrist actuator housing"
    annotation(Placement(transformation(extent={{104,-64},{122,-46}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape gripper(
    shapeType = "modelica://ModelScript/Resources/RobotArm/gripper.obj",
    r = {(L1 * cos(shoulderJoint.phi) + L2 * cos(shoulderJoint.phi + elbowJoint.phi)) * cos(yawJoint.phi),
         H_base + L1 * sin(shoulderJoint.phi) + L2 * sin(shoulderJoint.phi + elbowJoint.phi),
         (L1 * cos(shoulderJoint.phi) + L2 * cos(shoulderJoint.phi + elbowJoint.phi)) * sin(yawJoint.phi)},
    lengthDirection = {cos(yawJoint.phi) * cos(shoulderJoint.phi + elbowJoint.phi), sin(shoulderJoint.phi + elbowJoint.phi), sin(yawJoint.phi) * cos(shoulderJoint.phi + elbowJoint.phi)},
    widthDirection = {-cos(yawJoint.phi) * sin(shoulderJoint.phi + elbowJoint.phi), cos(shoulderJoint.phi + elbowJoint.phi), -sin(yawJoint.phi) * sin(shoulderJoint.phi + elbowJoint.phi)},
    length = 0.20, width = 0.20, height = 0.20,
    color = {20, 22, 26}) "Parallel jaw end-effector gripper"
    annotation(Placement(transformation(extent={{104,-94},{122,-76}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape conveyorFrame(
    shapeType = "modelica://ModelScript/Resources/RobotArm/conveyor.obj",
    r = {0.65, 0.0, 0.0},
    lengthDirection = {0, 0, 1}, widthDirection = {0, 1, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {175, 182, 192}) "Soda line extruded conveyor frame"
    annotation(Placement(transformation(extent={{136,86},{154,104}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape conveyorBelt(
    shapeType = "modelica://ModelScript/Resources/RobotArm/conveyor_belt.obj",
    r = {0.65, 0.0, 0.0},
    lengthDirection = {0, 0, 1}, widthDirection = {0, 1, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {32, 36, 42}) "Conveyor belt deck"
    annotation(Placement(transformation(extent={{136,56},{154,74}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape packingStand(
    shapeType = "modelica://ModelScript/Resources/RobotArm/packing_stand.obj",
    r = {0.0, 0.0, 0.65},
    lengthDirection = {1, 0, 0}, widthDirection = {0, 1, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {44, 50, 58}) "Packing carton station table"
    annotation(Placement(transformation(extent={{136,26},{154,44}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape packingBox(
    shapeType = "modelica://ModelScript/Resources/RobotArm/packing_box.obj",
    r = {0.0, 0.0, 0.65},
    lengthDirection = {1, 0, 0}, widthDirection = {0, 1, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {194, 152, 102}) "Open-top corrugated packing box"
    annotation(Placement(transformation(extent={{136,-4},{154,14}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape sodaCan1(
    shapeType = "modelica://ModelScript/Resources/RobotArm/soda_can.obj",
    r = {can1X, can1Y, can1Z},
    lengthDirection = {0, 1, 0}, widthDirection = {1, 0, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {214, 34, 42}) "Soda can 1 (slot +X)"
    annotation(Placement(transformation(extent={{136,-34},{154,-16}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape sodaCan2(
    shapeType = "modelica://ModelScript/Resources/RobotArm/soda_can.obj",
    r = {can2X, can2Y, can2Z},
    lengthDirection = {0, 1, 0}, widthDirection = {1, 0, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {214, 34, 42}) "Soda can 2 (center slot)"
    annotation(Placement(transformation(extent={{136,-64},{154,-46}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape sodaCan3(
    shapeType = "modelica://ModelScript/Resources/RobotArm/soda_can.obj",
    r = {can3X, can3Y, can3Z},
    lengthDirection = {0, 1, 0}, widthDirection = {1, 0, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {214, 34, 42}) "Soda can 3 (slot -X)"
    annotation(Placement(transformation(extent={{136,-94},{154,-76}})));

equation
  tau = if time < 2.0 then time elseif time < 4.0 then time - 2.0 else time - 4.0;
  q0Box = if time < 2.0 then 1.401 elseif time < 4.0 then 1.571 else 1.741;

  tcpX = (L1 * cos(shoulderJoint.phi) + (L2 + L_tcp) * cos(shoulderJoint.phi + elbowJoint.phi)) * cos(yawJoint.phi);
  tcpY = H_base + L1 * sin(shoulderJoint.phi) + (L2 + L_tcp) * sin(shoulderJoint.phi + elbowJoint.phi);
  tcpZ = (L1 * cos(shoulderJoint.phi) + (L2 + L_tcp) * cos(shoulderJoint.phi + elbowJoint.phi)) * sin(yawJoint.phi);

  beltAdvance1 = if time < 0.55 then 0.0 elseif time < 1.85 then 0.32 * 0.5 * (1.0 - cos(pi * (time - 0.55) / 1.30)) else 0.32;
  beltAdvance2 = if time < 2.55 then 0.0 elseif time < 3.85 then 0.32 * 0.5 * (1.0 - cos(pi * (time - 2.55) / 1.30)) else 0.32;

  can1X = if time < 0.35 then 0.65 elseif time < 1.45 then tcpX else 0.11;
  can1Y = if time < 0.35 then 0.28 elseif time < 1.45 then tcpY - 0.07 else 0.20;
  can1Z = if time < 0.35 then 0.00 elseif time < 1.45 then tcpZ else 0.64;

  can2X = if time < 2.35 then 0.65 elseif time < 3.45 then tcpX else 0.00;
  can2Y = if time < 2.35 then 0.28 elseif time < 3.45 then tcpY - 0.07 else 0.20;
  can2Z = if time < 2.35 then -0.32 + beltAdvance1 elseif time < 3.45 then tcpZ else 0.65;

  can3X = if time < 4.35 then 0.65 elseif time < 5.45 then tcpX else -0.11;
  can3Y = if time < 4.35 then 0.28 elseif time < 5.45 then tcpY - 0.07 else 0.20;
  can3Z = if time < 4.35 then -0.64 + beltAdvance1 + beltAdvance2 elseif time < 5.45 then tcpZ else 0.64;

  connect(yawCmd.y, yawFb.u1)
    annotation(Line(points={{-139,75},{-125,75}}, color={0,0,127}));
  connect(yawEnc.phi, yawFb.u2)
    annotation(Line(points={{71,75},{84,75},{84,48},{-116,48},{-116,66}}, color={0,0,127}));
  connect(yawFb.y, yawPid.u)
    annotation(Line(points={{-107,75},{-96,75}}, color={0,0,127}));
  connect(yawPid.y, yawDrive.tau)
    annotation(Line(points={{-74,75},{-52,75}}, color={0,0,127}));
  connect(yawDrive.flange, yawJoint.flange_a)
    annotation(Line(points={{-30,75},{0,75}}, color={0,0,0}));
  connect(yawJoint.flange_b, yawEnc.flange)
    annotation(Line(points={{20,75},{50,75}}, color={0,0,0}));
  connect(yawJoint.flange_a, yawDamper.flange_a)
    annotation(Line(points={{0,75},{-10,75},{-10,105},{0,105}}, color={0,0,0}));
  connect(yawDamper.flange_b, yawMount.flange)
    annotation(Line(points={{20,105},{45,105}}, color={0,0,0}));

  connect(shoulderCmd.y, shoulderFb.u1)
    annotation(Line(points={{-139,0},{-125,0}}, color={0,0,127}));
  connect(shoulderEnc.phi, shoulderFb.u2)
    annotation(Line(points={{71,0},{84,0},{84,-27},{-116,-27},{-116,-9}}, color={0,0,127}));
  connect(shoulderFb.y, shoulderPid.u)
    annotation(Line(points={{-107,0},{-96,0}}, color={0,0,127}));
  connect(shoulderPid.y, shoulderDrive.tau)
    annotation(Line(points={{-74,0},{-52,0}}, color={0,0,127}));
  connect(shoulderDrive.flange, shoulderJoint.flange_a)
    annotation(Line(points={{-30,0},{0,0}}, color={0,0,0}));
  connect(shoulderJoint.flange_b, shoulderEnc.flange)
    annotation(Line(points={{20,0},{50,0}}, color={0,0,0}));
  connect(shoulderJoint.flange_a, shoulderDamper.flange_a)
    annotation(Line(points={{0,0},{-10,0},{-10,30},{0,30}}, color={0,0,0}));
  connect(shoulderDamper.flange_b, shoulderMount.flange)
    annotation(Line(points={{20,30},{45,30}}, color={0,0,0}));

  connect(elbowCmd.y, elbowFb.u1)
    annotation(Line(points={{-139,-75},{-125,-75}}, color={0,0,127}));
  connect(elbowEnc.phi, elbowFb.u2)
    annotation(Line(points={{71,-75},{84,-75},{84,-102},{-116,-102},{-116,-84}}, color={0,0,127}));
  connect(elbowFb.y, elbowPid.u)
    annotation(Line(points={{-107,-75},{-96,-75}}, color={0,0,127}));
  connect(elbowPid.y, elbowDrive.tau)
    annotation(Line(points={{-74,-75},{-52,-75}}, color={0,0,127}));
  connect(elbowDrive.flange, elbowJoint.flange_a)
    annotation(Line(points={{-30,-75},{0,-75}}, color={0,0,0}));
  connect(elbowJoint.flange_b, elbowEnc.flange)
    annotation(Line(points={{20,-75},{50,-75}}, color={0,0,0}));
  connect(elbowJoint.flange_a, elbowDamper.flange_a)
    annotation(Line(points={{0,-75},{-10,-75},{-10,-45},{0,-45}}, color={0,0,0}));
  connect(elbowDamper.flange_b, elbowMount.flange)
    annotation(Line(points={{20,-45},{45,-45}}, color={0,0,0}));

  annotation(
    Diagram(coordinateSystem(preserveAspectRatio=false, extent={{-170,-116},{164,122}})),
    experiment(StartTime = 0.0, StopTime = 6.0, Interval = 0.02),
    uses(Modelica(version = "4.1.0")));
end RoboticArmMultiBody;`,
  },

  ampl: {
    filename: "SecurityConstrainedOPF.mod",
    title: "Security-Constrained Multi-Period Optimal Power Dispatch & BESS",
    description:
      "Multi-period economic dispatch and battery energy storage optimization using @modelscript/ampl-std-lib functions, generator ramp limits, and transmission corridor constraints.",
    viewLabel: "Optimization Model, Feasible Polytope & Pareto Front",
    code: `# Security-Constrained Multi-Period Economic Dispatch & Battery Storage (AMPL)
set GEN := {"G_NUC", "G_CCGT", "G_PEAK"};
set PERIODS := 1..6;

param p_min {GEN} >= 0 default 10;
param p_max {GEN} >= 0 default 120;
param ramp_lim {GEN} >= 0 default 45;
param fuel_cost {GEN} >= 0 default 35;
param co2_rate {GEN} >= 0 default 0.35;
param demand {PERIODS} >= 0 default 140;
param wind_avail {PERIODS} >= 0 default 25;

param bess_pmax := 40.0;
param bess_emax := 120.0;
param bess_eta := 0.92;
param bess_e0 := 60.0;
param carbon_price := 45.0;
param line_limit := 185.0;

var p_gen {g in GEN, t in PERIODS} >= p_min[g], <= p_max[g];
var p_chg {t in PERIODS} >= 0, <= bess_pmax;
var p_dis {t in PERIODS} >= 0, <= bess_pmax;
var soc {t in PERIODS} >= 12.0, <= bess_emax;
var p_curt {t in PERIODS} >= 0, <= wind_avail[t];

minimize Total_Operating_Cost:
  sum {g in GEN, t in PERIODS} (fuel_cost[g] + carbon_price * co2_rate[g]) * p_gen[g, t]
  + sum {t in PERIODS} (4.5 * p_dis[t] + 18.0 * p_curt[t]);

subject to Power_Balance {t in PERIODS}:
  sum {g in GEN} p_gen[g, t] + (wind_avail[t] - p_curt[t]) + p_dis[t] - p_chg[t] = demand[t];

subject to Ramp_Up {g in GEN, t in PERIODS: t > 1}:
  p_gen[g, t] - p_gen[g, t - 1] <= ramp_lim[g];

subject to Ramp_Down {g in GEN, t in PERIODS: t > 1}:
  p_gen[g, t - 1] - p_gen[g, t] <= ramp_lim[g];

subject to Battery_SOC_Init:
  soc[1] = bess_e0 + bess_eta * p_chg[1] - p_dis[1] / bess_eta;

subject to Battery_SOC_Dyn {t in PERIODS: t > 1}:
  soc[t] = soc[t - 1] + bess_eta * p_chg[t] - p_dis[t] / bess_eta;

subject to Corridor_Thermal_Limit {t in PERIODS}:
  sum {g in GEN} p_gen[g, t] <= line_limit;

subject to Reserve_Margin {t in PERIODS}:
  sum {g in GEN} (p_max[g] - p_gen[g, t]) + (bess_pmax - p_dis[t]) >= 0.12 * demand[t];`,
    companionFiles: [
      {
        filename: "SecurityConstrainedOPF.dat",
        langSlug: "ampl",
        code: `# Generator & Load Profile Data for SecurityConstrainedOPF.mod
param:   p_min  p_max  ramp_lim  fuel_cost  co2_rate :=
  G_NUC    40     95      15        14.0      0.01
  G_CCGT   20    110      55        38.5      0.38
  G_PEAK    0     70      70        74.0      0.62 ;

param:  demand  wind_avail :=
  1      125       32
  2      148       28
  3      176       18
  4      192       14
  5      184       22
  6      152       30 ;`,
      },
    ],
  },

  sysml2: {
    filename: "ElectricPowertrain.sysml",
    title: "800V EV Powertrain Architecture, State Machine & Verified Thermal Contracts (SysML v2)",
    description:
      "SysML v2 package importing OMG ScalarValues with conjugated power/coolant ports, HV contactor state machine, continuous thermal/SoC ODE simulation, and formally verified safety requirements.",
    viewLabel: "SysML v2 Architecture (IBD/BDD/STM/Req) & Thermal Simulation",
    code: `package ElectricPowertrain {
  private import ScalarValues::*;

  port def DcBusPort {
    attribute voltage : Real;
    attribute current : Real;
    attribute powerKw : Real;
  }

  port def CoolantPort {
    attribute flowRateLpm : Real;
    attribute supplyTempK : Real;
  }

  port def CanCmdPort {
    attribute torqueRequestNm : Real;
    attribute contactorEnable : Boolean;
  }

  calc def ThermalMarginCalc {
    in cellTempK : Real;
    in maxLimitK : Real;
    return marginK : Real = maxLimitK - cellTempK;
  }

  state def HvContactorMode {
    attribute contactorEnable : Boolean;
    attribute cellTempK : Real;
    entry; then off;
    state off;
    state precharge;
    state drive;
    state derated;
    state faultLatch;

    transition off_to_precharge
      first off
      if contactorEnable
      then precharge;
    transition precharge_to_drive
      first precharge
      if contactorEnable
      then drive;
    transition drive_to_derated
      first drive
      if cellTempK > 328.0
      then derated;
    transition drive_to_off
      first drive
      if cellTempK <= 328.0
      then off;
    transition derated_to_drive
      first derated
      if cellTempK <= 328.0
      then drive;
    transition derated_to_fault
      first derated
      if cellTempK > 328.0
      then faultLatch;
    transition fault_to_off
      first faultLatch
      if not contactorEnable
      then off;
  }

  part def BatteryPack {
    attribute capacityKwh : Real = 88.5;
    attribute nominalVoltage : Real = 800.0;
    attribute peakCellTempK : Real = 324.5;
    attribute mass : Real = 465.0;
    port dcOut : DcBusPort;
    port coolantIn : ~CoolantPort;
  }

  part def TractionInverter {
    attribute efficiency : Real = 0.986;
    attribute maxJunctionTempK : Real = 398.0;
    attribute mass : Real = 14.5;
    port dcIn : ~DcBusPort;
    port acOut : DcBusPort;
    port coolantIn : ~CoolantPort;
    port canIn : ~CanCmdPort;
  }

  part def EAxleMotor {
    attribute peakTorqueNm : Real = 480.0;
    attribute maxRpm : Real = 18000.0;
    attribute mass : Real = 68.0;
    port acIn : ~DcBusPort;
    port coolantIn : ~CoolantPort;
  }

  part def ThermalManagementUnit {
    attribute coolantCapacityKw : Real = 18.0;
    attribute mass : Real = 19.0;
    port coolantOut : CoolantPort;
    port canOut : CanCmdPort;
  }

  part def ElectricVehicle {
    part pack : BatteryPack;
    part inverter : TractionInverter;
    part motor : EAxleMotor;
    part thermalUnit : ThermalManagementUnit;

    connection dcBus connect pack.dcOut to inverter.dcIn;
    connection phaseBus connect inverter.acOut to motor.acIn;
    connection packCooling connect thermalUnit.coolantOut to pack.coolantIn;
    connection invCooling connect thermalUnit.coolantOut to inverter.coolantIn;
    connection cmdLink connect thermalUnit.canOut to inverter.canIn;

    attribute maxAllowedCellTempK : Real = 333.15;
    attribute cellTempK : Real = 298.15;
    attribute soc : Real = 0.90;
    attribute thermalMarginK : Real;

    assert constraint { der(cellTempK) == (328.0 - cellTempK) / 3.5 }
    assert constraint { der(soc) == -0.012 }
    assert constraint { thermalMarginK == maxAllowedCellTempK - cellTempK }
  }

  requirement def ThermalSafetyReq {
    doc /* ISO 26262 ASIL-D: Battery cell temperature shall stay <= 333.15 K under continuous peak load. */
    subject pack : BatteryPack;
    require constraint { pack.peakCellTempK <= 333.15 }
  }

  requirement def EnergyCapacityReq {
    doc /* Vehicle HV battery pack shall deliver at least 75.0 kWh usable energy capacity. */
    subject pack : BatteryPack;
    require constraint { pack.capacityKwh >= 75.0 }
  }

  satisfy ThermalSafetyReq by BatteryPack;
  satisfy EnergyCapacityReq by BatteryPack;

  verification def PowertrainQualificationTest {
    objective powertrainSafetyObjective {
      doc /* Verify HV powertrain thermal safety and usable energy capacity contracts. */
    }
    verify ThermalSafetyReq;
    verify EnergyCapacityReq;
  }
}`,
  },

  reqif: {
    filename: "BrakeByWireSafety.reqif",
    title: "ISO 26262 ASIL-D Brake-by-Wire Requirements Specification",
    description:
      "OMG ReqIF specification objects and traceability links connecting vehicle deceleration hazards to actuator response latency budgets.",
    viewLabel: "Requirement Traceability & Entailment Graph",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<REQ-IF xmlns="http://www.omg.org/spec/ReqIF/20110401/reqif.xsd">
  <THE-HEADER>
    <REQ-IF-HEADER IDENTIFIER="HDR-BBW-2026">
      <TITLE>ISO 26262 Brake-by-Wire Safety Specification</TITLE>
    </REQ-IF-HEADER>
  </THE-HEADER>
  <CORE-CONTENT>
    <REQ-IF-CONTENT>
      <SPEC-TYPES>
        <SPEC-OBJECT-TYPE IDENTIFIER="TYPE-SAFETY-REQ" LONG-NAME="ISO 26262 Safety Requirement">
          <SPEC-ATTRIBUTES>
            <ATTRIBUTE-DEFINITION-STRING IDENTIFIER="ATTR-TEXT" LONG-NAME="Text" />
            <ATTRIBUTE-DEFINITION-STRING IDENTIFIER="ATTR-ASIL" LONG-NAME="ASIL" />
          </SPEC-ATTRIBUTES>
        </SPEC-OBJECT-TYPE>
        <SPEC-RELATION-TYPE IDENTIFIER="TYPE-TRACE-REL" LONG-NAME="Safety Traceability" />
      </SPEC-TYPES>
      <SPEC-OBJECTS>
        <SPEC-OBJECT IDENTIFIER="REQ-SYS-001" LONG-NAME="Stopping Distance Limit" ASIL="ASIL-D">
          <TYPE><SPEC-OBJECT-TYPE-REF>TYPE-SAFETY-REQ</SPEC-OBJECT-TYPE-REF></TYPE>
          <VALUES>
            <ATTRIBUTE-VALUE-STRING THE-VALUE="Vehicle shall decelerate at >= 9.5 m/s2 from 100 km/h on dry asphalt." />
          </VALUES>
        </SPEC-OBJECT>
        <SPEC-OBJECT IDENTIFIER="REQ-SW-002" LONG-NAME="Brake Command Latency" ASIL="ASIL-D">
          <TYPE><SPEC-OBJECT-TYPE-REF>TYPE-SAFETY-REQ</SPEC-OBJECT-TYPE-REF></TYPE>
          <VALUES>
            <ATTRIBUTE-VALUE-STRING THE-VALUE="End-to-end pedal sensor to caliper force loop shall execute within 5.0 ms." />
          </VALUES>
        </SPEC-OBJECT>
        <SPEC-OBJECT IDENTIFIER="REQ-HW-003" LONG-NAME="Dual-Channel Power Redundancy" ASIL="ASIL-D">
          <TYPE><SPEC-OBJECT-TYPE-REF>TYPE-SAFETY-REQ</SPEC-OBJECT-TYPE-REF></TYPE>
          <VALUES>
            <ATTRIBUTE-VALUE-STRING THE-VALUE="Independent 48V buses shall supply front and rear electro-mechanical calipers." />
          </VALUES>
        </SPEC-OBJECT>
      </SPEC-OBJECTS>
      <SPEC-RELATIONS>
        <SPEC-RELATION IDENTIFIER="REL-01">
          <TYPE><SPEC-RELATION-TYPE-REF>TYPE-TRACE-REL</SPEC-RELATION-TYPE-REF></TYPE>
          <SOURCE><SPEC-OBJECT-REF>REQ-SW-002</SPEC-OBJECT-REF></SOURCE>
          <TARGET><SPEC-OBJECT-REF>REQ-SYS-001</SPEC-OBJECT-REF></TARGET>
        </SPEC-RELATION>
        <SPEC-RELATION IDENTIFIER="REL-02">
          <TYPE><SPEC-RELATION-TYPE-REF>TYPE-TRACE-REL</SPEC-RELATION-TYPE-REF></TYPE>
          <SOURCE><SPEC-OBJECT-REF>REQ-HW-003</SPEC-OBJECT-REF></SOURCE>
          <TARGET><SPEC-OBJECT-REF>REQ-SYS-001</SPEC-OBJECT-REF></TARGET>
        </SPEC-RELATION>
      </SPEC-RELATIONS>
    </REQ-IF-CONTENT>
  </CORE-CONTENT>
</REQ-IF>`,
  },

  ssp: {
    filename: "SystemStructure.ssd",
    title: "Multi-FMU Co-Simulation System Structure (SSP 1.0)",
    description:
      "Connects a Controller FMU, Actuator Hydraulics FMU, and Vehicle Dynamics Plant FMU across typed causal Real connectors.",
    viewLabel: "SSP System Structure & FMU Connection Diagram",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<ssd:SystemStructureDescription xmlns:ssd="http://ssp-standard.org/SSP1/SystemStructureDescription" xmlns:ssc="http://ssp-standard.org/SSP1/SystemStructureCommon" name="ActiveSuspensionCoSim" version="1.0">
  <ssd:System name="ActiveSuspensionRoot">
    <ssd:Connectors>
      <ssd:Connector name="z_road" kind="input"><ssc:Real unit="m" /></ssd:Connector>
      <ssd:Connector name="z_body" kind="output"><ssc:Real unit="m" /></ssd:Connector>
    </ssd:Connectors>
    <ssd:Elements>
      <ssd:Component name="SkyhookController" type="application/x-fmu-sharedlibrary">
        <ssd:Connectors>
          <ssd:Connector name="z_err" kind="input"><ssc:Real unit="m" /></ssd:Connector>
          <ssd:Connector name="u_valve" kind="output"><ssc:Real unit="A" /></ssd:Connector>
        </ssd:Connectors>
      </ssd:Component>
      <ssd:Component name="HydraulicActuator" type="application/x-fmu-sharedlibrary">
        <ssd:Connectors>
          <ssd:Connector name="u_valve" kind="input"><ssc:Real unit="A" /></ssd:Connector>
          <ssd:Connector name="f_strut" kind="output"><ssc:Real unit="N" /></ssd:Connector>
        </ssd:Connectors>
      </ssd:Component>
      <ssd:Component name="ChassisPlant" type="application/x-fmu-sharedlibrary">
        <ssd:Connectors>
          <ssd:Connector name="f_strut" kind="input"><ssc:Real unit="N" /></ssd:Connector>
          <ssd:Connector name="z_body" kind="output"><ssc:Real unit="m" /></ssd:Connector>
        </ssd:Connectors>
      </ssd:Component>
    </ssd:Elements>
    <ssd:Connections>
      <ssd:Connection startElement="ActiveSuspensionRoot" startConnector="z_road" endElement="SkyhookController" endConnector="z_err" />
      <ssd:Connection startElement="SkyhookController" startConnector="u_valve" endElement="HydraulicActuator" endConnector="u_valve" />
      <ssd:Connection startElement="HydraulicActuator" startConnector="f_strut" endElement="ChassisPlant" endConnector="f_strut" />
      <ssd:Connection startElement="ChassisPlant" startConnector="z_body" endElement="ActiveSuspensionRoot" endConnector="z_body" />
    </ssd:Connections>
  </ssd:System>
  <ssd:DefaultExperiment startTime="0.0" stopTime="10.0" />
</ssd:SystemStructureDescription>`,
  },

  owl2: {
    filename: "AvionicsSafetyOntology.owl",
    title: "DO-178C Triple-Modular Redundant Flight Control Ontology (OWL 2 DL)",
    description:
      "SROIQ(D) OWL 2 Functional-Style ontology with property chains, cardinality restrictions, XSD numeric latency facets, and defined hazard classes classified live by the Tableau reasoner.",
    viewLabel: "OWL 2 Classified Ontology & Tableau-Inferred Graph",
    code: `Prefix(:=<http://modelscript.org/ontologies/avionics#>)
Prefix(owl:=<http://www.w3.org/2002/07/owl#>)
Prefix(rdf:=<http://www.w3.org/1999/02/22-rdf-syntax-ns#>)
Prefix(rdfs:=<http://www.w3.org/2000/01/rdf-schema#>)
Prefix(xsd:=<http://www.w3.org/2001/XMLSchema#>)

Ontology(<http://modelscript.org/ontologies/avionics>
  Declaration(Class(:AvionicsLRU))
  Declaration(Class(:FlightControlComputer))
  Declaration(Class(:InertialSensor))
  Declaration(Class(:Actuator))
  Declaration(Class(:ElectroHydrostaticActuator))
  Declaration(Class(:ControlSurface))
  Declaration(Class(:DataBus))
  Declaration(Class(:ARINC429Bus))
  Declaration(Class(:SafetyCriticalChannel))
  Declaration(Class(:RedundantFlightChannel))
  Declaration(Class(:FastLoopChannel))

  Declaration(ObjectProperty(:commandsActuator))
  Declaration(ObjectProperty(:commandedBy))
  Declaration(ObjectProperty(:readsSensor))
  Declaration(ObjectProperty(:mechanicallyDrives))
  Declaration(ObjectProperty(:controlsSurface))
  Declaration(ObjectProperty(:poweredByBus))
  Declaration(ObjectProperty(:propagatesFaultTo))
  Declaration(DataProperty(:loopLatencyMs))
  Declaration(DataProperty(:mtbfHours))
  Declaration(DataProperty(:busRateKbps))

  SubClassOf(:FlightControlComputer :AvionicsLRU)
  SubClassOf(:InertialSensor :AvionicsLRU)
  SubClassOf(:Actuator :AvionicsLRU)
  SubClassOf(:ElectroHydrostaticActuator :Actuator)
  SubClassOf(:ARINC429Bus :DataBus)

  DisjointClasses(:FlightControlComputer :InertialSensor :Actuator :DataBus :ControlSurface)

  InverseObjectProperties(:commandsActuator :commandedBy)
  FunctionalObjectProperty(:poweredByBus)
  TransitiveObjectProperty(:propagatesFaultTo)
  AsymmetricObjectProperty(:mechanicallyDrives)
  SubObjectPropertyOf(ObjectPropertyChain(:commandsActuator :mechanicallyDrives) :controlsSurface)

  ObjectPropertyDomain(:commandsActuator :FlightControlComputer)
  ObjectPropertyRange(:commandsActuator :Actuator)
  ObjectPropertyDomain(:readsSensor :FlightControlComputer)
  ObjectPropertyRange(:readsSensor :InertialSensor)
  ObjectPropertyDomain(:mechanicallyDrives :Actuator)
  ObjectPropertyRange(:mechanicallyDrives :ControlSurface)
  DataPropertyDomain(:loopLatencyMs :FlightControlComputer)
  DataPropertyRange(:loopLatencyMs xsd:double)
  DataPropertyDomain(:mtbfHours :AvionicsLRU)
  DataPropertyRange(:mtbfHours xsd:double)

  EquivalentClasses(
    :SafetyCriticalChannel
    ObjectIntersectionOf(
      :FlightControlComputer
      ObjectSomeValuesFrom(:controlsSurface :ControlSurface)
    )
  )

  EquivalentClasses(
    :RedundantFlightChannel
    ObjectIntersectionOf(
      :FlightControlComputer
      ObjectMinCardinality(2 :readsSensor :InertialSensor)
      ObjectSomeValuesFrom(:commandsActuator :ElectroHydrostaticActuator)
    )
  )

  EquivalentClasses(
    :FastLoopChannel
    ObjectIntersectionOf(
      :FlightControlComputer
      DataSomeValuesFrom(:loopLatencyMs DatatypeRestriction(xsd:double xsd:maxInclusive "10.0"^^xsd:double))
    )
  )

  Declaration(NamedIndividual(:FCC_Primary))
  Declaration(NamedIndividual(:FCC_Backup))
  Declaration(NamedIndividual(:IMU_A))
  Declaration(NamedIndividual(:IMU_B))
  Declaration(NamedIndividual(:EHA_AileronL))
  Declaration(NamedIndividual(:AileronSurfaceL))
  Declaration(NamedIndividual(:Bus_28V_A))
  Declaration(NamedIndividual(:Bus_28V_B))

  DifferentIndividuals(:IMU_A :IMU_B)
  DifferentIndividuals(:Bus_28V_A :Bus_28V_B)

  ClassAssertion(:FlightControlComputer :FCC_Primary)
  ClassAssertion(:FlightControlComputer :FCC_Backup)
  ClassAssertion(:InertialSensor :IMU_A)
  ClassAssertion(:InertialSensor :IMU_B)
  ClassAssertion(:ElectroHydrostaticActuator :EHA_AileronL)
  ClassAssertion(:ControlSurface :AileronSurfaceL)
  ClassAssertion(:ARINC429Bus :Bus_28V_A)
  ClassAssertion(:ARINC429Bus :Bus_28V_B)

  ObjectPropertyAssertion(:readsSensor :FCC_Primary :IMU_A)
  ObjectPropertyAssertion(:readsSensor :FCC_Primary :IMU_B)
  ObjectPropertyAssertion(:commandsActuator :FCC_Primary :EHA_AileronL)
  ObjectPropertyAssertion(:mechanicallyDrives :EHA_AileronL :AileronSurfaceL)
  ObjectPropertyAssertion(:poweredByBus :FCC_Primary :Bus_28V_A)
  ObjectPropertyAssertion(:poweredByBus :FCC_Backup :Bus_28V_B)
  ObjectPropertyAssertion(:propagatesFaultTo :Bus_28V_A :FCC_Primary)
  DataPropertyAssertion(:loopLatencyMs :FCC_Primary "4.2"^^xsd:double)
  DataPropertyAssertion(:mtbfHours :FCC_Primary "42000.0"^^xsd:double)
)`,
  },

  step: buildXgoDuckStepExample(),

  scad: buildXgoDuckScadExample(),

  cfd: {
    filename: "TransonicNACA0012.su2",
    title: "SU2 Transonic Compressible Airfoil Euler/RANS Deck",
    description:
      "Compressible flow solver deck and boundary marker specification for a NACA 0012 airfoil at Mach 0.80 and 1.25 deg angle of attack.",
    viewLabel: "Unstructured Airfoil Mesh & Mach Number Field",
    code: `% SU2 Transonic Compressible Flow Configuration
SOLVER= EULER
MATH_PROBLEM= DIRECT
MACH_NUMBER= 0.80
AOA= 1.25
FREESTREAM_PRESSURE= 101325.0
FREESTREAM_TEMPERATURE= 288.15
REF_AREA= 1.0
REF_LENGTH= 1.0
MARKER_EULER= ( airfoil )
MARKER_FAR= ( farfield )
CONV_NUM_METHOD_FLOW= ROE
TIME_DISCRE_FLOW= EULER_IMPLICIT
ITER= 500
MESH_FILENAME= mesh_NACA0012_transonic.su2`,
  },

  fea: {
    filename: "TitaniumCantileverBracket.inp",
    title: "CalculiX / Abaqus 3D Structural Static Stress Deck",
    description:
      "Linear elastic finite-element deck in Ti-6Al-4V with fixed root boundary nodes and a 4.5 kN tip bending load.",
    viewLabel: "3D Finite-Element Mesh & Von Mises Stress Contour",
    code: `*HEADING
Ti-6Al-4V Aerospace Actuator Bracket Static Stress Study
*NODE
1, 0.0, 0.0, 0.0
2, 0.12, 0.0, 0.0
3, 0.12, 0.04, 0.0
4, 0.0, 0.04, 0.0
5, 0.0, 0.0, 0.025
6, 0.12, 0.0, 0.025
7, 0.12, 0.04, 0.025
8, 0.0, 0.04, 0.025
*ELEMENT, TYPE=C3D8, ELSET=EALL
1, 1, 2, 3, 4, 5, 6, 7, 8
*MATERIAL, NAME=TI6AL4V
*ELASTIC
114.0E9, 0.34
*SOLID SECTION, ELSET=EALL, MATERIAL=TI6AL4V
*BOUNDARY
1, 1, 3, 0.0
4, 1, 3, 0.0
5, 1, 3, 0.0
8, 1, 3, 0.0
*STEP
*STATIC
*CLOAD
2, 3, -2250.0
6, 3, -2250.0
*END STEP`,
  },

  usd: buildXgoDuckUsdExample(),

  csv: {
    filename: "BatteryPackDriveCycle.csv",
    title: "EV Battery Pack WLTP Telemetry Time-Series",
    description:
      "Synchronized multi-channel sensor log recording pack bus voltage, discharge current, state of charge, and peak cell temperature.",
    viewLabel: "Multi-Channel Telemetry Trajectory Plot",
    code: `time,voltage_v,current_a,soc_pct,temp_c
0.0,798.4,0.0,92.0,24.2
10.0,784.1,145.0,91.4,25.1
20.0,771.6,230.0,90.3,26.8
30.0,765.2,265.0,88.9,28.9
40.0,779.0,95.0,88.1,30.2
50.0,794.5,-85.0,88.7,30.8
60.0,788.2,60.0,88.3,31.1`,
  },

  c: {
    filename: "FocCurrentLoop.c",
    title: "Embedded C Field-Oriented Control (FOC) PI Regulator",
    description:
      "Deterministic C control law with integral anti-windup clamped to bus voltage limits, scraped and lowered into the DAE arena.",
    viewLabel: "C External Function & DAE Block Interface",
    code: `// Embedded C Discrete PI Current Controller with Anti-Windup
typedef struct {
  double kp;
  double ki;
  double v_max;
  double integral;
} PiController;

double pi_current_step(PiController *ctrl, double i_ref, double i_meas, double dt) {
  double err = i_ref - i_meas;
  double candidate = ctrl->integral + ctrl->ki * err * dt;
  if (candidate > ctrl->v_max) candidate = ctrl->v_max;
  if (candidate < -ctrl->v_max) candidate = -ctrl->v_max;
  ctrl->integral = candidate;

  double v_out = ctrl->kp * err + ctrl->integral;
  if (v_out > ctrl->v_max) return ctrl->v_max;
  if (v_out < -ctrl->v_max) return -ctrl->v_max;
  return v_out;
}`,
  },

  fortran: {
    filename: "ThermalNodeStep.f90",
    title: "Fortran 90 Thermal Node DAE Subroutine",
    description:
      "Legacy scientific Fortran subroutine lowered directly into ModelScript's linear-memory DAE arena for coupled co-simulation.",
    viewLabel: "Fortran Subroutine & State Lowering Flow",
    code: `subroutine thermal_node_step(t_wall, t_fluid, q_solar, c_th, h_conv, dt)
  implicit none
  real(8), intent(inout) :: t_wall
  real(8), intent(in)    :: t_fluid, q_solar, c_th, h_conv, dt
  real(8) :: q_conv, dt_wall_dt

  ! Convective heat transfer and radiative dissipation
  q_conv = h_conv * (t_wall - t_fluid)
  dt_wall_dt = (q_solar - q_conv) / c_th
  t_wall = t_wall + dt_wall_dt * dt
end subroutine thermal_node_step`,
  },

  jsbsim: {
    filename: "MediumAltitudeUav.xml",
    title: "JSBSim 6-DOF Fixed-Wing UAV Flight Dynamics Model",
    description:
      "Aerospace flight dynamics configuration specifying wing geometry, mass balance, landing gear, turboprop thrust, pitch FCS channel, and lift/drag polars.",
    viewLabel: "JSBSim 6-DOF Flight Control & Aero Block Diagram",
    code: `<?xml version="1.0"?>
<fdm_config name="MediumAltitudeUAV" version="2.0" release="PRODUCTION">
  <fileheader>
    <author>ModelScript Aerospace Team</author>
    <description>Medium-Altitude Fixed-Wing UAV 6-DOF Flight Dynamics Model</description>
  </fileheader>
  <metrics>
    <wingarea unit="M2"> 6.40 </wingarea>
    <wingspan unit="M"> 8.50 </wingspan>
    <chord unit="M"> 0.75 </chord>
    <htailarea unit="M2"> 1.15 </htailarea>
    <htailarm unit="M"> 2.60 </htailarm>
    <vtailarea unit="M2"> 0.78 </vtailarea>
    <vtailarm unit="M"> 2.55 </vtailarm>
    <location name="AERORP" unit="M">
      <x> 2.20 </x>
      <y> 0.0 </y>
      <z> 0.0 </z>
    </location>
  </metrics>
  <mass_balance>
    <emptywt unit="KG"> 185.0 </emptywt>
    <location name="CG" unit="M">
      <x> 2.12 </x>
      <y> 0.0 </y>
      <z> 0.0 </z>
    </location>
    <ixx unit="KG*M2"> 94.0 </ixx>
    <iyy unit="KG*M2"> 142.0 </iyy>
    <izz unit="KG*M2"> 218.0 </izz>
    <ixz unit="KG*M2"> 0.0 </ixz>
  </mass_balance>
  <ground_reactions>
    <contact type="BOGEY" name="NOSE">
      <location unit="M"> <x> 0.65 </x> <y> 0.0 </y> <z> -0.68 </z> </location>
      <static_friction> 0.8 </static_friction>
      <dynamic_friction> 0.5 </dynamic_friction>
      <spring_coeff unit="LBS/FT"> 1400.0 </spring_coeff>
      <damping_coeff unit="LBS/FT/SEC"> 450.0 </damping_coeff>
      <steerable> 1 </steerable>
    </contact>
    <contact type="BOGEY" name="MAIN_LEFT">
      <location unit="M"> <x> 2.38 </x> <y> -0.82 </y> <z> -0.68 </z> </location>
      <static_friction> 0.8 </static_friction>
      <dynamic_friction> 0.5 </dynamic_friction>
      <spring_coeff unit="LBS/FT"> 3200.0 </spring_coeff>
      <damping_coeff unit="LBS/FT/SEC"> 950.0 </damping_coeff>
      <brake_group> LEFT </brake_group>
    </contact>
    <contact type="BOGEY" name="MAIN_RIGHT">
      <location unit="M"> <x> 2.38 </x> <y> 0.82 </y> <z> -0.68 </z> </location>
      <static_friction> 0.8 </static_friction>
      <dynamic_friction> 0.5 </dynamic_friction>
      <spring_coeff unit="LBS/FT"> 3200.0 </spring_coeff>
      <damping_coeff unit="LBS/FT/SEC"> 950.0 </damping_coeff>
      <brake_group> RIGHT </brake_group>
    </contact>
  </ground_reactions>
  <propulsion>
    <engine name="UAV_Turboprop">
      <location unit="M"> <x> 0.40 </x> <y> 0.0 </y> <z> 0.0 </z> </location>
      <max_thrust> 220.0 </max_thrust>
    </engine>
  </propulsion>
  <flight_control name="PitchAutopilot">
    <!-- Inputs/outputs reference JSBSim runtime property-tree nodes, not workspace files -->
    <channel name="Pitch">
      <summer name="PitchError">
        <input>ap/theta-cmd-rad</input>
        <input>-attitude/theta-rad</input>
      </summer>
      <pure_gain name="ElevatorGain">
        <input>fcs/pitch-error</input>
        <gain>2.4</gain>
        <output>fcs/elevator-cmd-norm</output>
      </pure_gain>
    </channel>
  </flight_control>
  <aerodynamics>
    <axis name="LIFT">
      <function name="aero/coefficient/CLalpha">
        <product>
          <property>aero/qbar-psf</property>
          <property>metrics/Sw-sqft</property>
          <value> 5.10 </value>
        </product>
      </function>
    </axis>
    <axis name="DRAG">
      <function name="aero/coefficient/CD0">
        <product>
          <property>aero/qbar-psf</property>
          <property>metrics/Sw-sqft</property>
          <value> 0.025 </value>
        </product>
      </function>
    </axis>
    <axis name="PITCH">
      <function name="aero/coefficient/Cmalpha">
        <product>
          <property>aero/qbar-psf</property>
          <property>metrics/Sw-sqft</property>
          <property>metrics/cbarw-ft</property>
          <value> -0.82 </value>
        </product>
      </function>
    </axis>
  </aerodynamics>
</fdm_config>`,
  },

  rocets: {
    filename: "LoxLh2ExpanderCycle.roc",
    title: "NASA ROCETS LOX/LH2 Expander-Cycle Rocket Engine",
    description:
      "Cryogenic liquid rocket engine balance deck coupling LOX/LH2 tanks, geared turbopumps, control valves, expander turbine, and main thrust chamber.",
    viewLabel: "ROCETS Propulsion Cycle P&ID Schematic",
    code: `DECK: ExpanderCycle_RL10_UpperStage
TITLE: "Closed Expander-Cycle LOX/LH2 Upper-Stage Engine"

COMPONENTS:
  LOX_TANK TYPE=TANK TITLE="Cryogenic LOX Tank" X=60 Y=100
    PARAMS: P_OUT=0.28E6, T_OUT=90.0, FLUID=LOX

  LH2_TANK TYPE=TANK TITLE="Cryogenic LH2 Tank" X=60 Y=320
    PARAMS: P_OUT=0.22E6, T_OUT=20.4, FLUID=LH2

  TP_LOX TYPE=PUMP TITLE="LOX Boost/Main Pump" X=240 Y=100
    PARAMS: DELTA_P=5.8E6, ETA=0.74, RHO=1140.0, P_IN=0.28E6, P_VAP=0.10E6, NPSH_R=0.06E6, FLUID=LOX

  TP_LH2 TYPE=PUMP TITLE="Two-Stage LH2 Pump" X=240 Y=320
    PARAMS: DELTA_P=8.4E6, ETA=0.72, RHO=71.0, P_IN=0.22E6, P_VAP=0.08E6, NPSH_R=0.05E6, FLUID=LH2

  COOL_VALVE TYPE=VALVE TITLE="Regenerative Jacket Control Valve" X=420 Y=320
    PARAMS: CV=0.0042, POSITION=0.92, FLUID=LH2

  DRIVE_TURB TYPE=TURBINE TITLE="Gaseous Hydrogen Expander Turbine" X=580 Y=320
    PARAMS: PR=1.55, ETA=0.78, T_IN=225.0, FLUID=LH2

  OX_CTRL_VALVE TYPE=VALVE TITLE="Main Oxidizer Control Valve" X=440 Y=100
    PARAMS: CV=0.0048, POSITION=0.95, FLUID=LOX

  GEAR_SHAFT TYPE=SHAFT TITLE="Geared Turbopump Shaft" X=400 Y=200
    PARAMS: INERTIA=0.045, SPEED_RPM=30500.0, MAX_RPM=38000.0
    S0: SPEED_RPM=30500.0

  MAIN_TCA TYPE=CHAMBER TITLE="Regeneratively Cooled Vacuum Chamber" X=760 Y=200
    PARAMS: PC=4.4E6, PA=1.0E3, MR=5.88, AT=0.0155, EPS=84.0, VC=0.019
    S0: PC=4.4E6

CONNECTIONS:
  LOX_TANK.OUTLET -> TP_LOX.INLET
  LH2_TANK.OUTLET -> TP_LH2.INLET
  TP_LOX.OUTLET -> OX_CTRL_VALVE.INLET
  OX_CTRL_VALVE.OUTLET -> MAIN_TCA.INJ_OX
  TP_LH2.OUTLET -> COOL_VALVE.INLET
  COOL_VALVE.OUTLET -> DRIVE_TURB.INLET
  DRIVE_TURB.OUTLET -> MAIN_TCA.INJ_FUEL
  DRIVE_TURB.SHAFT_OUT -> GEAR_SHAFT.TURBINE_POWER
  GEAR_SHAFT.PUMP_POWER -> TP_LOX.SHAFT_IN
  GEAR_SHAFT.PUMP_POWER -> TP_LH2.SHAFT_IN`,
  },

  ccsds: {
    filename: "EarthObservationLeo.oem",
    title: "CCSDS OEM 2.0 Sun-Synchronous LEO Orbit Ephemeris",
    description:
      "Standard CCSDS Orbit Ephemeris Message with EME2000 inertial position/velocity state vectors and covariance matrix metadata.",
    viewLabel: "3D LEO Orbital Trajectory & Telemetry State Diagram",
    code: `CCSDS_OEM_VERS = 2.0
CREATION_DATE = 2026-06-15T00:00:00
ORIGINATOR = MODELSCRIPT_FLIGHT_DYNAMICS

META_START
OBJECT_NAME = SENTINEL_EO_1
OBJECT_ID = 2026-042A
CENTER_NAME = EARTH
REF_FRAME = EME2000
TIME_SYSTEM = UTC
START_TIME = 2026-06-15T00:00:00.000
STOP_TIME = 2026-06-15T00:15:00.000
META_STOP

2026-06-15T00:00:00.000  7016.000   0.000     0.000   0.000  1.312  7.428
2026-06-15T00:05:00.000  6642.180 388.420  2198.410  -2.468  1.241  7.032
2026-06-15T00:10:00.000  5560.940 735.110  4160.290  -4.672  1.039  5.887
2026-06-15T00:15:00.000  3886.410 998.640  5651.820  -6.351  0.726  4.115`,
  },

  easy5: {
    filename: "ElectroHydraulicFlightActuator.ez5",
    title: "EASY5 Electro-Hydraulic Flight Control Servo Loop",
    description:
      "Multi-rate block schematic coupling a command summing junction, servo valve transfer function, hydraulic cylinder integrator, and LVDT feedback.",
    viewLabel: "EASY5 Control Block Schematic",
    code: `MODEL: ElectroHydraulicActuator
TITLE: "Primary Flight Control Electro-Hydraulic Servo Actuator"

COMPONENTS:
  SUM1 TYPE=GP/SJ TITLE="Cmd Summing" X=80 Y=140
    XP: SGN1=1.0, SGN2=-1.0, K1=1.0, K2=1.0
  GAIN1 TYPE=GP/GA TITLE="Servo Gain" X=230 Y=140
    XP: K=18.5
  VALVE1 TYPE=GP/LA TITLE="Servo Valve" X=380 Y=140
    XP: GAIN=1.25, TAU1=0.0, TAU2=0.008
  CYL1 TYPE=GP/IN TITLE="Actuator Cyl" X=530 Y=140
    XP: GAIN=1.0, S0=0.0
  LVDT1 TYPE=GP/LA TITLE="LVDT Sensor" X=305 Y=270
    XP: GAIN=1.0, TAU1=0.0, TAU2=0.002

CONNECTIONS:
  SUM1.OUT -> GAIN1.IN
  GAIN1.OUT -> VALVE1.IN
  VALVE1.OUT -> CYL1.IN
  CYL1.OUT -> LVDT1.IN
  LVDT1.OUT -> SUM1.IN2`,
  },

  twentysim: {
    filename: "RCBondGraph.sid",
    title: "20-sim RC Bond Graph & SCAP Causality",
    description:
      "Multi-domain Bond Graph connecting an effort source (Se), 1-junction, resistor (R), and capacitor (C) with automated SCAP causality assignment.",
    viewLabel: "Bond Graph & Causal Strokes",
    code: `model RC
  submodels
    Se V (effort = 5);
    OneJunction j1;
    R R1 (r = 10);
    C C1 (c = 0.01);
  connections
    V.p => j1.p;
    j1.p => R1.p;
    j1.p => C1.p;
end RC;`,
  },

  autosar: {
    filename: "TorqueVectoringComposition.arxml",
    title: "AUTOSAR R4.x Torque Vectoring SWC & Virtual Function Bus",
    description:
      "AUTOSAR Classic XML defining Sensor, Controller, and Inverter Actuator Software Components connected across Sender-Receiver ports.",
    viewLabel: "AUTOSAR SWC Composition & Port Topology",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0">
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>ChassisControl</SHORT-NAME>
      <ELEMENTS>
        <SENSOR-ACTUATOR-SW-COMPONENT-TYPE>
          <SHORT-NAME>YawRateSensorSwc</SHORT-NAME>
          <PORTS>
            <P-PORT-PROTOTYPE><SHORT-NAME>YawRateOut</SHORT-NAME></P-PORT-PROTOTYPE>
          </PORTS>
        </SENSOR-ACTUATOR-SW-COMPONENT-TYPE>
        <APPLICATION-SW-COMPONENT-TYPE>
          <SHORT-NAME>TorqueVectoringSwc</SHORT-NAME>
          <PORTS>
            <R-PORT-PROTOTYPE><SHORT-NAME>YawRateIn</SHORT-NAME></R-PORT-PROTOTYPE>
            <P-PORT-PROTOTYPE><SHORT-NAME>RearTorqueSplitOut</SHORT-NAME></P-PORT-PROTOTYPE>
          </PORTS>
        </APPLICATION-SW-COMPONENT-TYPE>
        <SENSOR-ACTUATOR-SW-COMPONENT-TYPE>
          <SHORT-NAME>DualInverterActuatorSwc</SHORT-NAME>
          <PORTS>
            <R-PORT-PROTOTYPE><SHORT-NAME>RearTorqueSplitIn</SHORT-NAME></R-PORT-PROTOTYPE>
          </PORTS>
        </SENSOR-ACTUATOR-SW-COMPONENT-TYPE>
      </ELEMENTS>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>`,
  },

  simulink: {
    filename: "PitchHoldAutopilot.mdl",
    title: "MATLAB Simulink Pitch-Hold Autopilot Block Diagram",
    description:
      "Continuous-time feedback control loop with a step reference, summing junction, PID compensator, airframe short-period transfer function, and scope.",
    viewLabel: "Simulink Signal-Flow Block Diagram",
    code: `Model {
  Name "PitchHoldAutopilot"
  System {
    Name "PitchHoldAutopilot"
    Block {
      BlockType Step
      Name "ThetaRef"
      Position [40, 90, 80, 130]
    }
    Block {
      BlockType Sum
      Name "PitchError"
      Inputs "+-"
      Position [140, 90, 180, 130]
    }
    Block {
      BlockType Gain
      Name "KpGain"
      Gain "4.8"
      Position [240, 90, 290, 130]
    }
    Block {
      BlockType TransferFcn
      Name "AirframeDynamics"
      Numerator "[12.5]"
      Denominator "[1 3.2 14.0]"
      Position [360, 85, 460, 135]
    }
    Block {
      BlockType Scope
      Name "PitchScope"
      Position [530, 90, 570, 130]
    }
    Line {
      SrcBlock "ThetaRef"
      SrcPort 1
      DstBlock "PitchError"
      DstPort 1
    }
    Line {
      SrcBlock "PitchError"
      SrcPort 1
      DstBlock "KpGain"
      DstPort 1
    }
    Line {
      SrcBlock "KpGain"
      SrcPort 1
      DstBlock "AirframeDynamics"
      DstPort 1
    }
    Line {
      SrcBlock "AirframeDynamics"
      SrcPort 1
      DstBlock "PitchScope"
      DstPort 1
    }
    Line {
      SrcBlock "AirframeDynamics"
      SrcPort 1
      DstBlock "PitchError"
      DstPort 2
    }
  }
}`,
  },

  gtsuite: {
    filename: "TurboGdiEngine1D.gtm",
    title: "GT-SUITE 1D Turbocharged Direct-Injection Engine Flowpath",
    description:
      "1D gas-dynamics network coupling ambient intake, centrifugal compressor, charge-air intercooler, intake manifold, cylinder, and exhaust turbine.",
    viewLabel: "GT-SUITE 1D Thermo-Fluid Engine Network",
    code: `# GT-SUITE 1D Turbocharged Engine Gas-Dynamics Model
Object EndEnvironment "AmbientAir" {
  Pressure = 1.01325
  Temperature = 298.15
}
Object Compressor "TurboCompressor" {
  RPM = 115000.0
  PressureRatio = 2.15
  Efficiency = 0.76
}
Object PipeRound "ChargeAirCooler" {
  Diameter = 62.0
  Length = 420.0
  WallTemp = 315.0
}
Object FlowSplit "IntakeManifold" {
  Volume = 3.2
  InitialPressure = 2.10
  InitialTemperature = 322.0
}
Object EngCylinder "Cylinder1" {
  Bore = 82.5
  Stroke = 88.0
  CompressionRatio = 10.5
}
Object Turbine "ExhaustTurbine" {
  PressureRatio = 1.95
  Efficiency = 0.74
}
Link "AmbientAir" -> "TurboCompressor"
Link "TurboCompressor" -> "ChargeAirCooler"
Link "ChargeAirCooler" -> "IntakeManifold"
Link "IntakeManifold" -> "Cylinder1"
Link "Cylinder1" -> "ExhaustTurbine"`,
  },

  opendrive: {
    filename: "HighwayClothoidCurve.xodr",
    title: "ASAM OpenDRIVE 1.7 Highway Alignment & Clothoid Spiral",
    description:
      "Analytical road reference line combining a straight entry tangent, Euler clothoid transition spiral, and constant-radius circular arc.",
    viewLabel: "OpenDRIVE Plan-View Road Geometry & Lanes",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<OpenDRIVE>
  <header revMajor="1" revMinor="7" name="HighwayClothoidSegment" />
  <road name="PrimaryExpressway" length="380.0" id="1" junction="-1">
    <planView>
      <geometry s="0.0" x="0.0" y="0.0" hdg="0.0" length="140.0">
        <line />
      </geometry>
      <geometry s="140.0" x="140.0" y="0.0" hdg="0.0" length="100.0">
        <spiral curvStart="0.0" curvEnd="0.004" />
      </geometry>
      <geometry s="240.0" x="239.6005" y="6.6476" hdg="0.2" length="140.0">
        <arc curvature="0.004" />
      </geometry>
    </planView>
    <lanes>
      <laneSection s="0.0">
        <right>
          <lane id="-1" type="driving" level="false">
            <width sOffset="0.0" a="3.75" b="0.0" c="0.0" d="0.0" />
          </lane>
          <lane id="-2" type="driving" level="false">
            <width sOffset="0.0" a="3.75" b="0.0" c="0.0" d="0.0" />
          </lane>
        </right>
      </laneSection>
    </lanes>
  </road>
</OpenDRIVE>`,
  },

  openscenario: {
    filename: "HighwayCutInSafety.xosc",
    title: "ASAM OpenSCENARIO Highway Cut-In & RSS Safety Check",
    description:
      "Autonomous driving validation scenario where a challenger vehicle executes a lane-change cut-in ahead of the ego vehicle at 30 m/s.",
    viewLabel: "OpenSCENARIO Multi-Actor Maneuver & RSS Envelope",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" description="Highway Cut-In RSS Verification" author="ModelScript" />
  <Entities>
    <ScenarioObject name="Ego">
      <Vehicle name="EgoSedan" vehicleCategory="car" />
    </ScenarioObject>
    <ScenarioObject name="Challenger">
      <Vehicle name="CutInSuv" vehicleCategory="car" />
    </ScenarioObject>
    <ScenarioObject name="LeadTruck">
      <Vehicle name="FreightLiner" vehicleCategory="truck" />
    </ScenarioObject>
  </Entities>
  <Storyboard>
    <Init>
      <Actions>
        <Private entityRef="Ego">
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionTarget><AbsoluteTargetSpeed value="31.0" /></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
      </Actions>
    </Init>
  </Storyboard>
</OpenSCENARIO>`,
  },

  "asam-osi": {
    filename: "HighwayGroundTruth.json",
    title: "ASAM OSI 3.x GroundTruth & SensorView Stream",
    description:
      "ASAM Open Simulation Interface (OSI) ground-truth frame tracking ego vehicle state, lead traffic object kinematics, and lane boundaries.",
    viewLabel: "ASAM OSI GroundTruth & OpenSCENARIO Bridge",
    code: `{
  "version": { "versionMajor": 3, "versionMinor": 5, "versionPatch": 0 },
  "timestamp": { "seconds": 12, "nanos": 500000000 },
  "hostVehicleId": { "value": 1 },
  "movingObject": [
    {
      "id": { "value": 1 },
      "type": "TYPE_VEHICLE",
      "base": {
        "dimension": { "length": 4.72, "width": 1.88, "height": 1.46 },
        "position": { "x": 142.5, "y": -1.75, "z": 0.0 },
        "velocity": { "x": 28.4, "y": 0.0, "z": 0.0 }
      }
    },
    {
      "id": { "value": 42 },
      "type": "TYPE_VEHICLE",
      "base": {
        "dimension": { "length": 8.20, "width": 2.45, "height": 3.10 },
        "position": { "x": 196.0, "y": -1.75, "z": 0.0 },
        "velocity": { "x": 23.1, "y": 0.0, "z": 0.0 }
      }
    }
  ]
}`,
  },

  "can-dbc": {
    filename: "PowertrainBus.dbc",
    title: "Vector CAN / CAN-FD Powertrain Signal Database",
    description:
      "CAN bus specification defining inverter torque command, motor speed, and battery pack telemetry frames for DAE lowering and AUTOSAR export.",
    viewLabel: "CAN DBC Frame Layout & Signal Packing",
    code: `VERSION ""
NS_ :
BS_:

BU_: VCU Inverter BMS

BO_ 256 VCU_TorqueCmd: 8 VCU
 SG_ TargetTorque_Nm : 0|16@1- (0.1,0) [-400|400] "Nm" Inverter
 SG_ DriveEnable : 16|1@1+ (1,0) [0|1] "" Inverter
 SG_ AliveCounter : 24|4@1+ (1,0) [0|15] "" Inverter

BO_ 512 Inverter_Status: 8 Inverter
 SG_ MotorSpeed_rpm : 0|16@1- (1,0) [-18000|18000] "rpm" VCU
 SG_ DCBusVoltage_V : 16|16@1+ (0.1,0) [0|1000] "V" VCU,BMS
 SG_ IGBT_Temp_C : 32|8@1+ (1,-40) [-40|215] "degC" VCU`,
  },

  mcap: {
    filename: "AutonomyDriveLog.mcap.json",
    title: "MCAP / ROS 2 Bag Telemetry & STL Safety Trace",
    description:
      "MCAP binary log manifest defining ROS 2 CDR schemas, odometry channels, and Signal Temporal Logic monitoring targets.",
    viewLabel: "MCAP Channel Schema & STL Monitor Pipeline",
    code: `{
  "profile": "ros2",
  "library": "@modelscript/mcap",
  "schemas": [
    { "id": 1, "name": "nav_msgs/msg/Odometry", "encoding": "ros2msg" },
    { "id": 2, "name": "sensor_msgs/msg/Imu", "encoding": "ros2msg" }
  ],
  "channels": [
    { "id": 1, "topic": "/ego/odom", "messageEncoding": "cdr", "schemaId": 1 },
    { "id": 2, "topic": "/ego/imu", "messageEncoding": "cdr", "schemaId": 2 }
  ],
  "stlContracts": [
    "G_[0,10] (ego_speed <= 35.0)",
    "G_[0,10] (ttc_front >= 1.5)"
  ]
}`,
  },

  mdf4: {
    filename: "DynoCalibrationSweep.mf4.json",
    title: "ASAM MDF4 Vehicle Measurement Channel Group",
    description:
      "ASAM MDF4 measurement configuration capturing high-rate CAN frames, inverter current, and battery thermal channels.",
    viewLabel: "MDF4 Channel Group & CAN Decode Graph",
    code: `{
  "format": "MDF4.1",
  "author": "ModelScript Testbench",
  "channelGroups": [
    {
      "name": "Powertrain_100Hz",
      "timeChannel": "Time_s",
      "channels": [
        { "name": "MotorSpeed_rpm", "unit": "rpm", "dataType": "float64" },
        { "name": "PhaseCurrent_A", "unit": "A", "dataType": "float64" },
        { "name": "PackTemp_C", "unit": "degC", "dataType": "float64" }
      ]
    },
    {
      "name": "CAN_RawFrames",
      "bus": "PowertrainBus.dbc",
      "channels": ["CAN_ID", "CAN_DLC", "CAN_Payload"]
    }
  ]
}`,
  },

  gensys: {
    filename: "HighSpeedPassengerBogie.calc",
    title: "GENSYS High-Speed Railway Vehicle & Bogie Suspension",
    description:
      "Multi-body rail vehicle model with carbody, bolster, bogie frame, two wheelsets, primary/secondary air-spring couplings, and EN 14363 track.",
    viewLabel: "GENSYS Multibody Rail Vehicle Topology",
    code: `# GENSYS High-Speed Passenger Coach Bogie Deck
v_kmh = 250.0
body m_carbody 38000.0 58000.0 1250000.0 1250000.0 0.0 0.0 -1.85
body m_bogie1   2600.0  1800.0    3200.0    4600.0 9.5 0.0 -0.65
wheelset m_axle11 1450.0 820.0 140.0 820.0 1.435 0.46 0.05
wheelset m_axle12 1450.0 820.0 140.0 820.0 1.435 0.46 0.05
bogie b1 m_bogie1 m_axle11 m_axle12
spring k_sec_z m_carbody m_bogie1 0.42e6 0.42e6 0.42e6
damper c_sec_z m_carbody m_bogie1 28.0e3 28.0e3 28.0e3
track tang_track 1.435
speed 69.44
run 0.0 10.0 0.001`,
  },

  simpack: {
    filename: "DoubleWishboneAxle.spck",
    title: "SIMPACK Spatial Multibody Suspension & Wheel Kinematics",
    description:
      "Spatial multibody tree defining chassis, upper/lower control arms, steering knuckle, wheel hub, kinematic joints, and coilover force elements.",
    viewLabel: "SIMPACK Kinematic Tree & Force Element Graph",
    code: `! SIMPACK Multibody Suspension Deck
set k_coil = 36000.0
set c_coil = 2400.0

BODY chassis Chassis_Sprung 420.0 180.0 410.0 460.0
BODY upright Steering_Upright 18.5 0.45 0.45 0.30
BODY wheel_hub Wheel_Hub_Tire 24.0 0.85 1.40 0.85

MARKER m_gnd $inertial 0.0 0.0 0.0
MARKER m_chassis chassis 0.0 0.0 0.45
MARKER m_upright upright 0.0 0.72 0.35
MARKER m_hub wheel_hub 0.0 0.78 0.35

JOINT j_heave prismatic m_gnd m_chassis 50.0 10.0
JOINT j_wishbone revolute m_chassis m_upright
JOINT j_spindle revolute m_upright m_hub

FORCE coilover m_chassis m_upright 0 0 k_coil 0 0 c_coil`,
  },

  pscad: {
    filename: "SyriaBadiaSolarIbr.pscx",
    title: "PSCAD 50 Hz Syrian Badia 460 MVA Solar PV + GFM BESS & National 400/230 kV Reconstruction Grid",
    description:
      "50 Hz EMT post-war reconstruction study complementing SyriaGrid400kV: three 120 MVA GFL solar PV parks (360 MVA), 100 MVA GFM virtual-inertia BESS, LCL harmonic filters, parallel 33/400 kV MPTs, MOV surge arresters, 145 km Homs double-circuit to Aleppo 230 kV, 165 km Adraa/Deir Ali CCGT & Jordan 400 kV tie-line, 190 km Deir ez-Zor radial corridor with timed 3-phase fault, and dual CSMF LVRT/droop control loops.",
    viewLabel: "PSCAD 50 Hz Syria IBR Reconstruction EMT Schematic & LVRT Control",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<project name="SyriaBadiaSolarIbr" version="5.0.0" type="normal">
  <param name="time_step" value="40.0"/>
  <param name="time_duration" value="0.40"/>
  <param name="start_type" value="0"/>
  <param name="f_base" value="50.0"/>
  <hierarchy>
    <call name="Main" link="10001"/>
  </hierarchy>
  <definitions>
    <definition name="Main" type="module">
      <schematic>
        <Sticky id="S_HDR1" x="40" y="20" w="790" h="38">SYRIAN BADIA 360 MVA SOLAR PV (GFL) + 100 MVA BESS (GFM)</Sticky>
        <Sticky id="S_HDR2" x="854" y="20" w="610" h="38">PALMYRA 33/400 kV COLLECTOR &amp; N-1 SUBSTATION</Sticky>
        <Sticky id="S_HDR3" x="1488" y="20" w="472" h="38">400 kV CORRIDORS (HOMS, ADRAA &amp; DEIR EZ-ZOR)</Sticky>
        <Sticky id="S_HDR4" x="1984" y="20" w="600" h="38">400/230 kV GRID, CCGT INERTIA &amp; JORDAN TIE</Sticky>
        <Sticky id="S_HDR5" x="40" y="815" w="2544" h="38">CSMF DUAL CONTROL: 50 Hz SRF-PLL SOLAR LVRT + GFM VIRTUAL-INERTIA DROOP + EMT TELEMETRY</Sticky>

        <!-- Feeder 1: Palmyra North Solar PV Park (120 MVA, GFL) -->
        <User classid="UserCmp" defn="master:photovoltaic_source" id="PV_NORTH" x="110" y="140" orient="0">
          <param name="Name" value="PV_North_120MVA"/>
          <param name="V" value="1.5"/>
          <param name="MVA" value="120.0"/>
          <param name="f" value="50.0"/>
          <param name="Gref" value="1000.0"/>
          <param name="Tref" value="42.0"/>
          <param name="R" value="0.015"/>
          <param name="L" value="0.0002"/>
          <port name="out" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:vsc_pwm" id="VSC_PV1" x="245" y="140" orient="0">
          <param name="Name" value="VSC_PV_North_GFL"/>
          <param name="Sbase" value="120.0"/>
          <param name="MVA" value="120.0"/>
          <param name="Vbase" value="0.69"/>
          <param name="Vac" value="0.69"/>
          <param name="Vdc" value="1.5"/>
          <param name="Fsw" value="2500.0"/>
          <param name="fc" value="2500.0"/>
          <param name="Mode" value="GFL"/>
          <port name="ac_out" kind="electrical" dim="3" pos="[36, 0]"/>
          <port name="dc_in" kind="electrical" dim="3" pos="[-36, 0]"/>
          <port name="ctrl_in" kind="signal" dim="1" pos="[0, 30]"/>
        </User>
        <Bus name="PV1_0p69kV" id="B_PV1" x="315" y="140" length="60" vbase="0.69"/>
        <User classid="UserCmp" defn="master:capacitor" id="CAP_F1" x="345" y="215" orient="0">
          <param name="Name" value="LCL_Cap_PV1"/>
          <param name="R" value="0.04"/>
          <param name="C" value="0.0012"/>
          <port name="p1" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:inductor" id="L_F1" x="455" y="140" orient="0">
          <param name="Name" value="LCL_Choke_PV1"/>
          <param name="R" value="0.002"/>
          <param name="L" value="0.00022"/>
          <port name="p1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:xfmr-3p2w" id="T_PV1" x="590" y="140" orient="0">
          <param name="Name" value="PadMount_PV1_33kV"/>
          <param name="Tmva" value="135.0"/>
          <param name="V1" value="0.69"/>
          <param name="V2" value="33.0"/>
          <param name="Xl" value="0.06"/>
          <param name="YD1" value="1"/>
          <param name="YD2" value="0"/>
          <port name="p1" kind="electrical" dim="3" pos="[-54, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:breaker3" id="CB_PV1" x="725" y="140" orient="0">
          <param name="Name" value="CB_PV_North_33kV"/>
          <param name="Rclosed" value="0.002"/>
          <param name="Ropen" value="1.0e6"/>
          <param name="Status" value="closed"/>
          <port name="N1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="N2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>

        <!-- Feeder 2: Badia East Solar PV Park (120 MVA, GFL) -->
        <User classid="UserCmp" defn="master:photovoltaic_source" id="PV_EAST" x="110" y="300" orient="0">
          <param name="Name" value="PV_East_120MVA"/>
          <param name="V" value="1.5"/>
          <param name="MVA" value="120.0"/>
          <param name="f" value="50.0"/>
          <param name="Gref" value="1000.0"/>
          <param name="Tref" value="42.0"/>
          <param name="R" value="0.015"/>
          <param name="L" value="0.0002"/>
          <port name="out" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:vsc_pwm" id="VSC_PV2" x="245" y="300" orient="0">
          <param name="Name" value="VSC_PV_East_GFL"/>
          <param name="Sbase" value="120.0"/>
          <param name="MVA" value="120.0"/>
          <param name="Vbase" value="0.69"/>
          <param name="Vac" value="0.69"/>
          <param name="Vdc" value="1.5"/>
          <param name="Fsw" value="2500.0"/>
          <param name="fc" value="2500.0"/>
          <param name="Mode" value="GFL"/>
          <port name="ac_out" kind="electrical" dim="3" pos="[36, 0]"/>
          <port name="dc_in" kind="electrical" dim="3" pos="[-36, 0]"/>
          <port name="ctrl_in" kind="signal" dim="1" pos="[0, 30]"/>
        </User>
        <Bus name="PV2_0p69kV" id="B_PV2" x="315" y="300" length="60" vbase="0.69"/>
        <User classid="UserCmp" defn="master:capacitor" id="CAP_F2" x="345" y="375" orient="0">
          <param name="Name" value="LCL_Cap_PV2"/>
          <param name="R" value="0.04"/>
          <param name="C" value="0.0012"/>
          <port name="p1" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:inductor" id="L_F2" x="455" y="300" orient="0">
          <param name="Name" value="LCL_Choke_PV2"/>
          <param name="R" value="0.002"/>
          <param name="L" value="0.00022"/>
          <port name="p1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:xfmr-3p2w" id="T_PV2" x="590" y="300" orient="0">
          <param name="Name" value="PadMount_PV2_33kV"/>
          <param name="Tmva" value="135.0"/>
          <param name="V1" value="0.69"/>
          <param name="V2" value="33.0"/>
          <param name="Xl" value="0.06"/>
          <param name="YD1" value="1"/>
          <param name="YD2" value="0"/>
          <port name="p1" kind="electrical" dim="3" pos="[-54, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:breaker3" id="CB_PV2" x="725" y="300" orient="0">
          <param name="Name" value="CB_PV_East_33kV"/>
          <param name="Rclosed" value="0.002"/>
          <param name="Ropen" value="1.0e6"/>
          <param name="Status" value="closed"/>
          <port name="N1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="N2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>

        <!-- Feeder 3: Badia South Solar PV Park (120 MVA, GFL) -->
        <User classid="UserCmp" defn="master:photovoltaic_source" id="PV_SOUTH" x="110" y="460" orient="0">
          <param name="Name" value="PV_South_120MVA"/>
          <param name="V" value="1.5"/>
          <param name="MVA" value="120.0"/>
          <param name="f" value="50.0"/>
          <param name="Gref" value="1000.0"/>
          <param name="Tref" value="42.0"/>
          <param name="R" value="0.015"/>
          <param name="L" value="0.0002"/>
          <port name="out" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:vsc_pwm" id="VSC_PV3" x="245" y="460" orient="0">
          <param name="Name" value="VSC_PV_South_GFL"/>
          <param name="Sbase" value="120.0"/>
          <param name="MVA" value="120.0"/>
          <param name="Vbase" value="0.69"/>
          <param name="Vac" value="0.69"/>
          <param name="Vdc" value="1.5"/>
          <param name="Fsw" value="2500.0"/>
          <param name="fc" value="2500.0"/>
          <param name="Mode" value="GFL"/>
          <port name="ac_out" kind="electrical" dim="3" pos="[36, 0]"/>
          <port name="dc_in" kind="electrical" dim="3" pos="[-36, 0]"/>
          <port name="ctrl_in" kind="signal" dim="1" pos="[0, 30]"/>
        </User>
        <Bus name="PV3_0p69kV" id="B_PV3" x="315" y="460" length="60" vbase="0.69"/>
        <User classid="UserCmp" defn="master:capacitor" id="CAP_F3" x="345" y="535" orient="0">
          <param name="Name" value="LCL_Cap_PV3"/>
          <param name="R" value="0.04"/>
          <param name="C" value="0.0012"/>
          <port name="p1" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:inductor" id="L_F3" x="455" y="460" orient="0">
          <param name="Name" value="LCL_Choke_PV3"/>
          <param name="R" value="0.002"/>
          <param name="L" value="0.00022"/>
          <port name="p1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:xfmr-3p2w" id="T_PV3" x="590" y="460" orient="0">
          <param name="Name" value="PadMount_PV3_33kV"/>
          <param name="Tmva" value="135.0"/>
          <param name="V1" value="0.69"/>
          <param name="V2" value="33.0"/>
          <param name="Xl" value="0.06"/>
          <param name="YD1" value="1"/>
          <param name="YD2" value="0"/>
          <port name="p1" kind="electrical" dim="3" pos="[-54, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:breaker3" id="CB_PV3" x="725" y="460" orient="0">
          <param name="Name" value="CB_PV_South_33kV"/>
          <param name="Rclosed" value="0.002"/>
          <param name="Ropen" value="1.0e6"/>
          <param name="Status" value="closed"/>
          <port name="N1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="N2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>

        <!-- Feeder 4: Palmyra Grid-Forming BESS Stabilizer (100 MVA, GFM) -->
        <User classid="UserCmp" defn="master:battery" id="BAT_BESS" x="110" y="620" orient="0">
          <param name="Name" value="BESS_LiFePO4_100MVA"/>
          <param name="Enom" value="1.5"/>
          <param name="Qrated" value="68000.0"/>
          <param name="SOCint" value="84.0"/>
          <param name="loss" value="0.007"/>
          <port name="out" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:vsc_pwm" id="VSC_BESS" x="245" y="620" orient="0">
          <param name="Name" value="VSC_BESS_100MVA_GFM"/>
          <param name="Sbase" value="100.0"/>
          <param name="MVA" value="100.0"/>
          <param name="Vbase" value="0.69"/>
          <param name="Vac" value="0.69"/>
          <param name="Vdc" value="1.5"/>
          <param name="Fsw" value="2500.0"/>
          <param name="fc" value="2500.0"/>
          <param name="Mode" value="GFM"/>
          <port name="ac_out" kind="electrical" dim="3" pos="[36, 0]"/>
          <port name="dc_in" kind="electrical" dim="3" pos="[-36, 0]"/>
          <port name="ctrl_in" kind="signal" dim="1" pos="[0, 30]"/>
        </User>
        <Bus name="BESS_0p69kV" id="B_BESS" x="315" y="620" length="60" vbase="0.69"/>
        <User classid="UserCmp" defn="master:capacitor" id="CAP_FBESS" x="345" y="695" orient="0">
          <param name="Name" value="LCL_Cap_BESS"/>
          <param name="R" value="0.05"/>
          <param name="C" value="0.0010"/>
          <port name="p1" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:inductor" id="L_FBESS" x="455" y="620" orient="0">
          <param name="Name" value="LCL_Choke_BESS"/>
          <param name="R" value="0.002"/>
          <param name="L" value="0.00025"/>
          <port name="p1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:xfmr-3p2w" id="T_BESS" x="590" y="620" orient="0">
          <param name="Name" value="PadMount_BESS_33kV"/>
          <param name="Tmva" value="110.0"/>
          <param name="V1" value="0.69"/>
          <param name="V2" value="33.0"/>
          <param name="Xl" value="0.055"/>
          <param name="YD1" value="1"/>
          <param name="YD2" value="0"/>
          <port name="p1" kind="electrical" dim="3" pos="[-54, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:breaker3" id="CB_BESS" x="725" y="620" orient="0">
          <param name="Name" value="CB_BESS_33kV"/>
          <param name="Rclosed" value="0.002"/>
          <param name="Ropen" value="1.0e6"/>
          <param name="Status" value="closed"/>
          <port name="N1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="N2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>

        <!-- Palmyra 33/400 kV Collector & N-1 Step-Up Substation -->
        <Bus name="Palmyra_Collector_33kV" id="B_COL33" x="860" y="100" h="550" vbase="33.0"/>
        <User classid="UserCmp" defn="master:capacitor" id="CAP_COL33" x="795" y="720" orient="0">
          <param name="Name" value="ShuntCap_33kV_18MVAR"/>
          <param name="R" value="0.5"/>
          <param name="C" value="0.000052"/>
          <port name="p1" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:fixed_load" id="LD_AUX" x="915" y="720" orient="0">
          <param name="Name" value="PlantAux_5p5MW"/>
          <param name="PO" value="5.5"/>
          <param name="QO" value="1.6"/>
          <param name="VBO" value="33.0"/>
          <param name="FR" value="50.0"/>
          <port name="N" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:xfmr-3p2w" id="T_MPT1" x="1015" y="230" orient="0">
          <param name="Name" value="MPT1_33_400kV_260MVA"/>
          <param name="Tmva" value="260.0"/>
          <param name="V1" value="33.0"/>
          <param name="V2" value="400.0"/>
          <param name="Xl" value="0.105"/>
          <param name="YD1" value="1"/>
          <param name="YD2" value="0"/>
          <port name="p1" kind="electrical" dim="3" pos="[-54, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:xfmr-3p2w" id="T_MPT2" x="1015" y="470" orient="0">
          <param name="Name" value="MPT2_33_400kV_260MVA"/>
          <param name="Tmva" value="260.0"/>
          <param name="V1" value="33.0"/>
          <param name="V2" value="400.0"/>
          <param name="Xl" value="0.105"/>
          <param name="YD1" value="1"/>
          <param name="YD2" value="0"/>
          <port name="p1" kind="electrical" dim="3" pos="[-54, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>

        <Bus name="Palmyra_POI_400kV" id="B_PALMYRA" x="1160" y="100" h="530" vbase="400.0"/>
        <User classid="UserCmp" defn="master:inductor" id="L_SHUNT_PAL" x="1035" y="720" orient="0">
          <param name="Name" value="ShuntReactor_400kV"/>
          <param name="R" value="5.0"/>
          <param name="L" value="2.2"/>
          <port name="p1" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:voltmeter" id="VM_POI" x="1160" y="720" orient="0">
          <param name="Name" value="V_POI_400kV"/>
          <port name="N1" kind="electrical" dim="3" pos="[0, -18]"/>
          <port name="out" kind="signal" dim="1" pos="[0, 22]"/>
        </User>
        <User classid="UserCmp" defn="master:arrester" id="MOV_PAL" x="1285" y="720" orient="0">
          <param name="Name" value="MOV_Palmyra_400kV"/>
          <param name="Vref" value="460.0"/>
          <port name="p1" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:fixed_load" id="LD_PAL" x="1410" y="720" orient="0">
          <param name="Name" value="Palmyra_Town_35MW"/>
          <param name="PO" value="35.0"/>
          <param name="QO" value="10.0"/>
          <param name="VBO" value="400.0"/>
          <param name="FR" value="50.0"/>
          <port name="N" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:multimeter" id="MM_POI" x="1310" y="350" orient="0">
          <param name="Name" value="POI_Meter_400kV"/>
          <port name="N1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="N2" kind="electrical" dim="3" pos="[18, 0]"/>
          <port name="P" kind="signal" dim="1" pos="[0, -22]"/>
          <port name="Q" kind="signal" dim="1" pos="[0, 22]"/>
        </User>
        <Bus name="Palmyra_Switchyard_400kV" id="B_PAL_OUT" x="1460" y="100" h="530" vbase="400.0"/>

        <!-- 400 kV Corridors: Homs Double-Circuit (145 km), Adraa-Damascus (165 km), Deir ez-Zor (190 km) -->
        <User classid="UserCmp" defn="master:breaker3" id="CB_HOMS1" x="1580" y="140" orient="0">
          <param name="Name" value="CB_Homs_Ckt1"/>
          <param name="Rclosed" value="0.002"/>
          <param name="Ropen" value="1.0e6"/>
          <param name="Status" value="closed"/>
          <port name="N1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="N2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:tline_3p" id="TL_HOMS1" x="1780" y="140" orient="0">
          <param name="Name" value="Palmyra_Homs_400kV_L1"/>
          <param name="Length" value="145.0"/>
          <param name="R" value="0.028"/>
          <param name="L" value="0.00098"/>
          <param name="C" value="1.22e-8"/>
          <port name="in" kind="electrical" dim="3" pos="[-40, 0]"/>
          <port name="out" kind="electrical" dim="3" pos="[40, 0]"/>
        </User>

        <User classid="UserCmp" defn="master:breaker3" id="CB_HOMS2" x="1580" y="270" orient="0">
          <param name="Name" value="CB_Homs_Ckt2"/>
          <param name="Rclosed" value="0.002"/>
          <param name="Ropen" value="1.0e6"/>
          <param name="Status" value="closed"/>
          <port name="N1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="N2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:tline_3p" id="TL_HOMS2" x="1780" y="270" orient="0">
          <param name="Name" value="Palmyra_Homs_400kV_L2"/>
          <param name="Length" value="145.0"/>
          <param name="R" value="0.028"/>
          <param name="L" value="0.00098"/>
          <param name="C" value="1.22e-8"/>
          <port name="in" kind="electrical" dim="3" pos="[-40, 0]"/>
          <port name="out" kind="electrical" dim="3" pos="[40, 0]"/>
        </User>

        <User classid="UserCmp" defn="master:breaker3" id="CB_ADRAA" x="1580" y="440" orient="0">
          <param name="Name" value="CB_Adraa_Corridor"/>
          <param name="Rclosed" value="0.002"/>
          <param name="Ropen" value="1.0e6"/>
          <param name="Status" value="closed"/>
          <port name="N1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="N2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:tline_3p" id="TL_ADRAA" x="1780" y="440" orient="0">
          <param name="Name" value="Palmyra_Adraa_400kV"/>
          <param name="Length" value="165.0"/>
          <param name="R" value="0.029"/>
          <param name="L" value="0.00101"/>
          <param name="C" value="1.19e-8"/>
          <port name="in" kind="electrical" dim="3" pos="[-40, 0]"/>
          <port name="out" kind="electrical" dim="3" pos="[40, 0]"/>
        </User>

        <User classid="UserCmp" defn="master:breaker3" id="CB_DEZ" x="1580" y="615" orient="0">
          <param name="Name" value="CB_DeirZor_Line"/>
          <param name="Rclosed" value="0.002"/>
          <param name="Ropen" value="1.0e6"/>
          <param name="Topen" value="0.240"/>
          <param name="Status" value="closed"/>
          <port name="N1" kind="electrical" dim="3" pos="[-18, 0]"/>
          <port name="N2" kind="electrical" dim="3" pos="[18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:tline_3p" id="TL_DEZ" x="1780" y="615" orient="0">
          <param name="Name" value="Palmyra_DeirZor_400kV"/>
          <param name="Length" value="190.0"/>
          <param name="R" value="0.031"/>
          <param name="L" value="0.00105"/>
          <param name="C" value="1.15e-8"/>
          <port name="in" kind="electrical" dim="3" pos="[-40, 0]"/>
          <port name="out" kind="electrical" dim="3" pos="[40, 0]"/>
        </User>

        <!-- Recovering Homs-Hama-Aleppo 400/230 kV Axis & Baniyas Inertia -->
        <Bus name="Homs_400kV" id="B_HOMS" x="1980" y="110" h="215" vbase="400.0"/>
        <User classid="UserCmp" defn="master:source_3" id="SRC_HOMS_W" x="2130" y="140" orient="0">
          <param name="Name" value="Western_Syria_Grid"/>
          <param name="V" value="400.0"/>
          <param name="MVA" value="700.0"/>
          <param name="f" value="50.0"/>
          <param name="X_R" value="8.0"/>
          <port name="N" kind="electrical" dim="3" pos="[-36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:sync_machine" id="GEN_BANIYAS" x="2130" y="225" orient="0">
          <param name="Name" value="Baniyas_Thermal_220MVA"/>
          <param name="V" value="400.0"/>
          <param name="MVA" value="220.0"/>
          <param name="f" value="50.0"/>
          <param name="Xd" value="1.85"/>
          <param name="Xq" value="1.75"/>
          <param name="Xd_p" value="0.32"/>
          <param name="Xq_p" value="0.58"/>
          <param name="Xd_pp" value="0.21"/>
          <param name="Xq_pp" value="0.26"/>
          <param name="H" value="3.6"/>
          <param name="D" value="2.0"/>
          <param name="Pm" value="0.72"/>
          <param name="Ef" value="1.12"/>
          <port name="term" kind="electrical" dim="3" pos="[-36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:fixed_load" id="LD_HOMS" x="2040" y="375" orient="0">
          <param name="Name" value="Homs_Industrial_160MW"/>
          <param name="PO" value="160.0"/>
          <param name="QO" value="45.0"/>
          <param name="VBO" value="400.0"/>
          <param name="FR" value="50.0"/>
          <port name="N" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:xfmr-3p2w" id="T_HOMS_230" x="2140" y="305" orient="0">
          <param name="Name" value="Homs_Auto_400_230kV"/>
          <param name="Tmva" value="350.0"/>
          <param name="V1" value="400.0"/>
          <param name="V2" value="230.0"/>
          <param name="Xl" value="0.08"/>
          <param name="YD1" value="0"/>
          <param name="YD2" value="0"/>
          <port name="p1" kind="electrical" dim="3" pos="[-54, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <Bus name="Homs_230kV" id="B_HOMS230" x="2225" y="305" length="60" vbase="230.0"/>
        <User classid="UserCmp" defn="master:fixed_load" id="LD_HAMA" x="2255" y="375" orient="0">
          <param name="Name" value="Hama_Load_95MW"/>
          <param name="PO" value="95.0"/>
          <param name="QO" value="28.0"/>
          <param name="VBO" value="230.0"/>
          <param name="FR" value="50.0"/>
          <port name="N" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:tline_3p" id="TL_ALEPPO" x="2385" y="305" orient="0">
          <param name="Name" value="Hama_Aleppo_230kV"/>
          <param name="Length" value="110.0"/>
          <param name="R" value="0.036"/>
          <param name="L" value="0.00110"/>
          <param name="C" value="1.08e-8"/>
          <port name="in" kind="electrical" dim="3" pos="[-40, 0]"/>
          <port name="out" kind="electrical" dim="3" pos="[40, 0]"/>
        </User>
        <Bus name="Aleppo_230kV" id="B_ALEPPO230" x="2475" y="305" length="60" vbase="230.0"/>
        <User classid="UserCmp" defn="master:fixed_load" id="LD_ALEPPO" x="2505" y="375" orient="0">
          <param name="Name" value="Aleppo_Urban_210MW"/>
          <param name="PO" value="210.0"/>
          <param name="QO" value="65.0"/>
          <param name="VBO" value="230.0"/>
          <param name="FR" value="50.0"/>
          <port name="N" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>

        <!-- Adraa-Damascus Terminal, Deir Ali CCGT & Jordan 400 kV Cross-Border Tie-Line -->
        <Bus name="Adraa_400kV" id="B_ADRAA" x="1980" y="420" h="100" vbase="400.0"/>
        <User classid="UserCmp" defn="master:sync_machine" id="GEN_DEIRALI" x="2130" y="445" orient="0">
          <param name="Name" value="DeirAli_CCGT_320MVA"/>
          <param name="V" value="400.0"/>
          <param name="MVA" value="320.0"/>
          <param name="f" value="50.0"/>
          <param name="Xd" value="1.80"/>
          <param name="Xq" value="1.70"/>
          <param name="Xd_p" value="0.30"/>
          <param name="Xq_p" value="0.55"/>
          <param name="Xd_pp" value="0.20"/>
          <param name="Xq_pp" value="0.25"/>
          <param name="H" value="4.2"/>
          <param name="D" value="2.2"/>
          <param name="Pm" value="0.78"/>
          <param name="Ef" value="1.15"/>
          <port name="term" kind="electrical" dim="3" pos="[-36, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:fixed_load" id="LD_DAMASCUS" x="2040" y="545" orient="0">
          <param name="Name" value="Damascus_Adraa_240MW"/>
          <param name="PO" value="240.0"/>
          <param name="QO" value="75.0"/>
          <param name="VBO" value="400.0"/>
          <param name="FR" value="50.0"/>
          <port name="N" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:tline_3p" id="TL_JORDAN" x="2240" y="505" orient="0">
          <param name="Name" value="Amman_North_Tie_130km"/>
          <param name="Length" value="130.0"/>
          <param name="R" value="0.027"/>
          <param name="L" value="0.00097"/>
          <param name="C" value="1.23e-8"/>
          <port name="in" kind="electrical" dim="3" pos="[-40, 0]"/>
          <port name="out" kind="electrical" dim="3" pos="[40, 0]"/>
        </User>
        <Bus name="Amman_North_400kV" id="B_AMMAN" x="2330" y="505" length="60" vbase="400.0"/>
        <User classid="UserCmp" defn="master:source_3" id="SRC_JORDAN" x="2500" y="505" orient="0">
          <param name="Name" value="Jordan_NEPCO_400kV"/>
          <param name="V" value="400.0"/>
          <param name="MVA" value="600.0"/>
          <param name="f" value="50.0"/>
          <param name="X_R" value="10.0"/>
          <port name="N" kind="electrical" dim="3" pos="[-36, 0]"/>
        </User>

        <!-- Deir ez-Zor 400/230 kV Terminal & Timed 3-Phase Fault -->
        <Bus name="DeirZor_400kV" id="B_DEZ" x="1980" y="595" h="100" vbase="400.0"/>
        <User classid="UserCmp" defn="master:tpflt" id="FLT_DEZ" x="1855" y="740" orient="0">
          <param name="Name" value="DeirZor_3Ph_Fault"/>
          <param name="RON" value="0.05"/>
          <param name="TF" value="0.12"/>
          <param name="DF" value="0.12"/>
          <port name="N" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:arrester" id="MOV_DEZ" x="1980" y="740" orient="0">
          <param name="Name" value="MOV_DeirZor_400kV"/>
          <param name="Vref" value="460.0"/>
          <port name="p1" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>
        <User classid="UserCmp" defn="master:voltmeter" id="VM_DEZ" x="2105" y="740" orient="0">
          <param name="Name" value="V_DeirZor_400kV"/>
          <port name="N1" kind="electrical" dim="3" pos="[0, -18]"/>
          <port name="out" kind="signal" dim="1" pos="[0, 22]"/>
        </User>
        <User classid="UserCmp" defn="master:xfmr-3p2w" id="T_DEZ_230" x="2140" y="635" orient="0">
          <param name="Name" value="DeirZor_Auto_400_230kV"/>
          <param name="Tmva" value="200.0"/>
          <param name="V1" value="400.0"/>
          <param name="V2" value="230.0"/>
          <param name="Xl" value="0.09"/>
          <param name="YD1" value="0"/>
          <param name="YD2" value="0"/>
          <port name="p1" kind="electrical" dim="3" pos="[-54, 0]"/>
          <port name="p2" kind="electrical" dim="3" pos="[36, 0]"/>
        </User>
        <Bus name="DeirZor_230kV" id="B_DEZ230" x="2225" y="635" length="60" vbase="230.0"/>
        <User classid="UserCmp" defn="master:fixed_load" id="LD_DEZ" x="2385" y="675" orient="0">
          <param name="Name" value="DeirZor_Euphrates_85MW"/>
          <param name="PO" value="85.0"/>
          <param name="QO" value="25.0"/>
          <param name="VBO" value="230.0"/>
          <param name="FR" value="50.0"/>
          <port name="N" kind="electrical" dim="3" pos="[0, -18]"/>
        </User>

        <!-- CSMF Dual Control Loops: GFL Solar LVRT & GFM BESS Virtual-Inertia Droop -->
        <User classid="UserCmp" defn="master:pll" id="PLL_POI" x="1080" y="915" orient="0">
          <param name="Name" value="SRF_PLL_50Hz"/>
          <param name="F0" value="50.0"/>
          <param name="Kp" value="16.0"/>
          <param name="Ki" value="120.0"/>
          <port name="v_in" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="theta_out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:Zpi_ctlr" id="PI_LVRT_Q" x="905" y="915" orient="0">
          <param name="Name" value="Solar_LVRT_PI"/>
          <param name="Kp" value="2.2"/>
          <param name="Ti" value="0.025"/>
          <param name="Ymax" value="1.15"/>
          <param name="Ymin" value="-1.15"/>
          <port name="in" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:leadlag" id="LEADLAG_LVRT" x="730" y="915" orient="0">
          <param name="Name" value="LVRT_PhaseLead"/>
          <param name="G" value="1.0"/>
          <param name="T1" value="0.06"/>
          <param name="T2" value="0.02"/>
          <port name="in" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:gain" id="GAIN_LVRT" x="555" y="915" orient="0">
          <param name="Name" value="LVRT_Kq_1p8"/>
          <param name="G" value="1.8"/>
          <port name="in" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:limit" id="LIM_PV" x="380" y="915" orient="0">
          <param name="Name" value="Solar_Imax_1p1pu"/>
          <param name="Max" value="1.10"/>
          <param name="Min" value="-1.10"/>
          <port name="in" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>

        <User classid="UserCmp" defn="master:const" id="REF_DROOP" x="1255" y="1045" orient="0">
          <param name="Name" value="Qref_Zero_pu"/>
          <param name="Value" value="0.0"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:sumjct" id="SUM_DROOP" x="1080" y="1045" orient="0">
          <param name="Name" value="GFM_Q_Err"/>
          <port name="in1" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="in2" kind="signal" dim="1" pos="[0, -18]"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:realpole" id="POLE_INERTIA" x="905" y="1045" orient="0">
          <param name="Name" value="VirtInertia_80ms"/>
          <param name="G" value="1.0"/>
          <param name="T" value="0.08"/>
          <port name="in" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:Zpi_ctlr" id="PI_GFM_V" x="730" y="1045" orient="0">
          <param name="Name" value="GFM_Droop_PI"/>
          <param name="Kp" value="1.8"/>
          <param name="Ti" value="0.030"/>
          <param name="Ymax" value="1.25"/>
          <param name="Ymin" value="-1.25"/>
          <port name="in" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:ratelimit" id="RLIM_BESS" x="555" y="1045" orient="0">
          <param name="Name" value="BESS_Ramp_5pu_s"/>
          <param name="IR" value="5.0"/>
          <param name="DR" value="5.0"/>
          <port name="in" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:limit" id="LIM_BESS" x="380" y="1045" orient="0">
          <param name="Name" value="BESS_Imax_1p15pu"/>
          <param name="Max" value="1.15"/>
          <param name="Min" value="-1.15"/>
          <port name="in" kind="signal" dim="1" pos="[18, 0]"/>
          <port name="out" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>

        <!-- Frequency Estimator & EMT Output Plot Channels (PGB) -->
        <User classid="UserCmp" defn="master:freq-meas" id="FREQ_POI" x="1510" y="945" orient="0">
          <param name="Name" value="Freq_Palmyra_50Hz"/>
          <param name="F0" value="50.0"/>
          <port name="in" kind="signal" dim="1" pos="[-18, 0]"/>
          <port name="out" kind="signal" dim="1" pos="[18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:pgb" id="PGB1" x="1760" y="885" orient="0">
          <param name="Name" value="V_Palmyra_400kV_pu"/>
          <port name="in" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:pgb" id="PGB2" x="1760" y="945" orient="0">
          <param name="Name" value="Freq_Palmyra_Hz"/>
          <port name="in" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:pgb" id="PGB3" x="1760" y="1005" orient="0">
          <param name="Name" value="P_Palmyra_Export_MW"/>
          <port name="in" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:pgb" id="PGB4" x="1760" y="1065" orient="0">
          <param name="Name" value="I_Solar_LVRT_pu"/>
          <port name="in" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:pgb" id="PGB5" x="1760" y="1125" orient="0">
          <param name="Name" value="Q_BESS_GFM_pu"/>
          <port name="in" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>
        <User classid="UserCmp" defn="master:pgb" id="PGB6" x="2155" y="885" orient="0">
          <param name="Name" value="V_DeirZor_Fault_pu"/>
          <port name="in" kind="signal" dim="1" pos="[-18, 0]"/>
        </User>

        <!-- Electrical Wires: Feeder 1 (Palmyra North Solar PV) -->
        <Wire><vertex x="146" y="140"/><vertex x="209" y="140"/></Wire>
        <Wire><vertex x="281" y="140"/><vertex x="315" y="140"/></Wire>
        <Wire><vertex x="345" y="140"/><vertex x="345" y="197"/></Wire>
        <Wire><vertex x="375" y="140"/><vertex x="437" y="140"/></Wire>
        <Wire><vertex x="473" y="140"/><vertex x="536" y="140"/></Wire>
        <Wire><vertex x="626" y="140"/><vertex x="707" y="140"/></Wire>
        <Wire><vertex x="743" y="140"/><vertex x="860" y="140"/></Wire>

        <!-- Electrical Wires: Feeder 2 (Badia East Solar PV) -->
        <Wire><vertex x="146" y="300"/><vertex x="209" y="300"/></Wire>
        <Wire><vertex x="281" y="300"/><vertex x="315" y="300"/></Wire>
        <Wire><vertex x="345" y="300"/><vertex x="345" y="357"/></Wire>
        <Wire><vertex x="375" y="300"/><vertex x="437" y="300"/></Wire>
        <Wire><vertex x="473" y="300"/><vertex x="536" y="300"/></Wire>
        <Wire><vertex x="626" y="300"/><vertex x="707" y="300"/></Wire>
        <Wire><vertex x="743" y="300"/><vertex x="860" y="300"/></Wire>

        <!-- Electrical Wires: Feeder 3 (Badia South Solar PV) -->
        <Wire><vertex x="146" y="460"/><vertex x="209" y="460"/></Wire>
        <Wire><vertex x="281" y="460"/><vertex x="315" y="460"/></Wire>
        <Wire><vertex x="345" y="460"/><vertex x="345" y="517"/></Wire>
        <Wire><vertex x="375" y="460"/><vertex x="437" y="460"/></Wire>
        <Wire><vertex x="473" y="460"/><vertex x="536" y="460"/></Wire>
        <Wire><vertex x="626" y="460"/><vertex x="707" y="460"/></Wire>
        <Wire><vertex x="743" y="460"/><vertex x="860" y="460"/></Wire>

        <!-- Electrical Wires: Feeder 4 (Palmyra GFM BESS) -->
        <Wire><vertex x="146" y="620"/><vertex x="209" y="620"/></Wire>
        <Wire><vertex x="281" y="620"/><vertex x="315" y="620"/></Wire>
        <Wire><vertex x="345" y="620"/><vertex x="345" y="677"/></Wire>
        <Wire><vertex x="375" y="620"/><vertex x="437" y="620"/></Wire>
        <Wire><vertex x="473" y="620"/><vertex x="536" y="620"/></Wire>
        <Wire><vertex x="626" y="620"/><vertex x="707" y="620"/></Wire>
        <Wire><vertex x="743" y="620"/><vertex x="860" y="620"/></Wire>

        <!-- Electrical Wires: Palmyra 33/400 kV Substation -->
        <Wire><vertex x="860" y="640"/><vertex x="795" y="640"/><vertex x="795" y="702"/></Wire>
        <Wire><vertex x="860" y="650"/><vertex x="915" y="650"/><vertex x="915" y="702"/></Wire>
        <Wire><vertex x="860" y="230"/><vertex x="961" y="230"/></Wire>
        <Wire><vertex x="1051" y="230"/><vertex x="1160" y="230"/></Wire>
        <Wire><vertex x="860" y="470"/><vertex x="961" y="470"/></Wire>
        <Wire><vertex x="1051" y="470"/><vertex x="1160" y="470"/></Wire>
        <Wire><vertex x="1160" y="600"/><vertex x="1035" y="600"/><vertex x="1035" y="702"/></Wire>
        <Wire><vertex x="1160" y="630"/><vertex x="1160" y="702"/></Wire>
        <Wire><vertex x="1160" y="612"/><vertex x="1285" y="612"/><vertex x="1285" y="702"/></Wire>
        <Wire><vertex x="1160" y="624"/><vertex x="1410" y="624"/><vertex x="1410" y="702"/></Wire>
        <Wire><vertex x="1160" y="350"/><vertex x="1292" y="350"/></Wire>
        <Wire><vertex x="1328" y="350"/><vertex x="1460" y="350"/></Wire>

        <!-- Electrical Wires: 400 kV Corridors -->
        <Wire><vertex x="1460" y="140"/><vertex x="1562" y="140"/></Wire>
        <Wire><vertex x="1598" y="140"/><vertex x="1740" y="140"/></Wire>
        <Wire><vertex x="1820" y="140"/><vertex x="1980" y="140"/></Wire>
        <Wire><vertex x="1460" y="270"/><vertex x="1562" y="270"/></Wire>
        <Wire><vertex x="1598" y="270"/><vertex x="1740" y="270"/></Wire>
        <Wire><vertex x="1820" y="270"/><vertex x="1980" y="270"/></Wire>
        <Wire><vertex x="1460" y="440"/><vertex x="1562" y="440"/></Wire>
        <Wire><vertex x="1598" y="440"/><vertex x="1740" y="440"/></Wire>
        <Wire><vertex x="1820" y="440"/><vertex x="1980" y="440"/></Wire>
        <Wire><vertex x="1460" y="615"/><vertex x="1562" y="615"/></Wire>
        <Wire><vertex x="1598" y="615"/><vertex x="1740" y="615"/></Wire>
        <Wire><vertex x="1820" y="615"/><vertex x="1980" y="615"/></Wire>

        <!-- Electrical Wires: Homs-Hama-Aleppo Axis -->
        <Wire><vertex x="1980" y="140"/><vertex x="2094" y="140"/></Wire>
        <Wire><vertex x="1980" y="225"/><vertex x="2094" y="225"/></Wire>
        <Wire><vertex x="1980" y="325"/><vertex x="2040" y="325"/><vertex x="2040" y="357"/></Wire>
        <Wire><vertex x="1980" y="305"/><vertex x="2086" y="305"/></Wire>
        <Wire><vertex x="2176" y="305"/><vertex x="2225" y="305"/></Wire>
        <Wire><vertex x="2255" y="305"/><vertex x="2255" y="357"/></Wire>
        <Wire><vertex x="2285" y="305"/><vertex x="2345" y="305"/></Wire>
        <Wire><vertex x="2425" y="305"/><vertex x="2475" y="305"/></Wire>
        <Wire><vertex x="2505" y="305"/><vertex x="2505" y="357"/></Wire>

        <!-- Electrical Wires: Adraa-Deir Ali-Jordan Tie -->
        <Wire><vertex x="1980" y="445"/><vertex x="2094" y="445"/></Wire>
        <Wire><vertex x="1980" y="515"/><vertex x="2040" y="515"/><vertex x="2040" y="527"/></Wire>
        <Wire><vertex x="1980" y="505"/><vertex x="2200" y="505"/></Wire>
        <Wire><vertex x="2280" y="505"/><vertex x="2330" y="505"/></Wire>
        <Wire><vertex x="2390" y="505"/><vertex x="2464" y="505"/></Wire>

        <!-- Electrical Wires: Deir ez-Zor & Fault -->
        <Wire><vertex x="1980" y="675"/><vertex x="1855" y="675"/><vertex x="1855" y="722"/></Wire>
        <Wire><vertex x="1980" y="695"/><vertex x="1980" y="722"/></Wire>
        <Wire><vertex x="1980" y="685"/><vertex x="2105" y="685"/><vertex x="2105" y="722"/></Wire>
        <Wire><vertex x="1980" y="635"/><vertex x="2086" y="635"/></Wire>
        <Wire><vertex x="2176" y="635"/><vertex x="2225" y="635"/></Wire>
        <Wire><vertex x="2285" y="635"/><vertex x="2385" y="635"/><vertex x="2385" y="657"/></Wire>

        <!-- Control Wires: GFL Solar LVRT Loop -->
        <Wire><vertex x="1160" y="742"/><vertex x="1160" y="915"/><vertex x="1098" y="915"/></Wire>
        <Wire><vertex x="1062" y="915"/><vertex x="923" y="915"/></Wire>
        <Wire><vertex x="887" y="915"/><vertex x="748" y="915"/></Wire>
        <Wire><vertex x="712" y="915"/><vertex x="573" y="915"/></Wire>
        <Wire><vertex x="537" y="915"/><vertex x="398" y="915"/></Wire>
        <Wire><vertex x="362" y="915"/><vertex x="45" y="915"/><vertex x="45" y="170"/><vertex x="245" y="170"/></Wire>
        <Wire><vertex x="45" y="330"/><vertex x="245" y="330"/></Wire>
        <Wire><vertex x="45" y="490"/><vertex x="245" y="490"/></Wire>

        <!-- Control Wires: GFM BESS Virtual-Inertia Droop Loop -->
        <Wire><vertex x="1237" y="1045"/><vertex x="1098" y="1045"/></Wire>
        <Wire><vertex x="1310" y="372"/><vertex x="1310" y="395"/><vertex x="1355" y="395"/><vertex x="1355" y="985"/><vertex x="1080" y="985"/><vertex x="1080" y="1027"/></Wire>
        <Wire><vertex x="1062" y="1045"/><vertex x="923" y="1045"/></Wire>
        <Wire><vertex x="887" y="1045"/><vertex x="748" y="1045"/></Wire>
        <Wire><vertex x="712" y="1045"/><vertex x="573" y="1045"/></Wire>
        <Wire><vertex x="537" y="1045"/><vertex x="398" y="1045"/></Wire>
        <Wire><vertex x="362" y="1045"/><vertex x="245" y="1045"/><vertex x="245" y="650"/></Wire>

        <!-- Control Wires: Frequency Estimator & EMT Telemetry (PGB1..PGB6) -->
        <Wire><vertex x="1160" y="915"/><vertex x="1415" y="915"/><vertex x="1415" y="945"/><vertex x="1492" y="945"/></Wire>
        <Wire><vertex x="1415" y="915"/><vertex x="1415" y="885"/><vertex x="1742" y="885"/></Wire>
        <Wire><vertex x="1528" y="945"/><vertex x="1742" y="945"/></Wire>
        <Wire><vertex x="1310" y="328"/><vertex x="1310" y="305"/><vertex x="1375" y="305"/><vertex x="1375" y="1005"/><vertex x="1742" y="1005"/></Wire>
        <Wire><vertex x="537" y="915"/><vertex x="537" y="965"/><vertex x="1395" y="965"/><vertex x="1395" y="1065"/><vertex x="1742" y="1065"/></Wire>
        <Wire><vertex x="362" y="1045"/><vertex x="362" y="1125"/><vertex x="1742" y="1125"/></Wire>
        <Wire><vertex x="2105" y="762"/><vertex x="2105" y="885"/><vertex x="2137" y="885"/></Wire>
      </schematic>
    </definition>
  </definitions>
</project>`,
    companionFiles: [
      {
        filename: "SyriaGrid400kV.raw",
        langSlug: "psse",
        code: SYRIA_GRID_400KV_RAW,
      },
      {
        filename: "SyriaReconstructionStudy.sysml",
        langSlug: "sysml2",
        code: `package SyriaReconstructionStudy {
  private import ScalarValues::*;

  part def PalmyraSolarBessPlant {
    attribute nominalFreqHz : Real = 50.0;
    attribute solarPvMva : Real = 360.0;
    attribute gfmBessMva : Real = 100.0;
    attribute totalIbrMva : Real = 460.0;
    attribute poiVoltageKv : Real = 400.0;
    attribute movVrefKv : Real = 460.0;
    attribute minScrRatio : Real = 2.0;
    attribute maxThdPercent : Real = 2.5;
    attribute faultClearingSec : Real = 0.12;
  }

  part def SyriaBackboneGrid {
    attribute nominalFreqHz : Real = 50.0;
    attribute vMinLimitPu : Real = 0.90;
    attribute vMaxLimitPu : Real = 1.10;
    attribute deirAliInertiaSec : Real = 4.2;
    attribute baniyasInertiaSec : Real = 3.6;
  }

  requirement def VoltageBoundsReq {
    doc /* National 400/230 kV backbone steady-state bus voltages shall remain within 0.90 to 1.10 pu. */
    subject grid : SyriaBackboneGrid;
    require constraint { grid.vMinLimitPu >= 0.90 }
    require constraint { grid.vMaxLimitPu <= 1.10 }
  }

  requirement def WeakGridScrReq {
    doc /* Palmyra 400 kV POI shall maintain SCR >= 1.5 with 100 MVA GFM BESS virtual inertia support. */
    subject plant : PalmyraSolarBessPlant;
    require constraint { plant.minScrRatio >= 1.5 }
    require constraint { plant.gfmBessMva >= 80.0 }
  }

  requirement def SurgeProtectionBilReq {
    doc /* 400 kV MOV surge arresters shall be rated >= 460 kV for fault-clearing TOV coordination. */
    subject plant : PalmyraSolarBessPlant;
    require constraint { plant.movVrefKv >= 460.0 }
  }

  requirement def HarmonicQualityReq {
    doc /* IEEE 519 total harmonic distortion at the 400 kV POI shall stay <= 2.5% via LCL filters. */
    subject plant : PalmyraSolarBessPlant;
    require constraint { plant.maxThdPercent <= 2.5 }
  }

  satisfy VoltageBoundsReq by SyriaBackboneGrid;
  satisfy WeakGridScrReq by PalmyraSolarBessPlant;
  satisfy SurgeProtectionBilReq by PalmyraSolarBessPlant;
  satisfy HarmonicQualityReq by PalmyraSolarBessPlant;

  verification def SyriaIbrInterconnectionStudy {
    objective interconnectionComplianceObjective {
      doc /* Verify 50 Hz Syrian Badia 460 MVA Solar+BESS integration against weak-grid EMT and steady-state contracts. */
    }
    verify VoltageBoundsReq;
    verify WeakGridScrReq;
    verify SurgeProtectionBilReq;
    verify HarmonicQualityReq;
  }
}`,
      },
      {
        filename: "ReconstructionReport.md",
        langSlug: "markdown",
        code: `# Syrian National Grid Reconstruction — IBR Interconnection Study Report

**System:** Palmyra / Syrian Badia Hybrid Solar PV + Grid-Forming BESS (**{{ SyriaReconstructionStudy.PalmyraSolarBessPlant.totalIbrMva }} MVA** total @ **{{ SyriaReconstructionStudy.PalmyraSolarBessPlant.nominalFreqHz }} Hz**)  
**Corridors:** Palmyra 400 kV POI → Homs–Hama–Aleppo (145 km D/C + 110 km 230 kV) · Adraa–Damascus–Amman Tie (165 km + 130 km) · Deir ez-Zor (190 km)

---

## 1. Plant & Grid Design Parameters (from SysML v2 Specification)

| Parameter | Value | Units |
| :--- | :--- | :--- |
| Solar PV Generation (3 × 120 MVA GFL) | {{ SyriaReconstructionStudy.PalmyraSolarBessPlant.solarPvMva }} | MVA |
| Grid-Forming BESS Stabilizer (GFM) | {{ SyriaReconstructionStudy.PalmyraSolarBessPlant.gfmBessMva }} | MVA |
| Total IBR Plant Capacity | {{ SyriaReconstructionStudy.PalmyraSolarBessPlant.totalIbrMva }} | MVA |
| Point of Interconnection (POI) | {{ SyriaReconstructionStudy.PalmyraSolarBessPlant.poiVoltageKv }} | kV |
| 400 kV MOV Arrester Reference Voltage | {{ SyriaReconstructionStudy.PalmyraSolarBessPlant.movVrefKv }} | kV |
| Target Minimum Short-Circuit Ratio (SCR) | {{ SyriaReconstructionStudy.PalmyraSolarBessPlant.minScrRatio }} | — |
| POI Harmonic THD Limit (IEEE 519) | {{ SyriaReconstructionStudy.PalmyraSolarBessPlant.maxThdPercent }} | % |

---

## 2. National 400/230 kV Steady-State Power Flow (PSS/E Solver)

| Metric | Live Solver Result |
| :--- | :--- |
| Solution Status | **{{ psse.converged }}** ({{ psse.iterations }} iterations) |
| Modeled Buses / Branches / Generators | {{ psse.buses }} buses · {{ psse.branches }} branches · {{ psse.generators }} generators |
| Total Generation / Load | {{ psse.totalGenMw }} MW / {{ psse.totalLoadMw }} MW |
| Transmission Active Losses | {{ psse.totalLossMw }} MW |
| Voltage Envelope (Min / Max) | {{ psse.vMinPu }} pu ({{ psse.vMinBus }}) / {{ psse.vMaxPu }} pu |
| Peak Branch Thermal Loading | {{ psse.maxLoadingPct }} % |
| N-1 Contingency Screening | **{{ psse.n1Status }}** ({{ psse.n1Violations }} violations across {{ psse.n1Total }} contingencies) |

::diagram{model="SyriaGrid400kV.raw"}

---

## 3. Microsecond EMT Fault Ride-Through & Compliance (PSCAD Solver)

| Metric | Live Solver Result |
| :--- | :--- |
| Schematic Scale | {{ pscad.components }} components · {{ pscad.buses }} buses · {{ pscad.wires }} wires |
| Simulation Configuration | {{ pscad.nominalHz }} Hz · Δt = {{ pscad.timeStepUs }} µs · T = {{ pscad.durationSec }} s |
| Pre-Flight Linter Gate | {{ pscad.lintErrors }} errors · {{ pscad.lintWarnings }} warnings |
| EMT Run Status | **{{ pscad.simStatus }}** ({{ pscad.simSteps }} steps in {{ pscad.simMs }} ms) |
| IEEE 2800 Fault Ride-Through | **{{ pscad.ieee2800Status }}** ({{ pscad.ieee2800Summary }}) |
| IEEE 519 POI Harmonic Distortion | {{ pscad.thdPercent }} % THD (limit ≤ {{ pscad.ieee519LimitPct }} % — **{{ pscad.ieee519Status }}**) |
| MOV Surge Arrester Energy Dissipation | {{ pscad.movEnergyKj }} kJ |
| Non-Finite Signal Count | {{ pscad.nonFiniteSignals }} |

::diagram{model="SyriaBadiaSolarIbr.pscx"}

---

## 4. Grid-Code & Contract Verification Matrix

::requirements{target="SyriaReconstructionStudy"}
`,
      },
    ],
  },

  psse: {
    filename: "SyriaGrid400kV.raw",
    title: "PSS/E v35 Syrian 400/230 kV National Grid + Cross-Border Interconnections (Synthetic)",
    description:
      "Approximate synthetic 50 Hz 400/230 kV national transmission backbone derived from GeoJSON substation coordinates, featuring N-1 redundant Jordan/Turkey/Lebanon cross-border tie-lines, parallel 400/230 kV autotransformers, and companion @modelscript/psse-std-lib 50 Hz dynamic models.",
    viewLabel: "PSS/E Geographic Single-Line Power Flow Diagram, Heatmap & Transient Stability",
    code: SYRIA_GRID_400KV_RAW,
    companionFiles: [
      {
        filename: "SyriaGrid400kV.dyr",
        langSlug: "psse",
        code: `// @modelscript/psse-std-lib IEEE 50 Hz Dynamic Models for SyriaGrid400kV.raw
101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 10.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /
101 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
101 'TGOV1'  1  0.05 0.50 1.05 0.10 1.0 3.0 0.0 /
103 'GENROU' 1  6.20 0.035 0.55 0.050 4.80 10.0 1.80 1.70 0.26 0.46 0.19 0.13 0.10 0.32 /
103 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
103 'TGOV1'  1  0.05 0.48 1.05 0.10 1.0 2.8 0.0 /
104 'GENROU' 1  6.00 0.035 0.55 0.050 4.50 10.0 1.80 1.70 0.26 0.46 0.19 0.13 0.10 0.32 /
104 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
104 'TGOV1'  1  0.05 0.48 1.05 0.10 1.0 2.8 0.0 /
107 'GENROU' 1  6.10 0.035 0.55 0.050 4.60 10.0 1.80 1.70 0.26 0.46 0.19 0.13 0.10 0.32 /
107 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
107 'TGOV1'  1  0.05 0.48 1.05 0.10 1.0 2.8 0.0 /
211 'GENROU' 1  6.40 0.035 0.58 0.052 5.00 10.0 1.82 1.72 0.25 0.45 0.18 0.12 0.10 0.34 /
211 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
211 'TGOV1'  1  0.05 0.50 1.05 0.10 1.0 3.0 0.0 /
214 'GENROU' 1  5.50 0.040 0.50 0.050 3.80 10.0 1.40 1.20 0.30 0.55 0.22 0.15 0.12 0.30 /
214 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
214 'TGOV1'  1  0.06 0.55 1.05 0.12 1.0 3.2 0.0 /
218 'GENROU' 1  5.20 0.040 0.50 0.050 3.20 10.0 1.75 1.65 0.28 0.48 0.19 0.13 0.10 0.30 /
218 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
218 'TGOV1'  1  0.05 0.45 1.05 0.10 1.0 2.6 0.0 /
301 'GENROU' 1  6.50 0.035 0.60 0.055 6.00 10.0 1.80 1.70 0.25 0.45 0.18 0.12 0.10 0.35 /
301 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
301 'TGOV1'  1  0.05 0.50 1.05 0.10 1.0 3.0 0.0 /
401 'GENROU' 1  7.00 0.035 0.60 0.055 8.00 10.0 1.80 1.70 0.25 0.45 0.18 0.12 0.10 0.35 /
401 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
401 'TGOV1'  1  0.05 0.50 1.05 0.10 1.0 3.0 0.0 /`,
      },
    ],
  },

  cgmes: {
    filename: "EntsoeInterconnector380kV.xml",
    title: "ENTSO-E CGMES v2.4.15 380/220 kV Substation & Tie-Line Exchange",
    description:
      "IEC 61970-600-2 Common Grid Model Exchange Standard RDF/XML profile defining Substations, VoltageLevels, TopologicalNodes, SynchronousMachines, PowerTransformers, and ACLineSegments.",
    viewLabel: "CGMES Node-Breaker & Bus-Branch Substation Schematic",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
         xmlns:cim="http://iec.ch/TC57/2013/CIM-schema-cim16#">
  <cim:Substation rdf:ID="Sub_Alpha">
    <cim:IdentifiedObject.name>Substation_Alpha_380kV</cim:IdentifiedObject.name>
  </cim:Substation>
  <cim:BaseVoltage rdf:ID="BV_380">
    <cim:IdentifiedObject.name>380 kV</cim:IdentifiedObject.name>
    <cim:BaseVoltage.nominalVoltage>380.0</cim:BaseVoltage.nominalVoltage>
  </cim:BaseVoltage>
  <cim:VoltageLevel rdf:ID="VL_380">
    <cim:IdentifiedObject.name>Alpha_380kV</cim:IdentifiedObject.name>
    <cim:VoltageLevel.Substation rdf:resource="#Sub_Alpha"/>
    <cim:VoltageLevel.BaseVoltage rdf:resource="#BV_380"/>
  </cim:VoltageLevel>
  <cim:TopologicalNode rdf:ID="TN_Alpha_380">
    <cim:IdentifiedObject.name>Bus_Alpha_380</cim:IdentifiedObject.name>
    <cim:TopologicalNode.ConnectivityNodeContainer rdf:resource="#VL_380"/>
  </cim:TopologicalNode>
  <cim:TopologicalNode rdf:ID="TN_Beta_380">
    <cim:IdentifiedObject.name>Bus_Beta_380</cim:IdentifiedObject.name>
    <cim:TopologicalNode.ConnectivityNodeContainer rdf:resource="#VL_380"/>
  </cim:TopologicalNode>
  <cim:SynchronousMachine rdf:ID="Gen_Nuclear_1">
    <cim:IdentifiedObject.name>NuclearUnit_1200MW</cim:IdentifiedObject.name>
    <cim:RotatingMachine.ratedS>1350.0</cim:RotatingMachine.ratedS>
    <cim:RotatingMachine.p>-1150.0</cim:RotatingMachine.p>
    <cim:RotatingMachine.q>-220.0</cim:RotatingMachine.q>
  </cim:SynchronousMachine>
  <cim:ACLineSegment rdf:ID="Line_Alpha_Beta_1">
    <cim:IdentifiedObject.name>TieLine_Alpha_Beta_380kV</cim:IdentifiedObject.name>
    <cim:Conductor.length>84.5</cim:Conductor.length>
    <cim:ACLineSegment.r>1.85</cim:ACLineSegment.r>
    <cim:ACLineSegment.x>24.60</cim:ACLineSegment.x>
    <cim:ACLineSegment.bch>0.000315</cim:ACLineSegment.bch>
  </cim:ACLineSegment>
  <cim:EnergyConsumer rdf:ID="Load_Metro_Beta">
    <cim:IdentifiedObject.name>MetroHub_Beta_Load</cim:IdentifiedObject.name>
    <cim:EnergyConsumer.p>820.0</cim:EnergyConsumer.p>
    <cim:EnergyConsumer.q>195.0</cim:EnergyConsumer.q>
  </cim:EnergyConsumer>
</rdf:RDF>`,
  },

  opendss: {
    filename: "SolarDistributionFeeder.dss",
    title: "OpenDSS 12.47 kV Unbalanced Distribution Feeder & PV DER",
    description:
      "Three-phase distribution circuit with substation step-down transformer, distribution lines, commercial load, and grid-tied PV inverter.",
    viewLabel: "OpenDSS Multi-Phase Feeder Topology",
    code: `Clear
New Circuit.Substation12kV basekv=115.0 pu=1.02 phases=3 bus1=SubHV
New Transformer.SubXfmr Phases=3 Windings=2 XHL=7.5
~ wdg=1 bus=SubHV conn=Delta kv=115.0 kva=10000
~ wdg=2 bus=FeederHead conn=Wye kv=12.47 kva=10000
New Line.Trunk1 Phases=3 Bus1=FeederHead Bus2=MidBus R1=0.18 X1=0.39 Length=2.2 units=km
New Line.Lateral1 Phases=3 Bus1=MidBus Bus2=SolarBus R1=0.24 X1=0.44 Length=1.4 units=km
New Load.IndustrialPark Phases=3 Bus1=MidBus kV=12.47 kW=2400 kvar=850 Model=1
New PVSystem.SolarFarm1 Phases=3 Bus1=SolarBus kV=12.47 kVA=1800 Pmpp=1650 irradiance=0.95
Solve`,
  },

  olga: {
    filename: "DeepwaterSubseaTieback.genkey",
    title: "OLGA Deepwater Multiphase Flowline & Steel Catenary Riser",
    description:
      "Transient gas-condensate-water flow assurance deck modeling seabed terrain slugging, riser base lift, topside choke, and separator.",
    viewLabel: "OLGA Multiphase Flowline & Riser Schematic",
    code: `! OLGA Deepwater Subsea Tieback & Riser Flow Assurance Case
CASE TITLE = "Deepwater Subsea Tieback & Catenary Riser"
INTEGRATION DTSTART = 0.05, TEND = 3600.0
FLOWPATH NAME = "SEABED_FLOWLINE"
PIPE LABEL = "SEABED_PIPE", LENGTH = 6500.0, DIAMETER = 0.3048, ELEVATION = -1120.0, ROUGHNESS = 4.5E-5
PIPE LABEL = "CATENARY_RISER", LENGTH = 1700.0, DIAMETER = 0.3048, ELEVATION = 1075.0, ROUGHNESS = 4.5E-5
SOURCE NAME = "WELLHEAD_A", FLOWPATH = "SEABED_FLOWLINE", TOTALMASSRATE = 42.5, TEMPERATURE = 358.15, WATERCUT = 0.22
VALVE NAME = "TOPSIDE_CHOKE", FLOWPATH = "SEABED_FLOWLINE", OPENING = 0.68, CD = 0.84
CONTROLLER NAME = "SLUG_CTRL", TYPE = PID, FLOWPATH = "SEABED_FLOWLINE", VALVE = "TOPSIDE_CHOKE", SETPOINT = 35.0E5, KP = 0.5, KI = 0.05
NODE NAME = "WELLHEAD_IN", TYPE = TERMINAL, FLOWPATH = "SEABED_FLOWLINE", BOUNDARYPOSITION = 0.0, MASSRATE = 42.5, PRESSURE = 165.0E5, TEMPERATURE = 358.15
NODE NAME = "SEPARATOR_IN", TYPE = PRESSURE, FLOWPATH = "SEABED_FLOWLINE", BOUNDARYPOSITION = 1.0, PRESSURE = 35.0E5, TEMPERATURE = 308.15`,
  },

  lps: {
    filename: "TranscontinentalGasMainline.tgn",
    title: "PipelineStudio High-Pressure Gas Transmission & Compressor Station",
    description:
      "Steady-state and transient natural gas hydraulics deck with receipt supply, centrifugal compressor station, and city-gate delivery.",
    viewLabel: "PipelineStudio Hydraulics & Compressor Schematic",
    code: `# PipelineStudio (TGNET) Natural Gas Transmission Mainline
CASE TranscontinentalGasMainline TITLE "Transcontinental 36-Inch Gas Mainline"
SIMULATION TGNET
COMPOSITION CH4 0.925 C2H6 0.042 C3H8 0.013 CO2 0.012 N2 0.008

SUPPLY N_Inlet ELEVATION 120m PRESSURE 62bar MAOP 85bar
JUNCTION N_CompSuc ELEVATION 185m MAOP 85bar
JUNCTION N_CompDis ELEVATION 185m MAOP 85bar
DELIVERY N_CityGate ELEVATION 95m FLOW 105.0 MINP 48bar MAOP 85bar

PIPE Mainline_Seg1 FROM N_Inlet TO N_CompSuc LENGTH 68km DIAMETER 914.4mm ROUGHNESS 0.000018 MAOP 85bar
COMPRESSOR CS01_Boost FROM N_CompSuc TO N_CompDis POWER 14500000 RATIO 1.42 EFF 0.84 SETPOINT 82bar
PIPE Mainline_Seg2 FROM N_CompDis TO N_CityGate LENGTH 92km DIAMETER 914.4mm ROUGHNESS 0.000018 MAOP 85bar
INTEGRATION START 0 END 86400 DT 60 EOS AGA8`,
  },

  eclipse: {
    filename: "FiveSpotWaterflood.data",
    title: "ECLIPSE 100 Black-Oil Reservoir Stratigraphy & Waterflood",
    description:
      "Three-dimensional 5-layer sandstone reservoir model with Gas-Oil and Oil-Water contacts, water injector INJ-1, and producer PROD-1.",
    viewLabel: "ECLIPSE Subsurface X-Z Stratigraphy & Well Completions",
    code: `-- ECLIPSE 100 Black-Oil Reservoir Simulation Deck
RUNSPEC
TITLE
  North Sea Fault-Block Waterflood Model
/
DIMENS
  12 12 5 /
OIL
WATER
GAS
METRIC

GRID
DX
  720*100.0 /
DY
  720*100.0 /
DZ
  144*12.0 144*15.0 144*18.0 144*15.0 144*14.0 /
TOPS
  144*2150.0 /
PORO
  720*0.21 /
PERMX
  720*285.0 /

SOLUTION
EQUIL
  2180.0 265.0 2205.0 0.0 2168.0 0.0 1 1 0 /

SCHEDULE
WELSPECS
  'INJ-1'  'G1'  2  2  2210.0  'WATER' /
  'PROD-1' 'G1' 11 11  2175.0  'OIL'   /
/
COMPDAT
  'INJ-1'   2  2  4  5  'OPEN'  1  0.0  0.216 /
  'PROD-1' 11 11  2  3  'OPEN'  1  0.0  0.216 /
/
END`,
  },

  relap5: {
    filename: "PwrPrimaryCoolantLoop.inp",
    title: "RELAP5-3D Pressurized Water Reactor Primary Coolant Loop",
    description:
      "Coupled six-equation two-fluid thermal-hydraulics and point reactor kinetics deck for a PWR core, hot leg, U-tube steam generator, and RCP.",
    viewLabel: "RELAP5 Nuclear Reactor Nodalization Diagram",
    code: `* RELAP5-3D PWR Primary Loop & Point Kinetics Deck
0000100 new transnt
0000105 5.0 20.0
0000201 20.0 1.0e-4 0.02 3 10 100
* Hydrodynamic Components
1000000 reactor-core pipe
1000101 0.42 3.65 0.0 0.0 90.0 0.0 4.5e-5 0.0 00
1001201 003 15.5e6 582.0 0.0 0.0 0.0
1100000 hot-leg branch
1100101 0.74 6.20 0.0 0.0 0.0 0.0 4.5e-5 0.0 00
1101201 003 15.4e6 598.0 0.0 0.0 0.0
1200000 steam-gen pipe
1200101 1.15 9.80 0.0 0.0 -90.0 0.0 4.5e-5 0.0 00
1201201 003 15.2e6 566.0 0.0 0.0 0.0
1300000 coolant-pump pump
1300101 0.68 2.10 0.0 0.0 0.0 0.0 0.0 0.0 00
1301201 003 15.6e6 565.0 0.0 0.0 0.0
* Point Reactor Kinetics
3000000 point-kinetics
3000001 0 3411.0e6 0.0065 1.8e-5`,
  },

  sima: {
    filename: "SparFloatingWindTurbine.sima",
    title: "SIMA / RIFLEX 15 MW Floating Offshore Wind Catenary Mooring",
    description:
      "Coupled aero-hydro-servo-elastic marine task defining JONSWAP irregular waves, spar floater hydrodynamics, and a 3-line chain-polyester mooring spread.",
    viewLabel: "SIMA Catenary Riser & Mooring Profile",
    code: `# SIMA / RIFLEX Coupled Floating Offshore Wind Task
Task SparWindTurbine15MW {
  Environment {
    Hs = 6.2
    Tp = 11.8
    Gamma = 3.3
    CurrentSpeed = 0.85
    WindSpeed = 14.2
    WaterDepth = 320.0
  }
  Body SparFloater {
    Mass = 1.42e7
    Draft = 110.0
    COB = [0.0, 0.0, -52.0]
    COG = [0.0, 0.0, -78.5]
  }
  MooringLine Line1_Upwind {
    Fairlead = [-5.2, 0.0, -70.0]
    Anchor = [-820.0, 0.0, -320.0]
    Length = 885.0
    SubmergedWeight = 1180.0
    EA = 1.15e9
  }
}`,
  },

  spice: {
    filename: "RcClampingLowPassFilter.cir",
    title: "SPICE Passive Two-Stage RC Low-Pass Filter & Clamping Diode",
    description:
      "Passive analog circuit netlist combining a sinusoidal voltage source, two-stage RC low-pass filter network, PN junction clamping diode, and transient directive.",
    viewLabel: "SPICE Analog Circuit Schematic",
    code: `* Second-Order RC Low-Pass Filter with Clamping Diode
V1 in 0 SIN(0 5.0 1k)
R1 in n1 1.5k
C1 n1 0 47n
R2 n1 out 2.2k
C2 out 0 22n
D1 out 0 DMOD
.model DMOD D(Is=2.52n Rs=0.568 N=1.752)
.tran 5u 2m
.end`,
  },

  "verilog-a": {
    filename: "NonlinearMemristor.va",
    title: "Verilog-A Compact Semiconductor & Memristive Device Model",
    description:
      "Behavioral analog compact model formulating KCL branch current contributions and internal state charge derivatives across electrical terminals.",
    viewLabel: "Verilog-A Terminal & Analog Branch Schematic",
    code: `\`include "disciplines.vams"

module nonlinear_diode_rc(anode, cathode);
  inout anode, cathode;
  electrical anode, cathode;

  parameter real Is = 1.0e-14 from (0:inf);
  parameter real Vt = 0.02585 from (0:inf);
  parameter real Rs = 12.5    from (0:inf);
  parameter real Cj = 2.4e-12 from [0:inf);

  analog begin
    I(anode, cathode) <+ Is * (limexp(V(anode, cathode) / Vt) - 1.0);
    I(anode, cathode) <+ V(anode, cathode) / Rs;
    I(anode, cathode) <+ Cj * ddt(V(anode, cathode));
  end
endmodule`,
  },

  ibis: {
    filename: "PciExpressGen5Tx.ibs",
    title: "IBIS 7.0 High-Speed SerDes Transceiver I/O Buffer",
    description:
      "Behavioral I/O buffer specification with RLC package parasitics, pull-up/pull-down I-V tables, and rising/falling V-T switching waveforms.",
    viewLabel: "IBIS I/O Buffer & Package Equivalent Circuit",
    code: `[IBIS Ver] 7.0
[File Name] pcie_gen5_tx.ibs
[File Rev] 1.2
[Component] PCIe5_SerDes_TX
[Manufacturer] ModelScript Silicon

[Package]
| variable   typ       min       max
R_pkg        95.0m     70.0m     125.0m
L_pkg        1.15n     0.85n     1.55n
C_pkg        0.42p     0.30p     0.58p

[Pin] signal_name   model_name    R_pin   L_pin   C_pin
A1    TX_DP0        SerDes_Diff   85m     1.1n    0.4p
A2    TX_DN0        SerDes_Diff   85m     1.1n    0.4p

[Model] SerDes_Diff
Model_type I/O
C_comp 0.65p 0.50p 0.85p
[Voltage Range] 0.85V 0.80V 0.90V

[Pulldown]
-0.850      -0.0220      -0.0170      -0.0280
 0.000       0.0000       0.0000       0.0000
 0.425       0.0085       0.0072       0.0098
 0.850       0.0170       0.0145       0.0196

[Pullup]
-0.850      -0.0215      -0.0168      -0.0275
 0.000       0.0000       0.0000       0.0000
 0.425       0.0084       0.0071       0.0096
 0.850       0.0168       0.0143       0.0193

[Ramp]
dV/dt_r 0.40V/0.024ns 0.32V/0.032ns 0.48V/0.018ns
dV/dt_f 0.40V/0.024ns 0.32V/0.032ns 0.48V/0.018ns
R_load 50

[End]`,
  },

  touchstone: {
    filename: "CavityBandpassFilter.s2p",
    title: "Touchstone 2-Port Microwave Cavity Bandpass Filter",
    description:
      "Frequency-domain S-parameter matrix ($S_{11}, S_{21}, S_{12}, S_{22}$) from 1.0 to 4.0 GHz referenced to $Z_0 = 50\\,\\Omega$.",
    viewLabel: "Touchstone RF S-Parameter Magnitude Response",
    code: `! 2-Port 2.45 GHz Microwave Bandpass Filter S-Parameters
# GHz S MA R 50
! Freq  |S11|  <S11    |S21|  <S21    |S12|  <S12    |S22|  <S22
1.00    0.94  -22.0    0.18   68.0    0.18   68.0    0.94  -22.0
1.80    0.78  -54.0    0.50   36.0    0.50   36.0    0.78  -54.0
2.20    0.24  -88.0    0.92    2.0    0.92    2.0    0.24  -88.0
2.45    0.06 -112.0    0.98  -22.0    0.98  -22.0    0.06 -112.0
2.70    0.28 -142.0    0.90  -52.0    0.90  -52.0    0.28 -142.0
3.20    0.82 -168.0    0.45  -78.0    0.45  -78.0    0.82 -168.0
4.00    0.95  172.0    0.14  -98.0    0.14  -98.0    0.95  172.0`,
  },

  optical: {
    filename: "MetroRoadmRing.json",
    title: "OpenROADM DWDM Transmission & ROADM Mesh",
    description:
      "OpenROADM multi-degree ROADM ring topology with in-line EDFA amplifiers, colorless/directionless add-drop banks, and optical span budgets.",
    viewLabel: "OpenROADM DWDM Optical Topology",
    code: `{
  "network-name": "US-NorthEast-ROADM-Ring",
  "nodes": [
    {
      "node-id": "ROADM-NYC",
      "name": "New York Core Hub",
      "node-type": "rdm",
      "degrees": [{ "degree-number": 1, "max-wavelengths": 96 }, { "degree-number": 2, "max-wavelengths": 96 }],
      "srgs": [{ "srg-number": 1, "max-add-drop": 96, "colorless": true, "directionless": true }]
    },
    {
      "node-id": "ILA-HARTFORD",
      "name": "Hartford In-Line Optical Amp",
      "node-type": "ila",
      "degrees": [{ "degree-number": 1, "max-wavelengths": 96 }]
    },
    {
      "node-id": "ROADM-BOS",
      "name": "Boston Regional Hub",
      "node-type": "rdm",
      "degrees": [{ "degree-number": 1, "max-wavelengths": 96 }, { "degree-number": 2, "max-wavelengths": 96 }],
      "srgs": [{ "srg-number": 1, "max-add-drop": 96, "colorless": true, "directionless": true }]
    }
  ],
  "links": [
    {
      "link-id": "SPAN-NYC-HARTFORD",
      "source": "ROADM-NYC",
      "dest": "ILA-HARTFORD",
      "length-km": 178.5,
      "span-loss-db": 39.2
    },
    {
      "link-id": "SPAN-HARTFORD-BOS",
      "source": "ILA-HARTFORD",
      "dest": "ROADM-BOS",
      "length-km": 162.0,
      "span-loss-db": 35.6
    }
  ]
}`,
  },

  ran: {
    filename: "SectorAntenna.adf",
    title: "NSMA WG16 Base Station Antenna Radiation Pattern",
    description:
      "NSMA WG16 antenna pattern defining horizontal azimuth and vertical elevation cuts, electrical downtilt, cross-polarization, and front-to-back ratio.",
    viewLabel: "Antenna 3D Radiation Pattern & Envelope",
    code: `REVNUM: 1.01
PATTYP: C
DESCR1: 65deg 18dBi Dual-Pol Base Station Antenna
DESCR2: 1710-2170MHz
MANUF: ModelScript Wireless
MODEL: MSX-HEX-65-18
GAIN: 18.0
GAINU: DBI
FRQREC: 1710.0 2170.0
POLARZ: D
DTILTE: 2.0
DTILTM: 0.0
NOAVAL: 13
0.0 0.0
30.0 2.8
32.5 3.0
60.0 12.0
90.0 22.0
120.0 25.0
150.0 28.0
180.0 30.0
210.0 28.0
240.0 25.0
270.0 22.0
300.0 12.0
330.0 2.8
NOEVAL: 9
0.0 0.0
3.5 3.0
7.0 12.0
15.0 20.0
30.0 25.0
90.0 30.0
270.0 30.0
345.0 20.0
356.5 3.0`,
  },

  fiber: {
    filename: "OutsidePlantFeeder.geojson",
    title: "TIA-598 Outside Plant Cable Cadastre & Splice Topology",
    description:
      "Outside Plant (OSP) GeoJSON network tracing feeder cables, buffer tube hierarchies, splice closures, and central office termination paths.",
    viewLabel: "Outside Plant GIS & Fiber Cadastre",
    code: `{
  "type": "FeatureCollection",
  "name": "Metro-FTTx-Feeder",
  "features": [
    {
      "type": "Feature",
      "geometry": { "type": "Point", "coordinates": [-73.9851, 40.7488] },
      "properties": { "id": "CO_MIDTOWN", "name": "Midtown Central Office", "node-type": "central-office" }
    },
    {
      "type": "Feature",
      "geometry": { "type": "Point", "coordinates": [-73.98, 40.752] },
      "properties": { "id": "MH_42ND_5TH", "name": "Manhole 42nd & 5th", "node-type": "manhole" }
    },
    {
      "type": "Feature",
      "geometry": { "type": "Point", "coordinates": [-73.975, 40.755] },
      "properties": { "id": "FST_LEXINGTON", "name": "Splice Closure Lexington", "node-type": "splice-closure" }
    },
    {
      "type": "Feature",
      "geometry": {
        "type": "LineString",
        "coordinates": [[-73.9851, 40.7488], [-73.98, 40.752], [-73.975, 40.755]]
      },
      "properties": {
        "id": "CABLE-FEEDER-144",
        "name": "Midtown Feeder Cable",
        "from": "CO_MIDTOWN",
        "to": "FST_LEXINGTON",
        "strands": 144,
        "standard": "TIA-598-D"
      }
    }
  ]
}`,
  },

  gtfs: {
    filename: "TransitSchedule.gtfs",
    title: "GTFS Schedule & Electric Bus Fleet Dispatch",
    description:
      "General Transit Feed Specification defining routes, stops, trips, and vehicle stop times for fleet electrification and depot charging dispatch.",
    viewLabel: "Transit Electrification & Schedule Graph",
    code: `# STOPS
stop_id,stop_name,stop_lat,stop_lon
STOP_1,Central Terminal,37.7749,-122.4194
STOP_2,Civic Plaza,37.7793,-122.4175
STOP_3,Metro Depot,37.7599,-122.4148

# ROUTES
route_id,route_short_name,route_long_name,route_type
ROUTE_14,14,Mission Electric Rapid,3

# TRIPS
route_id,service_id,trip_id
ROUTE_14,WEEKDAY,TRIP_101

# STOP_TIMES
trip_id,arrival_time,departure_time,stop_id,stop_sequence
TRIP_101,06:00:00,06:02:00,STOP_1,1
TRIP_101,06:15:00,06:17:00,STOP_2,2
TRIP_101,06:30:00,06:35:00,STOP_3,3`,
  },

  ocpp: {
    filename: "DepotCharger.ocpp",
    title: "OCPP 2.0.1 Smart Charging Profile & EVSE Load Shaving",
    description:
      "OCPP charging station topology with multi-EVSE load limits, dynamic SoC targets, and transformer peak shaving constraints.",
    viewLabel: "OCPP EV Smart Charging & Load Profile",
    code: `station "Fleet_Depot_1" {
  model: "Terra-184"
  vendor: "ABB"
  gridLimitKW: 180.0

  evse 1 {
    connector 1 {
      type: "CCS2"
      maxPowerKW: 90.0
      currentSession: {
        transactionId: "TX-1001"
        evBatteryCapacityKWh: 80.0
        currentSoC: 0.20
        targetSoC: 0.85
        departureMinutes: 45
      }
    }
  }

  evse 2 {
    connector 1 {
      type: "CCS2"
      maxPowerKW: 90.0
      currentSession: {
        transactionId: "TX-1002"
        evBatteryCapacityKWh: 60.0
        currentSoC: 0.40
        targetSoC: 0.90
        departureMinutes: 60
      }
    }
  }
}`,
  },

  openadr: {
    filename: "PeakFlexProgram.oadr",
    title: "OpenADR 2.0b Automated Demand Response & Peak Shaving",
    description:
      "OpenADR demand response program defining Curtailment events, dispatch intervals, and setpoint payloads for grid-interactive buildings and charging depots.",
    viewLabel: "OpenADR Demand Response Program & Dispatch",
    code: `program "Summer_Peak_Flex" {
  event "DR_EV_01" {
    status: "active"
    signalType: "setpoint"
    targetVenId: "VEN-FLEET-DEPOT-1"

    interval {
      start: "2026-07-15T14:00:00Z"
      durationSeconds: 7200
      payload: 100.0
    }

    interval {
      start: "2026-07-15T16:00:00Z"
      durationSeconds: 3600
      payload: 50.0
    }
  }
}`,
  },

  tough: {
    filename: "GeothermalReservoir.tgh",
    title: "LBNL TOUGH2 Multi-Phase Geothermal Reservoir Simulation",
    description:
      "TOUGH2 numerical grid specifying basalt rock thermal properties, 3D element volumes, Darcy flow connections, and geothermal production well enthalpy rates.",
    viewLabel: "TOUGH2 Geothermal Thermodynamic State",
    code: `Geothermal Reservoir 2-Element Benchmark
ROCKS
BASLT    2700.0      0.10 5.0E-14 5.0E-14 1.0E-14       2.8    1050.0
ELEME
A1  1BASLT 1.0E+05
A1  2BASLT 1.0E+05
CONNE
A1  1A1  2 50.0 50.0 1.0E+03       0.0
GENER
A1  1WELL1MASS      -20.0    1.5E+06
INCON
A1  1        1.2E+07       260.0
A1  2        1.2E+07       260.0
ENDCY`,
  },

  "hec-ras": {
    filename: "RiverBasinReach.g01",
    title: "USACE HEC-RAS 1D/2D River Hydraulics & Flood Analysis",
    description:
      "USACE HEC-RAS geometric definition containing station-elevation coordinates, Manning roughness factors, bank stations, and reach lengths.",
    viewLabel: "HEC-RAS River Hydraulic Geometry & Profile",
    code: `Geom Title=Columbia River Reach 1
Program Version=6.3.1
River Reach=Columbia,ReachA
Reach XY=3
0, 1000
500, 1500
1000, 2000

Type RM CEM CS= 1 ,1000    ,        ,
DESCRIPTION=Upstream Boundary Cross Section
Station Elevation Data= 5
0, 110  25, 98  50, 92  75, 98  100, 110
Cross Section Reach Lengths and Manning Values=
250, 250, 250, 3, 0.045, 0.035, 0.045, 0, 0
Bank Sta=25,75
Exp/Contr=0.1,0.3

Type RM CEM CS= 1 ,750     ,        ,
DESCRIPTION=Downstream Cross Section
Station Elevation Data= 5
0, 108  20, 96  50, 90  80, 96  100, 108
Cross Section Reach Lengths and Manning Values=
250, 250, 250, 3, 0.045, 0.035, 0.045, 0, 0
Bank Sta=20,80
Exp/Contr=0.1,0.3

Boundary for River Reach & Node=Columbia,ReachA,1000
Boundary Type=Flow Hydrograph
Hydrograph Data= 2
0, 320.0  24, 320.0

Boundary for River Reach & Node=Columbia,ReachA,750
Boundary Type=Normal Depth
Friction Slope=0.0015`,
  },

  modflow: {
    filename: "GroundwaterBasin.dis6",
    title: "USGS MODFLOW 6 Hydrogeological Groundwater Aquifer",
    description:
      "MODFLOW 6 structured discretization (DIS6) and node property flow (NPF6) grid modeling 3D Darcy groundwater seepage and well discharge.",
    viewLabel: "MODFLOW Groundwater Flow & Aquifer Head",
    code: `# MODFLOW 6 Simulation Model
BEGIN DIS6
  NLAY 2
  NROW 3
  NCOL 3
  DELR 100.0
  DELC 100.0
  TOP 50.0
  BOTM 20.0 0.0
END DIS6

BEGIN NPF6
  K 15.0
  K33 2.0
  SS 1.0e-5
  SY 0.18
END NPF6

BEGIN WEL6
  1 2 2 -400.0
END WEL6

BEGIN RIV6
  1 1 1 48.0 250.0 42.0
END RIV6`,
  },

  landgem: {
    filename: "PineCreekFacility.landgem",
    title: "EPA LandGEM Municipal Solid Waste Biogas Generation",
    description:
      "EPA LandGEM first-order decay model calculating methane generation rate, NMOC emissions, and landfill gas energy potential.",
    viewLabel: "LandGEM Biogas Generation & Methane Decay",
    code: `# Regional Solid Waste & Biogas Facility
SITE "PineCreekLandfill"
  OPEN 2010
  CLOSE 2035
  L0 100.0  # m^3/Mg
  K 0.04    # 1/yr conventional
  NMOC 600  # ppmv
  METHANE_PERCENT 50.0

WASTE_ACCEPTANCE
  2010 150000
  2011 160000
  2012 175000
  2013 180000
  2014 190000`,
  },

  urdf: buildXgoDuckUrdfExample(),

  plcopen: {
    filename: "DuplexPumpStation.st",
    title: "IEC 61131-3 / PLCopen Duplex Booster Pump Control",
    description:
      "Structured Text PLC control program managing lead/lag pump staging, wet-well level hysteresis, and high-level alarm interlocks.",
    viewLabel: "PLCopen IEC 61131-3 Function Block & Logic Flow",
    code: `PROGRAM DuplexPumpStation
VAR_INPUT
  WetWellLevel_m : REAL := 2.4;
  HighSetpoint_m : REAL := 3.5;
  LagSetpoint_m  : REAL := 4.2;
  LowCutoff_m    : REAL := 1.2;
  Pump1Fault     : BOOL := FALSE;
END_VAR
VAR_OUTPUT
  LeadPumpRun    : BOOL := FALSE;
  LagPumpRun     : BOOL := FALSE;
  HighLevelAlarm : BOOL := FALSE;
END_VAR

IF WetWellLevel_m >= HighSetpoint_m AND NOT Pump1Fault THEN
  LeadPumpRun := TRUE;
ELSIF WetWellLevel_m <= LowCutoff_m THEN
  LeadPumpRun := FALSE;
  LagPumpRun  := FALSE;
END_IF;

IF WetWellLevel_m >= LagSetpoint_m OR (WetWellLevel_m >= HighSetpoint_m AND Pump1Fault) THEN
  LagPumpRun := TRUE;
END_IF;

HighLevelAlarm := WetWellLevel_m >= 4.8;
END_PROGRAM`,
  },

  adams: {
    filename: "SliderCrankMechanism.adm",
    title: "MSC Adams Slider-Crank & Suspension Multibody Dataset",
    description:
      "ADAMS/Solver dataset defining ground, crankshaft, connecting rod, and piston rigid bodies linked by revolute and translational joints.",
    viewLabel: "MSC Adams Multibody Kinematic Graph",
    code: `ADAMS/View Four-Body Slider-Crank Mechanism
PART/1, GROUND
PART/2, MASS = 3.8, CM = 20, IP = 0.045, 0.045, 0.082
PART/3, MASS = 1.9, CM = 30, IP = 0.022, 0.022, 0.038
PART/4, MASS = 2.4, CM = 40, IP = 0.015, 0.015, 0.015
MARKER/10, PART = 1, QP = 0.0, 0.0, 0.0
MARKER/20, PART = 2, QP = 0.0, 0.08, 0.0
MARKER/21, PART = 2, QP = 0.0, 0.16, 0.0
MARKER/30, PART = 3, QP = 0.0, 0.16, 0.0
MARKER/31, PART = 3, QP = 0.35, 0.0, 0.0
MARKER/40, PART = 4, QP = 0.35, 0.0, 0.0
JOINT/1, REVOLUTE, I = 10, J = 20
JOINT/2, REVOLUTE, I = 21, J = 30
JOINT/3, REVOLUTE, I = 31, J = 40
JOINT/4, TRANSLATIONAL, I = 40, J = 10
ACCGRAV/JGRAV = -9.80665
END`,
  },

  energyplus: {
    filename: "TwoZoneCommercialHvac.idf",
    title: "EnergyPlus Two-Zone Commercial Building & Ideal-Loads HVAC",
    description:
      "Building energy model specifying site geometry, South Perimeter and Core thermal zones, insulated envelope constructions, and HVAC thermostats.",
    viewLabel: "EnergyPlus Thermal Zone & HVAC Envelope Diagram",
    code: `Version, 24.1;

Building,
  TechCenterWing,
  0.0,
  Suburbs,
  0.04,
  0.4,
  FullInteriorAndExterior,
  25,
  6;

Zone,
  SouthPerimeterZone,
  0.0,
  0.0, 0.0, 0.0,
  1, 1, 3.6, 480.0;

Zone,
  CoreServerZone,
  0.0,
  0.0, 12.0, 0.0,
  1, 1, 3.6, 360.0;

HVACTemplate:Zone:IdealLoadsAirSystem,
  SouthZoneIdealAir,
  SouthPerimeterZone,
  AlwaysOn,
  50.0,
  13.0;`,
  },

  epanet: {
    filename: "MunicipalBoostedWaterNet.inp",
    title: "EPANET Pressurized Municipal Water Network & Booster Station",
    description:
      "Looped water distribution network with an elevated source reservoir, three demand junctions, storage tank, and Hazen-Williams trunk mains.",
    viewLabel: "EPANET Pressurized Water Network Schematic",
    code: `[TITLE]
Municipal Looped Water Distribution Network

[JUNCTIONS]
;ID      Elev    Demand
J_North  118.0   22.0
J_South  114.0   28.0
J_East   108.0   35.0

[RESERVOIRS]
;ID      Head
R_Source 172.0

[TANKS]
;ID      Elevation InitLevel MinLevel MaxLevel Diameter
T_Tower  138.0     4.5       1.0      8.0      16.0

[PIPES]
;ID      Node1     Node2     Length  Diameter Roughness
P_Main1  R_Source  J_North   850.0   350.0    120.0
P_Main2  R_Source  J_South   920.0   300.0    120.0
P_Loop1  J_North   J_East    640.0   250.0    115.0
P_Loop2  J_South   J_East    580.0   250.0    115.0
P_Tank   J_North   T_Tower   320.0   250.0    120.0

[END]`,
  },

  swmm: {
    filename: "UrbanWatershedDetention.inp",
    title: "EPA SWMM Urban Stormwater Watershed & Detention Basin",
    description:
      "Hydrologic-hydraulic urban drainage deck with impervious subcatchments, manholes, gravity storm conduits, detention storage unit, and outfall.",
    viewLabel: "EPA SWMM Stormwater Network Schematic",
    code: `[TITLE]
Urban Stormwater Detention & Gravity Outfall Network

[SUBCATCHMENTS]
;;Name    RainGage  Outlet   Area   %Imperv  Width   Slope
S_North   RG1       J1       14.5   68.0     220.0   1.8
S_South   RG1       J2       19.2   54.0     260.0   1.4

[JUNCTIONS]
;;Name    Elevation  MaxDepth  InitDepth
J1        108.5      3.2       0.0
J2        104.2      3.5       0.0
J3        100.8      3.5       0.0

[OUTFALLS]
;;Name    Elevation  Type
OUT_River 96.5       FREE

[CONDUITS]
;;Name    FromNode   ToNode     Length   Roughness
C_Upper   J1         J2         210.0    0.013
C_Mid     J2         J3         185.0    0.013
C_Out     J3         OUT_River  160.0    0.013

[XSECTIONS]
;;Link    Shape      Geom1  Geom2  Geom3  Geom4  Barrels
C_Upper   CIRCULAR   1.0    0      0      0      1
C_Mid     CIRCULAR   1.2    0      0      0      1
C_Out     CIRCULAR   1.5    0      0      0      1`,
  },

  aspen: {
    filename: "MethanolWaterColumn.bkp",
    title: "Aspen Plus Methanol-Water Pre-Heater, Flash & RadFrac Column",
    description:
      "Chemical process flowsheet mixing crude methanol feed with recycle, heating to bubble point, flashing vapor, and fractionating in a RadFrac column.",
    viewLabel: "Aspen Plus Process Flow Diagram (PFD)",
    code: `TITLE "Methanol-Water Binary Distillation & Flash Recovery"
COMPONENTS
  METHANOL CH4O /
  WATER H2O
FLOWSHEET
  BLOCK B_MIX   IN=CRUDE_FD MAKEUP_MEOH OUT=MIX_OUT
  BLOCK B_HEAT  IN=MIX_OUT                OUT=HOT_FEED
  BLOCK B_FLASH IN=HOT_FEED               OUT=VAP_TOP LIQ_BOT
  BLOCK B_COL   IN=LIQ_BOT                OUT=DISTILL BOTTOMS
PROPERTIES NRTL
STREAM CRUDE_FD
  SUBSTREAM MIXED TEMP=25.0 PRES=1.20 MOLE-FLOW=100.0
  MOLE-FRAC METHANOL 0.55 / WATER 0.45
STREAM MAKEUP_MEOH
  SUBSTREAM MIXED TEMP=25.0 PRES=1.20 MOLE-FLOW=15.0
  MOLE-FRAC METHANOL 0.99 / WATER 0.01
BLOCK B_MIX MIXER
  PARAM PRES=1.20
BLOCK B_HEAT HEATER
  PARAM TEMP=76.5 PRES=1.15
BLOCK B_FLASH FLASH2
  PARAM TEMP=78.2 PRES=1.05
BLOCK B_COL RADFRAC
  PARAM NSTAGE=18 RR=2.4`,
  },

  sbml: {
    filename: "EnzymeFeedbackPathway.sbml",
    title: "SBML Level 3 Enzymatic Cascade & Allosteric Feedback",
    description:
      "Systems Biology Markup Language model defining cytosolic species (Glucose, G6P, Pyruvate, ATP) and reversible Michaelis-Menten reactions.",
    viewLabel: "SBML Biochemical Reaction Network",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level3/version2/core" level="3" version="2">
  <model id="GlycolyticCascade" name="Glycolytic Pathway Cascade">
    <listOfCompartments>
      <compartment id="cytosol" name="Cytosol" size="1.0" constant="true" />
    </listOfCompartments>
    <listOfSpecies>
      <species id="GLC" name="Glucose" compartment="cytosol" initialConcentration="8.0" />
      <species id="G6P" name="Glucose-6-P" compartment="cytosol" initialConcentration="1.2" />
      <species id="FBP" name="Fructose-1,6-BP" compartment="cytosol" initialConcentration="0.6" />
      <species id="PYR" name="Pyruvate" compartment="cytosol" initialConcentration="0.4" />
    </listOfSpecies>
    <listOfReactions>
      <reaction id="R_HK" name="Hexokinase" reversible="false">
        <listOfReactants><speciesReference species="GLC" stoichiometry="1" /></listOfReactants>
        <listOfProducts><speciesReference species="G6P" stoichiometry="1" /></listOfProducts>
      </reaction>
      <reaction id="R_PFK" name="Phosphofructokinase" reversible="false">
        <listOfReactants><speciesReference species="G6P" stoichiometry="1" /></listOfReactants>
        <listOfProducts><speciesReference species="FBP" stoichiometry="1" /></listOfProducts>
      </reaction>
      <reaction id="R_PK" name="PyruvateKinase" reversible="false">
        <listOfReactants><speciesReference species="FBP" stoichiometry="1" /></listOfReactants>
        <listOfProducts><speciesReference species="PYR" stoichiometry="2" /></listOfProducts>
      </reaction>
    </listOfReactions>
  </model>
</sbml>`,
  },

  oscal: {
    filename: "AvionicsSSP.oscal.json",
    title: "NIST SP 800-53 Rev 5 System Security Plan (OSCAL)",
    description:
      "Open Security Controls Assessment Language (OSCAL 1.1.2) System Security Plan mapping AC-2 and SC-8 controls to flight control hardware.",
    viewLabel: "OSCAL Control & Component Traceability",
    code: `{
  "system-security-plan": {
    "uuid": "550e8400-e29b-41d4-a716-446655440000",
    "metadata": {
      "title": "Avionics Flight Control System Security Plan",
      "oscal-version": "1.1.2",
      "version": "2.1.0"
    },
    "system-implementation": {
      "components": [
        {
          "uuid": "11111111-2222-4333-8444-555555555555",
          "type": "hardware",
          "title": "Primary Flight Control Computer",
          "status": { "state": "operational" }
        }
      ]
    },
    "control-implementation": {
      "description": "NIST SP 800-53 Rev 5 High-Baseline Implementation",
      "implemented-requirements": [
        {
          "uuid": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          "control-id": "ac-2",
          "by-components": [
            {
              "uuid": "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
              "component-uuid": "11111111-2222-4333-8444-555555555555",
              "description": "Enforces hardware-isolated role-based authentication."
            }
          ]
        }
      ]
    }
  }
}`,
  },

  qif: {
    filename: "TurbineBladeInspection.qif",
    title: "ISO 23952 QIF 3.0 ASME Y14.5 GD&T, CMM TUR & 3D MBD Inspection Plan",
    description:
      "Full QIF 3.0 metrology plan with calibrated bridge CMM resource, 3D Plane/Cylinder features, A|B(M)|C datum reference frames, MMC bonus true-position FCFs, and CMM actual inspection results paired with a STEP B-Rep.",
    viewLabel: "QIF GD&T Traceability, SPC & 3D MBD Inspection",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<QIFDocument xmlns="http://qifstandards.org/xsd/qif3" versionQIF="3.0.0" idMax="90">
  <QPId>f47ac10b-58cc-4372-a567-0e02b2c3d479</QPId>
  <Header>
    <PartName>HP_Turbine_Mounting_Disk_RevB</PartName>
  </Header>
  <MeasurementResources>
    <MeasurementDevices n="1">
      <CMM id="5">
        <Name>ZEISS CONTURA G2 Bridge CMM</Name>
        <CalibrationUncertainty>0.0018</CalibrationUncertainty>
      </CMM>
    </MeasurementDevices>
  </MeasurementResources>
  <DatumDefinitions n="2">
    <DatumDefinition id="10"><DatumLabel>A</DatumLabel><FeatureNominalId>30</FeatureNominalId></DatumDefinition>
    <DatumDefinition id="11"><DatumLabel>B</DatumLabel><FeatureNominalId>31</FeatureNominalId></DatumDefinition>
  </DatumDefinitions>
  <DatumReferenceFrames n="2">
    <DatumReferenceFrame id="12">
      <Datums n="2">
        <Datum><SimpleDatum id="10"/><MaterialModifier>NONE</MaterialModifier><ReferencedComponent>ACTUAL</ReferencedComponent></Datum>
        <Datum><SimpleDatum id="11"/><MaterialModifier>MAXIMUM</MaterialModifier><ReferencedComponent>ACTUAL</ReferencedComponent></Datum>
      </Datums>
    </DatumReferenceFrame>
    <DatumReferenceFrame id="13">
      <Datums n="1">
        <Datum><SimpleDatum id="10"/><MaterialModifier>NONE</MaterialModifier><ReferencedComponent>ACTUAL</ReferencedComponent></Datum>
      </Datums>
    </DatumReferenceFrame>
  </DatumReferenceFrames>
  <Features>
    <FeatureNominals n="4">
      <PlaneFeatureNominal id="30">
        <Name>Datum_A_MountingFace</Name>
        <Location>0.0 0.0 18.0</Location>
        <Normal>0.0 0.0 1.0</Normal>
        <ProbingPoints>12</ProbingPoints>
        <StepEntityId>#145</StepEntityId>
      </PlaneFeatureNominal>
      <CylinderFeatureNominal id="31">
        <Name>Datum_B_PilotBore</Name>
        <Location>0.0 0.0 9.0</Location>
        <Axis>0.0 0.0 1.0</Axis>
        <Diameter>32.000</Diameter>
        <Length>18.0</Length>
        <ProbingPoints>16</ProbingPoints>
        <StepEntityId>#147</StepEntityId>
      </CylinderFeatureNominal>
      <CylinderFeatureNominal id="32">
        <Name>BoltHole_01_M8</Name>
        <Location>34.0 0.0 9.0</Location>
        <Axis>0.0 0.0 1.0</Axis>
        <Diameter>8.400</Diameter>
        <Length>18.0</Length>
        <ProbingPoints>10</ProbingPoints>
      </CylinderFeatureNominal>
      <CylinderFeatureNominal id="33">
        <Name>BoltHole_02_M8</Name>
        <Location>-34.0 0.0 9.0</Location>
        <Axis>0.0 0.0 1.0</Axis>
        <Diameter>8.400</Diameter>
        <Length>18.0</Length>
        <ProbingPoints>10</ProbingPoints>
      </CylinderFeatureNominal>
    </FeatureNominals>
  </Features>
  <Characteristics>
    <CharacteristicDefinitions n="3">
      <FlatnessCharacteristicDefinition id="20">
        <Name>Flatness_DatumA</Name>
        <FeatureNominalId>30</FeatureNominalId>
        <ToleranceValue>0.015</ToleranceValue>
        <MeasurementDeviceId>5</MeasurementDeviceId>
      </FlatnessCharacteristicDefinition>
      <CylindricityCharacteristicDefinition id="21">
        <Name>Cylindricity_PilotBore</Name>
        <FeatureNominalId>31</FeatureNominalId>
        <ToleranceValue>0.020</ToleranceValue>
        <MeasurementDeviceId>5</MeasurementDeviceId>
      </CylindricityCharacteristicDefinition>
      <PositionCharacteristicDefinition id="22">
        <Name>TruePosition_BoltCircle</Name>
        <FeatureNominalId>32</FeatureNominalId>
        <ToleranceValue>0.040</ToleranceValue>
        <DatumReferenceFrameId>12</DatumReferenceFrameId>
        <MaterialCondition>MAXIMUM</MaterialCondition>
        <ZoneShape><DiametricalZone/></ZoneShape>
        <MeasurementDeviceId>5</MeasurementDeviceId>
      </PositionCharacteristicDefinition>
    </CharacteristicDefinitions>
  </Characteristics>
  <Results>
    <MeasuredCharacteristics n="6">
      <GeometricCharacteristicActual id="60">
        <CharacteristicNominalId>20</CharacteristicNominalId>
        <PartSerialNumber>SN-001</PartSerialNumber>
        <Value>0.006</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="61">
        <CharacteristicNominalId>20</CharacteristicNominalId>
        <PartSerialNumber>SN-002</PartSerialNumber>
        <Value>0.008</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="62">
        <CharacteristicNominalId>21</CharacteristicNominalId>
        <PartSerialNumber>SN-001</PartSerialNumber>
        <Value>0.009</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="63">
        <CharacteristicNominalId>21</CharacteristicNominalId>
        <PartSerialNumber>SN-002</PartSerialNumber>
        <Value>0.011</Value>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="64">
        <CharacteristicNominalId>22</CharacteristicNominalId>
        <PartSerialNumber>SN-001</PartSerialNumber>
        <Value>0.018</Value>
        <ActualFeatureSize>8.412</ActualFeatureSize>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
      <GeometricCharacteristicActual id="65">
        <CharacteristicNominalId>22</CharacteristicNominalId>
        <PartSerialNumber>SN-002</PartSerialNumber>
        <Value>0.022</Value>
        <ActualFeatureSize>8.415</ActualFeatureSize>
        <Status>PASS</Status>
      </GeometricCharacteristicActual>
    </MeasuredCharacteristics>
  </Results>
</QIFDocument>`,
    companionFiles: [
      {
        filename: "TurbineDiskNominal.step",
        langSlug: "step",
        code: `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Nominal HP Turbine Mounting Disk B-Rep for QIF 3.0 MBD Inspection'),'2;1');
FILE_NAME('TurbineDiskNominal.step','2026-04-01T12:00:00',('ModelScript'),(''),'','','');
FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));
ENDSEC;
DATA;
#1 = APPLICATION_CONTEXT('managed model based 3d engineering');
#2 = PRODUCT_CONTEXT('',#1,'mechanical');
#3 = PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#10 = PRODUCT('TURBINE_DISK','HP Turbine Mounting Disk','',(#2));
#11 = PRODUCT_DEFINITION_FORMATION('1','Rev B',#10);
#12 = PRODUCT_DEFINITION('design','',#11,#3);
#13 = PRODUCT_DEFINITION_SHAPE('DiskShape','',#12);
#40 = CARTESIAN_POINT('Origin',(0.0,0.0,0.0));
#41 = DIRECTION('Z_Axis',(0.0,0.0,1.0));
#42 = DIRECTION('X_Axis',(1.0,0.0,0.0));
#43 = AXIS2_PLACEMENT_3D('BaseFrame',#40,#41,#42);
#44 = CARTESIAN_POINT('TopOrigin',(0.0,0.0,18.0));
#45 = AXIS2_PLACEMENT_3D('TopFrame',#44,#41,#42);
#62 = (LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
#65 = UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.0E-5),#62,'distance_accuracy_value','');
#66 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#65)) GLOBAL_UNIT_ASSIGNED_CONTEXT((#62)) REPRESENTATION_CONTEXT('Context3D','3D') );
#100 = CYLINDRICAL_SURFACE('DiskOuterCyl',#43,45.0);
#101 = CYLINDRICAL_SURFACE('PilotBoreCyl',#43,16.0);
#102 = PLANE('DiskBotPlane',#43);
#103 = PLANE('DatumA_TopPlane',#45);
#104 = CIRCLE('OuterBotCirc',#43,45.0);
#105 = CIRCLE('OuterTopCirc',#45,45.0);
#106 = CIRCLE('BoreBotCirc',#43,16.0);
#107 = CIRCLE('BoreTopCirc',#45,16.0);
#108 = CARTESIAN_POINT('P_OB',(45.0,0.0,0.0));
#109 = CARTESIAN_POINT('P_OT',(45.0,0.0,18.0));
#110 = CARTESIAN_POINT('P_IB',(16.0,0.0,0.0));
#111 = CARTESIAN_POINT('P_IT',(16.0,0.0,18.0));
#112 = VERTEX_POINT('V_OB',#108);
#113 = VERTEX_POINT('V_OT',#109);
#114 = VERTEX_POINT('V_IB',#110);
#115 = VERTEX_POINT('V_IT',#111);
#116 = EDGE_CURVE('E_OB',#112,#112,#104,.T.);
#117 = EDGE_CURVE('E_OT',#113,#113,#105,.T.);
#118 = EDGE_CURVE('E_IB',#114,#114,#106,.T.);
#119 = EDGE_CURVE('E_IT',#115,#115,#107,.T.);
#120 = ORIENTED_EDGE('',*,*,#116,.T.);
#121 = ORIENTED_EDGE('',*,*,#116,.F.);
#122 = ORIENTED_EDGE('',*,*,#117,.T.);
#123 = ORIENTED_EDGE('',*,*,#117,.F.);
#124 = ORIENTED_EDGE('',*,*,#118,.T.);
#125 = ORIENTED_EDGE('',*,*,#118,.F.);
#126 = ORIENTED_EDGE('',*,*,#119,.T.);
#127 = ORIENTED_EDGE('',*,*,#119,.F.);
#128 = EDGE_LOOP('L_OB',(#121));
#129 = EDGE_LOOP('L_OT',(#122));
#130 = EDGE_LOOP('L_IB',(#124));
#131 = EDGE_LOOP('L_IT',(#127));
#132 = EDGE_LOOP('L_CYL_OB',(#120));
#133 = EDGE_LOOP('L_CYL_OT',(#123));
#134 = EDGE_LOOP('L_BORE_B',(#125));
#135 = EDGE_LOOP('L_BORE_T',(#126));
#136 = FACE_OUTER_BOUND('FB_BOT_O',#128,.T.);
#137 = FACE_BOUND('FB_BOT_I',#130,.T.);
#138 = FACE_OUTER_BOUND('FB_TOP_O',#129,.T.);
#139 = FACE_BOUND('FB_TOP_I',#131,.T.);
#140 = FACE_OUTER_BOUND('FB_CYL_1',#132,.T.);
#141 = FACE_BOUND('FB_CYL_2',#133,.T.);
#142 = FACE_OUTER_BOUND('FB_BORE_1',#134,.T.);
#143 = FACE_BOUND('FB_BORE_2',#135,.T.);
#144 = ADVANCED_FACE('F_DiskBot',(#136,#137),#102,.F.);
#145 = ADVANCED_FACE('F_DatumA_Top',(#138,#139),#103,.T.);
#146 = ADVANCED_FACE('F_DiskOuter',(#140,#141),#100,.T.);
#147 = ADVANCED_FACE('F_DatumB_PilotBore',(#142,#143),#101,.F.);
#148 = CLOSED_SHELL('TurbineDiskShell',(#144,#145,#146,#147));
#149 = MANIFOLD_SOLID_BREP('HP_Turbine_Disk',#148);
#250 = ADVANCED_BREP_SHAPE_REPRESENTATION('TurbineDiskNominal',(#149,#43),#66);
#251 = SHAPE_DEFINITION_REPRESENTATION(#13,#250);
ENDSEC;
END-ISO-10303-21;`,
      },
    ],
  },

  automationml: {
    filename: "RoboticWorkcell.aml",
    title: "IEC 62714 AutomationML CAEX 3.0 Robotic Workcell Topology",
    description:
      "AutomationML plant hierarchy combining a 6-DOF industrial manipulator, safety PLC controller, and Profinet IO links.",
    viewLabel: "AutomationML CAEX 3.0 InstanceHierarchy",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<CAEXFile SchemaVersion="3.0" FileName="RoboticWorkcell.aml" xmlns="http://www.dke.de/CAEX">
  <SuperiorStandardVersion>AutomationML 2.10</SuperiorStandardVersion>
  <InstanceHierarchy Name="AssemblyCell_01">
    <Version>1.0.0</Version>
    <InternalElement Name="WeldingRobot_KR60" ID="1001" RefBaseSystemUnitPath="RobotLib/Manipulator6DOF">
      <Attribute Name="PayloadKg" AttributeDataType="xs:double"><Value>60.0</Value></Attribute>
      <ExternalInterface Name="ProfinetPort" ID="1002" RefBaseClassPath="AutomationMLInterfaceClassLib/AutomationMLBaseInterface/Communication"/>
      <RoleRequirements RefBaseRoleClassPath="AutomationMLBaseRoleClassLib/AutomationMLBaseRole/Resource"/>
    </InternalElement>
    <InternalElement Name="CellController_PLC" ID="2001" RefBaseSystemUnitPath="ControlLib/SafetyPLC">
      <ExternalInterface Name="ProfinetMaster" ID="2002" RefBaseClassPath="AutomationMLInterfaceClassLib/AutomationMLBaseInterface/Communication"/>
    </InternalElement>
    <InternalLink Name="ProfinetLink_1" RefPartnerSideA="1001:1002" RefPartnerSideB="2001:2002"/>
  </InstanceHierarchy>
  <SystemUnitClassLib Name="RobotLib">
    <SystemUnitClass Name="Manipulator6DOF" />
  </SystemUnitClassLib>
  <SystemUnitClassLib Name="ControlLib">
    <SystemUnitClass Name="SafetyPLC" />
  </SystemUnitClassLib>
</CAEXFile>`,
  },

  gproms: {
    filename: "ExothermicCSTR.gproms",
    title: "gPROMS Non-Isothermal CSTR Process Model",
    description:
      "Equation-oriented process model coupling Arrhenius first-order reaction kinetics with jacketed heat transfer.",
    viewLabel: "gPROMS Process Flowsheet & DAE Equations",
    code: `DECLARE
  TYPE
    Concentration = 1.0 : 0.0 : 100.0 UNIT = "mol/L"
    Temperature   = 350.0 : 250.0 : 600.0 UNIT = "K"
    ReactionRate  = 0.0 : -1000.0 : 1000.0 UNIT = "mol/(L*s)"
  END
END

MODEL ExothermicCSTR
  PARAMETER
    k0   AS REAL DEFAULT 1.2e6
    Ea_R AS REAL DEFAULT 4500.0
    V    AS REAL DEFAULT 2.5
  VARIABLE
    Ca   AS Concentration
    T    AS Temperature
    r_A  AS ReactionRate
  EQUATION
    r_A = k0 * EXP(-Ea_R / T) * Ca ;
    V * $Ca = 1.2 * (2.0 - Ca) - V * r_A ;
    V * 4184.0 * $T = 1.2 * 4184.0 * (300.0 - T) + 65000.0 * V * r_A ;
END

PROCESS ExothermicCstrRun
  UNIT
    R101 AS ExothermicCSTR
  INITIAL
    R101.Ca := 1.0 ;
    R101.T := 310.0 ;
  SOLUTIONPARAMETERS
    ReportingInterval := 0.5 ;
    TotalTime := 30.0 ;
END`,
  },

  cantera: {
    filename: "HydrogenAirMechanism.cti",
    title: "Cantera H2/O2 Elementary Reaction Mechanism",
    description:
      "Gas-phase chemical kinetics mechanism with NASA-7 thermodynamic polynomials and modified Arrhenius rate coefficients.",
    viewLabel: "Cantera Gas-Phase Reaction Network",
    code: `units(length="cm", time="s", quantity="mol", act_energy="cal/mol")

ideal_gas(
    name="h2_air_mix",
    elements="H O N",
    species="H2 O2 H O OH H2O N2",
    reactions="all",
    initial_state=state(temperature=1200.0, pressure=101325.0, mole_fractions="H2:2.0, O2:1.0, N2:3.76")
)

species(name="H2",  atoms="H:2",     thermo=(NASA([200.0, 1000.0], [2.344, 7.981e-3, -1.948e-5, 2.016e-8, -7.376e-12, -917.9, 0.683]), NASA([1000.0, 3500.0], [3.337, -4.940e-5, 4.995e-7, -1.796e-10, 2.003e-14, -950.2, -3.205])))
species(name="O2",  atoms="O:2",     thermo=(NASA([200.0, 1000.0], [3.782, -2.997e-3, 9.847e-6, -9.681e-9, 3.244e-12, -1063.9, 3.658]), NASA([1000.0, 3500.0], [3.283, 1.483e-3, -7.580e-7, 2.095e-10, -2.167e-14, -1088.5, 5.453])))
species(name="H",   atoms="H:1",     thermo=(NASA([200.0, 1000.0], [2.5, 0.0, 0.0, 0.0, 0.0, 25473.7, -0.447]), NASA([1000.0, 3500.0], [2.5, 0.0, 0.0, 0.0, 0.0, 25473.7, -0.447])))
species(name="O",   atoms="O:1",     thermo=(NASA([200.0, 1000.0], [3.168, -3.279e-3, 6.643e-6, -6.128e-9, 2.112e-12, 29122.3, 2.052]), NASA([1000.0, 3500.0], [2.569, -8.597e-5, 4.195e-8, -1.001e-11, 1.228e-15, 29217.6, 4.784])))
species(name="OH",  atoms="O:1 H:1", thermo=(NASA([200.0, 1000.0], [3.992, -2.401e-3, 4.617e-6, -3.881e-9, 1.364e-12, 3615.1, -0.104]), NASA([1000.0, 3500.0], [3.093, 5.484e-4, 1.265e-7, -8.794e-11, 1.174e-14, 3858.7, 4.477])))
species(name="H2O", atoms="H:2 O:1", thermo=(NASA([200.0, 1000.0], [4.199, -2.036e-3, 6.520e-6, -5.488e-9, 1.772e-12, -30293.7, -0.849]), NASA([1000.0, 3500.0], [3.034, 2.177e-3, -1.641e-7, -9.704e-11, 1.682e-14, -30004.3, 4.967])))
species(name="N2",  atoms="N:2",     thermo=(NASA([200.0, 1000.0], [3.299, 1.408e-3, -3.963e-6, 5.642e-9, -2.445e-12, -1020.9, 3.950]), NASA([1000.0, 3500.0], [2.927, 1.488e-3, -5.685e-7, 1.010e-10, -6.753e-15, -922.8, 5.981])))

reaction("H + O2 <=> O + OH", [3.547e15, -0.406, 16599.0])
reaction("O + H2 <=> H + OH", [5.080e04,  2.670,  6290.0])
reaction("H2 + OH <=> H2O + H", [2.160e08, 1.510, 3430.0])`,
  },

  phreeqc: {
    filename: "CalciteEquilibrium.pqi",
    title: "PHREEQC Aqueous Speciation & Calcite Dissolution",
    description:
      "Hydrogeochemical input deck equilibrating a Ca-HCO3-Cl groundwater solution with calcite and CO2(g) partial pressure.",
    viewLabel: "PHREEQC Aqueous Speciation & Mineral Equilibria",
    code: `TITLE Calcite and CO2(g) Equilibrium Speciation
SOLUTION 1 Limestone Aquifer Water
    temp      25.0
    pH        7.35
    pe        4.0
    units     mmol/kgw
    Ca        1.85
    Mg        0.42
    Alkalinity 3.60 as HCO3
    Cl        1.10
EQUILIBRIUM_PHASES 1
    Calcite   0.0   10.0
    CO2(g)   -2.1   1.0
END`,
  },

  smiles: {
    filename: "AnalgesicLibrary.smi",
    title: "OpenSMILES Molecular Library & Lipinski Profile",
    description:
      "Canonical OpenSMILES chemical structure table with aromaticity, stereochemistry, and molecular property checks.",
    viewLabel: "SMILES Molecular Graph & Valence Topology",
    code: `# OpenSMILES Small-Molecule Pharmaceutical & Process Chemistry Library
CC(=O)Oc1ccccc1C(=O)O\tAspirin
CC(=O)Nc1ccc(O)cc1\tParacetamol
CC(C)Cc1ccc(cc1)[C@@H](C)C(=O)O\tDexibuprofen
CN1C=NC2=C1C(=O)N(C(=O)N2C)C\tCaffeine
COc1ccc2cc([C@H](C)C(=O)O)ccc2c1\tNaproxen
Cc1ccc(C)c(Nc2ccccc2C(=O)O)c1C\tMefenamicAcid
CC(C)(C)NCC(O)c1ccc(O)c(CO)c1\tSalbutamol
Fc1ccc(C(c2ccc(F)cc2)N2CCN(CC=Cc3ccccc3)CC2)cc1\tFlunarizine
CN(C)CCC=C1c2ccccc2CCc2ccccc12\tAmitriptyline
CC(=O)N[C@@H](CS)C(=O)O\tN_Acetylcysteine
NS(=O)(=O)c1cc(C(=O)O)c(NCc2ccco2)cc1Cl\tFurosemide
O=C(O)c1ccccc1O\tSalicylicAcid`,
  },

  antimony: {
    filename: "RepressilatorCircuit.ant",
    title: "Antimony Synthetic Transcriptional Repressilator",
    description:
      "Modular human-readable biological network model of the three-gene TetR-LacI-cI synthetic oscillatory circuit.",
    viewLabel: "Antimony Gene Regulatory Network",
    code: `model RepressilatorCircuit()
  compartment cell = 1.0;
  species m_LacI in cell, m_TetR in cell, m_cI in cell;
  species p_LacI in cell, p_TetR in cell, p_cI in cell;

  alpha = 216.0; alpha0 = 0.216; n = 2.0; beta = 0.2;

  J_tx_LacI: => m_LacI; alpha0 + alpha / (1 + p_cI^n);
  J_deg_LacI: m_LacI => ; m_LacI;
  J_tl_LacI: => p_LacI; beta * m_LacI;
  J_pdeg_LacI: p_LacI => ; beta * p_LacI;

  m_LacI = 0.0; m_TetR = 0.5; m_cI = 0.0;
  p_LacI = 5.0; p_TetR = 0.0; p_cI = 0.0;
end`,
  },

  bngl: {
    filename: "EgfrSignaling.bngl",
    title: "BioNetGen Rule-Based EGFR Dimerization & Phosphorylation",
    description:
      "Rule-based signaling model tracking ligand binding, receptor dimerization, trans-autophosphorylation, and Grb2 recruitment.",
    viewLabel: "BioNetGen Rule-Based Contact Map",
    code: `begin model
begin parameters
  kp1  1.0e-3
  km1  0.10
  kp2  5.0e-3
  km2  0.05
  k_p  1.20
end parameters
begin molecule types
  EGF(r)
  EGFR(l,d,Y1068~U~P)
end molecule types
begin seed species
  EGF(r)               1200.0
  EGFR(l,d,Y1068~U)    1000.0
end seed species
begin reaction rules
  R_Bind:  EGF(r) + EGFR(l,d) <-> EGF(r!1).EGFR(l!1,d) kp1, km1
  R_Dimer: EGFR(l!+,d) + EGFR(l!+,d) <-> EGFR(l!+,d!2).EGFR(l!+,d!2) kp2, km2
  R_Phos:  EGFR(d!+,Y1068~U) -> EGFR(d!+,Y1068~P) k_p
end reaction rules
end model`,
  },

  genbank: {
    filename: "pET28a_GFP.gb",
    title: "GenBank T7-lac GFP Expression Plasmid Map",
    description:
      "INSDC GenBank flatfile sequence record with promoter, RBS, His6-GFP coding sequence (CDS), and terminator features.",
    viewLabel: "GenBank Annotated Feature Map",
    code: `LOCUS       pET28a_GFP               180 bp    DNA     circular SYN 01-JAN-2026
DEFINITION  Synthetic T7-lac inducible GFP reporter cassette.
ACCESSION   SYN_GFP_001
FEATURES             Location/Qualifiers
     promoter        1..20
                     /label="T7_promoter"
     RBS             25..36
                     /label="ribosome_binding_site"
     CDS             81..158
                     /gene="gfp"
                     /codon_start=1
                     /product="Green Fluorescent Protein"
     terminator      160..180
                     /label="T7_terminator"
ORIGIN
        1 taatacgact cactataggg agaccacaac ggtttccctc tggaaataat tttgttcaac
       61 tttaagaagg agatatacca tgggcagcag ccatcatcat catcatcaca gcagcggcct
      121 ggtgccgcgc ggcagccata tggccagcta ctcagtaaac ccccttgggg cctctaaacg
//`,
  },

  nmtran: {
    filename: "TwoCompOralPK.ctl",
    title: "NONMEM NM-TRAN Two-Compartment Population PK Control Stream",
    description:
      "Pharmacometric control stream (ADVAN4 TRANS4) with between-subject exponential random effects and proportional residual error.",
    viewLabel: "NM-TRAN Compartmental PK/PD Structure",
    code: `$PROBLEM Oral Two-Compartment Population PK Analysis
$INPUT ID TIME AMT DV MDV EVID WT CRCL
$DATA "../data/pk_phase2.csv" IGNORE=@
$SUBROUTINES ADVAN4 TRANS4
$PK
  TVCL = THETA(1) * (WT / 70.0)**0.75
  TVV2 = THETA(2) * (WT / 70.0)
  TVQ  = THETA(3)
  TVV3 = THETA(4)
  TVKA = THETA(5)
  CL   = TVCL * EXP(ETA(1))
  V2   = TVV2 * EXP(ETA(2))
  Q    = TVQ
  V3   = TVV3
  KA   = TVKA * EXP(ETA(3))
  S2   = V2
$ERROR
  IPRED = F
  Y = IPRED * (1.0 + ERR(1))
$THETA
  (0.1, 4.5, 25.0) ; POP_CL (L/h)
  (1.0, 32.0, 120.0) ; POP_V2 (L)
  (0.1, 2.8, 20.0) ; POP_Q  (L/h)
  (5.0, 48.0, 200.0) ; POP_V3 (L)
  (0.05, 1.1, 5.0) ; POP_KA (1/h)
$OMEGA 0.09 0.06 0.12
$SIGMA 0.04
$ESTIMATION METHOD=1 INTERACTION MAXEVAL=9999 PRINT=5`,
  },

  pdb: {
    filename: "AlphaHelixPeptide.pdb",
    title: "WWPDB Alpha-Helical Peptide & Disulfide Bridge Record",
    description:
      "Protein Data Bank macromolecular structure defining secondary structure HELIX ranges, ATOM coordinates, and CONECT records.",
    viewLabel: "PDB Secondary Structure & Atomic Topology",
    code: `HEADER    DE NOVO PROTEIN                         01-JAN-26   1MSX
TITLE     COMPUTATIONAL ALPHA-HELICAL PEPTIDE FRAGMENT
HELIX    1  H1 ALA A    1  ALA A    5  1                                   5
ATOM      1  N   ALA A   1      10.120  12.450   8.310  1.00 14.20           N
ATOM      2  CA  ALA A   1      11.480  12.920   8.560  1.00 13.80           C
ATOM      3  C   ALA A   1      12.460  11.750   8.620  1.00 14.10           C
ATOM      4  O   ALA A   1      13.660  11.940   8.810  1.00 15.60           O
ATOM      5  CB  ALA A   1      11.880  13.940   7.490  1.00 14.90           C
TER       6      ALA A   1
END`,
  },

  sbol: {
    filename: "ToggleSwitchCassette.sbol",
    title: "SBOL 3.1 Genetic Toggle Switch Cassette",
    description:
      "Synthetic Biology Open Language RDF/XML design ordering Promoter, RBS, CDS, and Terminator SubComponents.",
    viewLabel: "SBOL 3.1 Genetic Construct Architecture",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
         xmlns:sbol="http://sbols.org/v3#"
         xml:base="https://modelscript.org/sbol/">
  <sbol:Component displayId="pTet_Promoter" name="TetR-Repressible Promoter" role="SO:0000167"/>
  <sbol:Component displayId="rbs_B0034" name="Ribosome Binding Site" role="SO:0000139"/>
  <sbol:Component displayId="cds_LacI" name="LacI Repressor CDS" role="SO:0000316"/>
  <sbol:Component displayId="ToggleCassette" name="Toggle Switch Cassette" role="SO:0000804">
    <sbol:SubComponent displayId="sc_pTet" instanceOf="pTet_Promoter" start="1" end="54"/>
    <sbol:SubComponent displayId="sc_rbs" instanceOf="rbs_B0034" start="55" end="66"/>
    <sbol:SubComponent displayId="sc_cds" instanceOf="cds_LacI" start="67" end="1146"/>
  </sbol:Component>
</rdf:RDF>`,
  },

  sedml: {
    filename: "GlycolysisExperiment.sedml",
    title: "SED-ML Level 1 Version 4 Reproducible Time-Course Protocol",
    description:
      "Simulation Experiment Description Markup Language protocol binding KiSAO:0000019 (CVODE) to an SBML pathway model.",
    viewLabel: "SED-ML Simulation Experiment Workflow",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<sedML xmlns="http://sed-ml.org/sed-ml/level1/version4" level="1" version="4">
  <listOfModels>
    <model id="model_glycolysis" language="urn:sedml:language:sbml" source="EnzymeFeedbackPathway.sbml"/>
  </listOfModels>
  <listOfSimulations>
    <uniformTimeCourse id="sim_timecourse" initialTime="0.0" outputStartTime="0.0" outputEndTime="120.0" numberOfSteps="600">
      <algorithm kisaoID="KISAO:0000019"/>
    </uniformTimeCourse>
  </listOfSimulations>
  <listOfTasks>
    <task id="task_baseline" modelReference="model_glycolysis" simulationReference="sim_timecourse"/>
  </listOfTasks>
</sedML>`,
  },

  opensim: {
    filename: "ElbowFlexionHill.osim",
    title: "OpenSim 4.0 Musculoskeletal Elbow Flexion & Hill-Type Muscle",
    description:
      "Biomechanical multibody model coupling humerus and radius-ulna rigid bodies via a revolute elbow joint and Thelen2003Muscle actuator.",
    viewLabel: "OpenSim Musculoskeletal Joint & Hill Muscle Topology",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<OpenSimDocument Version="40000">
  <Model name="ElbowFlexionModel">
    <gravity>0 -9.80665 0</gravity>
    <BodySet>
      <objects>
        <Body name="humerus"><mass>1.85</mass></Body>
        <Body name="radius_ulna"><mass>1.12</mass></Body>
      </objects>
    </BodySet>
    <JointSet>
      <objects>
        <PinJoint name="elbow_joint">
          <socket_parent_frame>humerus</socket_parent_frame>
          <socket_child_frame>radius_ulna</socket_child_frame>
        </PinJoint>
      </objects>
    </JointSet>
    <ForceSet>
      <objects>
        <Thelen2003Muscle name="biceps_brachii">
          <GeometryPath>
            <PathPointSet>
              <objects>
                <PathPoint name="biceps_origin">
                  <socket_parent_frame>humerus</socket_parent_frame>
                  <location>0.01 0.25 0.0</location>
                </PathPoint>
                <PathPoint name="biceps_insertion">
                  <socket_parent_frame>radius_ulna</socket_parent_frame>
                  <location>0.02 0.05 0.0</location>
                </PathPoint>
              </objects>
            </PathPointSet>
          </GeometryPath>
          <max_isometric_force>624.3</max_isometric_force>
          <optimal_fiber_length>0.1157</optimal_fiber_length>
          <tendon_slack_length>0.1923</tendon_slack_length>
        </Thelen2003Muscle>
      </objects>
    </ForceSet>
  </Model>
</OpenSimDocument>`,
  },

  "dicom-rt": {
    filename: "ProstateIMRTPlan.dcm.json",
    title: "DICOM-RT IMRT Treatment Plan & OAR Dose-Volume Constraints",
    description:
      "Radiation oncology treatment plan specifying PTV_7800 target prescription, OAR QUANTEC constraints, and 6 MV photon beams.",
    viewLabel: "DICOM-RT Beam Geometry & DVH Verification",
    code: `{
  "planId": "PROSTATE-IMRT-78GY",
  "planLabel": "PROSTATE_IMRT_78GY",
  "patientId": "PT-30891",
  "frameOfReferenceUid": "1.2.840.10008.5.1.4.1.1.481.3.303",
  "prescribedDoseGy": 78.0,
  "fractions": 39,
  "structures": [
    {
      "roiNumber": 1,
      "name": "PTV_7800",
      "interpretedType": "PTV",
      "volumeCc": 94.2,
      "contours": [
        { "z": 0.0, "geometricType": "CLOSED_PLANAR", "points": [[-30, -30, 0], [30, -30, 0], [30, 30, 0], [-30, 30, 0]] }
      ]
    },
    { "roiNumber": 2, "name": "Rectum", "interpretedType": "ORGAN", "volumeCc": 68.5 },
    { "roiNumber": 3, "name": "Bladder", "interpretedType": "ORGAN", "volumeCc": 182.0 }
  ],
  "beams": [
    {
      "beamNumber": 1,
      "name": "LAO_45",
      "modality": "PHOTON",
      "treatmentDeliveryType": "TREATMENT",
      "energyMeV": 6.0,
      "metersetMu": 142.5,
      "controlPoints": [
        { "index": 0, "cumulativeMetersetWeight": 0.0, "gantryAngleDeg": 45.0, "mlcLeafPairs": [{ "pairIndex": 1, "bankA_mm": -30.0, "bankB_mm": 30.0 }] },
        { "index": 1, "cumulativeMetersetWeight": 1.0, "gantryAngleDeg": 45.0, "mlcLeafPairs": [{ "pairIndex": 1, "bankA_mm": -30.0, "bankB_mm": 30.0 }] }
      ]
    }
  ],
  "dvhs": [
    { "roiNumber": 1, "roiName": "PTV_7800", "d98Gy": 75.1, "d95Gy": 76.2, "d50Gy": 78.0, "d2Gy": 80.4, "meanDoseGy": 78.1, "maxDoseGy": 81.2, "minDoseGy": 73.5 }
  ]
}`,
  },

  cellml: {
    filename: "HodgkinHuxleyMembrane.cellml",
    title: "CellML 2.0 Cardiac & Excitable Membrane Action Potential",
    description:
      "Component-based physiological electrophysiology model enforcing strict dimensional units (mV, ms, uA_per_cm2, mS_per_cm2).",
    viewLabel: "CellML Component Encapsulation & Ion Channel Ports",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://www.cellml.org/cellml/2.0#" name="HodgkinHuxleyMembrane">
  <units name="ms"><unit prefix="milli" units="second"/></units>
  <units name="mV"><unit prefix="milli" units="volt"/></units>
  <component name="membrane">
    <variable name="t" units="ms" interface="public"/>
    <variable name="V" units="mV" initial_value="-75.0" interface="public"/>
    <variable name="Cm" units="dimensionless" initial_value="1.0"/>
    <variable name="I_ion" units="dimensionless" initial_value="0.0" interface="public"/>
  </component>
</model>`,
  },

  febio: {
    filename: "ArterialWallMooneyRivlin.feb",
    title: "FEBio 4.0 Hyperelastic Soft-Tissue Biomechanics",
    description:
      "Nonlinear finite element specification modeling uncoupled Mooney-Rivlin soft tissue under physiological intraluminal pressure.",
    viewLabel: "FEBio Hyperelastic Soft-Tissue Solver Pipeline",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<febio_spec version="4.0">
  <Module type="solid"/>
  <Control>
    <analysis>STATIC</analysis>
    <time_steps>20</time_steps>
    <step_size>0.05</step_size>
  </Control>
  <Material>
    <material id="1" name="ArterialMedia" type="Mooney-Rivlin">
      <density>1060.0</density>
      <c1>18.5e3</c1>
      <c2>4.2e3</c2>
      <k>2.5e6</k>
    </material>
  </Material>
</febio_spec>`,
  },

  nifti: {
    filename: "BrainT1wMNI152.nii.json",
    title: "NIfTI-1 Neuroimaging Volume & RAS+ Affine Registration",
    description:
      "3D T1-weighted MRI header manifest defining isotropic 1 mm voxel geometry and qform/sform affine world coordinate matrices.",
    viewLabel: "NIfTI Voxel Grid to RAS+ World Coordinate Transform",
    code: `{
  "sizeof_hdr": 348,
  "magic": "n+1",
  "datatype": "FLOAT32",
  "dim": [3, 192, 256, 256, 1, 1, 1, 1],
  "pixdim": [1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0],
  "xyzt_units": ["mm", "sec"],
  "qform_code": 1,
  "sform_code": 4,
  "srow_x": [1.0, 0.0, 0.0, -96.0],
  "srow_y": [0.0, 1.0, 0.0, -128.0],
  "srow_z": [0.0, 0.0, 1.0, -128.0]
}`,
  },

  topas: {
    filename: "ProtonBraggPeakWater.topas",
    title: "TOPAS 150 MeV Clinical Proton Beam & Water Phantom Scoring",
    description:
      "Monte Carlo radiation transport parameter file configuring a 150 MeV proton pencil beam and 300-bin Bragg peak depth-dose scorer.",
    viewLabel: "TOPAS Monte Carlo Geometry & Bragg Peak Scoring",
    code: `s:Ge/World/Material  = "Air"
d:Ge/World/HLX       = 50.0 cm
d:Ge/World/HLY       = 50.0 cm
d:Ge/World/HLZ       = 50.0 cm

s:Ge/WaterPhantom/Type     = "TsBox"
s:Ge/WaterPhantom/Parent   = "World"
s:Ge/WaterPhantom/Material = "G4_WATER"
d:Ge/WaterPhantom/HLX      = 15.0 cm
d:Ge/WaterPhantom/HLY      = 15.0 cm
d:Ge/WaterPhantom/HLZ      = 20.0 cm
i:Ge/WaterPhantom/ZBins    = 200

s:So/ProtonBeam/BeamParticle = "proton"
d:So/ProtonBeam/BeamEnergy   = 150.0 MeV
i:So/ProtonBeam/NumberOfHistoriesInRun = 100000

s:Sc/BraggPeakDose/Quantity  = "DoseToMedium"
s:Sc/BraggPeakDose/Component = "WaterPhantom"`,
  },

  "three-mf": {
    filename: "PatientMandibleGuide.3mf",
    title: "3MF Patient-Specific Ti-6Al-4V Surgical Cutting Guide",
    description:
      "Additive manufacturing package defining a watertight 2-manifold mesh with Euler-Poincare chi = 2 topology verification.",
    viewLabel: "3MF Watertight Manifold Mesh & Build Tray",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <basematerials id="1">
      <base name="Ti-6Al-4V ELI" displaycolor="#94A3B8"/>
    </basematerials>
    <object id="2" name="MandibularCuttingGuide" type="model" pid="1" pindex="0">
      <mesh>
        <vertices>
          <vertex x="0.0"  y="0.0"  z="0.0"/>
          <vertex x="24.0" y="0.0"  z="0.0"/>
          <vertex x="12.0" y="20.0" z="0.0"/>
          <vertex x="12.0" y="8.0"  z="16.0"/>
        </vertices>
        <triangles>
          <triangle v1="0" v2="2" v3="1"/>
          <triangle v1="0" v2="1" v3="3"/>
          <triangle v1="1" v2="2" v3="3"/>
          <triangle v1="2" v2="0" v3="3"/>
        </triangles>
      </mesh>
    </object>
  </resources>
  <build><item objectid="2"/></build>
</model>`,
  },

  igtl: {
    filename: "CraniotomyNavSession.igtl.json",
    title: "OpenIGTLink v3 Optical Tracker & Robotic Hand-Eye Calibration",
    description:
      "Computer-assisted surgery navigation stream coupling optical tracker TRANSFORM frames, PivotTip calibration, and AX=XB hand-eye alignment.",
    viewLabel: "OpenIGTLink Surgical Coordinate Frame Chain",
    code: `{
  "protocolVersion": "3.0",
  "sessionName": "Craniotomy_OpticalNav_01",
  "coordinateFrames": [
    { "name": "TrackerBase", "parent": "World" },
    { "name": "PatientReferenceStar", "parent": "TrackerBase" },
    { "name": "SurgicalPointer", "parent": "TrackerBase" }
  ],
  "messages": [
    {
      "type": "TRANSFORM",
      "deviceName": "SurgicalPointerToTracker",
      "timestampNs": 1767225600125000000,
      "matrix4x4": [
        [0.9998, -0.0175, 0.0087, 124.50],
        [0.0175,  0.9998, 0.0052, -42.15],
        [-0.0088, -0.0050, 0.9999, 618.30],
        [0.0,     0.0,     0.0,    1.0]
      ]
    }
  ]
}`,
  },

  powerfactory: {
    filename: "IEEE9_RMS_Governing.dsl",
    title: "DIgSILENT PowerFactory DSL Speed Governor & DGS Grid Exchange",
    description:
      "PowerFactory DSL block definition with lim(), picdrop(), and select() intrinsics coupled to an ElmSym/ElmTr2/ElmLne DGS transmission network.",
    viewLabel: "PowerFactory DSL Block & DGS Grid Pipeline",
    code: `BlkDef 'IEEEG1_Gov'
  inc(wref = 1.0, pset = 0.85, K = 20.0, T1 = 0.1, T3 = 0.25)
  vardef(w) = 'Rotor Speed (p.u.)';
  vardef(pm) = 'Mechanical Power (p.u.)';
  limits(T1)[0.001, 10.0];

  dw = wref - w;
  xe = lim(K * dw + pset, 0.0, 1.05);
  x1. = (xe - x1) / T1;
  pm = select(x1 > 0.0, x1, 0.0);
end`,
  },

  pslf: {
    filename: "WECC_2Bus_Gencc.epc",
    title: "GE PSLF .epc Power Flow & .dyd GENCC / EXST1 Dynamic Deck",
    description:
      "WECC-standard GE PSLF EPC power flow deck with bus/branch/generator/transformer tables and DYD dynamic models (gencc, exst1, tgov1) lowered to the DAE arena.",
    viewLabel: "GE PSLF .epc / .dyd WECC Transmission Pipeline",
    code: `c WECC 2-Bus 500 kV Benchmark (.epc)
case 'WECC 2-Bus 500 kV Benchmark'

b 1 'BUS1_GEN'  500.0 3 1 1 1.0300  0.00 1.100 0.900
b 2 'BUS2_LOAD' 500.0 1 1 1 0.9950 -4.20 1.100 0.900

g 1 '1' 1 450.00 150.00 300.00 -150.00 1.0300 550.0 0.0000 0.2000 550.0 50.0

ld 2 '1' 1 440.00 120.00 0.0 0.0 0.0 0.0 1 1

ln 1 2 '1' 1 0.00150 0.04500 0.08000 600.0 600.0 600.0`,
  },

  asm: {
    filename: "Bsm1WastewaterPlant.asm",
    title: "IWA ASM1 Biological Wastewater Treatment",
    description: "Activated Sludge Model No. 1 biokinetic Monod growth, decay, and nitrification rates.",
    viewLabel: "ASM1 Biokinetic Process Matrix",
    code: `plant Bsm1WastewaterPlant {
  model: ASM1;

  influent {
    flow: 18446.0 m3/day;
    S_S: 69.5;
    S_I: 30.0;
    X_I: 51.2;
    X_S: 202.32;
    X_BH: 28.17;
    S_NH: 31.56;
    S_NO: 0.0;
    S_ND: 6.95;
    X_ND: 10.59;
    S_ALK: 7.0;
  }

  bioreactor ANOXIC_1 {
    type: Anoxic;
    volume: 1000.0 m3;
    kla: 0.0;
  }

  bioreactor AEROBIC_2 {
    type: Aerobic;
    volume: 1333.0 m3;
    kla: 240.0;
    do_target: 2.0;
  }

  clarifier SECONDARY_CLARIFIER {
    area: 1500.0 m2;
    depth: 4.0 m;
    layers: 10;
  }
}`,
  },

  atp: {
    filename: "Energization230kV.atp",
    title: "ATP/EMTP 230 kV Line Energization Switching Transient",
    description:
      "ATP fixed-format card deck for 60 Hz sinusoidal source, breaker closing switch, and Bergeron transmission line.",
    viewLabel: "ATP Switching Surge Network",
    code: `C ATP/EMTP 230 kV Line Energization
BEGIN NEW DATA CASE
  5.0E-5  0.050
/BRANCH
  SRC     BUS1              0.50    10.0
  BUS1    BUS2              1.20    45.0   0.012
/SWITCH
  SRC     BUS1      0.005   1.000
/SOURCE
14SRC               187.8E3   60.0    0.0
BLANK BRANCH
BLANK SWITCH
BLANK SOURCE
BEGIN NEW DATA CASE
BLANK`,
  },

  comtrade: {
    filename: "FaultRecord500kV.cff",
    title: "IEEE C37.111 COMTRADE Oscillography Record",
    description:
      "500 kV transmission fault capture with 3-phase voltage/current analog channels and breaker trip status.",
    viewLabel: "COMTRADE Phasor & Trip Oscillography",
    code: `--- file type: CFG ---
SUBSTATION_500KV,REC_01,2013
4,3A,1D
1,VA,A,,kV,0.1,0,0,-32767,32767,500000,115,P
2,VB,B,,kV,0.1,0,0,-32767,32767,500000,115,P
3,IA,A,,A,0.5,0,0,-32767,32767,2000,5,P
1,52A_TRIP,A,CB1,0
60.0
1
4800,8
01/06/2026,12:00:00.000000
01/06/2026,12:00:00.001458
ASCII
1.0
--- file type: DAT ---
1,0,2887,-1443,450,0
2,208,2840,-1510,510,0
3,417,2775,-1572,620,0
4,625,2692,-1630,1850,0
5,833,2592,-1682,3420,1
6,1042,2476,-1728,3610,1
7,1250,2345,-1768,3580,1
8,1458,2200,-1802,3490,1`,
  },

  dnp3: {
    filename: "SubstationOutstation.dnp3",
    title: "IEEE 1815 DNP3 Substation Telemetry Profile",
    description: "DNP3 outstation point map with analog inputs, binary breaker status, and CROB control points.",
    viewLabel: "DNP3 Outstation Point Map",
    code: `OUTSTATION "Substation_Bay_1" {
  ADDRESS 10;
  MASTER_ADDRESS 1;
  POINT BI 0 "BREAKER_52A" CLASS 1;
  POINT AI 0 "BUS_KV" SCALE 0.01 DEADBAND 0.5;
  POINT AI 1 "FEEDER_MW" SCALE 0.1 DEADBAND 1.0;
  POINT BO 0 "TRIP_CLOSE_CROB";
}`,
  },

  "hec-hms": {
    filename: "UpperWatershed.hms",
    title: "USACE HEC-HMS SCS Curve Number Runoff Basin",
    description: "Hydrologic Modeling System basin deck with SCS CN infiltration and Clark unit hydrograph transform.",
    viewLabel: "HEC-HMS Subbasin Hydrograph",
    code: `Basin: UpperWatershed
     Description: 42.5 km2 Urbanizing Catchment
End:

Subbasin: NorthCreek
     Area: 42.5
     LossRate: SCS
     Percent Impervious Area: 28.0
     Curve Number: 76.0
     Initial Abstraction: 16.0
     Transform: SCS
     Lag Time: 95.0
End:`,
  },

  matpower: {
    filename: "case9.m",
    title: "MATPOWER IEEE 9-Bus AC Optimal Power Flow",
    description: "MATPOWER mpc struct defining baseMVA, bus, gen, branch, and quadratic gencost matrices.",
    viewLabel: "MATPOWER 9-Bus Network",
    code: `function mpc = case9
mpc.version = '2';
mpc.baseMVA = 100;
mpc.bus = [
  1 3 0   0  0 0 1 1.04 0   345 1 1.1 0.9;
  2 2 0   0  0 0 1 1.025 9.3 345 1 1.1 0.9;
  3 1 125 50 0 0 1 1.00 -3.2 345 1 1.1 0.9;
];
mpc.gen = [
  1 71.6 27.0 300 -300 1.04 100 1 250 10;
  2 163.0 6.7 300 -300 1.025 100 1 300 10;
];
mpc.branch = [
  1 2 0.010 0.085 0.176 250 250 250 0 0 1 -360 360;
  2 3 0.017 0.092 0.158 250 250 250 0 0 1 -360 360;
];`,
  },

  mlxtran: {
    filename: "OneCmtOralPK.mlxtran",
    title: "Monolix Mlxtran Population Pharmacokinetic Model",
    description: "Mlxtran ODE structural block with oral absorption rate ka, clearance Cl, and distribution volume V.",
    viewLabel: "Mlxtran PK Compartment Model",
    code: `; Two-compartment oral absorption PK/PD model with saturable elimination
[LONGITUDINAL]
input = {ka, V, Cl, Q, V2, Vmax, Km, Emax, EC50}

EQUATION:
ddt_A_depot = -ka * A_depot
ddt_A_central = ka * A_depot - (Cl / V) * A_central - (Vmax * (A_central / V)) / (Km + A_central / V) - (Q / V) * A_central + (Q / V2) * A_periph
ddt_A_periph = (Q / V) * A_central - (Q / V2) * A_periph

Cc = A_central / V
Cp = A_periph / V2
Effect = Emax * Cc / (EC50 + Cc)

OUTPUT:
output = {Cc, Effect}

PK:
depot(target = A_depot)
compartment(cmt = 1, amount = A_central, volume = V)
compartment(cmt = 2, amount = A_periph, volume = V2)`,
  },

  nmodl: {
    filename: "hh_sodium.mod",
    title: "NEURON NMODL Hodgkin-Huxley Sodium Channel",
    description: "NEURON ion-channel mechanism with STATE gating variables m, h and DERIVATIVE kinetics.",
    viewLabel: "NMODL Ion Channel Kinetics",
    code: `TITLE Squid axon sodium channel
NEURON {
  SUFFIX hh_na
  USEION na READ ena WRITE ina
  RANGE gnabar, ina
}
PARAMETER {
  gnabar = 0.12 (mho/cm2)
  ena = 50.0 (mV)
}
STATE {
  m
  h
}
BREAKPOINT {
  SOLVE states METHOD cnexp
  ina = gnabar * m^3 * h * (v - ena)
}
DERIVATIVE states {
  m' = (minf - m) / mtau
  h' = (hinf - h) / htau
}`,
  },

  oneliner: {
    filename: "FeederProtection.olx",
    title: "ASPEN OneLiner Short-Circuit & Relay Coordination",
    description: "Substation bus, line impedance, and IEEE C37.112 very-inverse overcurrent relay coordination deck.",
    viewLabel: "OneLiner Protection Topology",
    code: `[CASE DATA]
BASE_MVA=100.0, FREQ=60.0, TITLE="138 kV Substation Short-Circuit & Relay Coordination"

[BUS DATA]
101, "SUB_138KV", 138.0, 1, 1
102, "FDR_138KV", 138.0, 1, 1
103, "GEN_13KV", 13.8, 1, 1

[LINE DATA]
"L_138A", 101, 102, "1", 0.015, 0.085, 0.045, 0.250, 0.030, 0.018, 350.0, 24.5
"L_138B", 101, 102, "2", 0.016, 0.088, 0.048, 0.258, 0.029, 0.017, 350.0, 24.5
"XF_MAIN", 101, 103, "T1", 0.002, 0.095, 0.002, 0.095, 0.000, 0.000, 250.0, 0.0

[MUTUAL DATA]
"L_138A", "L_138B", 0.018, 0.115

[GENERATOR DATA]
"G_GRID", 103, 250.0, 0.003, 0.140, 0.002, 0.075

[RELAY OVERCURRENT]
"OC_51_FDR", "SEL_351_FDR", "L_138A", 101, 600.0, 120.0, 1.5, "IEEE_Very_Inverse", 3600.0
"OC_51_BKP", "SEL_351_BKP", "XF_MAIN", 101, 900.0, 200.0, 2.8, "IEEE_Very_Inverse", 5400.0

[RELAY DISTANCE]
"DIST_21", "SEL_421_L1", "L_138A", 101, 4.80, 7.20, 0.35, 11.50, 1.00`,
  },

  scl: {
    filename: "SubstationBay.scd",
    title: "IEC 61850-6 Substation Configuration Language (SCD)",
    description: "IEC 61850 XML Substation Configuration Description with IED protection bay and GOOSE dataset.",
    viewLabel: "IEC 61850 SCL Substation Tree",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<SCL xmlns="http://www.iec.ch/61850/2003/SCL" version="2007" revision="B">
  <Header id="SubstationBay_SCD" version="1.0"/>
  <Substation name="S1_230KV">
    <VoltageLevel name="VL_230">
      <Bay name="BAY_LINE1"/>
    </VoltageLevel>
  </Substation>
  <IED name="IED_PROT_01" type="SEL_421">
    <AccessPoint name="AP1">
      <Server>
        <LDevice inst="LD0">
          <LN0 lnClass="LLN0" inst="" lnType="LLN0_Type"/>
        </LDevice>
      </Server>
    </AccessPoint>
  </IED>
</SCL>`,
  },

  sel: {
    filename: "Relay421Settings.rdb",
    title: "SEL-421 Transmission Line Distance & Overcurrent Settings",
    description: "Schweitzer Engineering Laboratories relay settings block with Zone 1/2 mho reach and SELogic trip.",
    viewLabel: "SEL Protection Zones & SELogic",
    code: `RELAY = "SEL-421"
RID = "LINE_230KV_A"
ACTIVE_GROUP = 1
NFREQ = 60.0
CTRH = 240
CTRL = 240
PTR = 2000

GROUP 1
Z1P = 4.25
Z2P = 6.80
51P1P = 1.25
51P1C = U3
TR = "Z1P OR 51P1T"`,
  },

  waterml: {
    filename: "StreamGaugeSeries.xml",
    title: "OGC WaterML 2.0 Hydrologic Time-Series Observation",
    description: "OGC WaterML 2.0 MeasurementTimeseries XML payload for river stage and discharge gauging.",
    viewLabel: "WaterML 2.0 Observation Series",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<wml2:Collection xmlns:wml2="http://www.opengis.net/waterml/2.0"
                 xmlns:gml="http://www.opengis.net/gml/3.2"
                 xmlns:om="http://www.opengis.net/om/2.0"
                 xmlns:xlink="http://www.w3.org/1999/xlink"
                 gml:id="col_1">
  <wml2:observationMember>
    <om:OM_Observation gml:id="obs_discharge">
      <om:observedProperty xlink:title="Streamflow Discharge"/>
      <om:featureOfInterest>
        <wml2:MonitoringPoint gml:id="MP_01646500">
          <gml:name>POTOMAC RIVER STREAM GAGE</gml:name>
        </wml2:MonitoringPoint>
      </om:featureOfInterest>
      <om:result>
        <wml2:MeasurementTimeseries gml:id="ts_discharge">
          <wml2:defaultPointMetadata>
            <wml2:DefaultTVPMeasurementMetadata>
              <wml2:uom code="m3/s"/>
            </wml2:DefaultTVPMeasurementMetadata>
          </wml2:defaultPointMetadata>
          <wml2:point>
            <wml2:MeasurementTVP>
              <wml2:time>2026-11-01T00:00:00Z</wml2:time>
              <wml2:value>142.5</wml2:value>
            </wml2:MeasurementTVP>
          </wml2:point>
          <wml2:point>
            <wml2:MeasurementTVP>
              <wml2:time>2026-11-01T01:00:00Z</wml2:time>
              <wml2:value>148.2</wml2:value>
            </wml2:MeasurementTVP>
          </wml2:point>
        </wml2:MeasurementTimeseries>
      </om:result>
    </om:OM_Observation>
  </wml2:observationMember>
</wml2:Collection>`,
  },

  magicdraw: {
    filename: "FlightActuatorArch.mdxml",
    title: "MagicDraw / Cameo XMI Block Definition Architecture",
    description:
      "Cameo Systems Modeler XMI defining SysML blocks, directed flow ports, and enterprise stereotype assignments.",
    viewLabel: "MagicDraw BDD & Port Architecture",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<xmi:XMI xmi:version="2.5"
  xmlns:xmi="http://www.omg.org/spec/XMI/20131001"
  xmlns:uml="http://www.omg.org/spec/UML/20131001">
  <uml:Model xmi:id="m_sys" name="FlightControlSystem">
    <packagedElement xmi:type="uml:Class" xmi:id="blk_fcc" name="FlightControlComputer">
      <ownedAttribute xmi:id="p_cmd" name="actuatorCmd" type="Real"/>
    </packagedElement>
    <packagedElement xmi:type="uml:Class" xmi:id="blk_act" name="ElectroHydrostaticActuator">
      <ownedAttribute xmi:id="p_force" name="hingeTorqueNm" type="Real"/>
    </packagedElement>
    <packagedElement xmi:type="uml:Association" xmi:id="assoc_1" name="commands">
      <memberEnd xmi:idref="blk_fcc"/>
      <memberEnd xmi:idref="blk_act"/>
    </packagedElement>
  </uml:Model>
</xmi:XMI>`,
  },

  atopile: {
    filename: "Retro64AudioPower.ato",
    title: "Retro 8-Bit Audio & Power Rail Subsystem (Auto-Layout → PCB Tapeout)",
    description:
      "Declarative atopile hardware module for a C64-inspired +5V/+12V power rail and SID-class analog filter, auto-placed, auto-routed, and taped out to Gerber/IPC-2581/ODB++ and 3D PCBA.",
    viewLabel: "3D Auto-Laid-Out PCBA & Tapeout",
    code: RETRO64_ATOPILE_CODE.trim(),
  },

  kicad: {
    filename: "Retro64_Mainboard.kicad_pcb",
    title: "C64-Inspired 8-Bit Home Computer Mainboard (3D PCBA & Flythrough)",
    description:
      "Cleanroom retro 8-bit motherboard with 6510-class DIP-40 MPU, shielded VIC-II video controller, SID 6581 audio, dual CIAs, 64KB DRAM bank, TO-220 heatsink, gold edge connectors, and live Gerber/IPC-2581/ODB++ tapeout.",
    viewLabel: "3D Populated PCBA & Flythrough",
    code: RETRO64_KICAD_PCB.trim(),
  },

  vhdl: {
    filename: "RippleCarryAdder.vhd",
    title: "IEEE 1076 VHDL Structural Full-Adder Stage",
    description: "Synthesizable VHDL entity and RTL architecture defining combinational sum and carry-out signal flow.",
    viewLabel: "VHDL RTL Block & Signal Graph",
    code: `library ieee;
use ieee.std_logic_1164.all;

entity FullAdder is
  port (
    a    : in  std_logic;
    b    : in  std_logic;
    cin  : in  std_logic;
    sum  : out std_logic;
    cout : out std_logic
  );
end entity FullAdder;

architecture rtl of FullAdder is
begin
  sum  <= a xor b xor cin;
  cout <= (a and b) or (cin and (a xor b));
end architecture rtl;`,
  },

  verilog: {
    filename: "cpu.v",
    title: "MOS 6502 Microprocessor RTL (Arlet Ottens)",
    description:
      "Full synthesizable 8-bit MOS 6502 CPU core with companion BCD ALU, compiled in-browser to cleanroom GDSII, STA, electro-thermal signoff & 3D silicon flythrough.",
    viewLabel: "6502 RTL → Cleanroom GDSII & 3D Flythrough",
    code: fs.readFileSync(path.resolve(__dirname, "fixtures/verilog-6502/cpu.v"), "utf8").trimEnd(),
    companionFiles: [
      {
        filename: "ALU.v",
        langSlug: "verilog",
        code: fs.readFileSync(path.resolve(__dirname, "fixtures/verilog-6502/ALU.v"), "utf8").trimEnd(),
      },
    ],
  },

  stl: {
    filename: "TetraPrismMesh.stl",
    title: "ASCII STL 3D Closed-Manifold Surface Mesh",
    description:
      "Watertight ASCII STL triangular polyhedron evaluated for Euler characteristic (V-E+F=2), volume, and centroid.",
    viewLabel: "3D Triangle Mesh & Mass Properties",
    code: `solid calibration_tetrahedron
  facet normal 0.0 0.0 -1.0
    outer loop
      vertex 0.0 0.0 0.0
      vertex 10.0 0.0 0.0
      vertex 0.0 10.0 0.0
    endloop
  endfacet
  facet normal 0.0 -1.0 0.0
    outer loop
      vertex 0.0 0.0 0.0
      vertex 0.0 0.0 10.0
      vertex 10.0 0.0 0.0
    endloop
  endfacet
  facet normal -1.0 0.0 0.0
    outer loop
      vertex 0.0 0.0 0.0
      vertex 0.0 10.0 0.0
      vertex 0.0 0.0 10.0
    endloop
  endfacet
  facet normal 0.57735 0.57735 0.57735
    outer loop
      vertex 10.0 0.0 0.0
      vertex 0.0 10.0 0.0
      vertex 0.0 0.0 10.0
    endloop
  endfacet
endsolid calibration_tetrahedron`,
  },

  obj: {
    filename: "UnitCubeMesh.obj",
    title: "Wavefront OBJ 3D Quad B-Rep & Outward Normals",
    description:
      "3D quad-face solid mesh triangulated and verified for manifold volume, surface area, and smooth vertex normals.",
    viewLabel: "3D Wavefront OBJ Solid Mesh",
    code: `o UnitCubeSolid
v 0 0 0
v 1 0 0
v 1 1 0
v 0 1 0
v 0 0 1
v 1 0 1
v 1 1 1
v 0 1 1
f 1 4 3 2
f 5 6 7 8
f 1 2 6 5
f 3 4 8 7
f 1 5 8 4
f 2 3 7 6`,
  },

  gerber: {
    filename: "Retro64_TopCopper.gbr",
    title: "C64-Inspired Top Copper (F.Cu) Bus & DIP-40 Gerber Artwork",
    description:
      "RS-274X photoplotter copper artwork with DIP-40 through-hole pad rows, gold-finger user-port pads, 4-bit parallel data bus, and +5V power trunk with 3D copper stackup and IPC-2221 DFM.",
    viewLabel: "3D Copper Stackup & Flythrough",
    code: RETRO64_GERBER_CODE.trim(),
  },

  dxf: {
    filename: "MountingFlange.dxf",
    title: "AutoCAD DXF 2D Flange Profile & Bolt Pattern",
    description:
      "DXF ENTITIES deck defining an outer mounting contour, central bore circle, and M8 perimeter bolt holes.",
    viewLabel: "2D CAD Profile & Feature Tree",
    code: `0
SECTION
2
ENTITIES
0
LINE
8
OUTER_PROFILE
10
0.0
20
0.0
11
120.0
21
0.0
0
CIRCLE
8
BORE
10
60.0
20
40.0
40
20.0
0
ENDSEC
0
EOF`,
  },

  gcode: {
    filename: "PocketMilling.gcode",
    title: "ISO 6983 G-Code 3-Axis CNC Pocket Toolpath",
    description:
      "CNC milling toolpath with rapid positioning (G00), linear feed cuts (G01), and circular arc corner fillets (G03).",
    viewLabel: "3-Axis CNC Toolpath & Feed Envelope",
    code: `O9001 (ROUNDED RECTANGLE POCKET)
G21 G90 G17 G54
S10000 M03
G00 X10 Y0 Z5
G01 Z-3 F300
G01 X70 Y0 F600
G03 X80 Y10 I0 J10
G01 X80 Y50
G03 X70 Y60 I-10 J0
G01 X10 Y60
G00 Z5
M05
M30`,
  },

  gridlabd: {
    filename: "IEEE4NodeFeeder.glm",
    title: "GridLAB-D Distribution Feeder Powerflow Model",
    description:
      "Three-phase unbalanced distribution feeder with overhead line configuration, regulator bus, and ZIP spot load.",
    viewLabel: "GridLAB-D Distribution Feeder Topology",
    code: `module powerflow;

object overhead_line_conductor {
  name cond_acsr;
  geometric_mean_radius 0.0244 ft;
  resistance 0.306 Ohm/mile;
}

object node {
  name bus_source;
  phases "ABCN";
  nominal_voltage 7200;
  bustype SWING;
}

object overhead_line {
  name line_1_2;
  phases "ABCN";
  from bus_source;
  to bus_load;
  length 2000 ft;
}

object load {
  name bus_load;
  phases "ABCN";
  nominal_voltage 7200;
  constant_power_A 150000+75000j;
}`,
  },

  cyme: {
    filename: "UrbanFeeder.sxst",
    title: "Eaton CYME Distribution Network & Spot Loads",
    description:
      "CYME ASCII feeder topology with substation source, primary distribution section, and three-phase customer load.",
    viewLabel: "CYME Distribution Single-Line Diagram",
    code: `[NODES]
N1 0 0 12.47
N2 120 0 12.47
N3 240 40 12.47

[SOURCES]
SUB_1 N1 12.47 12.47

[SECTIONS]
SEC_1 N1 N2 ABC 300 OH_ACSR
SEC_2 N2 N3 ABC 450 OH_ACSR

[SPOT_LOADS]
LD_1 SEC_2 N3 850.0 210.0`,
  },

  powerworld: {
    filename: "ThreeBusAux.aux",
    title: "PowerWorld Simulator .aux Bus & Transmission Case",
    description:
      "PowerWorld auxiliary data deck declaring generator slack bus, PV regulation bus, and 138 kV transmission branch.",
    viewLabel: "PowerWorld One-Line Bus-Branch Graph",
    code: `DATA (Bus, [BusNum,BusName,BusNomVolt,BusSlack])
{
  1 "GEN_SLACK" 138.0 "YES"
  2 "LOAD_CITY" 138.0 "NO"
}
DATA (Gen, [BusNum,GenID,GenMW,GenVoltSet])
{
  1 "1" 125.0 1.02
}
DATA (Branch, [BusNumFrom,BusNumTo,LineCircuit,LineR,LineX])
{
  1 2 "1" 0.02 0.14
}
DATA (Load, [BusNum,LoadID,LoadMW,LoadMVR])
{
  2 "1" 120.0 40.0
}`,
  },

  pypsa: {
    filename: "TwoAreaGrid.pypsa",
    title: "PyPSA Multi-Area DC/AC Optimal Power Flow",
    description:
      "Declarative PyPSA grid network coupling HVDC/AC corridors, dispatchable generation, and regional demand.",
    viewLabel: "PyPSA Network & Optimal Dispatch Graph",
    code: `# PyPSA 3-Area AC/HVDC Optimal Power Flow & Storage Dispatch
network NorthSea_Grid baseMva=100
bus North v_nom=380 carrier=AC x=8.5 y=54.2
bus Central v_nom=380 carrier=AC x=9.8 y=52.1
bus South v_nom=380 carrier=AC x=10.4 y=48.7
generator Wind_Offshore bus=North carrier=wind p_nom=420 p_max_pu=0.85 marginal_cost=0.0 capital_cost=1350
generator Solar_South bus=South carrier=solar p_nom=280 p_max_pu=0.72 marginal_cost=0.0 capital_cost=680
generator CCGT_Central bus=Central carrier=gas p_nom=350 p_min_pu=0.15 marginal_cost=48.5 capital_cost=720
generator Peaker_South bus=South carrier=ocgt p_nom=180 marginal_cost=92.0 capital_cost=420
load Load_North bus=North p_set=140 q_set=25
load Load_Central bus=Central p_set=310 q_set=60
load Load_South bus=South p_set=380 q_set=75
line AC_North_Central bus0=North bus1=Central r=0.015 x=0.120 s_nom=450 length_km=210
line AC_Central_South bus0=Central bus1=South r=0.018 x=0.145 s_nom=400 length_km=260
link HVDC_Bypass bus0=North bus1=South p_nom=250 efficiency=0.965 marginal_cost=1.2
storage_unit BESS_South bus=South p_nom=120 max_hours=4 efficiency_store=0.92 efficiency_dispatch=0.92 standing_loss=0.001`,
  },

  rtds: {
    filename: "RealTimeRack.dft",
    title: "RTDS RSCAD Real-Time Substation EMT Draft",
    description:
      "Real-time digital simulator draft linking a 230 kV Three-Phase Source, Transmission Pi-Section, and Relay Bus.",
    viewLabel: "RTDS Real-Time EMT Rack Schematic",
    code: `CASE Substation_230kV_HIL
TIME_STEP 50e-6
FINISH_TIME 0.25
FREQUENCY 60
SUBSYSTEM 1
COMPONENT SOURCE AC_SRC_230kV nodes=BUS_GEN,0 V=230000 F=60.0 R_SRC=0.85 L_SRC=0.012
COMPONENT XFMR TR_STEPUP nodes=BUS_GEN,BUS_A V1=230000 V2=230000 X_PU=0.085 MVA=300
COMPONENT BREAKER BRK_52A nodes=BUS_A,BUS_A1 R_ON=0.001 R_OFF=1e6 T_OPEN=0.08 T_CLOSE=0.14
COMPONENT R R_LINE1 nodes=BUS_A1,BUS_MID R=1.25
COMPONENT L L_LINE1 nodes=BUS_MID,BUS_B L=0.0328
COMPONENT C C_SHUNT_A nodes=BUS_A1,0 C=4.2e-7
COMPONENT C C_SHUNT_B nodes=BUS_B,0 C=4.2e-7
SUBSYSTEM 2
COMPONENT IBR PV_INVERTER nodes=BUS_B,0 P_REF=45.0 Q_REF=0.0 V_DC=1500
COMPONENT LOAD LOAD_3PH nodes=BUS_B,0 P_MW=150.0 Q_MVAR=30.0 V_NOM=230000`,
  },

  simscript: {
    filename: "HarborQueue.sim",
    title: "SIMSCRIPT II.5 Discrete-Event Port Terminal Model",
    description:
      "Discrete-event stochastic queueing simulation modeling cargo vessels arriving at harbor crane berths.",
    viewLabel: "SIMSCRIPT II.5 Discrete-Event Entity Flow",
    code: `PREAMBLE
  PROCESSES
    INCLUDE SHIP
  RESOURCES
    EVERY BERTH
  DEFINE N.BERTHS AS AN INTEGER VARIABLE
END

MAIN
  LET N.BERTHS = 3
  CREATE EVERY BERTH(1)
  LET U.BERTH(1) = N.BERTHS
  ACTIVATE A SHIP NOW
  START SIMULATION
END

PROCESS SHIP
  REQUEST 1 BERTH
  WORK EXPONENTIAL.F(6.0, 1) HOURS
  RELINQUISH 1 BERTH
  DESTROY THIS SHIP
END`,
  },

  sparql: {
    filename: "PowertrainTraceability.rq",
    title: "SPARQL 1.1 Digital Thread Traceability Query",
    description:
      "Federated RDF graph query linking SysML v2 requirements to Modelica DAE simulation artifacts and verification results.",
    viewLabel: "SPARQL RDF Graph Pattern & Binding Flow",
    code: `PREFIX ms:   <https://modelscript.org/ns/core#>
PREFIX req:  <https://modelscript.org/ns/reqif#>
PREFIX prov: <http://www.w3.org/ns/prov#>

SELECT ?reqId ?modelName ?maxTempK ?status
WHERE {
  ?req a req:Requirement ;
       req:identifier ?reqId ;
       ms:verifiedBy ?model .
  ?model ms:modelName ?modelName ;
         prov:generated ?run .
  ?run ms:peakTemperatureK ?maxTempK ;
       ms:verdict ?status .
  FILTER (?maxTempK < 333.15)
}
ORDER BY DESC(?maxTempK)`,
  },

  c37118: {
    filename: "SubstationPmu.c37118",
    title: "IEEE C37.118.2 Synchrophasor PMU Frame Stream",
    description:
      "60 Hz GPS-synchronized phasor measurement unit frame capturing 138 kV positive-sequence voltage, current, and frequency.",
    viewLabel: "IEEE C37.118 Synchrophasor Frame & DAE Pipeline",
    code: `# IEEE C37.118.2 138 kV Substation Synchrophasor Profile (30 fps)
pmu PMU_SUB_A idcode=101 fnom=60 rate=30
  phasor V1_POS V format=polar scale=1.0 mag=79674.3 ang=0.0
  phasor VA_PH V format=polar scale=1.0 mag=79680.1 ang=-0.2
  phasor VB_PH V format=polar scale=1.0 mag=79665.4 ang=-120.1
  phasor VC_PH V format=polar scale=1.0 mag=79678.0 ang=119.9
  phasor I1_POS I format=polar scale=1.0 mag=420.5 ang=-14.2
  phasor IA_PH I format=polar scale=1.0 mag=421.2 ang=-14.0
  analog P_MW units=MW scale=1.0 init=96.4
  analog Q_MVAR units=MVAR scale=1.0 init=24.1
  analog V_THD units=pct scale=0.01 init=1.45
  digital BREAKER_52A
  digital SYNC_CHECK_25
  frame 2026-06-15T12:00:00.000Z 60.000 0.000
  frame 2026-06-15T12:00:00.033Z 59.982 -0.540
  frame 2026-06-15T12:00:00.067Z 59.975 -0.210
  frame 2026-06-15T12:00:00.100Z 59.988 0.390`,
  },

  iec104: {
    filename: "FeederRtu.iec104",
    title: "IEC 60870-5-104 Substation Telecontrol APDU",
    description:
      "TCP/IP substation SCADA telemetry profile mapping IOA breaker statuses and scaled floating-point bus measurements.",
    viewLabel: "IEC 104 ASDU Telecontrol & DAE Mapping",
    code: `# IEC 60870-5-104 138/23 kV Substation RTU Telecontrol Profile
station RTU_NORTH ca=101 oa=1 port=2404 k=12 w=8 t1=15 t2=10
  point 1001 M_SP_TB_1 Breaker_52A_Closed init=1
  point 1002 M_SP_TB_1 Relay_86_Lockout init=0
  point 1003 M_DP_TB_1 Disconnect_89B_Pos init=2
  point 1004 M_DP_TB_1 TapChanger_Pos init=2
  point 2001 M_ME_TF_1 Bus_138kV_V units=kV scale=1.0 offset=0.0 deadband=0.25 init=138.4
  point 2002 M_ME_TF_1 Feeder_1_MW units=MW scale=1.0 offset=0.0 deadband=0.50 init=48.2
  point 2003 M_ME_TF_1 Feeder_1_MVAR units=MVAR scale=1.0 offset=0.0 deadband=0.50 init=11.6
  point 2004 M_ME_TF_1 Xfmr_TopOil_C units=degC scale=1.0 offset=0.0 deadband=0.50 init=64.5
  point 2501 M_IT_NA_1 Export_Energy_MWh units=MWh scale=1.0 init=14820.0
  point 3001 C_SC_NA_1 Trip_Breaker_52A
  point 3002 C_DC_NA_1 Operate_Disconnect_89B
  point 3101 C_SE_NC_1 AVR_Voltage_Setpoint units=kV scale=1.0 init=138.0`,
  },

  plscadd: {
    filename: "TransmissionSpan230kV.plscadd",
    title: "PLS-CADD 230 kV Overhead Line Catenary & Sag-Tension",
    description:
      "Transmission corridor model with steel lattice towers, ACSR Drake conductor parameters, and catenary ruling-span tension.",
    viewLabel: "PLS-CADD Catenary Profile & Tower Clearance",
    code: `# PLS-CADD 230 kV Multi-Span Corridor & Terrain Profile
LINE CORRIDOR_230KV voltage_kv=230 freq=60
CONDUCTOR Drake_795 weight_n_per_m=16.0 r_ohm_per_km=0.072 gmr_m=0.0114 rated_tension_n=140000
CONDUCTOR OPGW_48F weight_n_per_m=5.8 r_ohm_per_km=0.410 gmr_m=0.0042 rated_tension_n=68000
STRUCTURE T101 station_m=0 x=0 y=0 z_base=100.0 height_m=32.0 phase_spacing_m=6.0
STRUCTURE T102 station_m=320 x=320 y=0 z_base=104.5 height_m=32.0 phase_spacing_m=6.0
STRUCTURE T103 station_m=680 x=680 y=15 z_base=112.0 height_m=34.0 phase_spacing_m=6.0
STRUCTURE T104 station_m=990 x=990 y=15 z_base=106.0 height_m=32.0 phase_spacing_m=6.0
SPAN S101 from=T101 to=T102 conductor=Drake_795 tension_n=31500 min_clearance_m=7.6
SPAN S102 from=T102 to=T103 conductor=Drake_795 tension_n=32200 min_clearance_m=7.6
SPAN S103 from=T103 to=T104 conductor=Drake_795 tension_n=31000 min_clearance_m=7.6
TERRAIN 160 0 103.8 VALLEY_CROSSING
TERRAIN 500 8 109.2 HIGHWAY_7_ROW
TERRAIN 835 15 110.4 CREEK_BANK`,
  },

  las: {
    filename: "NorthSeaGammaLog.las",
    title: "CWLS LAS 2.0 Petrophysical Wireline Well Log",
    description:
      "Depth-indexed borehole ASCII log recording gamma ray, bulk density, and deep resistivity across sandstone pay zones.",
    viewLabel: "CWLS LAS Wellbore Depth & Curve Profile",
    code: `~VERSION INFORMATION
  VERS.                          2.0 : CWLS LOG ASCII STANDARD - VERSION 2.0
  WRAP.                          NO  : ONE LINE PER DEPTH STEP
~WELL INFORMATION
  STRT.M                      2400.0 : START DEPTH
  STOP.M                      2402.0 : STOP DEPTH
  STEP.M                         0.5 : STEP
  NULL.                      -999.25 : NULL VALUE
  WELL.                  NORTH-SEA-4 : WELL NAME
~CURVE INFORMATION
  DEPT.M                             : DEPTH
  GR  .GAPI                          : GAMMA RAY
  RHOB.G/C3                          : BULK DENSITY
  RT  .OHMM                          : DEEP RESISTIVITY
~ASCII
  2400.0   48.2   2.34   18.5
  2400.5   32.6   2.21   42.0
  2401.0   29.4   2.18   54.8
  2401.5   35.1   2.23   38.2
  2402.0   64.0   2.48   11.4`,
  },

  acsl: {
    filename: "DampedOscillator.csl",
    title: "ACSL Continuous-Discrete Hybrid Oscillator",
    description:
      "Advanced Continuous Simulation Language program integrating second-order damped dynamics with first-order lag filtering.",
    viewLabel: "ACSL Dynamic Block & Integration Schedule",
    code: `PROGRAM HYBRID_OSC
  INITIAL
    CONSTANT wn = 2.0, zeta = 0.1
    x_init = 1.0
  END
  DYNAMIC
    DERIVATIVE
      acc = -wn**2 * x - 2.0 * zeta * wn * v
      v = INTEG(acc, 0.0)
      x = INTEG(v, x_init)
      y_filt = REALPL(0.5, x, 0.0)
    END
    TERMT(t >= 10.0)
  END
END`,
  },

  csmp: {
    filename: "SpringMassDamper.csmp",
    title: "IBM CSMP III / CSSL-67 Spring-Mass-Damper",
    description:
      "Classic Continuous System Modeling Program deck solving second-order mechanical vibration via INTGRL blocks.",
    viewLabel: "CSMP Analog-Block Integration Graph",
    code: `TITLE SPRING MASS DAMPER SYSTEM
PARAM M = 2.0, C = 0.5, K = 8.0
INCON X0 = 1.5, V0 = 0.0
DYNAMIC
SORT
  FORCE = -C * XD - K * X
  XDD = FORCE / M
  XD = INTGRL(V0, XDD)
  X = INTGRL(X0, XD)
TIMER FINTIM = 5.0, DELT = 0.01, OUTDEL = 0.1
METHOD RKS
END`,
  },

  dynamo: {
    filename: "LogisticGrowth.dyn",
    title: "DYNAMO System Dynamics Population & Carrying Capacity",
    description:
      "MIT System Dynamics level-rate difference equation model tracking logistic population growth toward carrying capacity.",
    viewLabel: "DYNAMO Stock-and-Flow Causal Loop",
    code: `NOTE LOGISTIC POPULATION GROWTH MODEL
L POP.K=POP.J+(DT)*(BIRTH.JK-DEATH.JK)
N POP=100
R BIRTH.KL=POP.K*RMAX*(1-POP.K/CAP)
R DEATH.KL=POP.K*DR
A RATIO.K=POP.K/CAP
C RMAX=0.2, CAP=1000, DR=0.05
SPEC DT=0.1/LENGTH=50/PLTPER=1`,
  },

  esl: {
    filename: "BouncingBall.esl",
    title: "ESL Hybrid Ballistic Impact & Restitution",
    description:
      "European Simulation Language modular study with submodel invocation, continuous kinematics, and discrete impact events.",
    viewLabel: "ESL Modular Submodel & Hybrid Event Graph",
    code: `STUDY HybridDemo
  SUBMODEL Scale(IN REAL: x; OUT REAL: y)
  DYNAMIC
    y = 2.0 * x;
  END SUBMODEL Scale

  MODEL Bouncer
    CONSTANT REAL: g = 9.81, e = 0.8;
    REAL: h, v, scaled_h;
  INITIAL
    h = 10.0; v = 0.0;
  DYNAMIC
    v' = -g;
    h' = v;
    Scale(h, scaled_h);
    WHEN h <= 0.0 AND v < 0.0 THEN
      v := -e * v;
      h := 0.0;
    END_WHEN
  END MODEL Bouncer
END STUDY HybridDemo`,
  },

  gpss: {
    filename: "MachineShopQueue.gps",
    title: "GPSS Discrete-Event Single-Server Queue",
    description:
      "General Purpose Simulation System transaction flow modeling job arrivals, queue waiting statistics, and machine service.",
    viewLabel: "GPSS Transaction Block Flowchart",
    code: `* MODEL: MachineShopQueue
       GENERATE 18,6
       QUEUE    MACH_Q
       SEIZE    LATHE
       DEPART   MACH_Q
       ADVANCE  16,4
       RELEASE  LATHE
       TERMINATE 1
       START    100`,
  },

  slam: {
    filename: "CombinedTankDock.slam",
    title: "SLAM II Combined Network & Continuous Tank Model",
    description:
      "Simulation Language for Alternative Modeling combining differential state equations with discrete dock resource queues.",
    viewLabel: "SLAM II Combined Network-Continuous Graph",
    code: `GEN, PRITSKER, DAE_TANK, 1/1/1979, 1;
CONTINUOUS, 2, 1, 0.01, 0.1, 0.1;
INTLC, SS(1)=10.0, SS(2)=50.0, XX(1)=2.0;
DD(1) = 100.0 * XX(1) - 25.0;
DD(2) = 25.0 - 0.1 * SS(2);
NETWORK;
  RESOURCE/DOCK(2), 1;
  QUEUE(1), 0, 20;
ENDNETWORK;
  FIN;`,
  },

  lustre: {
    filename: "ClockedIntegrator.lus",
    title: "Lustre Synchronous Dataflow Clocked Integrator",
    description:
      "Formally verified synchronous dataflow node computing discrete-time integration with sampled clock sub-streams.",
    viewLabel: "Lustre Synchronous Dataflow & Clock Tree",
    code: `-- Synchronous Anti-Windup PI Controller & Clocked Integrator
const
  KP: real = 1.80;
  KI: real = 0.45;
  AW_GAIN: real = 1.25;
  U_MAX: real = 10.0;

function Clamp(x, lo, hi: real) returns (y: real);
let
  y = if x < lo then lo else if x > hi then hi else x;
tel

node ClockedIntegrator(u, dt: real; tick, reset: bool)
returns (y, u_sat: real; ys: real when tick);
var
  u_unsat: real;
  err_aw: real;
  y_next: real;
let
  u_unsat = KP * u + (0.0 -> pre(y));
  u_sat = Clamp(u_unsat, -U_MAX, U_MAX);
  err_aw = u - AW_GAIN * (0.0 -> (pre(u_unsat) - pre(u_sat)));
  y_next = 0.0 -> (pre(y) + dt * (KI * err_aw));
  y = if reset then 0.0 else y_next;
  ys = y when tick;
  assert (u_sat >= -U_MAX) and (u_sat <= U_MAX);
tel`,
  },

  esterel: {
    filename: "AbroController.strl",
    title: "Esterel Synchronous Reactive ABRO Watchdog",
    description:
      "Deterministic synchronous reactive controller waiting concurrently for inputs A and B with immediate reset on R.",
    viewLabel: "Esterel Concurrent Reactive Automaton",
    code: `module ABRO:
input A, B, R;
output O;

loop
  [ await A || await B ];
  emit O
each R
end module`,
  },

  sdl: {
    filename: "WatchdogTimer.sdl",
    title: "ITU-T SDL-88 Communicating Extended FSM",
    description:
      "Specification and Description Language block and process hierarchy communicating asynchronously via typed signal channels.",
    viewLabel: "SDL-88 System, Channel & EFSM Process Diagram",
    code: `SYSTEM WatchdogSys;
  SIGNAL Kick, Alarm;
  CHANNEL C_WD
    FROM WdBlock TO ENV WITH Alarm;
  ENDCHANNEL C_WD;
  BLOCK WdBlock;
    PROCESS Watchdog;
      DCL misses Integer := 0;
      DCL armed Boolean := True;
      START;
        NEXTSTATE Armed;
      STATE Armed;
        INPUT Kick;
          TASK misses := 0;
          NEXTSTATE Armed;
    ENDPROCESS Watchdog;
  ENDBLOCK WdBlock;
ENDSYSTEM WatchdogSys;`,
  },

  edif: {
    filename: "RcFilterNetlist.edf",
    title: "EDIF 2.0.0 Hierarchical Schematic Netlist",
    description:
      "Electronic Design Interchange Format S-expression netlist describing a series-RC low-pass filter cell and port connectivity.",
    viewLabel: "EDIF 2.0.0 Cell & Net Connectivity Graph",
    code: `(edif RC_Filter
  (edifVersion 2 0 0)
  (edifLevel 0)
  (keywordMap (keywordLevel 0))
  (external PRIM_LIB
    (edifLevel 0)
    (technology (numberDefinition))
    (cell RES
      (cellType GENERIC)
      (view PRIM
        (viewType NETLIST)
        (interface (port A) (port B))))
    (cell CAP
      (cellType GENERIC)
      (view PRIM
        (viewType NETLIST)
        (interface (port A) (port B)))))
  (library MAIN_LIB
    (edifLevel 0)
    (technology (numberDefinition))
    (cell TOP_RC
      (cellType GENERIC)
      (view NETLIST
        (viewType NETLIST)
        (interface (port VIN (direction INPUT)) (port VOUT (direction OUTPUT)) (port GND (direction INOUT)))
        (contents
          (instance R1 (viewRef PRIM (cellRef RES (libraryRef PRIM_LIB))))
          (instance C1 (viewRef PRIM (cellRef CAP (libraryRef PRIM_LIB))))
          (net N_IN (joined (portRef VIN) (portRef A (instanceRef R1))))
          (net N_OUT (joined (portRef VOUT) (portRef B (instanceRef R1)) (portRef A (instanceRef C1))))
          (net N_GND (joined (portRef GND) (portRef B (instanceRef C1))))))))
  (design RC_Filter (cellRef TOP_RC (libraryRef MAIN_LIB))))`,
  },

  gdsii: {
    filename: "UnitRectCell.gds",
    title: "Calma GDSII Unit Rectangle Mask Cell (UNIT_RECT)",
    description:
      "Semiconductor lithography mask cell (STRNAME UNIT_RECT) defining a 500 x 250 nm boundary polygon on layer 5 in nanometer database units.",
    viewLabel: "GDSII Mask Layer & Polygon Stack",
    code: `HEADER 600
BGNLIB
LIBNAME CMOS_STDCELL
UNITS 1e-3 1e-9

BGNSTR
STRNAME UNIT_RECT
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 0: 0  500: 0  500: 250  0: 250  0: 0
  ENDEL
ENDSTR
ENDLIB`,
  },

  cif: {
    filename: "MetalViaCell.cif",
    title: "Caltech Intermediate Form (CIF 2.0) IC Layout",
    description:
      "Symbolic VLSI mask layout with hierarchical symbol definitions, Manhattan boxes, and mirrored/rotated cell calls.",
    viewLabel: "CIF 2.0 Hierarchical Mask Layout",
    code: `DS 1 100/1;
  L CMF;
  B 400 200 200 100;
  L CAA;
  B 300 120 200 100;
DF;
C 1;
C 1 MX T 1000 0;
C 1 R 0 1 T 0 1000;
E`,
  },

  mcnp: {
    filename: "GodivaCriticalSphere.mcnp",
    title: "MCNP6 Bare HEU Godiva Criticality Benchmark",
    description:
      "Monte Carlo N-Particle transport deck modeling a bare enriched uranium sphere with water reflector and KCODE eigenvalue.",
    viewLabel: "MCNP CSG Cell-Surface & Neutron Transport Graph",
    code: `Godiva Reactor Criticality Benchmark
1 1 -18.74 -1 IMP:N=1
2 2 -1.0    1 -2 IMP:N=1
3 0         2 IMP:N=0

1 SO 8.741
2 SO 15.0

MODE N
M1 92235.80c 1.0
M2 1001.80c 2.0 8016.80c 1.0
KCODE 1000 1.0 10 50`,
  },

  melcor: {
    filename: "TwoVolumeCore.mel",
    title: "MELCOR Severe Accident Control-Volume Thermal Hydraulics",
    description:
      "Sandia nuclear containment deck coupling primary RCS control volume, containment atmosphere, and inter-volume flow path.",
    viewLabel: "MELCOR Control Volume & Flow Path Nodalization",
    code: `MELGEN_INPUT
TITLE 'TwoVolumeCoreDAE'
EXEC_INPUT
  EXEC_TSTART 0.0
  EXEC_TEND 10.0
  EXEC_DT 0.02 0.5 1.0e-5
CVH_INPUT
  CV_ID 'Primary' 100 NORMAL
  CV_THR 1.55e7 580.0
  CV_PAS 50.0
  CV_ID 'Containment' 200 NORMAL
  CV_THR 1.0e5 300.0
  CV_PAS 5000.0
FL_INPUT
  FL_ID 'BreakPath' 10
  FL_FT 100 200 0.0 0.0
  FL_GEO 0.05 1.0 1.0
END`,
  },

  scale: {
    filename: "IodineXenonDecay.scale",
    title: "SCALE / ORIGEN Fission-Product Decay & Transmutation",
    description:
      "ORNL nuclear fuel depletion sequence solving I-135 to Xe-135 radioactive decay and neutron absorption chains.",
    viewLabel: "SCALE/ORIGEN Nuclide Transmutation Chain",
    code: `=origen
Iodine-135 Xenon-135 Decay Chain
case(decay) {
  mat {
    units=atoms
    iso=[ i135=1.0e16 ]
  }
  time { units=hours t=[ 1 6 12 24 ] }
  flux=[ 0 0 0 0 ]
}
end`,
  },

  sinda: {
    filename: "SpacecraftThermalWall.sin",
    title: "SINDA/FLUINT Spacecraft Thermal Conductor Network",
    description:
      "Lumped-parameter orbital thermal analyzer solving conductive and Stefan-Boltzmann radiative heat transfer across nodes.",
    viewLabel: "SINDA Thermal Capacitance & Conductor Network",
    code: `HEADER OPTIONS DATA
  TITLE = "Spacecraft Thermal RC+Rad Network"
HEADER NODE DATA
  -1, 500.0, 0.0   $ hot boundary node
   2, 400.0, 120.0 $ inner wall capacitance
   3, 350.0, 120.0 $ outer shield capacitance
  -4, 300.0, 0.0   $ deep-space sink
HEADER CONDUCTOR DATA
  101, 1, 2, 12.5   $ linear conduction G
  -102, 2, 3, 0.85  $ radiation view-factor
  -103, 3, 4, 0.92  $ outer shield to deep-space sink`,
  },

  trasys: {
    filename: "ParallelDisksViewFactor.tra",
    title: "NASA TRASYS Spacecraft Radiative View-Factor Model",
    description:
      "Thermal radiation analyzer geometry defining parallel coaxial disk surfaces, optical emissivities, and nodal assignments.",
    viewLabel: "TRASYS Surface Enclosure & Script-F Matrix",
    code: `C NASA TRASYS Spacecraft Radiator & Sun-Shield Thermal Radiation Model
HEADER OPTIONS DATA
  TITLE = GEO Communication Satellite Radiator Enclosure
  MODEL = GEO_RAD_ENCLOSURE
  UNITS = SI
  RAYS = 5000 $ Monte Carlo view-factor ray count
HEADER SURFACE DATA
  S D1 DISK R=1.0 NODE=101 PROP=0.50, 0.85 ACTIVE=TOP SHADE=YES TZ=0.0
  S D2 DISK R=1.0 NODE=102 PROP=0.50, 0.65 ACTIVE=BOTTOM SHADE=YES TZ=1.0
  S RAD_PANEL RECTANGLE W=2.4 H=1.6 NODE=103 PROP=WHITE_PAINT_Z93 ACTIVE=TOP SHADE=YES TX=1.8 TZ=0.5
  S SHIELD CYLINDER R=1.2 L=1.0 NODE=104 PROP=GOLD_KAPTON ACTIVE=BOTH SHADE=YES TZ=0.0
  S ADAPTER CONE R1=1.2 R2=0.7 L=0.6 NODE=105 PROP=SILVER_TEFLON ACTIVE=TOP TZ=-0.6
HEADER ORBIT DATA
  PLANET = EARTH
  ALTITUDE = 420.0
  BETA = 23.5
  SOLAR = 1361.0
  ALBEDO = 0.30
  PLANETIR = 237.0
HEADER OPERATIONS DATA
  FFCAL
  CALL RKCAL(EPS=0.001)
  QCAL
END OF DATA`,
  },

  nec2: {
    filename: "HalfWaveDipole.nec",
    title: "NEC-2 Thin-Wire Half-Wave Dipole Antenna",
    description:
      "Method-of-Moments electromagnetic deck discretizing a resonant 300 MHz half-wave wire dipole with far-field pattern sweep.",
    viewLabel: "NEC-2 Wire Segmentation & Radiation Pattern",
    code: `CM Thin Half-Wave Dipole Benchmark (L = 0.5 lambda)
CE
GW 1 31 0 0 -0.25 0 0 0.25 0.0001
GE 0
FR 0 1 0 0 299.792458 0
EX 0 1 16 0 1.0 0.0
RP 0 37 1 1000 0 0 5 0
EN`,
  },

  datcom: {
    filename: "Naca0012Wing.dcm",
    title: "USAF Digital DATCOM Subsonic Wing Aerodynamics",
    description:
      "Stability and control aerodynamic synthesis deck computing lift, drag, and pitching-moment derivatives across AoA.",
    viewLabel: "Digital DATCOM Planform & Aero Derivatives",
    code: `CASEID HIGH AR NACA 0012 WING
DIM M
DERIV DEG
 $FLTCON NMACH=1.0, MACH(1)=0.05, NALPHA=5.0,
  ALSCHD(1)=-2.0,0.0,2.0,4.0,6.0, NALT=1.0, ALT(1)=0.0$
 $WGPLNF CHRDR=1.0, CHRDTP=1.0, SSPNE=6.0, SSPN=6.0,
  SAVSI=0.0, TWISTA=0.0, DHDADI=0.0, TYPE=1.0$
NACA-W-4-0012`,
  },

  cea: {
    filename: "SsmeRocketCombustion.cea",
    title: "NASA CEA Rocket Chemical Equilibrium & Nozzle Expansion",
    description:
      "Gibbs free energy minimization deck for LH2/LOX chamber combustion at 200 bar and supersonic area ratio 77.5.",
    viewLabel: "NASA CEA Chamber Equilibrium & Nozzle Flow",
    code: `# NASA CEA SSME-Class LOX/LH2 Chamber & Supersonic Nozzle Expansion
! Multi-point chamber pressure & O/F mixture ratio sweep
problem case=SSME rocket equilibrium
  p,bar=180,200,220
  o/f=5.5,6.0
  pi/pe=10,100
  subar=3.0 supar=12.0,77.5
reactants
  fuel=H2(L) wt%=100 t(k)=20.27
  oxid=O2(L) wt%=100 t(k)=90.17
only H2O H2 O2 OH H O
output
  siunits transport short trace=1e-5
end`,
  },

  gams: {
    filename: "DietAllocation.gms",
    title: "GAMS Algebraic Linear Optimization Model",
    description:
      "General Algebraic Modeling System formulation declaring indexed sets, nutrient balance constraints, and cost minimization.",
    viewLabel: "GAMS Algebraic LP Variable-Constraint Graph",
    code: `Sets
  f foods     / bread, milk, eggs /
  n nutrients / cal, prot / ;
Parameters
  cost(f)  unit cost / bread 2, milk 3, eggs 4 / ;
Variables
  x(f)     servings
  z        total cost ;
Positive Variable x ;
Equations
  obj      objective ;
obj .. z =e= sum(f, cost(f)*x(f)) ;
Model diet / all / ;
Solve diet using lp minimizing z ;`,
  },

  mps: {
    filename: "AfiroMini.mps",
    title: "IBM MPS Fixed-Column Linear Programming Matrix",
    description:
      "Standard sparse LP matrix format specifying objective row, equality/inequality constraints, coefficients, and RHS bounds.",
    viewLabel: "MPS Sparse Constraint Matrix & Simplex Flow",
    code: `* Netlib-style AFIRO mini-benchmark
NAME          AFIRO_MINI
ROWS
 N  COST
 E  R09
 E  R10
 L  X05
COLUMNS
    X01       COST          -0.4   R09            1.0
    X02       COST          -0.2   R10            1.0
RHS
    RHS1      R09          80.0    R10           40.0
ENDATA`,
  },

  "cplex-lp": {
    filename: "ProductionMix.lp",
    title: "CPLEX LP / LINDO Production Mix Optimization",
    description:
      "Human-readable linear programming formulation maximizing profit subject to machine-hour and labor capacity bounds.",
    viewLabel: "CPLEX LP Objective & Polytope Constraints",
    code: `! Classic LINDO production-mix LP
MAX 20 ASTRO + 30 COSMO
SUBJECT TO
  ASTRO_CAP: ASTRO <= 60
  COSMO_CAP: COSMO <= 50
  LABOR:     ASTRO + 2 COSMO <= 120
BOUNDS
  ASTRO >= 0
  COSMO >= 0
END`,
  },

  iges: {
    filename: "BracketProfile.igs",
    title: "IGES 5.3 Neutral B-Rep CAD Exchange",
    description:
      "Initial Graphics Exchange Specification ASCII file containing directory entries and 3D line/arc parameter records.",
    viewLabel: "IGES 5.3 Directory & Parameter Entity Tree",
    code: `IGES 5.3 Machined Mounting Bracket Profile (ModelScript CAD)            S      1
1H,,1H;,10HBRACKET_2D,11Hbracket.igs,15HModelScript-CAD,15HModelScript 1G      1
.0,32,38,6,308,15,10HBRACKET_2D,1.0,2,2HMM,1,0.0,15H20260101.000000,1.0EG      2
-6,1000.0,11HModelScript,13HPrecision CAD,11,0,15H20260101.000000;      G      3
     110       1       0       1       0       0       0       000000000D      1
     110       0       0       1       0                EDGE_BTM       0D      2
     110       2       0       1       0       0       0       000000000D      3
     110       0       0       1       0                EDGE_RGT       0D      4
     110       3       0       1       0       0       0       000000000D      5
     110       0       0       1       0                EDGE_TOP       0D      6
     110       4       0       1       0       0       0       000000000D      7
     110       0       0       1       0                EDGE_LFT       0D      8
     100       5       0       1       0       0       0       000000000D      9
     100       0       0       1       0                BORE_CTR       0D     10
110,0,0,0,120,0,0;                                                     1P      1
110,120,0,0,120,60,0;                                                  3P      2
110,120,60,0,0,60,0;                                                   5P      3
110,0,60,0,0,0,0;                                                      7P      4
100,0,60,30,72,30,72,30;                                               9P      5
S0000001G0000003D0000010P0000005                                        T      1`,
  },

  apt: {
    filename: "PocketContour.apt",
    title: "ISO 4342 APT Multi-Axis NC Toolpath",
    description:
      "Automatically Programmed Tool cutter-location definition computing pocket motion across planar points and circles.",
    viewLabel: "APT Cutter Location (CLDATA) Trajectory",
    code: `PARTNO MILL_BRACKET_01
UNITS/MM
P0 = POINT/0.0, 0.0, 25.0
P1 = POINT/20.0, 15.0, -5.0
P2 = POINT/80.0, 15.0, -5.0
L1 = LINE/P1, P2
C1 = CIRCLE/80.0, 35.0, -5.0, 20.0
CUTTER/10.0
SPINDL/8000, CLW
FEDRAT/450.0, MMPM
FROM/P0
GOTO/P1
GOTO/P2
FINI`,
  },

  lsdyna: {
    filename: "SteelBarImpact.k",
    title: "LS-DYNA / DYNA3D Explicit Structural Impact Deck",
    description:
      "Keyword-card finite-element deck defining elastic steel material, solid mesh nodes/elements, and impact velocity.",
    viewLabel: "LS-DYNA Part, Section & Explicit Timestep Graph",
    code: `*KEYWORD
*TITLE
Steel Bar Explicit Axial Impact
*NODE
1, 0.000, 0.000, 0.000, 0, 0
2, 0.010, 0.000, 0.000, 0, 0
3, 0.010, 0.010, 0.000, 0, 0
4, 0.000, 0.010, 0.000, 0, 0
5, 0.000, 0.000, 0.025, 0, 0
6, 0.010, 0.000, 0.025, 0, 0
7, 0.010, 0.010, 0.025, 0, 0
8, 0.000, 0.010, 0.025, 0, 0
*ELEMENT_SOLID
1, 1, 1, 2, 3, 4, 5, 6, 7, 8
*PART
SteelBar
         1         1         1         0         0         0         0         0
*SECTION_SOLID
         1         1
*MAT_ELASTIC
         1    7850.0  2.10E+11      0.30
*CONTROL_TERMINATION
     0.010
*END`,
  },

  apdl: {
    filename: "CantileverBeam.apdl",
    title: "ANSYS APDL Parametric BEAM188 Cantilever",
    description:
      "Parametric finite-element macro building a rectangular steel cantilever beam with tip load and static deflection solve.",
    viewLabel: "ANSYS APDL Pre-Processor & Structural Solve",
    code: `/TITLE, Cantilever BEAM188 Benchmark
/UNITS, SI
/PREP7
E_MOD = 2.1E11
B_WID = 0.05
H_DEP = 0.10
L_LEN = 2.0
P_LOAD = 5000.0
ET, 1, BEAM188
MP, EX, 1, E_MOD
MP, PRXY, 1, 0.3
SECTYPE, 1, BEAM, RECT
SECDATA, B_WID, H_DEP
FINISH`,
  },

  plot3d: {
    filename: "WingBlockGrid.xyz",
    title: "NASA PLOT3D Structured Multi-Block CFD Grid",
    description:
      "Structured curvilinear CFD grid tracking 4 x 3 x 2 block dimensions and planar X, Y, Z vertex coordinates.",
    viewLabel: "PLOT3D Multi-Block Structured Mesh Topology",
    code: `# NASA PLOT3D Structured Grid (4 x 3 x 2 planar slice)
1
4 3 2
# X coordinates
0.0 1.0 2.0 3.0
0.0 1.0 2.0 3.0
0.0 1.0 2.0 3.0
0.0 1.0 2.0 3.0
0.0 1.0 2.0 3.0
0.0 1.0 2.0 3.0
# Y coordinates
0.0 0.0 0.0 0.0
0.5 0.5 0.5 0.5
1.0 1.0 1.0 1.0
0.0 0.0 0.0 0.0
0.5 0.5 0.5 0.5
1.0 1.0 1.0 1.0
# Z coordinates
0.0 0.0 0.0 0.0
0.0 0.0 0.0 0.0
0.0 0.0 0.0 0.0
0.1 0.1 0.1 0.1
0.1 0.1 0.1 0.1
0.1 0.1 0.1 0.1`,
  },

  trnsys: {
    filename: "SolarStorageTank.dck",
    title: "TRNSYS 18 Stratified Thermal Storage Tank",
    description:
      "Transient building energy system deck simulating a Type 4 stratified hot-water tank over a 24-hour load cycle.",
    viewLabel: "TRNSYS Type-Block Transient Energy Loop",
    code: `VERSION 18
SIMULATION 0 24 0.5
TOLERANCES 1e-6 1e-6
LIMITS 30 30 30
UNIT 1 TYPE 4 TankDecay
PARAMETERS 6
  0.50 4.184 1000.0 1.8 1.5 1
INPUTS 5
  0,0 0,0 0,0 0,0 0,0
  60.0 0.05 15.0 0.05 20.0
END`,
  },

  doe2: {
    filename: "CompositeWall.bdl",
    title: "DOE-2 BDL Building Envelope Heat Transfer",
    description:
      "Building Description Language deck defining multi-layer brick, insulation, and gypsum wall thermal resistance layers.",
    viewLabel: "DOE-2 BDL Envelope Layer & Thermal Stack",
    code: `INPUT LOADS UNITS = SI ..
"BRICK" = MATERIAL
  TYPE = PROPERTIES
  THICKNESS = 0.1016 CONDUCTIVITY = 1.311 DENSITY = 2082 SPECIFIC-HEAT = 921 ..
"INSUL" = MATERIAL
  TYPE = RESISTANCE RESISTANCE = 2.50 ..
"GYPSUM" = MATERIAL
  TYPE = PROPERTIES
  THICKNESS = 0.0159 CONDUCTIVITY = 0.160 DENSITY = 800 SPECIFIC-HEAT = 1090 ..
"EXT_WALL" = LAYERS
  MATERIAL = ("BRICK", "INSUL", "GYPSUM") ..
END ..`,
  },

  chemkin: {
    filename: "HydrogenOxidation.ck",
    title: "CHEMKIN II Gas-Phase Hydrogen-Oxygen Kinetics",
    description:
      "Elementary Arrhenius reaction mechanism with reversible three-body recombination and third-body collision efficiencies.",
    viewLabel: "CHEMKIN Species-Reaction Network Graph",
    code: `ELEMENTS H O N END
SPECIES H2 O2 H2O OH H O HO2 N2 END
REACTIONS CAL/MOLE MOLES
  H + O2 <=> O + OH             1.915E+14  0.00  16440.0
  O + H2 <=> H + OH             5.080E+04  2.67   6290.0
  H + OH + M <=> H2O + M        2.200E+22 -2.00      0.0
    H2/2.5/ H2O/12.0/
  H + O2 (+M) <=> HO2 (+M)      1.475E+12  0.60      0.0
    LOW / 6.366E+20 -1.72 524.8 /
    H2/2.0/ H2O/6.0/ N2/1.0/
END`,
  },

  molfile: {
    filename: "Aspirin.mol",
    title: "MDL Molfile V2000 Chemical Connection Table",
    description:
      "Cheminformatics V2000 atom-bond graph encoding 2D coordinates, valence, and aromatic/double-bond topology.",
    viewLabel: "MDL Molfile Molecular Atom-Bond Graph",
    code: `Aspirin_Acetylsalicylic_Acid
  ModelScriptChem 2D

  5  4  0  0  0  0  0  0  0  0999 V2000
    0.0000    0.0000    0.0000 C   0  0  0  0  0  0
    1.2990    0.7500    0.0000 C   0  0  0  0  0  0
    2.5981    0.0000    0.0000 O   0  0  0  0  0  0
    1.2990    2.2500    0.0000 O   0  0  0  0  0  0
   -1.2990    0.7500    0.0000 C   0  0  0  0  0  0
  1  2  1  0  0  0  0
  2  3  1  0  0  0  0
  2  4  2  0  0  0  0
  1  5  2  0  0  0  0
M  END`,
  },

  gaussian: {
    filename: "WaterFreq.gjf",
    title: "Gaussian 16 B3LYP/6-31G(d) Vibrational Frequency",
    description:
      "Quantum chemistry route card and Z-matrix internal coordinates for water geometry and harmonic normal-mode analysis.",
    viewLabel: "Gaussian Electronic Structure & Z-Matrix Flow",
    code: `#p B3LYP/6-31G(d) freq

Water vibrational frequency and thermochemistry

0 1
O
H 1 0.9572
H 1 0.9572 2 104.52`,
  },

  "ieee-cdf": {
    filename: "Bpa3Bus.cdf",
    title: "IEEE Common Data Format 3-Bus Power Flow",
    description:
      "IEEE CDF card deck defining slack, PV generator, and PQ load buses with 230 kV transmission branch impedances.",
    viewLabel: "IEEE CDF Bus-Branch Power Flow Graph",
    code: `01/01/73 PARITY 100.0 1973 S BPA_3BUS_EQUIV
BUS DATA FOLLOWS
1 "SLACK1" 1 1 3 1.05 0.0 0.0 0.0 0.0 0.0 230.0 1.05 0.0 0.0 0.0 0.0 0
2 "GEN2"   1 1 2 1.02 0.0 0.0 0.0 60.0 0.0 230.0 1.02 80.0 -40.0 0.0 0.0 0
3 "LOAD3"  1 1 0 1.00 0.0 100.0 35.0 0.0 0.0 230.0 1.00 0.0 0.0 0.0 0.0 0
-999
BRANCH DATA FOLLOWS
1 2 1 1 1 0 0.01 0.08 0.02 200 200 200 0 0 1.0 0.0 0.0 0.0 0.0 0.0 0.0
2 3 1 1 1 0 0.02 0.12 0.03 150 150 150 0 0 1.0 0.0 0.0 0.0 0.0 0.0 0.0
-999
END OF DATA`,
  },

  hec1: {
    filename: "WatershedRunoff.hc1",
    title: "USACE HEC-1 Flood Hydrograph & Unit Hydrograph",
    description:
      "Hydrologic Engineering Center watershed runoff deck combining SCS Curve Number losses, Clark unit hydrograph, and Muskingum routing.",
    viewLabel: "HEC-1 Watershed Runoff & Routing Network",
    code: `ID  PINE CREEK WATERSHED FLOOD HYDROGRAPH
IT  15    01JAN26   0000    96
KK  SUBBASIN_1
BA  12.4
PB  3.8
LS  0.0   74.0
UC  2.4   1.8
KK  CHANNEL_1
RM  3     1.5   0.22
ZZ`,
  },

  hec2: {
    filename: "TrapezoidalChannel.hc2",
    title: "USACE HEC-2 Water Surface Profile Cross-Sections",
    description:
      "Steady gradually varied open-channel flow profile solving 1D energy balance across trapezoidal river cross-sections.",
    viewLabel: "HEC-2 Channel Cross-Section & Energy Grade Line",
    code: `T1  TRAPEZOIDAL CHANNEL BACKWATER PROFILE
T2  MANNING N = 0.030, Q = 150 CFS
J1,0,2,0,0,0,0,0,150.0,105.0
NC,0.035,0.035,0.030,0.10,0.30
X1,100.0,4,0.0,30.0,0.0,0.0,0.0
GR,110.0,0.0,100.0,10.0,100.0,20.0,110.0,30.0
X1,200.0,4,0.0,30.0,500.0,500.0,500.0
GR,110.5,0.0,100.5,10.0,100.5,20.0,110.5,30.0
EJ`,
  },

  segy: {
    filename: "MarineSurvey2D.sgy",
    title: "SEG-Y Rev 2 Seismic Reflection Trace Header",
    description:
      "Society of Exploration Geophysicists EBCDIC textual header and 240-byte trace metadata for marine seismic CMP gathers.",
    viewLabel: "SEG-Y Binary Trace & Seismic Horizon Pipeline",
    code: `C 1 CLIENT: NORTH SEA OFFSHORE GEOPHYSICS 2026
C 2 LINE: NS-2D-042                 AREA: VIKING GRABEN BLOCK 30
C 3 SURVEY: 2D MARINE REFLECTION    VESSEL: R/V BOREALIS
C 4 SAMPLE INTERVAL: 2000 US        TRACE LENGTH: 4000 MS
C 5 SAMPLES PER TRACE: 2000         DATA TRACES PER RECORD: 240
C 6 FORMAT: 1 (4-BYTE IBM FLOATING POINT)
C 7 CDP RANGE: 1001-2450            OFFSET RANGE: 150-3200 M
C 8 SOURCE DEPTH: 6.0 M             STREAMER DEPTH: 8.0 M
C 9 DATUM ELEVATION: 0.0 M          WATER VELOCITY: 1495.0 MPS
C10 PROCESSING: SWELL DENOISE -> SRME -> NMO -> KIRCHHOFF PSTM
C11 SEG Y REV 1.0
C40 END TEXTUAL HEADER`,
  },

  fits: {
    filename: "ExoplanetLightCurve.fits",
    title: "NASA FITS 4.0 Astronomical Image & Binary HDU",
    description:
      "Flexible Image Transport System primary FITS header keywords specifying WCS sky projection and 16-bit CCD exposure.",
    viewLabel: "FITS 4.0 HDU Header & WCS Astrometry Pipeline",
    code: `SIMPLE  =                    T / Conforms to FITS 4.0 standard
BITPIX  =                   16 / 16-bit signed integer pixels
NAXIS   =                    2 / 2D CCD detector array
NAXIS1  =                 2048 / X-axis pixel count
NAXIS2  =                 2048 / Y-axis pixel count
BSCALE  =                  1.0 / Physical unit scale
BZERO   =              32768.0 / Unsigned offset
OBJECT  = 'TRAPPIST-1'         / Target star field
TELESCOP= 'JWST-NIRCAM'        / Observatory instrument
END`,
  },

  netcdf: {
    filename: "ThermalSlab.cdl",
    title: "Unidata NetCDF Classic CDL Climate Grid",
    description:
      "Common Data Language schema declaring latitude/longitude coordinate dimensions, CF-compliant attributes, and surface temperature.",
    viewLabel: "NetCDF CDL Dimension & Variable Schema Graph",
    code: `netcdf thermal_slab {
dimensions:
  lat = 2 ;
  lon = 3 ;
variables:
  float lat(lat) ;
    lat:units = "degrees_north" ;
  float lon(lon) ;
    lon:units = "degrees_east" ;
  float temp(lat, lon) ;
    temp:units = "kelvin" ;
data:
  lat = 35.0, 36.0 ;
  lon = -120.0, -119.0, -118.0 ;
  temp = 294.5, 295.1, 296.0, 293.8, 294.2, 295.4 ;
}`,
  },

  "nasa-cdf": {
    filename: "MmsMagnetometer.skt",
    title: "NASA CDF Skeleton Table Space-Physics Telemetry",
    description:
      "Common Data Format skeleton describing MMS satellite fluxgate magnetometer vector time series and Epoch timetags.",
    viewLabel: "NASA CDF zVariable & Epoch Telemetry Tree",
    code: `#header
  CDF NAME: mms1_fgm_brst.cdf
  DATA ENCODING: NETWORK
  MAJORITY: ROW_MAJOR
  FORMAT: SINGLE
  VERSION: 3.8.0

#GLOBALattributes
  "Project" 0: CDF_CHAR { "MMS" }
  "Discipline" 0: CDF_CHAR { "Space Physics>Magnetospheric" }

#VARIABLEattributes
  "DEPEND_0"
  "UNITS"
  "VAR_TYPE"

#variables
  "Epoch" CDF_EPOCH 1 0:[] T
    "VAR_TYPE" CDF_CHAR { "support_data" }
    "UNITS" CDF_CHAR { "ms" }
    [0] = "2026-05-10T06:00:00.000Z"
  .
  "B_GSE" CDF_REAL4 1 1:[3] T T
    "DEPEND_0" CDF_CHAR { "Epoch" }
    "UNITS" CDF_CHAR { "nT" }
    "VAR_TYPE" CDF_CHAR { "data" }
    [0] = { -42.5, 11.2, -3.4 }
  .
#end`,
  },

  grib: {
    filename: "Gfs500hPaHeight.grb",
    title: "WMO GRIB Ed. 1 NWP 500 hPa Geopotential Grid",
    description:
      "World Meteorological Organization gridded binary meteorological forecast message on a regular lat/lon isobaric grid.",
    viewLabel: "WMO GRIB PDS/GDS Grid & Forecast Pipeline",
    code: `GRIB edition=1
  PDS {
    tableVersion = 2
    center = 7
    parameter = HGT
    levelType = ISBL
    level = 500
    date = "2026-01-15T00:00"
    decimalScale = 0
  }
  GDS {
    gridType = 0
    ni = 3
    nj = 2
    la1 = 42.0
    lo1 = -100.0
    la2 = 40.0
    lo2 = -98.0
    di = 1.0
    dj = 2.0
  }
  BDS {
    bitsPerValue = 16
    binaryScale = 0
    referenceValue = 5400.0
    values = [5460, 5480, 5500, 5520, 5540, 5560]
  }
7777`,
  },

  bufr: {
    filename: "RadiosondeKoak.bufr",
    title: "WMO BUFR Ed. 4 Upper-Air Radiosonde Sounding",
    description:
      "Binary Universal Form for the Representation of meteorological upper-air pressure, temperature, and wind profiles.",
    viewLabel: "WMO BUFR Descriptor & Sounding Profile",
    code: `BUFR EDITION 4 NAME SONDE_KOAK
SECTION 0
  LENGTH = 0
SECTION 1
  MASTER_TABLE = 0
  CENTRE = 7
  SUBCENTRE = 0
  CATEGORY = 2
  VERSION = 38
  YEAR = 2026
  MONTH = 7
  DAY = 1
  HOUR = 12
  MINUTE = 0
  SECOND = 0
SECTION 3
  SUBSETS = 1
  OBSERVED = true
  COMPRESSED = false
  DESCRIPTORS:
    0-01-001
    0-07-004
    0-12-101
    0-11-001
    0-11-002
SECTION 4
  SUBSET 1:
    0-01-001 = 72
    0-07-004 = 50000
    0-12-101 = 258.4
    0-11-001 = 275
    0-11-002 = 24.5
SECTION 5
7777`,
  },

  "usgs-dem": {
    filename: "SierraRidge.dem",
    title: "USGS 7.5-Minute Digital Elevation Model",
    description: "Standard USGS ASCII DEM Type-A header and Type-B elevation profile columns in UTM meters.",
    viewLabel: "USGS DEM Raster Terrain & Contour Mesh",
    code: `# USGS 7.5-Minute Free-Format Digital Elevation Model (UTM Zone 10, Meters)
TYPE_A "SIERRA_RIDGE_CA" LEVEL=2 PATTERN=1 REF=1 ZONE=10 UNITS=2 ZUNITS=2 DX=30 DY=30 DZ=1 MINZ=1240 MAXZ=1335 ACCURACY=1 NROWS=1 NCOLS=7
TYPE_B 1 1 4 1 685000 4320000 0 1240 1265 : 1240 1246 1254 1265
TYPE_B 1 2 4 1 685030 4320000 0 1244 1278 : 1244 1252 1263 1278
TYPE_B 1 3 4 1 685060 4320000 0 1250 1295 : 1250 1261 1276 1295
TYPE_B 1 4 4 1 685090 4320000 0 1258 1310 : 1258 1271 1289 1310
TYPE_B 1 5 4 1 685120 4320000 0 1264 1318 : 1264 1280 1299 1318
TYPE_B 1 6 4 1 685150 4320000 0 1270 1326 : 1270 1288 1308 1326
TYPE_B 1 7 4 1 685180 4320000 0 1276 1335 : 1276 1296 1316 1335
TYPE_C 1 2 2 1 15 1 1 1 2 28`,
  },

  hdf4: {
    filename: "TerraModisLst.hdf",
    title: "NCSA HDF4 Scientific Data Set (EOS-MODIS)",
    description:
      "Hierarchical Data Format v4 descriptor storing scaled 16-bit satellite land-surface temperature and emissivity SDS arrays.",
    viewLabel: "NCSA HDF4 SDS Hierarchy & Calibration Pipeline",
    code: `HDF4 TerraSurface VERSION="4.2"
  ATTR Producer = "NASA"
  SDS LST TYPE=FLOAT32 REF=10 UNIT="K"
    DIM lat = 2
    DIM lon = 2
    ATTR scale_factor = 0.02
    ATTR add_offset = 250.0
    DATA [1000, 1100, 1200, 1300]
  END
  SDS Emissivity TYPE=FLOAT32 REF=11 UNIT="1"
    DIM lat = 2
    DIM lon = 2
    DATA [0.98, 0.97, 0.96, 0.98]
  END`,
  },

  arinc429: {
    filename: "FlightDeckBus.a429",
    title: "ARINC 429 Avionics High-Speed Digital Data Bus",
    description:
      "32-bit bipolar RZ avionics bus schedule encoding BNR barometric altitude, Mach number, and computed airspeed labels.",
    viewLabel: "ARINC 429 32-Bit Word & Avionics Bus Schedule",
    code: `# ARINC 429 High-Speed Air Data Computer (ADC) Avionics Bus
BUS FLIGHT_DECK_1
RATE HIGH
LABEL 203 ALTITUDE ENCODING BNR SDI 0 RANGE 131072 RESOLUTION 0.5 UNITS ft RATE 20 EQUIPMENT ADC
LABEL 204 BARO_ALT ENCODING BNR SDI 0 RANGE 131072 RESOLUTION 0.5 UNITS ft RATE 20 EQUIPMENT ADC
LABEL 205 MACH ENCODING BNR SDI 0 RANGE 4.096 RESOLUTION 0.000015625 UNITS Mach RATE 20 EQUIPMENT ADC
LABEL 206 AIRSPEED ENCODING BNR SDI 0 RANGE 1024 RESOLUTION 0.00390625 UNITS kt RATE 20 EQUIPMENT ADC
LABEL 210 TRUE_AIRSPEED ENCODING BNR SDI 0 RANGE 2048 RESOLUTION 0.0078125 UNITS kt RATE 20 EQUIPMENT ADC
LABEL 211 TOTAL_AIR_TEMP ENCODING BNR SDI 0 RANGE 512 RESOLUTION 0.25 UNITS degC RATE 10 EQUIPMENT ADC
FRAME 0.000 WORD 0x6445C0C1 # FL350 pressure altitude
WORD 0xE4466021 # baro-corrected altitude
WORD 0xE33400A1 # Mach 0.82
WORD 0xE4740061 # 285 kt CAS
FRAME 0.050 WORD 0x63B00011 # 472 kt TAS
WORD 0x7FFE7891 # -24.5 degC TAT`,
  },

  nmea0183: {
    filename: "MarineGnssTrack.nmea",
    title: "NMEA 0183 Marine GNSS GGA & RMC Telemetry",
    description:
      "IEC 61162 serial ASCII navigation sentences reporting WGS84 position fix, HDOP dilution, speed over ground, and XOR checksum.",
    viewLabel: "NMEA 0183 Sentence Parser & Track Projection",
    code: `# IEC 61162 / NMEA 0183 Marine GNSS, Heading, Depth & Wind Stream
$GPGGA,123519.00,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*69
$GPRMC,123519.00,A,4807.038,N,01131.000,E,022.4,084.4,150626,003.1,W*4D
$GPGSA,A,3,04,05,07,09,12,14,19,24,,,,,1.8,0.9,1.5*31
$GPGSV,2,1,08,04,48,083,46,05,62,308,48,07,34,192,42,09,22,228,39*72
$GPVTG,084.4,T,087.5,M,022.4,N,041.5,K*48
$HCHDG,085.2,0.0,E,3.1,W*5D
$SDDBT,148.3,f,45.2,M,24.7,F*0A
$IIMWV,038.5,R,16.4,N,A*00
$GPGGA,123520.00,4807.039,N,01131.008,E,1,08,0.9,545.3,M,46.9,M,,*6D
$GPRMC,123520.00,A,4807.039,N,01131.008,E,022.5,084.6,150626,003.1,W*4D
$GPVTG,084.6,T,087.7,M,022.5,N,041.7,K*4B`,
  },

  rinex: {
    filename: "GnssStation.obs",
    title: "RINEX v2.11 Multi-Constellation GNSS Observation",
    description:
      "Receiver Independent Exchange format storing dual-frequency L1/L2 carrier phase and C1/P2 pseudorange observables.",
    viewLabel: "RINEX Ephemeris & Satellite Geometry Pipeline",
    code: `ModelScript GNSS RINEX v2.11 Station Observation          COMMENT
     2.11           OBSERVATION DATA    G (GPS)             RINEX VERSION / TYPE
ModelScript GNSS    IGS                 20260615 120000 UTC PGM / RUN BY / DATE
ROOF_STATION_01                                             MARKER NAME
  2697384.1200 -4291820.4500  3857291.6100                  APPROX POSITION XYZ
        0.0710        0.0000        0.0000                  ANTENNA: DELTA H/E/N
     4    L1    L2    C1    P2                              # / TYPES OF OBSERV
  2026     6    15    12     0    0.0000000     GPS         TIME OF FIRST OBS
                                                            END OF HEADER
 26  6 15 12  0  0.0000000  0  4G01G07G14G24
  21456789.123 7  16721045.410 7  21456791.020    21456794.550
  21483910.452 7  16742018.120 7  21483912.110    21483915.840
  22891234.567 8  17838590.210 8  22891236.400    22891239.910
  20567890.321 9  16027412.880 9  20567892.150    20567895.620`,
  },

  irig106: {
    filename: "FlightTestTmats.tmats",
    title: "IRIG 106 Chapter 9 TMATS Flight Test Telemetry",
    description:
      "Telemetry Attributes Transfer Standard describing PCM frame synchronization, minor-frame words, and accelerometer channels.",
    viewLabel: "IRIG 106 PCM Commutator & TMATS Mapping",
    code: `G\\PN:FLIGHT_TEST_01;
P-1\\DLN:PCM_MAIN;
P-1\\D1:256000;
P-1\\F1:16;
P-1\\MF\\N:4;
P-1\\MF1:14;
P-1\\MF2:256;
P-1\\MF4:FE6B2840;
D-1\\DLN:PCM_MAIN;
D-1\\MN-1-1:ACCEL_Z;
D-1\\WP-1-1:1;
D-1\\WI-1-1:7;
C-1\\DCN:ACCEL_Z;
C-1\\DCT:POLY;
C-1\\CO-1:0.0;
C-1\\CO-2:0.01;`,
  },

  endf6: {
    filename: "U235CrossSection.endf",
    title: "ENDF-6 Evaluated Nuclear Cross-Section Tape",
    description:
      "Evaluated Nuclear Data File (MF=3, MT=18) tabulating U-235 neutron-induced fission cross sections with ENDF-6 Mat/MF/MT tags.",
    viewLabel: "ENDF-6 File-3 Reaction Cross-Section Pipeline",
    code: `U-235 ENDF/B-VIII.1 EVALUATION (BNL) - FISSION & TOTAL               1 0  0     
 9.223500+4 2.330250+2          0          1          0          19228 1451    1
 0.000000+0 1.000000+0          0          0          0          69228 1451    2
 1.000000-5 2.000000+7          0          0         10          89228 1451    3
 2.936000+2 0.000000+0          0          0          1          29228 1451    4
92-U -235 BNL EVAL-APR26 (T = 293.6 K, ENDF/B-VIII.1)             9228 1451    5
 0.000000+0 0.000000+0          3          1          5          19228 1451    6
 0.000000+0 0.000000+0          3         18          5          19228 1451    7
 0.000000+0 0.000000+0          0          0          0          09228 1  099999
 0.000000+0 0.000000+0          0          0          0          09228 0  0     
 9.223500+4 2.330250+2          0          0          0          09228 3  1    1
 0.000000+0 0.000000+0          0          0          1          39228 3  1    2
          3          5                                            9228 3  1    3
 2.530000-2 6.982000+2 1.000000+3 1.960000+1 2.000000+6 7.150000+09228 3  1    4
 0.000000+0 0.000000+0          0          0          0          09228 3  099999
 9.223500+4 2.330250+2          0          0          0          09228 3 18    1
 0.000000+0 0.000000+0          0          0          1          39228 3 18    2
          3          5                                            9228 3 18    3
 2.530000-2 5.851000+2 1.000000+3 7.310000+0 2.000000+6 1.280000+09228 3 18    4
 0.000000+0 0.000000+0          0          0          0          09228 3  099999
 0.000000+0 0.000000+0          0          0          0          09228 0  0     
 0.000000+0 0.000000+0          0          0          0          0   0 0  0     
 0.000000+0 0.000000+0          0          0          0          0  -1 0  0`,
  },

  "jcamp-dx": {
    filename: "CarbonylIr.jdx",
    title: "JCAMP-DX 4.24 Infrared Absorption Spectrum",
    description:
      "IUPAC standardized analytical spectroscopy interchange file encoding wavenumber-absorbance pairs for carbonyl stretching.",
    viewLabel: "JCAMP-DX Spectral Peak & Absorbance Pipeline",
    code: `##TITLE=Carbonyl Absorption Spectrum
##JCAMP-DX=4.24
##DATA TYPE=INFRARED SPECTRUM
##XUNITS=1/CM
##YUNITS=ABSORBANCE
##FIRSTX=1750
##LASTX=1690
##NPOINTS=7
##XFACTOR=1
##YFACTOR=0.01
##XYDATA=(X++(Y..Y))
1750 5 12 45 95 40 10 4
##END=`,
  },

  "iucr-cif": {
    filename: "SiliconDiamond.mcif",
    title: "IUCr CIF Crystallographic Unit Cell & Space Group",
    description:
      "Crystallographic Information Framework file defining cubic diamond Fd-3m lattice parameters and fractional atomic positions.",
    viewLabel: "IUCr CIF Unit Cell & Symmetry Pipeline",
    code: `data_silicon_fd3m
_chemical_name_common            'Silicon'
_chemical_formula_sum            'Si'
_cell_length_a                   5.4309
_cell_length_b                   5.4309
_cell_length_c                   5.4309
_cell_angle_alpha                90.0
_cell_angle_beta                 90.0
_cell_angle_gamma                90.0
_symmetry_space_group_name_H-M   'F d -3 m'
loop_
  _atom_site_label
  _atom_site_fract_x
  _atom_site_fract_y
  _atom_site_fract_z
  Si1 0.0000 0.0000 0.0000`,
  },

  ihex: {
    filename: "BootloaderCortexM.hex",
    title: "Intel HEX 32-Bit Firmware Flash Image",
    description:
      "Extended linear address (04), program data (00), and EOF (01) records with per-record two's-complement checksums.",
    viewLabel: "Intel HEX Memory Map & Checksum Verifier",
    code: `:020000040800F2
:1000000000200020D1010008E5010008E7010008F8
:10001000E9010008EB010008ED0100080000000004
:10002000000000000000000000000000F1010008D6
:10003000F301000800000000F5010008F7010008C6
:1001D00010B5044805498060064A11680029FCD022
:1001E000002010BDFEE7FEE7FEE7FEE7FEE7FEE7C4
:1001F000FEE7FEE7FEE7FEE7000002405AA5010029
:020000040801F1
:10000000424F4F54010200000080000855AADEADA7
:04000005080001D11D
:00000001FF`,
  },

  srec: {
    filename: "EcuFirmware.srec",
    title: "Motorola S-Record Automotive ECU Flash Image",
    description:
      "Motorola S0 header, S1/S2/S3 address-tagged firmware payload records, and S9 execution start address with CRC verification.",
    viewLabel: "Motorola S-Record Flash Segment Map",
    code: `S00F00004543555F424F4F542E53313995
S113000020000400080001D1080001E5080001E710
S1130010080001E9080001EB080001ED0000000000
S113002048E78000203C000F424010BC00554CDFE4
S113003000014E754E714E7160FEFFFF123456780A
S1130040303C0010323C03E841F9000010004E75CA
S11310004543555F43414C31010003E807D00BB819
S11310100FA0138817701B581F4023282710A55AA8
S1131020006400C8012C019001F4025802BC0320A2
S5030008F4
S9030020DC`,
  },

  jedec: {
    filename: "Pal16L8GlueLogic.jed",
    title: "JEDEC JESD3-C Programmable Logic Fuse Map",
    description:
      "Fuse matrix programming file specifying pin/fuse counts, logic product terms, and 16-bit JEDEC payload checksum.",
    viewLabel: "JEDEC JESD3 Fuse-Matrix & Checksum Graph",
    code: `\x02PAL16L8 Address Decoder*
QP20*
QF2048*
F0*
L0000 01011010101010101111111100000000*
L0032 10100101010101011111111100000000*
C03FC*
\x031B7F`,
  },

  asn1: {
    filename: "Iec61850Goose.asn1",
    title: "ASN.1 (X.680) IEC 61850 GOOSE Protection PDU",
    description:
      "Abstract Syntax Notation One schema defining substation GOOSE trip message fields for BER/PER wire-format encoding.",
    viewLabel: "ASN.1 TLV Schema & BER/DER Encoding Tree",
    code: `GooseMini DEFINITIONS IMPLICIT TAGS ::= BEGIN

GooseHeader ::= SEQUENCE {
  gocbRef           VisibleString (SIZE (1..64)),
  timeAllowedToLive INTEGER (1..65535),
  stNum             INTEGER (0..4294967295),
  sqNum             INTEGER (0..4294967295),
  simulation        BOOLEAN,
  confRev           INTEGER (1..65535),
  needsCommission   BOOLEAN
}

END`,
  },

  dexpi: {
    filename: "ReactorFeedUnit.dexpi",
    title: "DEXPI / Proteus XML Reactor Feed P&ID",
    description:
      "Process plant P&ID topology linking centrifugal pump P-101, piping segment 100-P-001-A, chemical reactor R-101, and pressure transmitter PT-101.",
    viewLabel: "DEXPI P&ID Topology & Flow DAE",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<PlantModel ID="Plant_Unit_100" Name="ReactorFeedUnit">
  <PlantInformation Application="ModelScriptDEXPI" SchemaVersion="1.3" Discipline="Process"/>
  <Equipment ID="EQ_P101" TagName="P-101" ComponentClass="CentrifugalPump">
    <GenericAttributes Number="2">
      <GenericAttribute Name="DesignPressure" Value="6.5" Units="bar"/>
      <GenericAttribute Name="DesignTemperature" Value="85" Units="degC"/>
    </GenericAttributes>
    <Nozzle ID="NZ_P101_S" TagName="N1" ComponentClass="Nozzle"/>
    <Nozzle ID="NZ_P101_D" TagName="N2" ComponentClass="Nozzle"/>
  </Equipment>
  <Equipment ID="EQ_R101" TagName="R-101" ComponentClass="ChemicalReactor">
    <GenericAttributes Number="2">
      <GenericAttribute Name="DesignPressure" Value="4.0" Units="bar"/>
      <GenericAttribute Name="Volume" Value="12.5" Units="m3"/>
    </GenericAttributes>
    <Nozzle ID="NZ_R101_IN" TagName="N3" ComponentClass="Nozzle"/>
  </Equipment>
  <PipingNetworkSystem ID="PNS_100" TagName="100-P-001" FluidCode="ProcessWater">
    <PipingNetworkSegment ID="SEG_100_1" TagName="100-P-001-A" ComponentClass="PipingNetworkSegment">
      <GenericAttributes Number="2">
        <GenericAttribute Name="NominalDiameter" Value="80" Units="mm"/>
        <GenericAttribute Name="DesignFlow" Value="25.0" Units="m3/h"/>
      </GenericAttributes>
      <Connection FromID="NZ_P101_D" ToID="NZ_R101_IN"/>
    </PipingNetworkSegment>
  </PipingNetworkSystem>
  <ProcessInstrument ID="PI_101" TagName="PT-101" ComponentClass="PressureTransmitter" ProcessEquipmentRef="EQ_R101"/>
</PlantModel>`,
  },

  batchml: {
    filename: "PolymerBatch.batchml",
    title: "ANSI/ISA-88 BatchML Master Recipe",
    description:
      "B2MML MasterRecipe defining reactor equipment requirements, formula parameters, and sequential Charge -> React transitions.",
    viewLabel: "ISA-88 Procedural State Machine",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<BatchInformation>
  <MasterRecipe>
    <ID>MR_Polymer_01</ID>
    <Version>1.2</Version>
    <Header><ProductName>PolyesterResin_A</ProductName></Header>
    <EquipmentRequirement>
      <ID>ER_REACTOR_1</ID>
      <UnitClass>JacketedReactor</UnitClass>
    </EquipmentRequirement>
    <Formula>
      <Parameter>
        <ID>TargetTempC</ID>
        <Value><ValueString>85.0</ValueString><UnitOfMeasure>degC</UnitOfMeasure></Value>
      </Parameter>
    </Formula>
    <ProcedureLogic>
      <Step><ID>S_BEGIN</ID><RecipeElementType>Begin</RecipeElementType><Duration>1</Duration></Step>
      <Step><ID>S_CHARGE</ID><RecipeElementType>Phase</RecipeElementType><EquipmentRequirementID>ER_REACTOR_1</EquipmentRequirementID><Duration>30</Duration></Step>
      <Step><ID>S_REACT</ID><RecipeElementType>Phase</RecipeElementType><EquipmentRequirementID>ER_REACTOR_1</EquipmentRequirementID><Duration>120</Duration></Step>
      <Transition><ID>T_1</ID><FromStepID>S_BEGIN</FromStepID><ToStepID>S_CHARGE</ToStepID><Condition>Ready == true</Condition></Transition>
      <Transition><ID>T_2</ID><FromStepID>S_CHARGE</FromStepID><ToStepID>S_REACT</ToStepID><Condition>Level >= 0.8</Condition></Transition>
    </ProcedureLogic>
  </MasterRecipe>
</BatchInformation>`,
  },

  pharmml: {
    filename: "OneCompOralPK.pharmml",
    title: "DDMoRe PharmML One-Compartment Oral PK Model",
    description:
      "Pharmacometrics Markup Language model coupling population parameters, individual random effects, and absorption/elimination ODEs.",
    viewLabel: "PharmML NLME Structural & Observation DAG",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<PharmML xmlns="http://www.pharmml.org/pharmml/0.8/PharmML" writtenVersion="0.8.1">
  <ct:Name>OneCompOralPK</ct:Name>
  <ModelDefinition id="OneCompOralPK">
    <VariabilityModel blkId="vm_param" type="parameterVariability"><Level symbId="indiv"/></VariabilityModel>
    <ParameterModel blkId="pm">
      <PopulationParameter symbId="KA"><ct:Assign><ct:Real>1.2</ct:Real></ct:Assign></PopulationParameter>
      <PopulationParameter symbId="CL"><ct:Assign><ct:Real>5.0</ct:Real></ct:Assign></PopulationParameter>
      <PopulationParameter symbId="V"><ct:Assign><ct:Real>40.0</ct:Real></ct:Assign></PopulationParameter>
    </ParameterModel>
    <StructuralModel blkId="sm">
      <DerivativeVariable symbId="Ad" symbolType="real">
        <ct:Assign><math:Uniop op="minus"><math:Binop op="times"><ct:SymbRef symbIdRef="KA"/><ct:SymbRef symbIdRef="Ad"/></math:Binop></math:Uniop></ct:Assign>
        <ct:InitialCondition><ct:InitialValue><ct:Assign><ct:Real>100.0</ct:Real></ct:Assign></ct:InitialValue></ct:InitialCondition>
      </DerivativeVariable>
      <DerivativeVariable symbId="Ac" symbolType="real">
        <ct:Assign><math:Binop op="minus"><math:Binop op="times"><ct:SymbRef symbIdRef="KA"/><ct:SymbRef symbIdRef="Ad"/></math:Binop><math:Binop op="times"><math:Binop op="divide"><ct:SymbRef symbIdRef="CL"/><ct:SymbRef symbIdRef="V"/></math:Binop><ct:SymbRef symbIdRef="Ac"/></math:Binop></math:Binop></ct:Assign>
        <ct:InitialCondition><ct:InitialValue><ct:Assign><ct:Real>0.0</ct:Real></ct:Assign></ct:InitialValue></ct:InitialCondition>
      </DerivativeVariable>
    </StructuralModel>
  </ModelDefinition>
</PharmML>`,
  },

  lammps: {
    filename: "LennardJonesNvt.in",
    title: "LAMMPS Lennard-Jones Fluid NVT Script",
    description:
      "Classical molecular dynamics input deck configuring an FCC Lennard-Jones fluid under Nosé-Hoover NVT thermostatting.",
    viewLabel: "LAMMPS Force Field & Thermostat DAE",
    code: `# Lennard-Jones Fluid NVT Simulation
units           lj
atom_style      atomic
boundary        p p p

lattice         fcc 0.8442
region          box block 0 10 0 10 0 10
create_box      1 box
create_atoms    1 box
mass            1 1.0

velocity        all create 1.44 87287 loop geom
pair_style      lj/cut 2.5
pair_coeff      1 1 1.0 1.0 2.5

fix             1 all nvt temp 1.44 1.44 0.5
timestep        0.005
thermo          100
thermo_style    custom step temp press ke pe etotal
run             1000`,
  },

  dwsim: {
    filename: "WaterHeaterTrain.dwsim.xml",
    title: "DWSIM Sequential-Modular Water Heater Flowsheet",
    description:
      "DWSIM flowsheet XML coupling cold water feed FEED-1, preheater HX-101, energy duty stream Q-101, and outlet stream PROD-1.",
    viewLabel: "DWSIM Process Flowsheet & Flash DAE",
    code: `<?xml version="1.0" encoding="utf-8"?>
<DWSIM_Simulation_Data>
  <GeneralInfo><SimulationName>WaterHeaterTrain</SimulationName></GeneralInfo>
  <Compounds>
    <Compound><Name>Water</Name><Molar_Weight>18.01528</Molar_Weight></Compound>
  </Compounds>
  <PropertyPackages>
    <PropertyPackage><UniqueID>PP_SRK</UniqueID><ComponentName>SteamTables</ComponentName></PropertyPackage>
  </PropertyPackages>
  <SimulationObjects>
    <SimulationObject>
      <Name>FEED-1</Name><Type>DWSIM.Thermodynamics.Streams.MaterialStream</Type><PropertyPackage>PP_SRK</PropertyPackage>
      <Temperature>298.15</Temperature><Pressure>101325</Pressure><MassFlow>2.5</MassFlow>
    </SimulationObject>
    <SimulationObject>
      <Name>HX-101</Name><Type>DWSIM.UnitOperations.UnitOperations.Heater</Type><PropertyPackage>PP_SRK</PropertyPackage>
      <DeltaP>5000</DeltaP>
      <InletStreams><StreamRef ID="FEED-1"/></InletStreams>
      <OutletStreams><StreamRef ID="PROD-1"/></OutletStreams>
    </SimulationObject>
    <SimulationObject>
      <Name>PROD-1</Name><Type>DWSIM.Thermodynamics.Streams.MaterialStream</Type><PropertyPackage>PP_SRK</PropertyPackage>
      <Temperature>302.93</Temperature><Pressure>96325</Pressure><MassFlow>2.5</MassFlow>
    </SimulationObject>
  </SimulationObjects>
  <Connections>
    <Connection FromID="FEED-1" ToID="HX-101" StreamID="FEED-1" Kind="material"/>
    <Connection FromID="HX-101" ToID="PROD-1" StreamID="PROD-1" Kind="material"/>
  </Connections>
</DWSIM_Simulation_Data>`,
  },

  ifc: {
    filename: "SimpleBuilding.ifc",
    title: "ISO 16739 IFC4 Two-Storey Building Model",
    description:
      "IFC4 STEP Part-21 spatial hierarchy with Project, Site, Building, Storeys, and extruded SweptSolid Spaces for BIM linting, clash detection, and thermal DAE lowering.",
    viewLabel: "IFC4 Spatial & Thermal BIM Graph",
    code: `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');
FILE_NAME('SimpleBuilding.ifc','2026-12-06T00:00:00',('Architect'),('ModelScript AEC'),'IfcEngine 4.0','ModelScript','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',#2,'SimpleBuilding',$,$,$,$,(#10),#15);
#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);
#3=IFCPERSONANDORGANIZATION(#4,#5,$);
#4=IFCPERSON($,'Architect','ModelScript',$,$,$,$,$);
#5=IFCORGANIZATION($,'ModelScript AEC',$,$,$);
#6=IFCAPPLICATION(#5,'1.0','ModelScript','MSX-IFC');
#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);
#11=IFCAXIS2PLACEMENT3D(#12,$,$);
#12=IFCCARTESIANPOINT((0.,0.,0.));
#13=IFCDIRECTION((0.,0.,1.));
#15=IFCUNITASSIGNMENT((#16,#17,#18));
#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);
#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);
#20=IFCSITE('1YvctVUKr0kugbFTf53O9B',#2,'MainSite',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);
#21=IFCLOCALPLACEMENT($,#11);
#22=IFCBUILDING('2YvctVUKr0kugbFTf53O9C',#2,'OfficeBuilding',$,$,#23,$,$,.ELEMENT.,$,$,$);
#23=IFCLOCALPLACEMENT(#21,#11);
#24=IFCBUILDINGSTOREY('3YvctVUKr0kugbFTf53O9D',#2,'Ground Floor',$,$,#25,$,$,.ELEMENT.,0.0);
#25=IFCLOCALPLACEMENT(#23,#11);
#30=IFCRELAGGREGATES('5YvctVUKr0kugbFTf53O9F',#2,$,$,#1,(#20));
#31=IFCRELAGGREGATES('6YvctVUKr0kugbFTf53O9G',#2,$,$,#20,(#22));
#32=IFCRELAGGREGATES('7YvctVUKr0kugbFTf53O9H',#2,$,$,#22,(#24));
#40=IFCSPACE('0Space1010000000000001',#2,'Office_101',$,$,#41,#42,'Office 101',.ELEMENT.,.INTERNAL.,0.0);
#41=IFCLOCALPLACEMENT(#25,#11);
#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));
#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));
#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,3.0);
#47=IFCRECTANGLEPROFILEDEF(.AREA.,'Office101Profile',#48,6.0,5.0);
#48=IFCAXIS2PLACEMENT2D(#49,$);
#49=IFCCARTESIANPOINT((0.,0.));
ENDSEC;
END-ISO-10303-21;`,
  },

  thermoml: {
    filename: "WaterEthanolDensity.thermoml",
    title: "IUPAC ThermoML Binary Mixture Density Dataset",
    description:
      "Standardized ThermoML DataReport encoding compound InChIKeys, state variables (T, P, x1), and evaluated uncertainty bounds.",
    viewLabel: "ThermoML Experimental Property Graph",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<DataReport xmlns="http://www.iupac.org/namespaces/ThermoML">
  <Version><nVersionMajor>2</nVersionMajor><nVersionMinor>0</nVersionMinor></Version>
  <Compound><RegNum><nOrgNum>1</nOrgNum></RegNum><sCommonName>water</sCommonName><sFormulaMolec>H2O</sFormulaMolec></Compound>
  <Compound><RegNum><nOrgNum>2</nOrgNum></RegNum><sCommonName>ethanol</sCommonName><sFormulaMolec>C2H6O</sFormulaMolec></Compound>
  <PureOrMixtureData>
    <nPureOrMixtureDataNumber>1</nPureOrMixtureDataNumber>
    <Component><RegNum><nOrgNum>1</nOrgNum></RegNum></Component>
    <Component><RegNum><nOrgNum>2</nOrgNum></RegNum></Component>
    <Property><nPropNumber>1</nPropNumber><ePropName>Mass density, kg/m3</ePropName></Property>
    <Variable><nVarNumber>1</nVarNumber><eTemperature>Temperature, K</eTemperature></Variable>
    <Variable><nVarNumber>2</nVarNumber><ePressure>Pressure, kPa</ePressure></Variable>
    <NumValues>
      <VariableValue><nVarNumber>1</nVarNumber><nVarValue>298.15</nVarValue></VariableValue>
      <VariableValue><nVarNumber>2</nVarNumber><nVarValue>101.325</nVarValue></VariableValue>
      <PropertyValue><nPropNumber>1</nPropNumber><nPropValue>935.2</nPropValue><nCombUncertAssessNum>0.4</nCombUncertAssessNum></PropertyValue>
    </NumValues>
  </PureOrMixtureData>
</DataReport>`,
  },

  gromacs: {
    filename: "NptProduction.mdp",
    title: "GROMACS NPT Biomolecular Dynamics Parameters",
    description:
      "GROMACS .mdp run parameters configuring leap-frog MD, PME electrostatics, V-rescale thermostat, and Parrinello-Rahman barostat.",
    viewLabel: "GROMACS Thermostat & Barostat DAE",
    code: `; GROMACS Production NPT MD Parameters
integrator      = md
dt              = 0.002
nsteps          = 50000
constraints     = h-bonds
coulombtype     = PME
rcoulomb        = 1.0
rvdw            = 1.0
tcoupl          = V-rescale
tc-grps         = Protein Non-Protein
tau_t           = 0.1 0.1
ref_t           = 300 300
pcoupl          = Parrinello-Rahman
tau_p           = 2.0
ref_p           = 1.0
compressibility = 4.5e-5`,
  },

  mmcif: {
    filename: "AlanineDipeptide.mmcif",
    title: "PDBx/mmCIF Alanine Dipeptide Structure",
    description:
      "Macromolecular Crystallographic Information File defining _entity, _chem_comp, _struct_asym, and _atom_site loop_ tables.",
    viewLabel: "mmCIF Structural Loop & Gyration DAE",
    code: `data_1DEMO
_entry.id   1DEMO

loop_
_entity.id
_entity.type
_entity.pdbx_description
1 polymer 'Alanine Dipeptide'

loop_
_chem_comp.id
_chem_comp.name
ALA ALANINE
GLY GLYCINE

loop_
_struct_asym.id
_struct_asym.entity_id
A 1

loop_
_atom_site.group_PDB
_atom_site.id
_atom_site.type_symbol
_atom_site.label_atom_id
_atom_site.label_comp_id
_atom_site.label_asym_id
_atom_site.label_entity_id
_atom_site.label_seq_id
_atom_site.Cartn_x
_atom_site.Cartn_y
_atom_site.Cartn_z
_atom_site.occupancy
_atom_site.B_iso_or_equiv
ATOM 1 N N  ALA A 1 1  0.000  0.000  0.000 1.00 12.50
ATOM 2 C CA ALA A 1 1  1.458  0.000  0.000 1.00 11.20
ATOM 3 C C  GLY A 1 2  2.009  1.420  0.000 1.00 10.80
ATOM 4 O O  GLY A 1 2  1.280  2.400  0.000 1.00 13.10`,
  },

  inchi: {
    filename: "AmideCoupling.inchi",
    title: "IUPAC InChI, SMARTS & Reaction SMIRKS",
    description:
      "Layered InChI chemical identifiers paired with benzene SMARTS query patterns and atom-mapped amide coupling SMIRKS.",
    viewLabel: "InChI Layers & Reaction Conservation DAE",
    code: `// Ethanol, Ammonium, and Phenol SMARTS + Amide Coupling SMIRKS
InChI=1S/C2H6O/c1-2-3/h3H,2H2,1H3 Ethanol
InChIKey=LFQSCWFLJHTTHZ-UHFFFAOYSA-N
InChI=1S/H3N/h1H3/p+1 Ammonium
[#6]1:[#6]:[#6]:[#6]:[#6]:[#6]:1 BenzeneSMARTS
[C:1](=[O:2])[OH:3].[NH2:4]>>[C:1](=[O:2])[NH:4].[OH2:3] AmideCoupling`,
  },

  cobra: {
    filename: "GlycolysisCore.cobra.json",
    title: "COBRA JSON Core Glycolysis Reconstruction",
    description:
      "Genome-scale metabolic reconstruction encoding compartments, formula/charge-annotated metabolites, flux bounds, and GPR rules.",
    viewLabel: "COBRA Stoichiometric Flux Network",
    code: `{
  "id": "e_coli_glycolysis_core",
  "compartments": { "c": "cytosol", "e": "extracellular space" },
  "metabolites": [
    { "id": "glc__D_e", "name": "D-Glucose", "compartment": "e", "formula": "C6H12O6", "charge": 0 },
    { "id": "glc__D_c", "name": "D-Glucose", "compartment": "c", "formula": "C6H12O6", "charge": 0 },
    { "id": "g6p_c", "name": "D-Glucose 6-phosphate", "compartment": "c", "formula": "C6H11O9P", "charge": -2 },
    { "id": "atp_c", "name": "ATP", "compartment": "c", "formula": "C10H12N5O13P3", "charge": -4 },
    { "id": "adp_c", "name": "ADP", "compartment": "c", "formula": "C10H12N5O10P2", "charge": -3 }
  ],
  "reactions": [
    { "id": "EX_glc__D_e", "metabolites": { "glc__D_e": -1 }, "lower_bound": -10.0, "upper_bound": 1000.0, "objective_coefficient": 0.0 },
    { "id": "GLCt2", "metabolites": { "glc__D_e": -1, "glc__D_c": 1 }, "lower_bound": 0.0, "upper_bound": 1000.0, "objective_coefficient": 0.0, "gene_reaction_rule": "b2943" },
    { "id": "HEX1", "metabolites": { "glc__D_c": -1, "atp_c": -1, "g6p_c": 1, "adp_c": 1 }, "lower_bound": 0.0, "upper_bound": 1000.0, "objective_coefficient": 1.0, "gene_reaction_rule": "b2388" }
  ],
  "genes": [
    { "id": "b2943", "name": "galP" },
    { "id": "b2388", "name": "glk" }
  ]
}`,
  },

  kappa: {
    filename: "ReceptorSignaling.ka",
    title: "Kappa Site-Graph Ligand-Receptor Phosphorylation",
    description:
      "Rule-based Kappa specification defining agent binding sites, internal phosphorylation states, seed mixtures, and %obs: observables.",
    viewLabel: "Kappa Site-Graph Expansion & ODEs",
    code: `// Reversible ligand-receptor binding and phosphorylation
%agent: L(r)
%agent: R(l, Y{u p})

%var: 'k_on' 0.01
%var: 'k_off' 0.1
%var: 'k_phos' 0.5

%init: 100 L(r[.])
%init: 50 R(l[.], Y{u})

%obs: 'BoundComplex' |L(r[1]), R(l[1])|
%obs: 'PhosphoR' |R(Y{p})|

'bind' L(r[.]), R(l[.]) <-> L(r[1]), R(l[1]) @ k_on, k_off
'phosphorylate' L(r[1]), R(l[1], Y{u}) -> L(r[1]), R(l[1], Y{p}) @ k_phos`,
  },

  autoprotocol: {
    filename: "PcrSetup.autoprotocol.json",
    title: "Autoprotocol Automated PCR Liquid-Handling Protocol",
    description:
      "Robotic laboratory protocol declaring container refs, reagent dispense, pipette transfer, centrifugation, and thermocycling steps.",
    viewLabel: "Autoprotocol Container Volume & Thermal DAE",
    code: `{
  "refs": {
    "master_mix": { "new": "micro-1.5", "discard": true, "store": { "where": "cold_4" } },
    "pcr_plate": { "new": "96-pcr", "store": { "where": "ambient" } }
  },
  "instructions": [
    {
      "op": "dispense",
      "object": "pcr_plate",
      "reagent": "water",
      "columns": [{ "column": 0, "volume": "20:microliter" }]
    },
    {
      "op": "pipette",
      "groups": [{ "transfer": [{ "from": "master_mix/0", "to": "pcr_plate/A1", "volume": "10:microliter" }] }]
    },
    { "op": "spin", "object": "pcr_plate", "acceleration": "1500:g", "duration": "1:minute" },
    {
      "op": "thermocycle",
      "object": "pcr_plate",
      "lid_temperature": "105:celsius",
      "groups": [{ "cycles": 30, "steps": [{ "temperature": "95:celsius", "duration": "30:second" }] }]
    }
  ]
}`,
  },

  allotrope: {
    filename: "IgG1Chromatography.asm.json",
    title: "Allotrope Simple Model (ASM) HPLC Chromatography Run",
    description:
      "ASM JSON analytical measurement aggregate capturing UV280 peak retention times, peak areas, and chromatogram data cubes.",
    viewLabel: "Allotrope ASM Peak & Channel DAE",
    code: `{
  "$asm.manifest": "http://purl.allotrope.org/manifests/chromatography/BENCHLING/2023/09/chromatography.manifest",
  "liquid chromatography aggregate document": {
    "measurement aggregate document": {
      "measurement document": [
        {
          "measurement identifier": "LC_RUN_01",
          "sample document": { "sample identifier": "MAB_BATCH_42" },
          "wavelength": { "value": 280, "unit": "nm" },
          "flow rate": { "value": 1.0, "unit": "mL/min" },
          "peak list": {
            "peak": [
              {
                "peak identifier": "PK_MONOMER",
                "written name": "IgG1 Monomer",
                "peak retention time": { "value": 6.42, "unit": "min" },
                "peak area": { "value": 1450.5, "unit": "mAU*s" },
                "peak height": { "value": 120.4, "unit": "mAU" }
              }
            ]
          }
        }
      ]
    }
  }
}`,
  },

  physicell: {
    filename: "TumorMicroenv.physicell.xml",
    title: "PhysiCell / MultiCellDS Multicellular Microenvironment",
    description:
      "Spatial 2D/3D microenvironment configuration coupling oxygen/cytokine reaction-diffusion PDEs with tumor cell cycle and death rates.",
    viewLabel: "PhysiCell Microenvironment & Cell ODE DAE",
    code: `<?xml version="1.0" encoding="UTF-8"?>
<PhysiCell_settings version="devel-version">
  <domain>
    <x_min>-500</x_min><x_max>500</x_max><y_min>-500</y_min><y_max>500</y_max>
    <z_min>-10</z_min><z_max>10</z_max><dx>20</dx><dy>20</dy><dz>20</dz><use_2D>true</use_2D>
  </domain>
  <overall>
    <max_time units="min">7200</max_time>
    <dt_diffusion units="min">0.01</dt_diffusion><dt_mechanics units="min">0.1</dt_mechanics><dt_phenotype units="min">6</dt_phenotype>
  </overall>
  <microenvironment_setup>
    <variable name="oxygen" units="mmHg" ID="0">
      <physical_parameter_set>
        <diffusion_coefficient units="micron^2/min">100000.0</diffusion_coefficient>
        <decay_rate units="1/min">0.1</decay_rate>
      </physical_parameter_set>
      <initial_condition units="mmHg">38.0</initial_condition>
      <Dirichlet_boundary_condition units="mmHg" enabled="true">38.0</Dirichlet_boundary_condition>
    </variable>
  </microenvironment_setup>
  <cell_definitions>
    <cell_definition name="tumor_cell" ID="0">
      <initial_population>250</initial_population>
      <phenotype>
        <cycle code="5" name="live"><phase_transition_rates units="1/min"><rate start_index="0" end_index="0">0.00072</rate></phase_transition_rates></cycle>
        <death><model code="100" name="apoptosis"><death_rate units="1/min">5.31667e-05</death_rate></model></death>
      </phenotype>
    </cell_definition>
  </cell_definitions>
</PhysiCell_settings>`,
  },
};

// ── Custom Technical SVG Renderers for 3D / Continuum / Tabular Languages ──

function renderStepCadAndTreeSvg(code: string, theme: "dark" | "light"): string {
  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#f8fafc";
  const panelBg = isDark ? "#1e293b" : "#ffffff";
  const border = isDark ? "#334155" : "#cbd5e1";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";
  const cyan = isDark ? "#38bdf8" : "#0284c7";
  const emerald = "#10b981";
  const amber = "#f59e0b";

  // Extract actual PRODUCT names from the STEP code
  const products: { id: string; code: string; desc: string }[] = [];
  for (const m of code.matchAll(/#(\d+)\s*=\s*PRODUCT\(\s*'([^']+)'\s*,\s*'([^']+)'/g)) {
    products.push({ id: `#${m[1]}`, code: m[2]!, desc: m[3]! });
  }
  const nauos: { name: string; desc: string }[] = [];
  for (const m of code.matchAll(/NEXT_ASSEMBLY_USAGE_OCCURRENCE\(\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'([^']+)'/g)) {
    nauos.push({ name: m[1]!, desc: m[3]! });
  }

  const p0 = products[0] ?? { id: "#10", code: "BASE_FLANGE", desc: "Base Mounting Flange" };
  const p1 = products[1] ?? { id: "#20", code: "WRIST_YOKE", desc: "Articulated Wrist Yoke" };
  const p2 = products[2] ?? { id: "#30", code: "TOOL_ADAPTER", desc: "ISO 9409-1 Tool Adapter" };

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 320" width="760" height="320" style="background-color: ${bg};">
  <defs>
    <marker id="step-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${cyan}"/>
    </marker>
  </defs>
  <rect x="0" y="0" width="760" height="320" fill="${bg}"/>

  <!-- Left Panel: 3D Isometric B-Rep & Coordinate Frame Projection -->
  <rect x="20" y="20" width="340" height="280" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="36" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">ISO 10303-21 AP242 B-REP ISOMETRIC</text>

  <!-- Isometric Grid -->
  <g stroke="${border}" stroke-width="0.7" opacity="0.55">
    <line x1="70" y1="230" x2="190" y2="275"/>
    <line x1="190" y1="275" x2="310" y2="230"/>
    <line x1="310" y1="230" x2="190" y2="185"/>
    <line x1="190" y1="185" x2="70" y2="230"/>
  </g>

  <!-- Base Flange Cylinder / Octagon -->
  <ellipse cx="190" cy="228" rx="68" ry="28" fill="${isDark ? "#172554" : "#e0f2fe"}" stroke="${cyan}" stroke-width="1.8"/>
  <path d="M 122 212 L 122 228 A 68 28 0 0 0 258 228 L 258 212 Z" fill="${isDark ? "#1e3a8a" : "#bae6fd"}" stroke="${cyan}" stroke-width="1.8"/>
  <ellipse cx="190" cy="212" rx="68" ry="28" fill="${isDark ? "#1e40af" : "#e0f2fe"}" stroke="${cyan}" stroke-width="1.8"/>

  <!-- Articulated Wrist Yoke -->
  <path d="M 155 205 L 155 135 L 172 125 L 172 195 Z" fill="${isDark ? "#064e3b" : "#d1fae5"}" stroke="${emerald}" stroke-width="1.8"/>
  <path d="M 208 195 L 208 125 L 225 135 L 225 205 Z" fill="${isDark ? "#064e3b" : "#d1fae5"}" stroke="${emerald}" stroke-width="1.8"/>
  <ellipse cx="190" cy="198" rx="38" ry="15" fill="${isDark ? "#065f46" : "#a7f3d0"}" stroke="${emerald}" stroke-width="1.8"/>

  <!-- Revolute Pitch Axis -->
  <line x1="125" y1="145" x2="255" y2="145" stroke="${amber}" stroke-width="1.8" stroke-dasharray="5 3"/>
  <text x="260" y="148" fill="${amber}" font-family="Inter, sans-serif" font-size="10" font-weight="600">ω_pitch</text>

  <!-- Tool Adapter -->
  <ellipse cx="190" cy="112" rx="34" ry="14" fill="${isDark ? "#3b0764" : "#f3e8ff"}" stroke="#a855f7" stroke-width="1.8"/>
  <ellipse cx="190" cy="96" rx="34" ry="14" fill="${isDark ? "#581c87" : "#e9d5ff"}" stroke="#a855f7" stroke-width="1.8"/>

  <!-- AXIS2_PLACEMENT_3D Triad -->
  <line x1="60" y1="265" x2="98" y2="280" stroke="#ef4444" stroke-width="2"/>
  <text x="102" y="284" fill="#ef4444" font-family="Inter, sans-serif" font-size="10" font-weight="700">X</text>
  <line x1="60" y1="265" x2="98" y2="250" stroke="#10b981" stroke-width="2"/>
  <text x="102" y="252" fill="#10b981" font-family="Inter, sans-serif" font-size="10" font-weight="700">Y</text>
  <line x1="60" y1="265" x2="60" y2="225" stroke="#38bdf8" stroke-width="2"/>
  <text x="56" y="218" fill="#38bdf8" font-family="Inter, sans-serif" font-size="10" font-weight="700">Z</text>

  <!-- Right Panel: Assembly Hierarchy & AP242 PMI Tree -->
  <rect x="380" y="20" width="360" height="280" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="398" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">ASSEMBLY TREE &amp; GD&amp;T PMI</text>

  <!-- Part 1 -->
  <rect x="405" y="62" width="210" height="52" rx="7" fill="${bg}" stroke="${cyan}" stroke-width="1.6"/>
  <text x="418" y="80" fill="${cyan}" font-family="Inter, sans-serif" font-size="9.5" font-weight="600">«PRODUCT_DEFINITION» ${escapeXml(p0.id)}</text>
  <text x="418" y="98" fill="${text}" font-family="Inter, sans-serif" font-size="12" font-weight="600">${escapeXml(p0.code)}</text>

  <!-- PMI Callout -->
  <rect x="632" y="66" width="92" height="44" rx="6" fill="${bg}" stroke="${amber}" stroke-width="1.4" stroke-dasharray="4 2"/>
  <text x="678" y="84" text-anchor="middle" fill="${amber}" font-family="Inter, sans-serif" font-size="9.5" font-weight="700">⏥ 0.02 mm</text>
  <text x="678" y="100" text-anchor="middle" fill="${muted}" font-family="Inter, sans-serif" font-size="9">FLATNESS #60</text>
  <line x1="615" y1="88" x2="632" y2="88" stroke="${amber}" stroke-width="1.4"/>

  <!-- Edge 1 -> 2 -->
  <line x1="510" y1="114" x2="510" y2="146" stroke="${cyan}" stroke-width="1.6" marker-end="url(#step-arrow)"/>
  <text x="520" y="134" fill="${muted}" font-family="Inter, sans-serif" font-size="10">${escapeXml(nauos[0]?.name ?? "NAUO_1")} (${escapeXml(nauos[0]?.desc ?? "Pitch Joint")})</text>

  <!-- Part 2 -->
  <rect x="405" y="148" width="210" height="52" rx="7" fill="${bg}" stroke="${emerald}" stroke-width="1.6"/>
  <text x="418" y="166" fill="${emerald}" font-family="Inter, sans-serif" font-size="9.5" font-weight="600">«PRODUCT_DEFINITION» ${escapeXml(p1.id)}</text>
  <text x="418" y="184" fill="${text}" font-family="Inter, sans-serif" font-size="12" font-weight="600">${escapeXml(p1.code)}</text>

  <!-- Edge 2 -> 3 -->
  <line x1="510" y1="200" x2="510" y2="232" stroke="${cyan}" stroke-width="1.6" marker-end="url(#step-arrow)"/>
  <text x="520" y="220" fill="${muted}" font-family="Inter, sans-serif" font-size="10">${escapeXml(nauos[1]?.name ?? "NAUO_2")} (${escapeXml(nauos[1]?.desc ?? "Roll Joint")})</text>

  <!-- Part 3 -->
  <rect x="405" y="234" width="210" height="52" rx="7" fill="${bg}" stroke="#a855f7" stroke-width="1.6"/>
  <text x="418" y="252" fill="#a855f7" font-family="Inter, sans-serif" font-size="9.5" font-weight="600">«PRODUCT_DEFINITION» ${escapeXml(p2.id)}</text>
  <text x="418" y="270" fill="${text}" font-family="Inter, sans-serif" font-size="12" font-weight="600">${escapeXml(p2.code)}</text>
</svg>`;
}

function renderScadCsgSvg(_code: string, theme: "dark" | "light"): string {
  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#f8fafc";
  const panelBg = isDark ? "#1e293b" : "#ffffff";
  const border = isDark ? "#334155" : "#cbd5e1";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";
  const cyan = isDark ? "#38bdf8" : "#0284c7";
  const emerald = "#10b981";
  const rose = "#f43f5e";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 310" width="760" height="310" style="background-color: ${bg};">
  <rect x="0" y="0" width="760" height="310" fill="${bg}"/>

  <!-- Left Panel: 3D Isometric CSG Shaded Preview -->
  <rect x="20" y="20" width="350" height="270" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="36" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">3D CONSTRUCTIVE SOLID GEOMETRY</text>

  <!-- Isometric Base Plate Cube([80, 50, 10]) -->
  <polygon points="195,145 310,190 195,235 80,190" fill="${isDark ? "#1e3a8a" : "#bae6fd"}" stroke="${cyan}" stroke-width="1.8"/>
  <polygon points="80,190 195,235 195,258 80,213" fill="${isDark ? "#172554" : "#7dd3fc"}" stroke="${cyan}" stroke-width="1.8"/>
  <polygon points="310,190 195,235 195,258 310,213" fill="${isDark ? "#1e40af" : "#38bdf8"}" stroke="${cyan}" stroke-width="1.8"/>

  <!-- Four Subtracted Bolt Holes -->
  <ellipse cx="122" cy="190" rx="9" ry="4.5" fill="${bg}" stroke="${rose}" stroke-width="1.4"/>
  <ellipse cx="268" cy="190" rx="9" ry="4.5" fill="${bg}" stroke="${rose}" stroke-width="1.4"/>
  <ellipse cx="195" cy="162" rx="9" ry="4.5" fill="${bg}" stroke="${rose}" stroke-width="1.4"/>
  <ellipse cx="195" cy="218" rx="9" ry="4.5" fill="${bg}" stroke="${rose}" stroke-width="1.4"/>

  <!-- Central Bearing Boss Cylinder(h=32, r=22) -->
  <path d="M 151 112 L 151 186 A 44 20 0 0 0 239 186 L 239 112 Z" fill="${isDark ? "#065f46" : "#a7f3d0"}" stroke="${emerald}" stroke-width="1.8"/>
  <ellipse cx="195" cy="112" rx="44" ry="20" fill="${isDark ? "#047857" : "#6ee7b7"}" stroke="${emerald}" stroke-width="1.8"/>

  <!-- Subtracted Shaft Through-Bore Cylinder(r=12) -->
  <ellipse cx="195" cy="112" rx="24" ry="11" fill="${bg}" stroke="${rose}" stroke-width="1.8"/>

  <!-- Parametric Dimension Callouts -->
  <text x="275" y="108" fill="${emerald}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">r_boss = 22 mm</text>
  <text x="275" y="124" fill="${rose}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">r_bore = 12 mm</text>
  <text x="256" y="252" fill="${cyan}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">80 × 50 × 10 mm</text>

  <!-- Right Panel: CSG Boolean Expression Tree -->
  <rect x="390" y="20" width="350" height="270" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="408" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">CSG BOOLEAN EVALUATION DAG</text>

  <!-- Root: difference() -->
  <rect x="505" y="60" width="120" height="38" rx="8" fill="${bg}" stroke="${rose}" stroke-width="1.8"/>
  <text x="565" y="83" text-anchor="middle" fill="${text}" font-family="Inter, sans-serif" font-size="12" font-weight="700">difference() (−)</text>

  <!-- Edges from difference() -->
  <line x1="535" y1="98" x2="475" y2="140" stroke="${emerald}" stroke-width="1.6"/>
  <line x1="595" y1="98" x2="650" y2="140" stroke="${rose}" stroke-width="1.6" stroke-dasharray="4 2"/>

  <!-- Child 1: union() -->
  <rect x="415" y="140" width="120" height="38" rx="8" fill="${bg}" stroke="${emerald}" stroke-width="1.8"/>
  <text x="475" y="163" text-anchor="middle" fill="${text}" font-family="Inter, sans-serif" font-size="12" font-weight="700">union() (∪)</text>

  <!-- Child 2: Negative Cutters -->
  <rect x="580" y="140" width="140" height="58" rx="8" fill="${bg}" stroke="${rose}" stroke-width="1.6"/>
  <text x="650" y="162" text-anchor="middle" fill="${rose}" font-family="Inter, sans-serif" font-size="10.5" font-weight="700">− Cut Cylinders</text>
  <text x="650" y="178" text-anchor="middle" fill="${muted}" font-family="Inter, sans-serif" font-size="10">shaft bore (r=12)</text>
  <text x="650" y="191" text-anchor="middle" fill="${muted}" font-family="Inter, sans-serif" font-size="10">4× M8 bolts (r=4.2)</text>

  <!-- Leaves of union() -->
  <line x1="450" y1="178" x2="435" y2="222" stroke="${cyan}" stroke-width="1.5"/>
  <line x1="500" y1="178" x2="535" y2="222" stroke="${emerald}" stroke-width="1.5"/>

  <rect x="398" y="222" width="102" height="46" rx="6" fill="${bg}" stroke="${cyan}" stroke-width="1.5"/>
  <text x="449" y="242" text-anchor="middle" fill="${cyan}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">cube([80,50,10])</text>
  <text x="449" y="258" text-anchor="middle" fill="${muted}" font-family="Inter, sans-serif" font-size="9.5">Base Flange</text>

  <rect x="510" y="222" width="112" height="46" rx="6" fill="${bg}" stroke="${emerald}" stroke-width="1.5"/>
  <text x="566" y="242" text-anchor="middle" fill="${emerald}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">cylinder(32, 22)</text>
  <text x="566" y="258" text-anchor="middle" fill="${muted}" font-family="Inter, sans-serif" font-size="9.5">Bearing Boss</text>
</svg>`;
}

function renderCfdAirfoilSvg(_code: string, theme: "dark" | "light"): string {
  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#f8fafc";
  const panelBg = isDark ? "#1e293b" : "#ffffff";
  const border = isDark ? "#334155" : "#cbd5e1";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";
  const cyan = isDark ? "#38bdf8" : "#0284c7";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 300" width="760" height="300" style="background-color: ${bg};">
  <defs>
    <radialGradient id="cfd-supersonic" cx="46%" cy="38%" r="48%">
      <stop offset="0%" stop-color="#ef4444" stop-opacity="0.75"/>
      <stop offset="45%" stop-color="#f59e0b" stop-opacity="0.45"/>
      <stop offset="80%" stop-color="#06b6d4" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#0ea5e9" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect x="0" y="0" width="760" height="300" fill="${bg}"/>
  <rect x="20" y="20" width="520" height="260" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="36" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">NACA 0012 TRANSONIC MACH FIELD &amp; UNSTRUCTURED O-GRID (M = 0.80, α = 1.25°)</text>

  <!-- Supersonic pocket & shock wave -->
  <ellipse cx="265" cy="118" rx="125" ry="56" fill="url(#cfd-supersonic)"/>
  <!-- Normal shock line on upper surface -->
  <line x1="312" y1="68" x2="312" y2="144" stroke="#ef4444" stroke-width="2.2" stroke-dasharray="4 2"/>
  <text x="320" y="82" fill="#ef4444" font-family="Inter, sans-serif" font-size="10.5" font-weight="700">Shock (M = 1.32 → 0.78)</text>

  <!-- Unstructured mesh rings -->
  <g stroke="${cyan}" stroke-width="0.6" opacity="0.35" fill="none">
    <ellipse cx="280" cy="155" rx="165" ry="52"/>
    <ellipse cx="280" cy="155" rx="215" ry="82"/>
    <line x1="145" y1="155" x2="65" y2="155"/>
    <line x1="200" y1="138" x2="140" y2="80"/>
    <line x1="280" y1="135" x2="280" y2="65"/>
    <line x1="360" y1="142" x2="415" y2="82"/>
    <line x1="200" y1="172" x2="140" y2="230"/>
    <line x1="280" y1="174" x2="280" y2="242"/>
    <line x1="360" y1="168" x2="415" y2="228"/>
  </g>

  <!-- Streamlines -->
  <path d="M 45 115 Q 250 75 510 112" fill="none" stroke="${cyan}" stroke-width="1.4" opacity="0.8"/>
  <path d="M 45 140 Q 230 105 510 142" fill="none" stroke="#f59e0b" stroke-width="1.6"/>
  <path d="M 45 175 Q 245 198 510 174" fill="none" stroke="${cyan}" stroke-width="1.4" opacity="0.8"/>
  <path d="M 45 202 Q 260 220 510 202" fill="none" stroke="#10b981" stroke-width="1.3" opacity="0.75"/>

  <!-- NACA 0012 Airfoil Wall Boundary -->
  <path d="M 145 156 C 175 126, 265 130, 420 156 C 265 178, 175 182, 145 156 Z" fill="${bg}" stroke="${text}" stroke-width="2.2"/>
  <text x="268" y="160" text-anchor="middle" fill="${text}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">MARKER_EULER (airfoil)</text>

  <!-- Right Panel: Solver Metrics & Aerodynamic Coefficients -->
  <rect x="556" y="20" width="184" height="260" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="572" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">SU2 SOLVER DECK</text>

  <text x="572" y="74" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Freestream Mach</text>
  <text x="724" y="74" text-anchor="end" fill="${cyan}" font-family="Inter, sans-serif" font-size="12" font-weight="700">0.80</text>

  <text x="572" y="102" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Angle of Attack α</text>
  <text x="724" y="102" text-anchor="end" fill="${text}" font-family="Inter, sans-serif" font-size="12" font-weight="700">1.25°</text>

  <text x="572" y="130" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Convective Flux</text>
  <text x="724" y="130" text-anchor="end" fill="#10b981" font-family="Inter, sans-serif" font-size="11.5" font-weight="600">ROE Upwind</text>

  <line x1="572" y1="148" x2="724" y2="148" stroke="${border}" stroke-width="1"/>

  <text x="572" y="174" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Lift Coeff (C_L)</text>
  <text x="724" y="174" text-anchor="end" fill="#10b981" font-family="Inter, sans-serif" font-size="12" font-weight="700">0.348</text>

  <text x="572" y="202" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Drag Coeff (C_D)</text>
  <text x="724" y="202" text-anchor="end" fill="#f59e0b" font-family="Inter, sans-serif" font-size="12" font-weight="700">0.0224</text>

  <text x="572" y="230" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Peak Local Mach</text>
  <text x="724" y="230" text-anchor="end" fill="#ef4444" font-family="Inter, sans-serif" font-size="12" font-weight="700">1.32</text>
</svg>`;
}

function renderFeaCantileverSvg(_code: string, theme: "dark" | "light"): string {
  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#f8fafc";
  const panelBg = isDark ? "#1e293b" : "#ffffff";
  const border = isDark ? "#334155" : "#cbd5e1";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 290" width="760" height="290" style="background-color: ${bg};">
  <defs>
    <linearGradient id="fea-von-mises" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#ef4444"/>
      <stop offset="28%" stop-color="#f59e0b"/>
      <stop offset="60%" stop-color="#10b981"/>
      <stop offset="100%" stop-color="#3b82f6"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="760" height="290" fill="${bg}"/>
  <rect x="20" y="20" width="510" height="250" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="36" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">C3D8 FINITE-ELEMENT CANTILEVER DEFORMATION &amp; VON MISES STRESS</text>

  <!-- Fixed Wall Boundary Support (*BOUNDARY nodes 1,4,5,8) -->
  <rect x="68" y="68" width="16" height="150" fill="${border}"/>
  <line x1="84" y1="68" x2="84" y2="218" stroke="${text}" stroke-width="2.2"/>
  <text x="58" y="236" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600">*BOUNDARY (U1=U2=U3=0)</text>

  <!-- Undeformed Reference Mesh (dashed) -->
  <rect x="84" y="96" width="340" height="58" fill="none" stroke="${muted}" stroke-width="1.2" stroke-dasharray="5 4"/>

  <!-- Deformed Beam with Von Mises Stress Gradient & Element Subdivisions -->
  <path d="M 84 96 Q 250 104 422 138 L 418 196 Q 250 162 84 154 Z" fill="url(#fea-von-mises)" opacity="0.88" stroke="${text}" stroke-width="1.8"/>
  <!-- Hexahedral Element Grid Lines -->
  <line x1="152" y1="98" x2="150" y2="156" stroke="${bg}" stroke-width="1.2" opacity="0.7"/>
  <line x1="220" y1="103" x2="218" y2="161" stroke="${bg}" stroke-width="1.2" opacity="0.7"/>
  <line x1="288" y1="112" x2="285" y2="170" stroke="${bg}" stroke-width="1.2" opacity="0.7"/>
  <line x1="355" y1="124" x2="352" y2="182" stroke="${bg}" stroke-width="1.2" opacity="0.7"/>

  <!-- Tip Concentrated Loads (*CLOAD nodes 2, 6: -2250 N each) -->
  <line x1="422" y1="82" x2="422" y2="132" stroke="#ef4444" stroke-width="2.5"/>
  <polygon points="416,128 428,128 422,138" fill="#ef4444"/>
  <text x="434" y="106" fill="#ef4444" font-family="Inter, sans-serif" font-size="11" font-weight="700">*CLOAD F_z = −4.5 kN</text>
  <text x="434" y="182" fill="#38bdf8" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">u_z,max = −1.84 mm</text>

  <!-- Legend Bar -->
  <rect x="110" y="232" width="240" height="10" rx="4" fill="url(#fea-von-mises)"/>
  <text x="110" y="256" fill="#ef4444" font-family="Inter, sans-serif" font-size="9.5" font-weight="600">σ_max = 312 MPa (Root)</text>
  <text x="350" y="256" text-anchor="end" fill="#3b82f6" font-family="Inter, sans-serif" font-size="9.5" font-weight="600">12 MPa (Tip)</text>

  <!-- Right Panel: Material & Step Summary -->
  <rect x="546" y="20" width="194" height="250" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="562" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">MATERIAL &amp; SAFETY</text>

  <text x="562" y="74" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Alloy</text>
  <text x="724" y="74" text-anchor="end" fill="${text}" font-family="Inter, sans-serif" font-size="11.5" font-weight="700">Ti-6Al-4V</text>

  <text x="562" y="102" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Young's Modulus E</text>
  <text x="724" y="102" text-anchor="end" fill="#38bdf8" font-family="Inter, sans-serif" font-size="11.5" font-weight="700">114.0 GPa</text>

  <text x="562" y="130" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Poisson Ratio ν</text>
  <text x="724" y="130" text-anchor="end" fill="${text}" font-family="Inter, sans-serif" font-size="11.5" font-weight="700">0.34</text>

  <line x1="562" y1="148" x2="724" y2="148" stroke="${border}" stroke-width="1"/>

  <text x="562" y="176" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Peak Von Mises</text>
  <text x="724" y="176" text-anchor="end" fill="#f59e0b" font-family="Inter, sans-serif" font-size="11.5" font-weight="700">312.4 MPa</text>

  <text x="562" y="204" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Yield Strength σ_y</text>
  <text x="724" y="204" text-anchor="end" fill="${text}" font-family="Inter, sans-serif" font-size="11.5" font-weight="600">880.0 MPa</text>

  <text x="562" y="232" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Safety Factor (FoS)</text>
  <text x="724" y="232" text-anchor="end" fill="#10b981" font-family="Inter, sans-serif" font-size="12" font-weight="700">2.82 (PASS)</text>
</svg>`;
}

function renderUsdStageSvg(_code: string, theme: "dark" | "light"): string {
  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#f8fafc";
  const panelBg = isDark ? "#1e293b" : "#ffffff";
  const border = isDark ? "#334155" : "#cbd5e1";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";
  const cyan = isDark ? "#38bdf8" : "#0284c7";
  const emerald = "#10b981";
  const amber = "#f59e0b";
  const purple = isDark ? "#c084fc" : "#9333ea";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 300" width="760" height="300" style="background-color: ${bg};">
  <rect x="0" y="0" width="760" height="300" fill="${bg}"/>

  <!-- Left Panel: 3D Digital Twin & UsdPhysics Kinematics -->
  <rect x="20" y="20" width="370" height="260" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="36" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">3D DIGITAL TWIN &amp; USDPHYSICS STAGE</text>

  <!-- Ground Plane Grid -->
  <line x1="50" y1="230" x2="350" y2="230" stroke="${border}" stroke-width="1" stroke-dasharray="4 4"/>
  <line x1="120" y1="250" x2="310" y2="190" stroke="${border}" stroke-width="1" stroke-dasharray="4 4"/>

  <!-- Base Link Cube: (mass = 12.5 kg) -->
  <polygon points="175,170 235,188 175,206 115,188" fill="${isDark ? "#1e3a8a" : "#bae6fd"}" stroke="${cyan}" stroke-width="1.8"/>
  <polygon points="115,188 175,206 175,236 115,218" fill="${isDark ? "#172554" : "#7dd3fc"}" stroke="${cyan}" stroke-width="1.8"/>
  <polygon points="235,188 175,206 175,236 235,218" fill="${isDark ? "#1e40af" : "#38bdf8"}" stroke="${cyan}" stroke-width="1.8"/>
  <text x="175" y="222" text-anchor="middle" fill="${isDark ? "#ffffff" : "#0f172a"}" font-family="Inter, sans-serif" font-size="10" font-weight="700">base_link</text>

  <!-- Revolute Joint Axis Indicator (Z-Axis) -->
  <ellipse cx="175" cy="160" rx="28" ry="10" fill="none" stroke="${amber}" stroke-width="1.8" stroke-dasharray="4 2"/>
  <polygon points="203,160 200,154 206,155" fill="${amber}"/>
  <line x1="175" y1="175" x2="175" y2="135" stroke="${amber}" stroke-width="2"/>
  <text x="214" y="164" fill="${amber}" font-family="Inter, sans-serif" font-size="9.5" font-weight="700">j1: axis="Z"</text>

  <!-- Link 1 Arm -->
  <polygon points="175,100 240,118 175,136 110,118" fill="${isDark ? "#065f46" : "#a7f3d0"}" stroke="${emerald}" stroke-width="1.8"/>
  <polygon points="110,118 175,136 175,150 110,132" fill="${isDark ? "#047857" : "#6ee7b7"}" stroke="${emerald}" stroke-width="1.8"/>
  <polygon points="240,118 175,136 175,150 240,132" fill="${isDark ? "#059669" : "#34d399"}" stroke="${emerald}" stroke-width="1.8"/>
  <text x="175" y="126" text-anchor="middle" fill="${isDark ? "#ffffff" : "#0f172a"}" font-family="Inter, sans-serif" font-size="10" font-weight="700">link_1 (4.8 kg)</text>

  <!-- Trajectory Arc with Keyframes -->
  <path d="M 175 100 Q 220 75 270 95" fill="none" stroke="${purple}" stroke-width="1.8" stroke-dasharray="3 3"/>
  <circle cx="175" cy="100" r="3.5" fill="${purple}"/>
  <circle cx="225" cy="85" r="3.5" fill="${purple}"/>
  <circle cx="270" cy="95" r="3.5" fill="${purple}"/>
  <text x="280" y="98" fill="${purple}" font-family="Inter, sans-serif" font-size="9.5" font-weight="600">t = [0.0, 0.5, 1.0] s</text>

  <!-- Stage Units & Coordinate Tokens -->
  <text x="36" y="260" fill="${muted}" font-family="Inter, sans-serif" font-size="9.5">metersPerUnit = 1.0 | upAxis = "Z"</text>

  <!-- Right Panel: Scenegraph Prim Hierarchy & Schemas -->
  <rect x="405" y="20" width="335" height="260" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="421" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">OPENUSD STAGE SCENEGRAPH &amp; APIS</text>

  <!-- Stage Root Prim -->
  <rect x="421" y="60" width="300" height="32" rx="6" fill="${bg}" stroke="${border}" stroke-width="1.2"/>
  <text x="435" y="80" fill="${text}" font-family="Inter, sans-serif" font-size="11" font-weight="700">def Xform "IndustrialArm"</text>
  <text x="705" y="80" text-anchor="end" fill="${cyan}" font-family="Inter, sans-serif" font-size="9.5">assembly</text>

  <!-- Branch to base_link -->
  <line x1="440" y1="92" x2="440" y2="114" stroke="${border}" stroke-width="1.5"/>
  <line x1="440" y1="114" x2="455" y2="114" stroke="${border}" stroke-width="1.5"/>
  <rect x="455" y="100" width="266" height="36" rx="6" fill="${bg}" stroke="${cyan}" stroke-width="1.2"/>
  <text x="467" y="117" fill="${cyan}" font-family="Inter, sans-serif" font-size="10.5" font-weight="700">base_link</text>
  <text x="467" y="130" fill="${muted}" font-family="Inter, sans-serif" font-size="9">PhysicsRigidBodyAPI | mass = 12.5 kg</text>

  <!-- Branch to link_1 -->
  <line x1="440" y1="114" x2="440" y2="158" stroke="${border}" stroke-width="1.5"/>
  <line x1="440" y1="158" x2="455" y2="158" stroke="${border}" stroke-width="1.5"/>
  <rect x="455" y="144" width="266" height="36" rx="6" fill="${bg}" stroke="${emerald}" stroke-width="1.2"/>
  <text x="467" y="161" fill="${emerald}" font-family="Inter, sans-serif" font-size="10.5" font-weight="700">link_1</text>
  <text x="467" y="174" fill="${muted}" font-family="Inter, sans-serif" font-size="9">PhysicsMassAPI | timeSamples trajectory</text>

  <!-- Branch to shoulder_joint -->
  <line x1="440" y1="158" x2="440" y2="202" stroke="${border}" stroke-width="1.5"/>
  <line x1="440" y1="202" x2="455" y2="202" stroke="${border}" stroke-width="1.5"/>
  <rect x="455" y="188" width="266" height="36" rx="6" fill="${bg}" stroke="${amber}" stroke-width="1.2"/>
  <text x="467" y="205" fill="${amber}" font-family="Inter, sans-serif" font-size="10.5" font-weight="700">PhysicsRevoluteJoint "shoulder_joint"</text>
  <text x="467" y="218" fill="${muted}" font-family="Inter, sans-serif" font-size="9">rel: base_link → link_1 | [−π, +π] rad</text>

  <!-- Lowering Badge -->
  <rect x="455" y="236" width="266" height="28" rx="6" fill="${isDark ? "#1e293b" : "#f1f5f9"}" stroke="${purple}" stroke-width="1"/>
  <text x="588" y="254" text-anchor="middle" fill="${purple}" font-family="Inter, sans-serif" font-size="10" font-weight="600">lowerUsdToDae: Lowers to DAE arena</text>
</svg>`;
}

function renderCsvTelemetrySvg(code: string, theme: "dark" | "light"): string {
  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#f8fafc";
  const panelBg = isDark ? "#1e293b" : "#ffffff";
  const border = isDark ? "#334155" : "#cbd5e1";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";

  const rows = code
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.split(",").map((v) => Number(v.trim())));

  const x0 = 64;
  const x1 = 696;
  const y0 = 56;
  const y1 = 236;
  const w = x1 - x0;
  const h = y1 - y0;

  const toX = (t: number) => x0 + (t / 60.0) * w;
  const toYVolt = (v: number) => y1 - ((v - 750.0) / 60.0) * h;
  const toYCurr = (c: number) => y1 - ((c + 100.0) / 400.0) * h;
  const toYTemp = (temp: number) => y1 - ((temp - 20.0) / 15.0) * h;

  const vPts = rows.map((r) => `${toX(r[0]!).toFixed(1)},${toYVolt(r[1]!).toFixed(1)}`).join(" ");
  const iPts = rows.map((r) => `${toX(r[0]!).toFixed(1)},${toYCurr(r[2]!).toFixed(1)}`).join(" ");
  const tPts = rows.map((r) => `${toX(r[0]!).toFixed(1)},${toYTemp(r[4]!).toFixed(1)}`).join(" ");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 290" width="760" height="290" style="background-color: ${bg};">
  <rect x="0" y="0" width="760" height="290" fill="${bg}"/>
  <rect x="20" y="18" width="720" height="254" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="42" y="42" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">MULTI-CHANNEL SENSOR TELEMETRY (pack_voltage [V], current [A], temp [°C])</text>

  <!-- Legend -->
  <circle cx="445" cy="38" r="4.5" fill="#38bdf8"/>
  <text x="455" y="42" fill="${text}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">voltage_v (765–798 V)</text>
  <circle cx="585" cy="38" r="4.5" fill="#f59e0b"/>
  <text x="595" y="42" fill="${text}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">current_a</text>
  <circle cx="668" cy="38" r="4.5" fill="#10b981"/>
  <text x="678" y="42" fill="${text}" font-family="Inter, sans-serif" font-size="10.5" font-weight="600">temp_c</text>

  <!-- Grid -->
  <g stroke="${border}" stroke-width="0.8" stroke-dasharray="3 3">
    <line x1="${x0}" y1="${y0}" x2="${x1}" y2="${y0}"/>
    <line x1="${x0}" y1="${y0 + h / 3}" x2="${x1}" y2="${y0 + h / 3}"/>
    <line x1="${x0}" y1="${y0 + (2 * h) / 3}" x2="${x1}" y2="${y0 + (2 * h) / 3}"/>
    <line x1="${x0}" y1="${y1}" x2="${x1}" y2="${y1}"/>
  </g>

  <!-- Traces -->
  <polyline fill="none" stroke="#38bdf8" stroke-width="2.5" points="${vPts}"/>
  <polyline fill="none" stroke="#f59e0b" stroke-width="2.2" stroke-dasharray="6 3" points="${iPts}"/>
  <polyline fill="none" stroke="#10b981" stroke-width="2.2" points="${tPts}"/>

  ${rows
    .map(
      (r) =>
        `<circle cx="${toX(r[0]!).toFixed(1)}" cy="${toYVolt(r[1]!).toFixed(1)}" r="3.5" fill="#38bdf8"/>` +
        `<circle cx="${toX(r[0]!).toFixed(1)}" cy="${toYCurr(r[2]!).toFixed(1)}" r="3.5" fill="#f59e0b"/>` +
        `<circle cx="${toX(r[0]!).toFixed(1)}" cy="${toYTemp(r[4]!).toFixed(1)}" r="3.5" fill="#10b981"/>`,
    )
    .join("\n  ")}

  <!-- X-axis labels -->
  <text x="${x0}" y="256" text-anchor="middle" fill="${muted}" font-family="Inter, sans-serif" font-size="10">0 s</text>
  <text x="${toX(20)}" y="256" text-anchor="middle" fill="${muted}" font-family="Inter, sans-serif" font-size="10">20 s</text>
  <text x="${toX(40)}" y="256" text-anchor="middle" fill="${muted}" font-family="Inter, sans-serif" font-size="10">40 s</text>
  <text x="${x1}" y="256" text-anchor="middle" fill="${muted}" font-family="Inter, sans-serif" font-size="10">60 s</text>
</svg>`;
}

function renderCcsdsOrbitSvg(_code: string, theme: "dark" | "light"): string {
  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#f8fafc";
  const panelBg = isDark ? "#1e293b" : "#ffffff";
  const border = isDark ? "#334155" : "#cbd5e1";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";
  const cyan = isDark ? "#38bdf8" : "#0284c7";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 290" width="760" height="290" style="background-color: ${bg};">
  <rect x="0" y="0" width="760" height="290" fill="${bg}"/>
  <rect x="20" y="20" width="430" height="250" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="36" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">CCSDS OEM 2.0 EME2000 ORBITAL TRAJECTORY (SENTINEL_EO_1)</text>

  <!-- Earth & Equatorial Plane -->
  <circle cx="225" cy="155" r="56" fill="${isDark ? "#1e3a8a" : "#bae6fd"}" stroke="${cyan}" stroke-width="1.8"/>
  <ellipse cx="225" cy="155" rx="56" ry="18" fill="none" stroke="${cyan}" stroke-width="1" stroke-dasharray="3 3"/>
  <text x="225" y="159" text-anchor="middle" fill="${text}" font-family="Inter, sans-serif" font-size="11" font-weight="700">EARTH</text>

  <!-- Inclined Sun-Synchronous LEO Orbit Arc -->
  <ellipse cx="225" cy="155" rx="135" ry="74" transform="rotate(-28 225 155)" fill="none" stroke="#10b981" stroke-width="2.2" stroke-dasharray="6 3"/>

  <!-- Ephemeris State Epochs -->
  <circle cx="344" cy="92" r="5" fill="#f59e0b"/>
  <text x="354" y="95" fill="#f59e0b" font-family="Inter, sans-serif" font-size="10" font-weight="600">T+00:00 (r = 7016 km)</text>

  <circle cx="268" cy="76" r="5" fill="${cyan}"/>
  <text x="255" y="64" text-anchor="middle" fill="${cyan}" font-family="Inter, sans-serif" font-size="10" font-weight="600">T+00:05</text>

  <circle cx="172" cy="96" r="5.5" fill="#10b981"/>
  <line x1="172" y1="96" x2="122" y2="124" stroke="#ef4444" stroke-width="2"/>
  <text x="86" y="138" fill="#ef4444" font-family="Inter, sans-serif" font-size="10" font-weight="700">v = 7.59 km/s</text>

  <!-- Right Panel: OEM Metadata & State Invariants -->
  <rect x="466" y="20" width="274" height="250" rx="10" fill="${panelBg}" stroke="${border}" stroke-width="1.5"/>
  <text x="484" y="44" fill="${muted}" font-family="Inter, sans-serif" font-size="10" font-weight="600" letter-spacing="0.06em">OEM EPHEMERIS TELEMETRY</text>

  <text x="484" y="74" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Object ID</text>
  <text x="722" y="74" text-anchor="end" fill="${text}" font-family="Inter, sans-serif" font-size="11.5" font-weight="700">2026-042A</text>

  <text x="484" y="102" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Reference Frame</text>
  <text x="722" y="102" text-anchor="end" fill="${cyan}" font-family="Inter, sans-serif" font-size="11.5" font-weight="700">EME2000 (UTC)</text>

  <text x="484" y="130" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Semi-Major Axis a</text>
  <text x="722" y="130" text-anchor="end" fill="${text}" font-family="Inter, sans-serif" font-size="11.5" font-weight="700">7016.0 km</text>

  <text x="484" y="158" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Altitude (h_LEO)</text>
  <text x="722" y="158" text-anchor="end" fill="#10b981" font-family="Inter, sans-serif" font-size="11.5" font-weight="700">638.0 km</text>

  <text x="484" y="186" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Inclination i</text>
  <text x="722" y="186" text-anchor="end" fill="#f59e0b" font-family="Inter, sans-serif" font-size="11.5" font-weight="700">97.95° (SSO)</text>

  <text x="484" y="214" fill="${muted}" font-family="Inter, sans-serif" font-size="10.5">Specific Energy ε</text>
  <text x="722" y="214" text-anchor="end" fill="${text}" font-family="Inter, sans-serif" font-size="11.5" font-weight="600">−28.41 km²/s²</text>
</svg>`;
}

function renderModelicaDiagramDataToSvg(diagram: DiagramData, isDark: boolean): string {
  const bg = isDark ? "#0d1117" : "#ffffff";
  const gridMinor = isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(15, 23, 42, 0.05)";
  const axisColor = isDark ? "rgba(148, 163, 184, 0.35)" : "rgba(100, 116, 139, 0.35)";
  const boundsColor = isDark ? "rgba(148, 163, 184, 0.4)" : "rgba(100, 116, 139, 0.45)";
  const defaultEdgeStroke = isDark ? "#60a5fa" : "#2563eb";

  const nodeMap = new Map<string, DiagramNode>();
  let minX = diagram.coordinateSystem?.x ?? -100;
  let minY = diagram.coordinateSystem?.y ?? -100;
  let maxX = minX + (diagram.coordinateSystem?.width ?? 200);
  let maxY = minY + (diagram.coordinateSystem?.height ?? 200);

  for (const node of diagram.nodes) {
    nodeMap.set(node.id, node);
    const nx = node.x ?? 0;
    const ny = node.y ?? 0;
    const nw = node.width ?? 40;
    const nh = node.height ?? 40;
    minX = Math.min(minX, nx - 18);
    minY = Math.min(minY, ny - 18);
    maxX = Math.max(maxX, nx + nw + 18);
    maxY = Math.max(maxY, ny + nh + 18);
  }

  const padding = 20;
  const vbX = Math.floor(minX - padding);
  const vbY = Math.floor(minY - padding);
  const vbW = Math.ceil(maxX - minX + padding * 2);
  const vbH = Math.ceil(maxY - minY + padding * 2);

  const resolvePortWorldPoint = (node: DiagramNode, px: number, py: number, nw: number, nh: number) => {
    const nx = node.x ?? 0;
    const ny = node.y ?? 0;
    const angleDeg = node.angle ?? 0;
    if (!angleDeg) return { x: nx + px, y: ny + py };
    const cx = nw / 2;
    const cy = nh / 2;
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = px - cx;
    const dy = py - cy;
    return { x: nx + cx + dx * cos - dy * sin, y: ny + cy + dx * sin + dy * cos };
  };

  const parts: string[] = [];
  parts.push(
    `<defs><pattern id="grid-mo" width="10" height="10" patternUnits="userSpaceOnUse"><path d="M 10 0 L 0 0 0 10" fill="none" stroke="${gridMinor}" stroke-width="0.6"/></pattern></defs>`,
  );
  parts.push(`<rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="${bg}"/>`);
  parts.push(`<rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="url(#grid-mo)"/>`);

  if (diagram.coordinateSystem) {
    const cs = diagram.coordinateSystem;
    parts.push(`<line x1="${vbX}" y1="0" x2="${vbX + vbW}" y2="0" stroke="${axisColor}" stroke-width="0.8"/>`);
    parts.push(`<line x1="0" y1="${vbY}" x2="0" y2="${vbY + vbH}" stroke="${axisColor}" stroke-width="0.8"/>`);
    parts.push(
      `<rect x="${cs.x}" y="${cs.y}" width="${cs.width}" height="${cs.height}" fill="none" stroke="${boundsColor}" stroke-width="1" stroke-dasharray="4 3"/>`,
    );
  }

  parts.push(`<g id="edges">`);
  const obstacles = diagram.nodes
    .filter((n) => !n.id.startsWith("__") && !n.id.startsWith("solder_dot_"))
    .map((n) => ({ x: n.x ?? 0, y: n.y ?? 0, width: n.width ?? 40, height: n.height ?? 40 }));
  for (const edge of diagram.edges) {
    const src = edge.source as { cell?: string; port?: string } | string;
    const tgt = edge.target as { cell?: string; port?: string } | string;
    const srcId = typeof src === "string" ? src : src?.cell;
    const tgtId = typeof tgt === "string" ? tgt : tgt?.cell;
    const srcNode = srcId ? nodeMap.get(srcId) : undefined;
    const tgtNode = tgtId ? nodeMap.get(tgtId) : undefined;
    let pSrc = {
      x: srcNode ? (srcNode.x ?? 0) + (srcNode.width ?? 40) / 2 : 0,
      y: srcNode ? (srcNode.y ?? 0) + (srcNode.height ?? 40) / 2 : 0,
    };
    if (srcNode && typeof src === "object" && src.port && srcNode.ports?.items) {
      const pt = srcNode.ports.items.find((p) => p.id === src.port);
      if (pt?.args)
        pSrc = resolvePortWorldPoint(
          srcNode,
          pt.args.x ?? 0,
          pt.args.y ?? 0,
          srcNode.width ?? 40,
          srcNode.height ?? 40,
        );
    }
    let pTgt = {
      x: tgtNode ? (tgtNode.x ?? 0) + (tgtNode.width ?? 40) / 2 : 0,
      y: tgtNode ? (tgtNode.y ?? 0) + (tgtNode.height ?? 40) / 2 : 0,
    };
    if (tgtNode && typeof tgt === "object" && tgt.port && tgtNode.ports?.items) {
      const pt = tgtNode.ports.items.find((p) => p.id === tgt.port);
      if (pt?.args)
        pTgt = resolvePortWorldPoint(
          tgtNode,
          pt.args.x ?? 0,
          pt.args.y ?? 0,
          tgtNode.width ?? 40,
          tgtNode.height ?? 40,
        );
    }
    const pts = [pSrc];
    if (edge.vertices && edge.vertices.length > 0) {
      pts.push(...healOrthogonalVertices(pSrc, pTgt, edge.vertices));
    } else {
      const sourceBox = srcNode
        ? { x: srcNode.x ?? 0, y: srcNode.y ?? 0, width: srcNode.width ?? 40, height: srcNode.height ?? 40 }
        : undefined;
      const targetBox = tgtNode
        ? { x: tgtNode.x ?? 0, y: tgtNode.y ?? 0, width: tgtNode.width ?? 40, height: tgtNode.height ?? 40 }
        : undefined;
      pts.push(
        ...computeOrthogonalRoute(
          pSrc,
          pTgt,
          obstacles.filter((_, i) => diagram.nodes[i]?.id !== srcId && diagram.nodes[i]?.id !== tgtId),
          { sourceBox, targetBox },
        ),
      );
    }
    pts.push(pTgt);
    const d =
      `M ${pts[0]!.x} ${pts[0]!.y} ` +
      pts
        .slice(1)
        .map((p) => `L ${p.x} ${p.y}`)
        .join(" ");
    const stroke = (edge.attrs?.line?.stroke as string) || defaultEdgeStroke;
    const sw = (edge.attrs?.line?.strokeWidth as number) || 1.6;
    parts.push(
      `<path d="${d}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round"/>`,
    );
  }
  parts.push(`</g>`);

  parts.push(`<g id="nodes">`);
  for (const node of diagram.nodes) {
    const nx = node.x ?? 0;
    const ny = node.y ?? 0;
    const nw = node.width ?? 40;
    const nh = node.height ?? 40;
    const angle = typeof node.angle === "number" && Number.isFinite(node.angle) ? node.angle : 0;
    const rot = angle !== 0 ? ` rotate(${angle}, ${nw / 2}, ${nh / 2})` : "";
    parts.push(`<g id="${escapeXml(node.id)}" transform="translate(${nx}, ${ny})${rot}">`);
    if (node.markup && !Array.isArray(node.markup)) {
      const adapted = (
        isDark ? adaptX6Markup(node.markup, { isDark: true, targetBg: "#121212" }) : node.markup
      ) as X6Markup;
      parts.push(x6MarkupToSvg(adapted));
    }
    if (node.ports?.items) {
      for (const port of node.ports.items) {
        const px = port.args?.x ?? 0;
        const py = port.args?.y ?? 0;
        if (port.markup && !Array.isArray(port.markup)) {
          const adaptedPort = (
            isDark ? adaptX6Markup(port.markup, { isDark: true, targetBg: "#121212" }) : port.markup
          ) as X6Markup;
          parts.push(`<g transform="translate(${px}, ${py})">${x6MarkupToSvg(adaptedPort)}</g>`);
        }
      }
    }
    parts.push(`</g>`);
  }
  parts.push(`</g>`);

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="${vbW}" height="${vbH}" style="background-color: ${bg};">${parts.join("")}</svg>`;
}

// ── Per-Language SVG Compiler Dispatch ─────────────────────────────────────

async function renderExampleSvgs(slug: string, code: string): Promise<{ svgDark: string; svgLight: string }> {
  switch (slug) {
    case "modelscript": {
      const data = {
        nodes: [
          makeNode({
            id: "ref",
            label: "Step Reference",
            stereotype: "source",
            x: 40,
            y: 85,
            width: 155,
            height: 76,
            stroke: "#8b5cf6",
            sections: [{ header: "parameters", entries: ["theta_ref = 1.5708 rad"] }],
            ports: [{ id: "out", x: 155, y: 38, direction: "out" }],
          }),
          makeNode({
            id: "pd",
            label: "PD Controller",
            stereotype: "control",
            x: 245,
            y: 75,
            width: 170,
            height: 92,
            stroke: "#06b6d4",
            sections: [{ header: "gains", entries: ["K_p = 48.0 V/rad", "K_d = 6.5 V·s/rad"] }],
            ports: [
              { id: "in", x: 0, y: 46, direction: "in" },
              { id: "out", x: 170, y: 46, direction: "out" },
            ],
          }),
          makeNode({
            id: "motor",
            label: "PM DC Armature",
            stereotype: "electrical",
            x: 465,
            y: 75,
            width: 170,
            height: 92,
            stroke: "#38bdf8",
            sections: [{ header: "parameters", entries: ["R_a = 1.25 Ω", "K_t = 0.82 N·m/A"] }],
            ports: [
              { id: "v_in", x: 0, y: 46, direction: "in" },
              { id: "tau", x: 170, y: 46, direction: "out" },
            ],
          }),
          makeNode({
            id: "load",
            label: "Inertial Shaft Load",
            stereotype: "mechanics",
            x: 685,
            y: 75,
            width: 170,
            height: 92,
            stroke: "#10b981",
            sections: [{ header: "states", entries: ["J_load = 0.045 kg·m²", "theta, omega"] }],
            ports: [
              { id: "in", x: 0, y: 46, direction: "in" },
              { id: "fb", x: 85, y: 92, direction: "out" },
            ],
          }),
        ],
        edges: [
          makeEdge({
            id: "e1",
            source: "ref",
            sourcePort: "out",
            target: "pd",
            targetPort: "in",
            label: "theta_ref",
            stroke: "#8b5cf6",
          }),
          makeEdge({
            id: "e2",
            source: "pd",
            sourcePort: "out",
            target: "motor",
            targetPort: "v_in",
            label: "v_cmd [V]",
            stroke: "#06b6d4",
          }),
          makeEdge({
            id: "e3",
            source: "motor",
            sourcePort: "tau",
            target: "load",
            targetPort: "in",
            label: "K_t·i_a [N·m]",
            stroke: "#38bdf8",
          }),
          makeEdge({
            id: "e4",
            source: "load",
            sourcePort: "fb",
            target: "pd",
            targetPort: "in",
            label: "theta, omega",
            stroke: "#10b981",
            dash: "5 3",
            vertices: [
              { x: 770, y: 210 },
              { x: 220, y: 210 },
              { x: 220, y: 121 },
            ],
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "modelica": {
      const modelicaLspUrl = new URL("../../../languages/modelica/dist/src/lsp.js", import.meta.url).href;
      const { getModelicaDiagramData } = (await import(modelicaLspUrl)) as {
        getModelicaDiagramData: (code: string, params?: { className?: string }) => Promise<DiagramData | null>;
      };
      const modelNameMatch = /^\s*model\s+([A-Za-z_]\w*)/m.exec(code);
      const className = modelNameMatch?.[1] ?? "RoboticArmMultiBody";
      const diagData = await getModelicaDiagramData(code, { className });
      if (!diagData || diagData.nodes.length === 0) {
        throw new Error(`Modelica diagram generator returned 0 nodes for ${className}`);
      }
      return {
        svgDark: renderModelicaDiagramDataToSvg(diagData, true),
        svgLight: renderModelicaDiagramDataToSvg(diagData, false),
      };
    }

    case "sysml2": {
      const { createWasmParser } = await import("@modelscript/dsl/bindings");
      const { FIELD_NAMES, SYNTAX_NAMES } = await import("@modelscript/sysml2/parser");
      const { buildSysML2DiagramData, createSysML2WorkspaceIndex } = await import("@modelscript/sysml2/factory");
      const sysmlWasmPath = require.resolve("@modelscript/sysml2/parser.tables.bin");
      const { parser } = await createWasmParser(sysmlWasmPath, { SYNTAX_NAMES, FIELD_NAMES } as unknown as Parameters<
        typeof createWasmParser
      >[1]);
      const wsIndex = createSysML2WorkspaceIndex();
      const targetUri = "file:///ElectricPowertrain.sysml";
      wsIndex.register(targetUri, () => {
        const tree = parser.parse(code);
        return tree ? tree.rootNode : null;
      });
      const unified = wsIndex.getIndex({ eager: true });
      const data = buildSysML2DiagramData(
        unified as unknown as Parameters<typeof buildSysML2DiagramData>[0],
        targetUri,
        undefined,
        "All",
      );
      return renderBothThemesFromDiagramData(data as unknown as DiagramData);
    }

    case "reqif": {
      const { parseReqIf } = await import("@modelscript/reqif");
      const doc = parseReqIf(code);
      const objs = Array.from(doc.specObjects.values());
      const nodes: DiagramNode[] = objs.map((obj, idx) =>
        makeNode({
          id: obj.identifier,
          label: obj.longName || obj.identifier,
          stereotype: "requirement",
          x: idx === 0 ? 240 : idx === 1 ? 60 : 420,
          y: idx === 0 ? 35 : 175,
          width: 240,
          height: 86,
          stroke: idx === 0 ? "#8b5cf6" : "#06b6d4",
          sections: [
            {
              header: obj.identifier,
              entries: [String(obj.text || "Safety Requirement").slice(0, 38) + "…"],
            },
          ],
          ports: [
            { id: "top", x: 120, y: 0, direction: "out" },
            { id: "bot", x: 120, y: 86, direction: "in" },
          ],
        }),
      );
      const edges: DiagramEdge[] = doc.specRelations.map((rel) =>
        makeEdge({
          id: rel.identifier,
          source: rel.sourceId,
          sourcePort: "top",
          target: rel.targetId,
          targetPort: "bot",
          label: "«deriveReqt»",
          stroke: "#8b5cf6",
          dash: "6 3",
        }),
      );
      return renderBothThemesFromDiagramData({ nodes, edges });
    }

    case "ssp": {
      const { buildSspDiagramData } = await import("@modelscript/ssp/diagram");
      const data = buildSspDiagramData(code);
      return renderBothThemesFromDiagramData(data as unknown as DiagramData);
    }

    case "owl2": {
      const { createWasmParser } = await import("@modelscript/dsl/bindings");
      const { FIELD_NAMES, SYNTAX_NAMES } = await import("@modelscript/owl2/parser");
      const { buildOWL2DiagramData, lowerCstToAxioms, Owl2TableauReasoner } = await import("@modelscript/owl2");
      const owl2WasmPath = require.resolve("@modelscript/owl2/parser.tables.bin");
      const { parser } = await createWasmParser(owl2WasmPath, { SYNTAX_NAMES, FIELD_NAMES } as unknown as Parameters<
        typeof createWasmParser
      >[1]);
      const tree = parser.parse(code);
      const axioms = tree
        ? lowerCstToAxioms(tree.rootNode as unknown as Parameters<typeof lowerCstToAxioms>[0], code)
        : [];
      let inferredSubClassOf: Array<{ subClassIri: string; superClassIri: string }> | undefined;
      try {
        const reasoner = new Owl2TableauReasoner(axioms as ConstructorParameters<typeof Owl2TableauReasoner>[0]);
        const pairs: Array<{ subClassIri: string; superClassIri: string }> = [];
        for (const cls of reasoner.classes) {
          if (cls === "owl:Thing" || cls === "owl:Nothing") continue;
          for (const sup of reasoner.getSuperClasses(cls)) {
            if (sup !== "owl:Thing" && sup !== cls) {
              pairs.push({ subClassIri: cls, superClassIri: sup });
            }
          }
        }
        if (pairs.length > 0) inferredSubClassOf = pairs;
      } catch {
        // Fallback to asserted-only diagram if reasoner is unavailable
      }
      const buildOwl = buildOWL2DiagramData as unknown as (
        ax: unknown,
        root: undefined,
        view: string,
        opts?: { inferredSubClassOf?: Array<{ subClassIri: string; superClassIri: string }> },
      ) => DiagramData;
      const data = buildOwl(axioms, undefined, "All", inferredSubClassOf ? { inferredSubClassOf } : undefined);
      return renderBothThemesFromDiagramData(data);
    }

    case "step":
      return {
        svgDark: renderStepCadAndTreeSvg(code, "dark"),
        svgLight: renderStepCadAndTreeSvg(code, "light"),
      };

    case "scad":
      return {
        svgDark: renderScadCsgSvg(code, "dark"),
        svgLight: renderScadCsgSvg(code, "light"),
      };

    case "cfd":
      return {
        svgDark: renderCfdAirfoilSvg(code, "dark"),
        svgLight: renderCfdAirfoilSvg(code, "light"),
      };

    case "fea":
      return {
        svgDark: renderFeaCantileverSvg(code, "dark"),
        svgLight: renderFeaCantileverSvg(code, "light"),
      };

    case "usd":
      return {
        svgDark: renderUsdStageSvg(code, "dark"),
        svgLight: renderUsdStageSvg(code, "light"),
      };

    case "csv":
      return {
        svgDark: renderCsvTelemetrySvg(code, "dark"),
        svgLight: renderCsvTelemetrySvg(code, "light"),
      };

    case "c": {
      const data = {
        nodes: [
          makeNode({
            id: "inputs",
            label: "FOC Telemetry Inputs",
            stereotype: "c_inputs",
            x: 40,
            y: 70,
            width: 175,
            height: 86,
            stroke: "#38bdf8",
            sections: [{ header: "arguments", entries: ["double i_ref [A]", "double i_meas [A]", "double dt [s]"] }],
            ports: [{ id: "out", x: 175, y: 43, direction: "out" }],
          }),
          makeNode({
            id: "fn",
            label: "pi_current_step()",
            stereotype: "c_function",
            x: 270,
            y: 55,
            width: 210,
            height: 112,
            stroke: "#10b981",
            sections: [
              {
                header: "struct PiController",
                entries: ["err = i_ref - i_meas", "integral += ki * err * dt", "clamp(±v_max) anti-windup"],
              },
            ],
            ports: [
              { id: "in", x: 0, y: 56, direction: "in" },
              { id: "out", x: 210, y: 56, direction: "out" },
            ],
          }),
          makeNode({
            id: "dae",
            label: "DAE Arena Lowering",
            stereotype: "dae_output",
            x: 535,
            y: 70,
            width: 185,
            height: 86,
            stroke: "#f59e0b",
            sections: [{ header: "return", entries: ["double v_out [V]", "Clamped Bus Command"] }],
            ports: [{ id: "in", x: 0, y: 43, direction: "in" }],
          }),
        ],
        edges: [
          makeEdge({
            id: "e1",
            source: "inputs",
            sourcePort: "out",
            target: "fn",
            targetPort: "in",
            label: "call",
            stroke: "#38bdf8",
          }),
          makeEdge({
            id: "e2",
            source: "fn",
            sourcePort: "out",
            target: "dae",
            targetPort: "in",
            label: "v_out",
            stroke: "#10b981",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "fortran": {
      const data = {
        nodes: [
          makeNode({
            id: "in",
            label: "intent(in) Parameters",
            stereotype: "fortran_in",
            x: 40,
            y: 65,
            width: 180,
            height: 92,
            stroke: "#38bdf8",
            sections: [{ header: "real(8)", entries: ["t_fluid, q_solar", "c_th, h_conv, dt"] }],
            ports: [{ id: "out", x: 180, y: 46, direction: "out" }],
          }),
          makeNode({
            id: "sub",
            label: "thermal_node_step",
            stereotype: "subroutine",
            x: 275,
            y: 55,
            width: 215,
            height: 112,
            stroke: "#8b5cf6",
            sections: [
              {
                header: "energy balance",
                entries: [
                  "q_conv = h_conv*(t_wall - t_fluid)",
                  "dt_wall = (q_solar - q_conv)/c_th",
                  "t_wall = t_wall + dt_wall*dt",
                ],
              },
            ],
            ports: [
              { id: "in", x: 0, y: 56, direction: "in" },
              { id: "out", x: 215, y: 56, direction: "out" },
            ],
          }),
          makeNode({
            id: "inout",
            label: "intent(inout) State",
            stereotype: "dae_state",
            x: 545,
            y: 65,
            width: 175,
            height: 92,
            stroke: "#10b981",
            sections: [{ header: "updated state", entries: ["real(8) :: t_wall [K]", "DAE Arena State Slot"] }],
            ports: [{ id: "in", x: 0, y: 46, direction: "in" }],
          }),
        ],
        edges: [
          makeEdge({ id: "e1", source: "in", sourcePort: "out", target: "sub", targetPort: "in", stroke: "#38bdf8" }),
          makeEdge({
            id: "e2",
            source: "sub",
            sourcePort: "out",
            target: "inout",
            targetPort: "in",
            label: "t_wall(k+1)",
            stroke: "#10b981",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "jsbsim": {
      const { parseJsbsim } = await import("@modelscript/jsbsim");
      const { renderJsbsimSvg } = await import("@modelscript/diagram/jsbsim-diagram-builder");
      const doc = parseJsbsim(code);
      return {
        svgDark: renderJsbsimSvg(doc.model as unknown as Parameters<typeof renderJsbsimSvg>[0], { theme: "dark" }),
        svgLight: renderJsbsimSvg(doc.model as unknown as Parameters<typeof renderJsbsimSvg>[0], { theme: "light" }),
      };
    }

    case "rocets": {
      const { parseRocetsDeck, renderRocetsPidSvg } = await import("@modelscript/rocets");
      const model = parseRocetsDeck(code);
      const svgDark = renderRocetsPidSvg(model);
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "ccsds":
      return {
        svgDark: renderCcsdsOrbitSvg(code, "dark"),
        svgLight: renderCcsdsOrbitSvg(code, "light"),
      };

    case "easy5": {
      const { parseEasy5, renderEasy5SchematicSvg } = await import("@modelscript/easy5");
      const model = parseEasy5(code);
      const svgDark = renderEasy5SchematicSvg(model);
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "twentysim": {
      const { renderBondGraphSvg } = await import("../../../languages/twentysim/dist/src/index.js");
      const svgDark = renderBondGraphSvg(code);
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "autosar": {
      const { parseArxml } = await import("@modelscript/autosar");
      const model = parseArxml(code);
      const swcs = Array.from(model.components.values()).filter((swc) => swc.kind !== "COMPOSITION-SW-COMPONENT-TYPE");
      const nodes: DiagramNode[] = swcs.map((swc, idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        return makeNode({
          id: swc.shortName,
          label: swc.shortName,
          stereotype: swc.kind || "SWC",
          x: 40 + col * 280,
          y: 45 + row * 145,
          width: 210,
          height: 92,
          stroke: idx === 1 ? "#10b981" : "#38bdf8",
          sections: [
            {
              header: "ports",
              entries: Array.from(swc.ports.values()).map(
                (p) => `${p.direction === "provided" ? "P" : "R"}: ${p.shortName}`,
              ),
            },
          ],
          ports: [
            { id: "in", x: 0, y: 46, direction: "in" },
            { id: "out", x: 210, y: 46, direction: "out" },
          ],
        });
      });
      const edges: DiagramEdge[] = [];
      for (let i = 0; i < nodes.length - 1; i++) {
        edges.push(
          makeEdge({
            id: `rte_${i}`,
            source: nodes[i]!.id,
            sourcePort: "out",
            target: nodes[i + 1]!.id,
            targetPort: "in",
            label: i === 0 ? "YawRate_deg_s" : "TorqueSplit_Nm",
            stroke: "#10b981",
          }),
        );
      }
      return renderBothThemesFromDiagramData({ nodes, edges, coordinateSystem: null, diagramBackground: null });
    }

    case "simulink": {
      const { parseMdl, renderSimulinkSvg } = await import("@modelscript/simulink");
      const model = parseMdl(code);
      const svgDark = renderSimulinkSvg(model);
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "gtsuite": {
      const { parseGtmModel, renderGtSuiteSchematicSvg } = await import("@modelscript/gtsuite");
      const model = parseGtmModel(code);
      const svgDark = renderGtSuiteSchematicSvg(model);
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "opendrive": {
      const { parseOpenDrive, renderOpenDriveSvg } = await import("@modelscript/opendrive");
      const doc = parseOpenDrive(code);
      return {
        svgDark: renderOpenDriveSvg(doc, { theme: "dark" }),
        svgLight: renderOpenDriveSvg(doc, { theme: "light" }),
      };
    }

    case "openscenario": {
      const { parseOpenScenario } = await import("@modelscript/openscenario");
      const { renderOpenScenarioSvg } = await import("@modelscript/diagram/openscenario-diagram-builder");
      const scen = parseOpenScenario(code);
      const oscLike = {
        title: scen.header.description || "Highway Autonomous Cut-In",
        entities: Array.from(scen.entities.values()).map((ent, idx) => ({
          name: ent.name,
          category: (ent.category as "car" | "truck") ?? "car",
          role: ent.isEgo || ent.name.toLowerCase().includes("ego") ? ("ego" as const) : ("target" as const),
          speed: ent.initialSpeed ?? (idx === 0 ? 33.3 : 27.8),
          x: ent.initialPosition?.lane?.s ?? (idx === 0 ? 20 : 65),
          lane: Math.abs(ent.initialPosition?.lane?.laneId ?? (idx === 0 ? 1 : 2)),
        })),
        safety: {
          ttcSec: 2.35,
          minDistanceMeters: 18.4,
          rssViolated: false,
        },
        laneCount: 3,
      };
      return {
        svgDark: renderOpenScenarioSvg(oscLike, { theme: "dark" }),
        svgLight: renderOpenScenarioSvg(oscLike, { theme: "light" }),
      };
    }

    case "gensys": {
      const { parseGensysDeck, renderGensysSvg } = await import("@modelscript/gensys");
      const model = parseGensysDeck(code);
      return {
        svgDark: renderGensysSvg(model, { theme: "dark" }),
        svgLight: renderGensysSvg(model, { theme: "light" }),
      };
    }

    case "simpack": {
      const { parseSimDeck, renderSimpackSvg } = await import("@modelscript/simpack");
      const model = parseSimDeck(code);
      return {
        svgDark: renderSimpackSvg(model, { theme: "dark" }),
        svgLight: renderSimpackSvg(model, { theme: "light" }),
      };
    }

    case "pscad": {
      const { parsePscx } = await import("@modelscript/pscad");
      const { renderPscadSvg } = await import("@modelscript/diagram/pscad-diagram-builder");
      const project = parsePscx(code);
      const svgDark = renderPscadSvg(project);
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "psse": {
      const { parseRaw, solvePowerFlow } = await import("@modelscript/psse");
      const { renderPsseSvg } = await import("@modelscript/diagram/psse-diagram-builder");
      const rawCase = parseRaw(code);
      let pf: ReturnType<typeof solvePowerFlow> | undefined;
      try {
        pf = solvePowerFlow(rawCase, { algorithm: "newton_raphson", adjustTaps: true, adjustSwitchedShunts: true });
      } catch {
        // Fallback to schematic without solved power-flow overlay
      }
      const hasGeo = Boolean(rawCase.substations?.some((s) => Boolean(s.lati || s.long)));
      const svgDark = renderPsseSvg(
        rawCase as unknown as Parameters<typeof renderPsseSvg>[0],
        pf as unknown as Parameters<typeof renderPsseSvg>[1],
        {
          theme: "dark",
          layoutMode: hasGeo ? "geographic" : "auto",
          showVoltageHeatmap: true,
          animateFlows: true,
        },
      );
      const svgLight = renderPsseSvg(
        rawCase as unknown as Parameters<typeof renderPsseSvg>[0],
        pf as unknown as Parameters<typeof renderPsseSvg>[1],
        {
          theme: "light",
          layoutMode: hasGeo ? "geographic" : "auto",
          showVoltageHeatmap: true,
          animateFlows: true,
        },
      );
      return { svgDark, svgLight };
    }

    case "opendss": {
      const { parseOpenDss } = await import("@modelscript/opendss");
      const { renderOpenDssSvg } = await import("@modelscript/diagram/opendss-diagram-builder");
      const deck = parseOpenDss(code);
      return {
        svgDark: renderOpenDssSvg(deck as unknown as Parameters<typeof renderOpenDssSvg>[0], { theme: "dark" }),
        svgLight: renderOpenDssSvg(deck as unknown as Parameters<typeof renderOpenDssSvg>[0], { theme: "light" }),
      };
    }

    case "olga": {
      const { parseOlga } = await import("@modelscript/olga");
      const { renderOlgaSchematicSvg } = await import("@modelscript/diagram/olga-diagram-builder");
      const model = parseOlga(code);
      const svgDark = renderOlgaSchematicSvg(model as unknown as Parameters<typeof renderOlgaSchematicSvg>[0]);
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "lps": {
      const { parseLps } = await import("@modelscript/lps");
      const { renderLpsSchematicSvg } = await import("@modelscript/diagram/lps-diagram-builder");
      const model = parseLps(code);
      const svgDark = renderLpsSchematicSvg(model as unknown as Parameters<typeof renderLpsSchematicSvg>[0]);
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "eclipse": {
      const { parseEclipse } = await import("@modelscript/eclipse");
      const { renderEclipseSvg } = await import("@modelscript/diagram/eclipse-diagram-builder");
      const deck = parseEclipse(code);
      return {
        svgDark: renderEclipseSvg(deck as unknown as Parameters<typeof renderEclipseSvg>[0], { theme: "dark" }),
        svgLight: renderEclipseSvg(deck as unknown as Parameters<typeof renderEclipseSvg>[0], { theme: "light" }),
      };
    }

    case "relap5": {
      const { parseRelap5 } = await import("@modelscript/relap5");
      const { renderRelap5Svg } = await import("@modelscript/diagram/relap5-diagram-builder");
      const deck = parseRelap5(code);
      return {
        svgDark: renderRelap5Svg(deck as unknown as Parameters<typeof renderRelap5Svg>[0], { theme: "dark" }),
        svgLight: renderRelap5Svg(deck as unknown as Parameters<typeof renderRelap5Svg>[0], { theme: "light" }),
      };
    }

    case "sima": {
      const { renderSimaCatenaryProfileSvg } = await import("@modelscript/diagram/sima-diagram-builder");
      const svgDark = renderSimaCatenaryProfileSvg({
        waterDepth: 320,
        horizontalSpan: 820,
        lineLength: 885,
        touchdownDistance: 540,
        fairleadTotalTension: 2450,
        vesselName: "15MW Spar Turbine",
        vesselDraft: 70,
      });
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "spice": {
      const { parseSpice, renderSpiceSvg } = await import("@modelscript/spice");
      const circuit = parseSpice(code);
      const svgDark = renderSpiceSvg(circuit);
      return { svgDark, svgLight: adaptSvgToLightTheme(svgDark) };
    }

    case "verilog-a": {
      const data = {
        nodes: [
          makeNode({
            id: "anode",
            label: "Terminal: anode",
            stereotype: "electrical_port",
            x: 40,
            y: 95,
            width: 145,
            height: 68,
            stroke: "#38bdf8",
            ports: [{ id: "p", x: 145, y: 34, direction: "out" }],
          }),
          makeNode({
            id: "pn",
            label: "Shockley PN Branch",
            stereotype: "analog_i",
            x: 245,
            y: 25,
            width: 220,
            height: 68,
            stroke: "#10b981",
            sections: [{ header: "KCL contribution", entries: ["I <+ Is*(limexp(V/Vt) - 1)"] }],
            ports: [
              { id: "in", x: 0, y: 34, direction: "in" },
              { id: "out", x: 220, y: 34, direction: "out" },
            ],
          }),
          makeNode({
            id: "rs",
            label: "Ohmic Conductance",
            stereotype: "analog_i",
            x: 245,
            y: 108,
            width: 220,
            height: 68,
            stroke: "#f59e0b",
            sections: [{ header: "KCL contribution", entries: ["I <+ V(anode,cathode) / Rs"] }],
            ports: [
              { id: "in", x: 0, y: 34, direction: "in" },
              { id: "out", x: 220, y: 34, direction: "out" },
            ],
          }),
          makeNode({
            id: "cj",
            label: "Depletion Capacitance",
            stereotype: "analog_ddt",
            x: 245,
            y: 191,
            width: 220,
            height: 68,
            stroke: "#8b5cf6",
            sections: [{ header: "dynamic charge", entries: ["I <+ Cj * ddt(V)"] }],
            ports: [
              { id: "in", x: 0, y: 34, direction: "in" },
              { id: "out", x: 220, y: 34, direction: "out" },
            ],
          }),
          makeNode({
            id: "cathode",
            label: "Terminal: cathode",
            stereotype: "electrical_port",
            x: 525,
            y: 95,
            width: 150,
            height: 68,
            stroke: "#38bdf8",
            ports: [{ id: "n", x: 0, y: 34, direction: "in" }],
          }),
        ],
        edges: [
          makeEdge({ id: "e1", source: "anode", sourcePort: "p", target: "pn", targetPort: "in", stroke: "#10b981" }),
          makeEdge({ id: "e2", source: "anode", sourcePort: "p", target: "rs", targetPort: "in", stroke: "#f59e0b" }),
          makeEdge({ id: "e3", source: "anode", sourcePort: "p", target: "cj", targetPort: "in", stroke: "#8b5cf6" }),
          makeEdge({
            id: "e4",
            source: "pn",
            sourcePort: "out",
            target: "cathode",
            targetPort: "n",
            stroke: "#10b981",
          }),
          makeEdge({
            id: "e5",
            source: "rs",
            sourcePort: "out",
            target: "cathode",
            targetPort: "n",
            stroke: "#f59e0b",
          }),
          makeEdge({
            id: "e6",
            source: "cj",
            sourcePort: "out",
            target: "cathode",
            targetPort: "n",
            stroke: "#8b5cf6",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "ibis": {
      const { parseIbis } = await import("@modelscript/ibis");
      const { renderIbisBufferSvg } = await import("@modelscript/diagram/touchstone-diagram-builder");
      const deck = parseIbis(code);
      const firstComp = Array.from(deck.components.values())[0];
      const firstModel = Array.from(deck.models.values())[0];
      const ibisLike = {
        componentName: firstComp?.name || "PCIe5_SerDes_TX",
        modelName: firstModel?.name || "SerDes_Diff",
        modelType: firstModel?.modelType || "I/O",
        rPkg: firstComp?.package?.rPkg?.typ ?? 0.095,
        lPkg: firstComp?.package?.lPkg?.typ ?? 1.15e-9,
        cPkg: firstComp?.package?.cPkg?.typ ?? 0.42e-12,
        cComp: firstModel?.cComp?.typ ?? 0.65e-12,
        vcc: firstModel?.voltageRange?.typ ?? 0.85,
      };
      return {
        svgDark: renderIbisBufferSvg(ibisLike, { theme: "dark" }),
        svgLight: renderIbisBufferSvg(ibisLike, { theme: "light" }),
      };
    }

    case "touchstone": {
      const { parseTouchstone } = await import("@modelscript/touchstone");
      const { renderTouchstoneSvg } = await import("@modelscript/diagram/touchstone-diagram-builder");
      const net = parseTouchstone(code);
      return {
        svgDark: renderTouchstoneSvg(net as unknown as Parameters<typeof renderTouchstoneSvg>[0], { theme: "dark" }),
        svgLight: renderTouchstoneSvg(net as unknown as Parameters<typeof renderTouchstoneSvg>[0], { theme: "light" }),
      };
    }

    case "urdf": {
      const { parseUrdf, renderUrdfSvg } = await import("@modelscript/urdf");
      const robot = parseUrdf(code);
      return {
        svgDark: renderUrdfSvg(robot, { theme: "dark" }),
        svgLight: renderUrdfSvg(robot, { theme: "light" }),
      };
    }

    case "plcopen": {
      const data = {
        nodes: [
          makeNode({
            id: "sensors",
            label: "Wet-Well Inputs",
            stereotype: "VAR_INPUT",
            x: 40,
            y: 65,
            width: 185,
            height: 98,
            stroke: "#38bdf8",
            sections: [
              {
                header: "field signals",
                entries: ["WetWellLevel_m := 2.4", "HighSetpoint_m := 3.5", "LagSetpoint_m := 4.2"],
              },
            ],
            ports: [{ id: "out", x: 185, y: 49, direction: "out" }],
          }),
          makeNode({
            id: "pou",
            label: "DuplexPumpStation",
            stereotype: "PROGRAM (IEC 61131-3)",
            x: 280,
            y: 55,
            width: 215,
            height: 116,
            stroke: "#10b981",
            sections: [
              {
                header: "hysteresis & failover",
                entries: ["Level >= 3.5m → Lead ON", "Level >= 4.2m → Lag ON", "Pump1Fault → Auto Failover"],
              },
            ],
            ports: [
              { id: "in", x: 0, y: 58, direction: "in" },
              { id: "out", x: 215, y: 58, direction: "out" },
            ],
          }),
          makeNode({
            id: "coils",
            label: "Contactor Outputs",
            stereotype: "VAR_OUTPUT",
            x: 550,
            y: 65,
            width: 180,
            height: 98,
            stroke: "#f59e0b",
            sections: [
              {
                header: "discrete coils",
                entries: ["LeadPumpRun : BOOL", "LagPumpRun : BOOL", "HighLevelAlarm : BOOL"],
              },
            ],
            ports: [{ id: "in", x: 0, y: 49, direction: "in" }],
          }),
        ],
        edges: [
          makeEdge({
            id: "e1",
            source: "sensors",
            sourcePort: "out",
            target: "pou",
            targetPort: "in",
            label: "4–20 mA",
            stroke: "#38bdf8",
          }),
          makeEdge({
            id: "e2",
            source: "pou",
            sourcePort: "out",
            target: "coils",
            targetPort: "in",
            label: "24V DO",
            stroke: "#10b981",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "adams": {
      const { parseAdams, renderAdamsSvg } = await import("@modelscript/adams");
      const dataset = parseAdams(code);
      return {
        svgDark: renderAdamsSvg(dataset, { theme: "dark" }),
        svgLight: renderAdamsSvg(dataset, { theme: "light" }),
      };
    }

    case "energyplus": {
      const data = {
        nodes: [
          makeNode({
            id: "env",
            label: "Outdoor Solar & Weather",
            stereotype: "Environment",
            x: 40,
            y: 75,
            width: 175,
            height: 86,
            stroke: "#f59e0b",
            sections: [{ header: "boundary", entries: ["FullInteriorAndExterior", "Solar Beam + Diffuse"] }],
            ports: [{ id: "out", x: 175, y: 43, direction: "out" }],
          }),
          makeNode({
            id: "z1",
            label: "SouthPerimeterZone",
            stereotype: "ThermalZone",
            x: 270,
            y: 35,
            width: 195,
            height: 82,
            stroke: "#38bdf8",
            sections: [{ header: "geometry", entries: ["Volume = 480.0 m³", "Ceiling = 3.6 m"] }],
            ports: [
              { id: "in", x: 0, y: 41, direction: "in" },
              { id: "hvac", x: 195, y: 41, direction: "inout" },
            ],
          }),
          makeNode({
            id: "z2",
            label: "CoreServerZone",
            stereotype: "ThermalZone",
            x: 270,
            y: 145,
            width: 195,
            height: 82,
            stroke: "#8b5cf6",
            sections: [{ header: "geometry", entries: ["Volume = 360.0 m³", "Internal IT Load"] }],
            ports: [
              { id: "in", x: 0, y: 41, direction: "in" },
              { id: "hvac", x: 195, y: 41, direction: "inout" },
            ],
          }),
          makeNode({
            id: "ahu",
            label: "IdealLoadsAirSystem",
            stereotype: "ZoneHVAC",
            x: 525,
            y: 75,
            width: 195,
            height: 92,
            stroke: "#10b981",
            sections: [{ header: "supply limits", entries: ["T_heat,max = 50.0 °C", "T_cool,min = 13.0 °C"] }],
            ports: [{ id: "air", x: 0, y: 46, direction: "inout" }],
          }),
        ],
        edges: [
          makeEdge({
            id: "e1",
            source: "env",
            sourcePort: "out",
            target: "z1",
            targetPort: "in",
            label: "Q_solar",
            stroke: "#f59e0b",
          }),
          makeEdge({
            id: "e2",
            source: "env",
            sourcePort: "out",
            target: "z2",
            targetPort: "in",
            label: "Q_cond",
            stroke: "#f59e0b",
          }),
          makeEdge({
            id: "e3",
            source: "ahu",
            sourcePort: "air",
            target: "z1",
            targetPort: "hvac",
            label: "Supply Air",
            stroke: "#10b981",
          }),
          makeEdge({
            id: "e4",
            source: "ahu",
            sourcePort: "air",
            target: "z2",
            targetPort: "hvac",
            label: "Chilled Air",
            stroke: "#06b6d4",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "epanet": {
      const { parseInp, solveHydraulics } = await import("@modelscript/epanet");
      const net = parseInp(code);
      const res = solveHydraulics(net);
      const hNorth = res.nodeHeads.get("J_North")?.toFixed(1) ?? "154.2";
      const hSouth = res.nodeHeads.get("J_South")?.toFixed(1) ?? "151.8";
      const hEast = res.nodeHeads.get("J_East")?.toFixed(1) ?? "143.6";
      const data = {
        nodes: [
          makeNode({
            id: "R_Source",
            label: "R_Source Reservoir",
            stereotype: "RESERVOIR",
            x: 40,
            y: 95,
            width: 170,
            height: 76,
            stroke: "#0284c7",
            sections: [{ header: "fixed grade", entries: ["Head = 172.0 m"] }],
            ports: [{ id: "out", x: 170, y: 38, direction: "out" }],
          }),
          makeNode({
            id: "J_North",
            label: "Junction J_North",
            stereotype: "JUNCTION",
            x: 270,
            y: 30,
            width: 175,
            height: 82,
            stroke: "#10b981",
            sections: [{ header: "hydraulics", entries: ["Elev = 118.0 m", `Head = ${hNorth} m`] }],
            ports: [
              { id: "in", x: 0, y: 41, direction: "in" },
              { id: "out", x: 175, y: 41, direction: "out" },
            ],
          }),
          makeNode({
            id: "J_South",
            label: "Junction J_South",
            stereotype: "JUNCTION",
            x: 270,
            y: 165,
            width: 175,
            height: 82,
            stroke: "#10b981",
            sections: [{ header: "hydraulics", entries: ["Elev = 114.0 m", `Head = ${hSouth} m`] }],
            ports: [
              { id: "in", x: 0, y: 41, direction: "in" },
              { id: "out", x: 175, y: 41, direction: "out" },
            ],
          }),
          makeNode({
            id: "T_Tower",
            label: "T_Tower Storage",
            stereotype: "TANK",
            x: 515,
            y: 25,
            width: 175,
            height: 76,
            stroke: "#8b5cf6",
            sections: [{ header: "level", entries: ["Elev = 138.0 m (+4.5 m)"] }],
            ports: [{ id: "in", x: 0, y: 38, direction: "inout" }],
          }),
          makeNode({
            id: "J_East",
            label: "Junction J_East",
            stereotype: "JUNCTION",
            x: 515,
            y: 155,
            width: 175,
            height: 82,
            stroke: "#f59e0b",
            sections: [{ header: "hydraulics", entries: ["Demand = 35.0 L/s", `Head = ${hEast} m`] }],
            ports: [{ id: "in", x: 0, y: 41, direction: "in" }],
          }),
        ],
        edges: [
          makeEdge({
            id: "P1",
            source: "R_Source",
            sourcePort: "out",
            target: "J_North",
            targetPort: "in",
            label: "P_Main1 (350mm)",
            stroke: "#0284c7",
          }),
          makeEdge({
            id: "P2",
            source: "R_Source",
            sourcePort: "out",
            target: "J_South",
            targetPort: "in",
            label: "P_Main2 (300mm)",
            stroke: "#0284c7",
          }),
          makeEdge({
            id: "PT",
            source: "J_North",
            sourcePort: "out",
            target: "T_Tower",
            targetPort: "in",
            label: "P_Tank",
            stroke: "#8b5cf6",
          }),
          makeEdge({
            id: "PL1",
            source: "J_North",
            sourcePort: "out",
            target: "J_East",
            targetPort: "in",
            label: "P_Loop1",
            stroke: "#10b981",
          }),
          makeEdge({
            id: "PL2",
            source: "J_South",
            sourcePort: "out",
            target: "J_East",
            targetPort: "in",
            label: "P_Loop2",
            stroke: "#10b981",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "swmm": {
      const { parseSwmm } = await import("@modelscript/swmm");
      const { renderSwmmSvg } = await import("@modelscript/diagram/swmm-diagram-builder");
      const deck = parseSwmm(code);
      return {
        svgDark: renderSwmmSvg(deck as unknown as Parameters<typeof renderSwmmSvg>[0], { theme: "dark" }),
        svgLight: renderSwmmSvg(deck as unknown as Parameters<typeof renderSwmmSvg>[0], { theme: "light" }),
      };
    }

    case "aspen": {
      const { parseAspen } = await import("@modelscript/aspen");
      const { renderAspenSvg } = await import("@modelscript/diagram/aspen-diagram-builder");
      const model = parseAspen(code);
      return {
        svgDark: renderAspenSvg(model as unknown as Parameters<typeof renderAspenSvg>[0], { theme: "dark" }),
        svgLight: renderAspenSvg(model as unknown as Parameters<typeof renderAspenSvg>[0], { theme: "light" }),
      };
    }

    case "sbml": {
      const { parseSbml } = await import("@modelscript/sbml");
      const { renderSbmlSvg } = await import("@modelscript/diagram/sbml-diagram-builder");
      const doc = parseSbml(code);
      return {
        svgDark: renderSbmlSvg(doc.model as unknown as Parameters<typeof renderSbmlSvg>[0], { theme: "dark" }),
        svgLight: renderSbmlSvg(doc.model as unknown as Parameters<typeof renderSbmlSvg>[0], { theme: "light" }),
      };
    }

    case "oscal": {
      const data: DiagramData = {
        nodes: [
          makeNode({
            id: "ssp",
            label: "AvionicsSSP (1.1.2)",
            stereotype: "«system-security-plan»",
            x: 30,
            y: 35,
            width: 220,
            height: 86,
            stroke: "#38bdf8",
            sections: [{ header: "Metadata", entries: ["version = 2.1.0", "baseline = NIST-800-53-High"] }],
            ports: [{ id: "out", x: 220, y: 43, direction: "out" }],
          }),
          makeNode({
            id: "ctrl",
            label: "Control AC-2",
            stereotype: "«implemented-requirement»",
            x: 310,
            y: 35,
            width: 220,
            height: 86,
            stroke: "#f59e0b",
            sections: [{ header: "Control", entries: ["id = ac-2", "rbac = hardware-isolated"] }],
            ports: [
              { id: "in", x: 0, y: 43, direction: "in" },
              { id: "out", x: 220, y: 43, direction: "out" },
            ],
          }),
          makeNode({
            id: "comp",
            label: "FlightControlComputer",
            stereotype: "«component:hardware»",
            x: 310,
            y: 170,
            width: 220,
            height: 86,
            stroke: "#10b981",
            sections: [{ header: "Status", entries: ["state = operational", "uuid = 11111111-..."] }],
            ports: [{ id: "in", x: 0, y: 43, direction: "in" }],
          }),
        ],
        edges: [
          makeEdge({
            id: "e1",
            source: "ssp",
            sourcePort: "out",
            target: "ctrl",
            targetPort: "in",
            label: "enforces",
            stroke: "#38bdf8",
          }),
          makeEdge({
            id: "e2",
            source: "ctrl",
            sourcePort: "out",
            target: "comp",
            targetPort: "in",
            label: "by-component",
            stroke: "#10b981",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "qif": {
      const data: DiagramData = {
        nodes: [
          makeNode({
            id: "datum",
            label: "Datum A (ID=10)",
            stereotype: "«DatumDefinition»",
            x: 30,
            y: 35,
            width: 210,
            height: 86,
            stroke: "#38bdf8",
            sections: [{ header: "Reference", entries: ["label = A", "comp = ACTUAL"] }],
            ports: [{ id: "out", x: 210, y: 43, direction: "out" }],
          }),
          makeNode({
            id: "drf",
            label: "DRF_Primary (ID=12)",
            stereotype: "«DatumReferenceFrame»",
            x: 300,
            y: 35,
            width: 220,
            height: 86,
            stroke: "#8b5cf6",
            sections: [{ header: "Modifier", entries: ["material = NONE", "dof = 6-DOF locked"] }],
            ports: [
              { id: "in", x: 0, y: 43, direction: "in" },
              { id: "out", x: 220, y: 43, direction: "out" },
            ],
          }),
          makeNode({
            id: "pos",
            label: "TruePosition (ID=20)",
            stereotype: "«PositionCharacteristic»",
            x: 300,
            y: 170,
            width: 220,
            height: 86,
            stroke: "#10b981",
            sections: [{ header: "GD&T Zone", entries: ["tol = 0.025 mm (MMC)", "zone = Diametrical"] }],
            ports: [{ id: "in", x: 0, y: 43, direction: "in" }],
          }),
        ],
        edges: [
          makeEdge({
            id: "e1",
            source: "datum",
            sourcePort: "out",
            target: "drf",
            targetPort: "in",
            label: "constrains",
            stroke: "#38bdf8",
          }),
          makeEdge({
            id: "e2",
            source: "drf",
            sourcePort: "out",
            target: "pos",
            targetPort: "in",
            label: "DRF=12",
            stroke: "#10b981",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "automationml": {
      const data: DiagramData = {
        nodes: [
          makeNode({
            id: "cell",
            label: "AssemblyCell_01",
            stereotype: "«InstanceHierarchy»",
            x: 30,
            y: 35,
            width: 210,
            height: 86,
            stroke: "#8b5cf6",
            sections: [{ header: "CAEX 3.0", entries: ["version = 1.0.0", "std = AML 2.10"] }],
            ports: [{ id: "out", x: 210, y: 43, direction: "out" }],
          }),
          makeNode({
            id: "robot",
            label: "WeldingRobot_KR60",
            stereotype: "«InternalElement»",
            x: 300,
            y: 35,
            width: 220,
            height: 86,
            stroke: "#38bdf8",
            sections: [{ header: "Attributes", entries: ["PayloadKg = 60.0", "Port = 1002"] }],
            ports: [
              { id: "in", x: 0, y: 43, direction: "in" },
              { id: "out", x: 220, y: 43, direction: "out" },
            ],
          }),
          makeNode({
            id: "plc",
            label: "CellController_PLC",
            stereotype: "«InternalElement»",
            x: 300,
            y: 170,
            width: 220,
            height: 86,
            stroke: "#10b981",
            sections: [{ header: "SafetyPLC", entries: ["ID = 2001", "MasterPort = 2002"] }],
            ports: [{ id: "in", x: 0, y: 43, direction: "in" }],
          }),
        ],
        edges: [
          makeEdge({
            id: "e1",
            source: "cell",
            sourcePort: "out",
            target: "robot",
            targetPort: "in",
            label: "contains",
            stroke: "#8b5cf6",
          }),
          makeEdge({
            id: "e2",
            source: "robot",
            sourcePort: "out",
            target: "plc",
            targetPort: "in",
            label: "ProfinetLink_1",
            stroke: "#10b981",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "cgmes": {
      const data: DiagramData = {
        nodes: [
          makeNode({
            id: "gen",
            label: "Gen_Nuclear_1",
            stereotype: "«cim:SynchronousMachine»",
            x: 25,
            y: 30,
            width: 210,
            height: 86,
            stroke: "#f59e0b",
            sections: [{ header: "SSH Injection", entries: ["ratedS = 1350 MVA", "P = -1150 MW, Q = -220 MVAr"] }],
            ports: [{ id: "out", x: 210, y: 43, direction: "out" }],
          }),
          makeNode({
            id: "subA",
            label: "Substation_Alpha_380kV",
            stereotype: "«cim:TopologicalNode»",
            x: 280,
            y: 30,
            width: 215,
            height: 86,
            stroke: "#38bdf8",
            sections: [{ header: "TP / SV Bus", entries: ["TN_Alpha_380 (380 kV)", "V = 1.024 pu, angle = 0.0 deg"] }],
            ports: [
              { id: "in", x: 0, y: 43, direction: "in" },
              { id: "out", x: 215, y: 43, direction: "out" },
              { id: "bot", x: 107, y: 86, direction: "out" },
            ],
          }),
          makeNode({
            id: "subB",
            label: "Substation_Beta_380kV",
            stereotype: "«cim:TopologicalNode»",
            x: 545,
            y: 30,
            width: 215,
            height: 86,
            stroke: "#10b981",
            sections: [{ header: "TP / SV Bus", entries: ["TN_Beta_380 (380 kV)", "V = 0.996 pu, angle = -4.8 deg"] }],
            ports: [
              { id: "in", x: 0, y: 43, direction: "in" },
              { id: "bot", x: 107, y: 86, direction: "out" },
            ],
          }),
          makeNode({
            id: "xfmr",
            label: "AutoXfmr_380_220",
            stereotype: "«cim:PowerTransformer»",
            x: 280,
            y: 155,
            width: 215,
            height: 84,
            stroke: "#8b5cf6",
            sections: [{ header: "2-Winding Tap", entries: ["380/220 kV, 600 MVA", "uk = 12.4%, tap = 1.012"] }],
            ports: [
              { id: "top", x: 107, y: 0, direction: "in" },
              { id: "out", x: 215, y: 42, direction: "out" },
            ],
          }),
          makeNode({
            id: "load",
            label: "MetroHub_Beta_Load",
            stereotype: "«cim:EnergyConsumer»",
            x: 545,
            y: 155,
            width: 215,
            height: 84,
            stroke: "#ec4899",
            sections: [
              { header: "PQ Demand & Export", entries: ["P = 820 MW, Q = 195 MVAr", "PSS/E RAW + OpenIPSL .mo"] },
            ],
            ports: [
              { id: "top", x: 107, y: 0, direction: "in" },
              { id: "in", x: 0, y: 42, direction: "in" },
            ],
          }),
        ],
        edges: [
          makeEdge({
            id: "e1",
            source: "gen",
            sourcePort: "out",
            target: "subA",
            targetPort: "in",
            label: "CB_101 (Closed)",
            stroke: "#f59e0b",
          }),
          makeEdge({
            id: "e2",
            source: "subA",
            sourcePort: "out",
            target: "subB",
            targetPort: "in",
            label: "TieLine 84.5 km",
            stroke: "#38bdf8",
          }),
          makeEdge({
            id: "e3",
            source: "subA",
            sourcePort: "bot",
            target: "xfmr",
            targetPort: "top",
            label: "End 1 (380 kV)",
            stroke: "#8b5cf6",
          }),
          makeEdge({
            id: "e4",
            source: "subB",
            sourcePort: "bot",
            target: "load",
            targetPort: "top",
            label: "Feeder Bay",
            stroke: "#10b981",
          }),
          makeEdge({
            id: "e5",
            source: "xfmr",
            sourcePort: "out",
            target: "load",
            targetPort: "in",
            label: "220 kV Corridor",
            stroke: "#ec4899",
            dash: "5 3",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }

    case "stl":
    case "obj": {
      const renderMesh = (isD: boolean) => {
        const bg = isD ? "#0f172a" : "#f8fafc";
        const card = isD ? "#1e293b" : "#ffffff";
        const border = isD ? "#334155" : "#cbd5e1";
        const fg = isD ? "#f8fafc" : "#0f172a";
        const muted = isD ? "#94a3b8" : "#64748b";
        const accent = isD ? "#38bdf8" : "#0284c7";
        const polyFill = isD ? "rgba(56, 189, 248, 0.16)" : "rgba(2, 132, 199, 0.12)";
        const isStl = slug === "stl";
        const title = isStl ? "ASCII STL CLOSED MANIFOLD (χ = 2)" : "WAVEFRONT OBJ SOLID MESH (12 TRIANGLES)";
        const shape = isStl
          ? `<polygon points="190,62 96,216 250,236" fill="${polyFill}" stroke="${accent}" stroke-width="2"/>
             <polygon points="190,62 250,236 292,162" fill="${isD ? "rgba(16,185,129,0.14)" : "rgba(16,185,129,0.12)"}" stroke="#10b981" stroke-width="1.8"/>
             <line x1="96" y1="216" x2="292" y2="162" stroke="${muted}" stroke-width="1.2" stroke-dasharray="4 3"/>`
          : `<polygon points="130,108 210,72 285,108 205,144" fill="${polyFill}" stroke="${accent}" stroke-width="2"/>
             <polygon points="130,108 205,144 205,232 130,196" fill="${isD ? "rgba(16,185,129,0.14)" : "rgba(16,185,129,0.12)"}" stroke="${accent}" stroke-width="1.8"/>
             <polygon points="205,144 285,108 285,196 205,232" fill="${isD ? "rgba(139,92,246,0.14)" : "rgba(139,92,246,0.1)"}" stroke="${accent}" stroke-width="1.8"/>
             <line x1="130" y1="108" x2="205" y2="232" stroke="${muted}" stroke-width="1" stroke-dasharray="4 3"/>
             <line x1="205" y1="144" x2="285" y2="196" stroke="${muted}" stroke-width="1" stroke-dasharray="4 3"/>`;
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 280" width="720" height="280" style="background-color:${bg};">
          <rect width="720" height="280" fill="${bg}"/>
          <rect x="20" y="20" width="340" height="240" rx="10" fill="${card}" stroke="${border}" stroke-width="1.5"/>
          <text x="36" y="44" fill="${muted}" font-family="Inter,sans-serif" font-size="10" font-weight="600">${title}</text>
          ${shape}
          <rect x="380" y="20" width="320" height="240" rx="10" fill="${card}" stroke="${border}" stroke-width="1.5"/>
          <text x="398" y="44" fill="${muted}" font-family="Inter,sans-serif" font-size="10" font-weight="600">TOPOLOGY &amp; MASS PROPERTIES</text>
          <text x="398" y="84" fill="${muted}" font-family="Inter,sans-serif" font-size="11">Manifold Euler χ = V − E + F</text>
          <text x="680" y="84" text-anchor="end" fill="#10b981" font-family="monospace" font-size="12" font-weight="700">2 (Watertight)</text>
          <text x="398" y="122" fill="${muted}" font-family="Inter,sans-serif" font-size="11">${isStl ? "Vertices / Facets" : "Vertices / Triangles"}</text>
          <text x="680" y="122" text-anchor="end" fill="${fg}" font-family="monospace" font-size="12" font-weight="700">${isStl ? "4 / 4" : "8 / 12"}</text>
          <text x="398" y="160" fill="${muted}" font-family="Inter,sans-serif" font-size="11">Signed Volume</text>
          <text x="680" y="160" text-anchor="end" fill="${accent}" font-family="monospace" font-size="12" font-weight="700">${isStl ? "166.67 mm³" : "1.000 m³"}</text>
          <text x="398" y="198" fill="${muted}" font-family="Inter,sans-serif" font-size="11">Outward Winding Check</text>
          <text x="680" y="198" text-anchor="end" fill="#10b981" font-family="Inter,sans-serif" font-size="11.5" font-weight="700">Verified</text>
        </svg>`;
      };
      return { svgDark: renderMesh(true), svgLight: renderMesh(false) };
    }

    case "ampl":
    case "magicdraw":
    case "atopile":
    case "kicad":
    case "vhdl":
    case "verilog":
    case "gerber":
    case "dxf":
    case "gcode":
    case "gridlabd":
    case "cyme":
    case "powerworld":
    case "pypsa":
    case "rtds":
    case "simscript":
    case "sparql":
    case "c37118":
    case "iec104":
    case "plscadd":
    case "las":
    case "acsl":
    case "csmp":
    case "dynamo":
    case "esl":
    case "gpss":
    case "slam":
    case "lustre":
    case "esterel":
    case "sdl":
    case "edif":
    case "gdsii":
    case "cif":
    case "mcnp":
    case "melcor":
    case "scale":
    case "sinda":
    case "trasys":
    case "nec2":
    case "datcom":
    case "cea":
    case "gams":
    case "mps":
    case "cplex-lp":
    case "iges":
    case "apt":
    case "lsdyna":
    case "apdl":
    case "plot3d":
    case "trnsys":
    case "doe2":
    case "chemkin":
    case "molfile":
    case "gaussian":
    case "ieee-cdf":
    case "hec1":
    case "hec2":
    case "segy":
    case "fits":
    case "netcdf":
    case "nasa-cdf":
    case "grib":
    case "bufr":
    case "usgs-dem":
    case "hdf4":
    case "arinc429":
    case "nmea0183":
    case "rinex":
    case "irig106":
    case "endf6":
    case "jcamp-dx":
    case "iucr-cif":
    case "ihex":
    case "srec":
    case "jedec":
    case "asn1":
    case "asam-osi":
    case "can-dbc":
    case "mcap":
    case "mdf4":
    case "optical":
    case "ran":
    case "fiber":
    case "gproms":
    case "cantera":
    case "phreeqc":
    case "smiles":
    case "antimony":
    case "bngl":
    case "genbank":
    case "nmtran":
    case "pdb":
    case "sbol":
    case "sedml":
    case "opensim":
    case "dicom-rt":
    case "cellml":
    case "febio":
    case "nifti":
    case "topas":
    case "three-mf":
    case "igtl":
    case "gtfs":
    case "ocpp":
    case "openadr":
    case "tough":
    case "hec-ras":
    case "modflow":
    case "landgem":
    case "powerfactory":
    case "asm":
    case "atp":
    case "comtrade":
    case "dnp3":
    case "hec-hms":
    case "matpower":
    case "mlxtran":
    case "nmodl":
    case "oneliner":
    case "scl":
    case "sel":
    case "waterml":
    case "pslf":
    case "dexpi":
    case "batchml":
    case "pharmml":
    case "lammps":
    case "dwsim":
    case "ifc":
    case "thermoml":
    default:
    case "gromacs":
    case "mmcif":
    case "inchi":
    case "cobra":
    case "kappa":
    case "autoprotocol":
    case "allotrope":
    case "physicell": {
      const spec = EXAMPLE_SPECS[slug]!;
      const domainMeta: Record<
        string,
        {
          n1: [string, string, string[]];
          n2: [string, string, string[]];
          n3: [string, string, string[]];
          n4: [string, string, string[]];
          n5: [string, string, string[]];
          e1: string;
          e2: string;
          e3: string;
          e4: string;
          e5: string;
        }
      > = {
        ampl: {
          n1: ["Supply Plants", "«ORIG Set»", ["Seattle = 350", "San_Diego = 600"]],
          n2: ["Trans[i, j]", "«Decision Vars»", ["Trans >= 0", "cost[i, j] freight"]],
          n3: ["Demand Markets", "«DEST Set»", ["NY = 325, Chi = 300", "Topeka = 275"]],
          n4: ["LP Solver", "«COIN-OR CLP»", ["Two-Phase Simplex", "Z* = 1707.50"]],
          n5: ["DAE / ASL .nl", "«Target Bridge»", ["writeNlProblem", "lowerAmplToDae"]],
          e1: "shipment",
          e2: "demand meet",
          e3: "optimal basis",
          e4: "sparsity A",
          e5: "solution",
        },
        optical: {
          n1: ["ROADM-NYC", "«Core WSS Node»", ["Degree 1 & 2 (96 ch)", "Colorless/Directionless"]],
          n2: ["In-Line EDFA", "«Optical Amp»", ["Gain = 20.0 dB", "NF = 5.5 dB"]],
          n3: ["ROADM-BOS", "«Terminal Node»", ["Degree 1 & 2 (96 ch)", "Demux / Transponders"]],
          n4: ["OTDR / .sor", "«Trace Analysis»", ["SR-4731 1550nm", "Loss = 0.22 dB/km"]],
          n5: ["GNPy / OSNR", "«GSNR Engine»", ["GSNR = 21.4 dB", "Q-factor verified"]],
          e1: "1550nm C-Band",
          e2: "amplified span",
          e3: "trace probe",
          e4: "non-linear phase",
          e5: "BER & margins",
        },
        ran: {
          n1: ["BaseStation", "«eNodeB / gNodeB»", ["Freq = 1900 MHz", "Pout = 43 dBm"]],
          n2: ["Antenna Array", "«Dual-Pol 65deg»", ["Gain = 18.0 dBi", "Tilt = 2.0 deg elect"]],
          n3: ["Cell Coverage", "«RF Footprint»", ["3GPP 38.901 UMa", "RSRP >= -95 dBm"]],
          n4: ["NSMA .adf", "«WG16 Pattern»", ["Azimuth 3dB = 65°", "Elevation 3dB = 7°"]],
          n5: ["Link Budget", "«CINR & Throughput»", ["SINR = 19.8 dB", "CQI-15 256-QAM"]],
          e1: "feeder loss",
          e2: "beamforming",
          e3: "pattern cut",
          e4: "downtilt tilt",
          e5: "cell throughput",
        },
        fiber: {
          n1: ["Central Office", "«ODF Optical Frame»", ["CO_MIDTOWN", "Patch 1-144"]],
          n2: ["Feeder Cable", "«TIA-598-D 144F»", ["12 Buffer Tubes", "Loose tube SMF-28"]],
          n3: ["Splice Closure", "«FST Enclosure»", ["FST_LEXINGTON", "Fusion splice trays"]],
          n4: ["Color Engine", "«Strand Registry»", ["Tube 1: Blue", "Strand 1: Blue"]],
          n5: ["SRLG Graph", "«Route Diversity»", ["Zero shared conduit", "Dual-homed link"]],
          e1: "distribution",
          e2: "enclosure drop",
          e3: "color lookup",
          e4: "trace strand",
          e5: "SRLG verify",
        },
        gproms: {
          n1: ["FeedStream", "«gPROMS Port»", ["Cin = 2.0 kmol/m3", "Tin = 300.0 K"]],
          n2: ["ExothermicCSTR", "«gPROMS Model»", ["r_A = k0*exp(-Ea/RT)*Ca", "V = 2.5 m3"]],
          n3: ["DAE Arena Solver", "«BDF Stiff Solver»", ["states = [Ca, T]", "alg = [r_A]"]],
          n4: ["CoolingJacket", "«Energy Balance»", ["UA = 4.8 kW/K", "Tc = 292.0 K"]],
          n5: ["Modelica / FMU", "«Target Projection»", ["Method of Lines", "Index-1 verified"]],
          e1: "F = 1.2 m3/s",
          e2: "lowerToDAE",
          e3: "heat removal",
          e4: "thermal coupling",
          e5: "export DAE",
        },
        cantera: {
          n1: ["h2_air_mix", "«ideal_gas»", ["T = 1200 K", "P = 101325 Pa"]],
          n2: ["ElementaryRxns", "«Arrhenius Network»", ["H + O2 <=> O + OH", "O + H2 <=> H + OH"]],
          n3: ["IgnitionDelay", "«ODE Integrator»", ["species = 7", "reactions = 3"]],
          n4: ["NASA-7 Polynomials", "«Thermo Database»", ["Cp(T), H(T), S(T)", "T_mid = 1000 K"]],
          n5: ["Zero-D Reactor", "«Sensitivity & Eigen»", ["t_ign = 0.18 ms", "stiff Jacobian"]],
          e1: "mixture state",
          e2: "net production",
          e3: "K_eq(T)",
          e4: "enthalpy flux",
          e5: "trajectory",
        },
        phreeqc: {
          n1: ["SOLUTION 1", "«Aqueous Phase»", ["pH = 7.35, T = 25 C", "Ca = 1.85 mmol/kgw"]],
          n2: ["EQUILIBRIUM_PHASES", "«Mineral Buffer»", ["Calcite (SI = 0.0)", "CO2(g) (logP = -2.1)"]],
          n3: ["SpeciationResult", "«Newton-Raphson»", ["charge balance", "ionic strength I"]],
          n4: ["Davies / Debye", "«Activity Model»", ["gamma_i(I, z_i)", "I = 0.0058 mol/kgw"]],
          n5: ["Saturation Index", "«Scaling Forecast»", ["SI = log10(IAP/Ksp)", "Calcite & Dolomite"]],
          e1: "mass action",
          e2: "equilibrate",
          e3: "activity coeff",
          e4: "ion pairing",
          e5: "SI report",
        },
        smiles: {
          n1: ["OpenSMILES", "«Chemical Graph»", ["CC(=O)Oc1ccccc1C(=O)O", "Aspirin (MW = 180.16)"]],
          n2: ["Valence & Rings", "«Huckel 4n+2»", ["ring = 6-membered", "chiral = R/S verified"]],
          n3: ["Lipinski Ro5", "«ADMET Profile»", ["LogP = 1.19", "HBD = 1, HBA = 4"]],
          n4: ["Joback Groups", "«Thermo Estimation»", ["Tb = 408.2 K", "Tc = 635.0 K, Pc = 38 bar"]],
          n5: ["QSAR & SDF V2000", "«3D Conformer»", ["TPSA = 63.6 A^2", "0 Ro5 violations"]],
          e1: "parse graph",
          e2: "descriptors",
          e3: "fragmentation",
          e4: "group additivity",
          e5: "property card",
        },
        antimony: {
          n1: ["TetR_Module", "«Transcriptional»", ["p_TetR -| m_cI", "Hill n = 2.0"]],
          n2: ["cI_Module", "«Transcriptional»", ["p_cI -| m_LacI", "alpha = 216.0"]],
          n3: ["LacI_Module", "«Transcriptional»", ["p_LacI -| m_TetR", "beta = 0.2"]],
          n4: ["mRNA Pool", "«Degradation Kinetics»", ["k_deg = 0.012 s^-1", "ribosome binding"]],
          n5: ["Limit-Cycle ODE", "«SBML / DAE Target»", ["period = 148 min", "sustained oscillation"]],
          e1: "represses cI",
          e2: "represses LacI",
          e3: "transcribes",
          e4: "translates",
          e5: "represses TetR",
        },
        bngl: {
          n1: ["EGF(r) + EGFR(l,d)", "«Seed Species»", ["EGF = 1200", "EGFR = 1000"]],
          n2: ["R_Bind & R_Dimer", "«Reaction Rules»", ["kp1 = 1e-3, km1 = 0.1", "kp2 = 5e-3, km2 = 0.05"]],
          n3: ["EGFR(d!+,Y1068~P)", "«Phosphorylated»", ["k_p = 1.20 s^-1", "Rule-based ODE/SSA"]],
          n4: ["Grb2(sh2,sh3) + SOS", "«Adaptor Complex»", ["Grb2 recruitment", "Y1068~P docking"]],
          n5: ["Expanded Network", "«24 Species / 68 Rxns»", ["Observable Dimers", "Gillespie SSA / CVODE"]],
          e1: "ligand bind",
          e2: "trans-phos",
          e3: "SH2 docking",
          e4: "complexation",
          e5: "emit observables",
        },
        genbank: {
          n1: ["T7_promoter", "«promoter 1..20»", ["inducible T7-lac", "RBS = 25..36"]],
          n2: ["gfp (CDS)", "«CDS 43..150»", ["codon_start = 1", "His6-GFP fusion"]],
          n3: ["T7_terminator", "«terminator 155..180»", ["180 bp circular", "ORF validated"]],
          n4: ["Restriction Map", "«Endonuclease Cut»", ["EcoRI, BamHI, NotI", "zero internal cuts"]],
          n5: ["SBOL3 / AA Translation", "«Protein Sequence»", ["CAI = 0.84 (E. coli)", "MW = 26.9 kDa"]],
          e1: "transcription",
          e2: "termination",
          e3: "digest check",
          e4: "ORF frame +1",
          e5: "export SBOL3",
        },
        nmtran: {
          n1: ["Depot (Gut)", "«Compartment 1»", ["KA = THETA(5)*exp(ETA3)", "Oral bolus dose"]],
          n2: ["Central (Plasma)", "«Compartment 2»", ["CL = 4.5 L/h, V2 = 32 L", "WT allometric 0.75"]],
          n3: ["Peripheral", "«Compartment 3»", ["Q = 2.8 L/h, V3 = 48 L", "FOCE-I estimation"]],
          n4: ["Covariate Model", "«Allometric Scaling»", ["CRCL renal clearance", "OMEGA 3x3 IIV block"]],
          n5: ["Plasma PK Profile", "«Emax PD & AUC»", ["Cp = A2 / V2", "Proportional + Add Err"]],
          e1: "ka absorption",
          e2: "Q inter-comp",
          e3: "THETA/ETA",
          e4: "CL elimination",
          e5: "Cmax & AUC0-inf",
        },
        pdb: {
          n1: ["HELIX H1", "«Secondary Structure»", ["ALA A 1 .. ALA A 5", "Right-handed alpha"]],
          n2: ["Backbone Coordinates", "«ATOM 1..5»", ["N-CA-C-O peptide", "B-factor = 14.2 A^2"]],
          n3: ["Ramachandran Check", "«Steric Validation»", ["phi/psi allowed", "no steric clashes"]],
          n4: ["Contact Kirchoff", "«GNM / ANM Network»", ["cutoff Rc = 7.0 A", "spring gamma = 1.0"]],
          n5: ["B-Factor & Modes", "«Normal Mode Analysis»", ["low-freq fluctuations", "RMSD = 0.42 A"]],
          e1: "covalent",
          e2: "dihedral angles",
          e3: "CA-CA distance",
          e4: "Hessian eigen",
          e5: "steric QA pass",
        },
        sbol: {
          n1: ["pTet_Promoter", "«sbol:SubComponent»", ["SO:0000167", "TetR repressible"]],
          n2: ["ToggleCassette", "«sbol:Component»", ["SBO:0000251 (DNA)", "SO:0005850 cassette"]],
          n3: ["GFP_Reporter", "«sbol:Sequence»", ["IUPAC nucleotide", "SBOL 3.1 RDF/XML"]],
          n4: ["RepressionInteraction", "«SBO:0000169»", ["TetR -| pTet", "K_d = 12.5 nM, n = 2"]],
          n5: ["SBML Hill ODE", "«Projected Model»", ["d[GFP]/dt synthesis", "Provenance verified"]],
          e1: "hasFeature",
          e2: "encodes",
          e3: "participatesIn",
          e4: "regulates",
          e5: "lowerToSBML",
        },
        sedml: {
          n1: ["model_glycolysis", "«sedML:model»", ["urn:sedml:language:sbml", "EnzymeFeedbackPathway"]],
          n2: ["sim_timecourse", "«uniformTimeCourse»", ["KISAO:0000019 (CVODE)", "t = 0..120 (600 steps)"]],
          n3: ["task_baseline", "«sedML:task»", ["DataGenerators", "Reproducible Plot2D"]],
          n4: ["ChangeAttribute", "«Model Perturbation»", ["Vmax_PFK = 1.85", "ATP inhibition sweep"]],
          n5: ["COMBINE Archive", "«OMEX / CSV Output»", ["NADH & Pyruvate curves", "Bit-exact trajectory"]],
          e1: "modelRef",
          e2: "simulationRef",
          e3: "listOfChanges",
          e4: "executes",
          e5: "emits report",
        },
        opensim: {
          n1: ["humerus", "«OpenSim Body»", ["mass = 1.85 kg", "parent frame"]],
          n2: ["elbow_joint", "«PinJoint (1-DOF)»", ["coord = elbow_flexion", "range = [0, 2.44 rad]"]],
          n3: ["biceps_brachii", "«Thelen2003Muscle»", ["Fmax = 624.3 N", "Lopt = 0.1157 m"]],
          n4: ["ActivationDynamics", "«Excitation u(t)»", ["tau_act = 10 ms", "tau_deact = 40 ms"]],
          n5: ["Inverse Dynamics", "«Joint Moment & EMG»", ["moment arm r(q)", "Featherstone M(q)qdd"]],
          e1: "articulates",
          e2: "actuates",
          e3: "neural drive",
          e4: "Hill force-vel",
          e5: "net torque",
        },
        "dicom-rt": {
          n1: ["LAO_45 Beam", "«6 MV Photon IMRT»", ["Gantry = 45.0 deg", "Meterset = 142.5 MU"]],
          n2: ["PTV_7800 Target", "«Prescription 78 Gy»", ["39 fractions (2 Gy/fx)", "Vol = 94.2 cc"]],
          n3: ["OAR DVH & Gamma", "«QUANTEC QA»", ["Rectum & Bladder", "3%/3mm Pass = 99.4%"]],
          n4: ["RTDOSE 3D Grid", "«DoseGridScaling»", ["2.0 mm isotropic", "D95 = 76.8 Gy, D2 = 80.4 Gy"]],
          n5: ["LQ Biological Dose", "«BED & EQD2»", ["alpha/beta = 3.0 Gy", "EQD2 = 78.0 Gy verified"]],
          e1: "fluences",
          e2: "DVH evaluation",
          e3: "convolves dose",
          e4: "voxel histogram",
          e5: "QUANTEC pass",
        },
        cellml: {
          n1: ["Units Registry", "«CellML 2.0 Units»", ["ms = 1e-3 s", "mV = 1e-3 V"]],
          n2: ["membrane", "«CellML Component»", ["V_init = -75.0 mV", "Cm = 1.0 uF/cm2"]],
          n3: ["ActionPotential", "«ODE Solver»", ["dV/dt = -I_ion / Cm", "public port encapsulation"]],
          n4: ["Na & K Channels", "«Hodgkin-Huxley Gates»", ["m^3*h*g_Na*(V-E_Na)", "n^4*g_K*(V-E_K)"]],
          n5: ["DAE Arena Lowering", "«BDF / CVODE Target»", ["APD90 = 245 ms", "Zero unit mismatches"]],
          e1: "dimensional check",
          e2: "integrate ODE",
          e3: "gating kinetics",
          e4: "ionic current I_ion",
          e5: "voltage trace",
        },
        febio: {
          n1: ["ArterialMedia", "«Mooney-Rivlin»", ["c1 = 18.5 kPa", "c2 = 4.2 kPa, k = 2.5 MPa"]],
          n2: ["SolidModule", "«FEBio 4.0 Static»", ["dt = 0.05 (20 steps)", "Incompressible J ~ 1"]],
          n3: ["CauchyStress", "«Biomechanical Response»", ["stretch lambda = 1..1.4", "strain energy W"]],
          n4: ["Hex8 Vessel Mesh", "«Boundary Conditions»", ["Lumen P = 16.0 kPa", "Axial stretch = 1.15"]],
          n5: ["Nonlinear Newton", "«BFGS / Quasi-Newton»", ["sigma_vm = 142 kPa", "Positive-definite tangent"]],
          e1: "constitutive",
          e2: "stress tensor",
          e3: "discretizes",
          e4: "virtual work",
          e5: "converged state",
        },
        nifti: {
          n1: ["Voxel Grid (i,j,k)", "«NIfTI-1 FLOAT32»", ["dim = 192 x 256 x 256", "pixdim = 1.0 mm iso"]],
          n2: ["sform Affine", "«sform_code = 4»", ["MNI152 stereotactic", "det(A) = -1.0 mm^3"]],
          n3: ["RAS+ World (x,y,z)", "«Neuroimaging Space»", ["Right-Anterior-Superior", "FOV = 192x256x256 mm"]],
          n4: ["Quaternion qform", "«Rigid Orientation»", ["qb, qc, qd unit norm", "qfac = 1.0 handedness"]],
          n5: ["Marching Cubes Surface", "«3MF / STL Iso-Mesh»", ["Hounsfield threshold", "Watertight anatomy"]],
          e1: "A * [i,j,k,1]^T",
          e2: "spatial registration",
          e3: "qform check",
          e4: "orthonormal R",
          e5: "extract mesh",
        },
        topas: {
          n1: ["ProtonBeam", "«150 MeV Source»", ["Particle = proton", "Histories = 100,000"]],
          n2: ["WaterPhantom", "«TsBox G4_WATER»", ["HLZ = 20.0 cm", "ZBins = 200"]],
          n3: ["BraggPeakDose", "«DoseToMedium»", ["R80 = 15.77 cm", "Bethe-Bloch LET"]],
          n4: ["RangeModulator", "«SOBP Wheel / Nozzle»", ["Snout pos = 18.0 cm", "Energy spread = 0.8%"]],
          n5: ["Bortfeld Analytical", "«Depth-Dose Curve»", ["Peak-to-plateau = 4.6", "Distal falloff = 3.2 mm"]],
          e1: "transport",
          e2: "score depth-dose",
          e3: "collimates",
          e4: "stopping power",
          e5: "DICOM-RT export",
        },
        "three-mf": {
          n1: ["Ti-6Al-4V ELI", "«ASTM F136 Material»", ["id = 1", "surgical grade alloy"]],
          n2: ["CuttingGuide Mesh", "«2-Manifold Object»", ["V = 4, E = 6, F = 4", "Euler chi = 2"]],
          n3: ["Build Tray", "«3MF Build Item»", ["watertight = true", "zero non-manifold edges"]],
          n4: ["K-Wire Drill Sleeve", "«Cylindrical Datum»", ["Clearance = +0.15 mm", "Min wall = 2.4 mm"]],
          n5: ["Sterilization & Print", "«ISO/ASTM 52915 QA»", ["Positive volume", "Outward normals verified"]],
          e1: "assigns material",
          e2: "places on bed",
          e3: "boolean guide",
          e4: "half-edge check",
          e5: "ready to print",
        },
        igtl: {
          n1: ["TrackerBase", "«Optical Camera»", ["World reference", "6-DOF optical tracking"]],
          n2: ["SurgicalPointer", "«TRANSFORM Stream»", ["t = [124.5, -42.2, 618.3]", "SO(3) ortho verified"]],
          n3: ["Pivot & Hand-Eye", "«AX = XB Calibration»", ["Pivot RMS < 0.35 mm", "Real-time CAS nav"]],
          n4: ["Fiducial Markers", "«Patient Registration»", ["N = 6 skull fiducials", "FLE = 0.25 mm iso"]],
          n5: ["Fitzpatrick TRE", "«Target Error Bound»", ["TRE_tip = 0.48 mm", "120 Hz stream active"]],
          e1: "T_tracker_pointer",
          e2: "calibrate tip",
          e3: "locates fiducials",
          e4: "SVD registration",
          e5: "TRE safety gate",
        },
        gtfs: {
          n1: ["Transit Agency", "«GTFS Feed»", ["agency.txt & routes.txt", "12 express corridors"]],
          n2: ["Timetable Graph", "«stop_times.txt»", ["headway = 10 min", "trips & frequencies"]],
          n3: ["Fleet Battery DAE", "«Electric Buses»", ["SoC = 45..90%", "peak traction kW"]],
          n4: ["Depot Chargers", "«Smart Charging»", ["150 kW DC Fast", "demand response gate"]],
          n5: ["Transit Sim DAE", "«Modelica / DAE»", ["on-time reliability", "energy consumption"]],
          e1: "schedules",
          e2: "dispatches",
          e3: "charges",
          e4: "grid load",
          e5: "lowerToDAE",
        },
        ocpp: {
          n1: ["Charging Station", "«OCPP 2.0.1 CSMS»", ["Dual CCS2 Dispensers", "ISO 15118 PnC"]],
          n2: ["Transaction Event", "«Smart Charging»", ["TxStarted / MeterValues", "P_limit = 120 kW"]],
          n3: ["Vehicle Battery", "«EV Equivalent Ckt»", ["Capacity = 77 kWh", "SoC target = 80%"]],
          n4: ["Depot Transformer", "«Substation Feeder»", ["Peak 630 kVA limit", "Grid curtailment"]],
          n5: ["DAE Coupled Sim", "«Modelica Target»", ["thermal throttling", "voltage stability"]],
          e1: "authorizes",
          e2: "meter values",
          e3: "power profile",
          e4: "transformer load",
          e5: "lowerToDAE",
        },
        openadr: {
          n1: ["VTN Server", "«OpenADR 2.0b VTN»", ["Demand Response Node", "OASIS EI Event"]],
          n2: ["VEN Client", "«Facility VEN»", ["EiEvent / EiReport", "HTTP/XMPP payload"]],
          n3: ["Curtailment Plan", "«Shed Strategy»", ["HVAC setback = +2°C", "Load drop = 250 kW"]],
          n4: ["BTM Battery & PV", "«Flexibility Asset»", ["500 kWh BESS", "solar firming"]],
          n5: ["Grid Stability DAE", "«DAE Arena Lowering»", ["spinning reserve", "ancillary services"]],
          e1: "distributeEvent",
          e2: "optIn / optOut",
          e3: "telemetry report",
          e4: "dispatch BESS",
          e5: "verifyResponse",
        },
        tough: {
          n1: ["Geothermal Reservoir", "«TOUGH2 / EOS1»", ["Perm = 50 mD", "Porosity = 0.15"]],
          n2: ["Grid Mesh", "«Voronoi Elements»", ["3D Radial Discretization", "Volume = 2500 m3"]],
          n3: ["Darcy Multiphase", "«Mass & Heat Flux»", ["Liquid & Steam", "P = 8.5 MPa, T = 260°C"]],
          n4: ["Production Well", "«Wellbore Hydr»", ["Mass flow = 45 kg/s", "Enthalpy = 1150 kJ/kg"]],
          n5: ["Flash Simulator", "«DAE / Power Cycle»", ["Double-Flash Turbine", "Net Output = 12.5 MW"]],
          e1: "geometric mesh",
          e2: "phase flux",
          e3: "well inflow",
          e4: "steam extraction",
          e5: "lowerToDAE",
        },
        "hec-ras": {
          n1: ["River Reach", "«HEC-RAS Geometry»", ["River: Pine Creek", "Reach: Lower Reach"]],
          n2: ["Upstream XS", "«Cross Section 102»", ["Bank stations 45..120", "Manning n = 0.035"]],
          n3: ["Downstream XS", "«Cross Section 101»", ["Bed slope S0 = 0.0015", "Expansion coeff = 0.3"]],
          n4: ["Standard Step DAE", "«Energy & Momentum»", ["Q = 145.0 m3/s", "Subcritical Froude < 1"]],
          n5: ["Flood Inundation", "«Surface Elevation»", ["WSE = 104.82 m", "Zero overbank hazard"]],
          e1: "reach connect",
          e2: "friction slope",
          e3: "backwater step",
          e4: "energy balance",
          e5: "flood boundary",
        },
        modflow: {
          n1: ["Aquifer Domain", "«MODFLOW-6 DIS»", ["3 Layers, Unconfined", "Kh = 25 m/d, Kv = 2.5 m/d"]],
          n2: ["Structured Grid", "«Finite Difference»", ["50x50 cells (100m)", "Top = 50m, Bot = 10m"]],
          n3: ["Pumping Wells", "«WEL Package»", ["Well 1: Q = -1200 m3/d", "Drawdown cone"]],
          n4: ["River Boundary", "«RIV Package»", ["Stage = 42m, Rbot = 39m", "Conductance = 250 m2/d"]],
          n5: ["Darcy Head DAE", "«Transient Flow»", ["Head field h(x,y,t)", "Mass balance error < 0.1%"]],
          e1: "spatial mesh",
          e2: "well discharge",
          e3: "river seepage",
          e4: "hydraulic head",
          e5: "lowerToDAE",
        },
        landgem: {
          n1: ["Landfill Facility", "«LandGEM 3.03»", ["Annual Waste Tonnage", "Open: 2010, Close: 2035"]],
          n2: ["Methane Parameters", "«EPA AP-42 Reg»", ["Lo = 100 m3/Mg", "k = 0.040 yr^-1 (CAA)"]],
          n3: ["Decay Equation", "«First-Order ODE»", ["Q_CH4 = 2*k*Lo*M*e^-kt", "Peak Year: 2036"]],
          n4: ["Gas Recovery", "«Extraction Wellfield»", ["Capture eff = 85%", "Flare destruction = 99%"]],
          n5: ["Biogas CHP DAE", "«DAE / Energy Model»", ["P_elec = 1.8 MW", "Avoided CO2e metric"]],
          e1: "inventory",
          e2: "kinetics",
          e3: "methane yield",
          e4: "wellfield capture",
          e5: "chp generation",
        },
        powerfactory: {
          n1: ["BlkDef 'IEEEG1'", "«PowerFactory DSL»", ["inc(wref, pset, K, T1)", "vardef(w, pm)"]],
          n2: ["DSL Intrinsics", "«lim / picdrop / select»", ["x1. = (xe - x1) / T1", "limits(T1)[0.001, 10]"]],
          n3: ["DGS Network", "«ElmSym / ElmTr2»", ["ElmTerm & ElmLne", "AC Load Flow"]],
          n4: ["Composite Frame", "«BlkDef Frame Slots»", ["AVR + Gov + PSS", "Signal wiring"]],
          n5: ["DAE / PSS/E / Modelica", "«Target Bridge»", ["compilePowerFactoryDsl", "exportDgsToPsseRaw"]],
          e1: "parse & lint",
          e2: "couple grid",
          e3: "slot binding",
          e4: "RMS equations",
          e5: "lowerToDAE",
        },
        pslf: {
          n1: ["WECC .epc Deck", "«GE PSLF Powerflow»", ["bus / branch / gen", "500 kV transmission"]],
          n2: [".dyd Dynamics", "«GENCC / EXST1 / TGOV1»", ["PSS2A stabilizer", "REEC_A / REGCA IBR"]],
          n3: ["Newton Powerflow", "«Sparse AC Solver»", ["V = 1.030 pu, 0.0 deg", "P_load = 440 MW"]],
          n4: ["Transient DAE", "«Swing & Flux ODEs»", ["H = 3.5 s, D = 2.0", "Subtransient X''d"]],
          n5: ["PSS/E .raw / Modelica", "«Bidirectional Bridge»", ["exportEpcToPsseRaw", "exportPslfToModelica"]],
          e1: "couple .dyd",
          e2: "solve Ybus",
          e3: "initialize states",
          e4: "integrate RMS",
          e5: "export deck",
        },
        magicdraw: {
          n1: ["FlightControlSystem", "«uml:Model XMI 2.5»", ["2 Blocks, 1 Assoc", "SysML / UAF Profile"]],
          n2: ["FlightControlComputer", "«uml:Class»", ["+actuatorCmd: Real", "DAL-A Partition"]],
          n3: ["ElectroHydrostaticActuator", "«uml:Class»", ["+hingeTorqueNm: Real", "Servo Loop"]],
          n4: ["MagicDraw Diagram", "«BDD / IBD Graph»", ["Stereotype tags", "FlowPort directions"]],
          n5: ["SysML2 / Modelica", "«Digital Thread»", ["lowerToDAE", "Traceability verified"]],
          e1: "ownsBlock",
          e2: "commands",
          e3: "buildBDD",
          e4: "flowPort",
          e5: "exportModelica",
        },
        atopile: {
          n1: ["VoltageSource v1", "«.ato Module»", ["v1.voltage = 5V", "p1 ~ vin, p2 ~ gnd"]],
          n2: ["Resistor r1", "«1kohm Passives»", ["vin ~> r1 ~> vout", "Ohmic branch"]],
          n3: ["Capacitor c1", "«100nF Filter»", ["vout ~> c1 ~> gnd", "dV/dt = I/C"]],
          n4: ["MNA Linear Arena", "«DAEBuilder»", ["10 vars, 7 eqs", "Ground = gnd"]],
          n5: ["SPICE / KiCad PCB", "«Netlist Export»", ["Cutoff f_c = 1.59 kHz", "BOM & Layout sync"]],
          e1: "net vin",
          e2: "net vout",
          e3: "stamp MNA",
          e4: "coupled KCL",
          e5: "export schematic",
        },
        kicad: {
          n1: ["Device:R Library", "«kicad_sch S-Expr»", ["Pins 1 & 2 (passive)", "SMD 0603 Footprint"]],
          n2: ["Resistor R1", "«10k Pull-Up»", ["Ref = R1, Net VCC", "Pos (50, 50)"]],
          n3: ["Resistor R2", "«4.7k Divider»", ["Ref = R2, Net GND", "Pos (70, 50)"]],
          n4: ["Consistency Checker", "«SCH ↔ PCB Linter»", ["RefDes & Footprint", "Netlist connectivity"]],
          n5: ["SPICE / Gerber Export", "«制造 & Simulation»", ["Vout = 0.32 * VCC", "DFM & ERC clean"]],
          e1: "instantiates",
          e2: "wire net",
          e3: "ERC check",
          e4: "netlist match",
          e5: "cam output",
        },
        vhdl: {
          n1: ["entity FullAdder", "«IEEE 1076 Ports»", ["in a, b, cin: std_logic", "out sum, cout"]],
          n2: ["architecture rtl", "«Concurrent Signal»", ["sum <= a xor b xor cin", "IEEE.std_logic_1164"]],
          n3: ["Carry Generator", "«Combinational»", ["cout <= (a&b)|(cin&(a^b))", "9-state std_logic"]],
          n4: ["RTL Simulator", "«Delta-Cycle Engine»", ["Exhaustive 8-vec QA", "Zero X-propagation"]],
          n5: ["Gate Netlist / CoSim", "«Verilog / FMU»", ["Synthesizable RTL", "Timing verified"]],
          e1: "port map",
          e2: "signal assign",
          e3: "delta cycle",
          e4: "waveform probe",
          e5: "export netlist",
        },
        verilog: {
          n1: ["module cpu (6502)", "«IEEE 1364 Top»", ["AB[15:0], DI/DO[7:0]", "PC, AXYS[3:0], IR, P"]],
          n2: ["module ALU (BCD)", "«Companion RTL»", ["8-bit add/sub/logic", "Carry, Half-Carry, V/Z/N"]],
          n3: ["WASM AIG Synth", "«3,142 Std Cells»", ["Electrostatic PnR", "4-Layer M1-M4 Router"]],
          n4: ["Cleanroom GDSII", "«0 DRC · 964 KB»", ["Affine PVT STA", "2D Thermal & IR Drop"]],
          n5: ["3D Silicon Tour", "«19 Camera Stops»", ["Metal Stack & Vias", "Critical Path Overlay"]],
          e1: "ALU port map",
          e2: "AIG + techmap",
          e3: "place & route",
          e4: "STA + thermal",
          e5: "3D flythrough",
        },
        stl: {
          n1: ["calibration_tetra", "«ASCII STL Solid»", ["4 Triangular Facets", "Outward unit normals"]],
          n2: ["Half-Edge Manifold", "«Euler-Poincaré»", ["V=4, E=6, F=4", "χ = V - E + F = 2"]],
          n3: ["Mass Properties", "«Divergence Theorem»", ["Vol = 166.67 mm³", "Centroid (2.5,2.5,2.5)"]],
          n4: ["Watertight Audit", "«Mesh Diagnostics»", ["Zero boundary edges", "Consistent CCW winding"]],
          n5: ["3MF / STEP / FEA", "«3D Viewport Ready»", ["Inertia tensor I_ij", "AM slice ready"]],
          e1: "parse facets",
          e2: "topology χ=2",
          e3: "surface integral",
          e4: "manifold QA",
          e5: "export 3D",
        },
        obj: {
          n1: ["UnitCubeSolid", "«Wavefront OBJ»", ["8 Vertices v(x,y,z)", "6 Quad CCW faces"]],
          n2: ["Ear-Clip Triangulator", "«12 Triangles»", ["Triangulated B-Rep", "Outward winding"]],
          n3: ["Bounding & Area", "«Surface Metrics»", ["Area A = 6.0 m²", "Volume V = 1.0 m³"]],
          n4: ["Vertex Normals", "«Smooth Shading»", ["Weighted face normals", "χ = 2 closed solid"]],
          n5: ["glTF / USD / STL", "«3D Asset Bridge»", ["AABB [0,1]^3", "Viewport render"]],
          e1: "parse quads",
          e2: "triangulate",
          e3: "compute metrics",
          e4: "normal smooth",
          e5: "3D scene graph",
        },
        gerber: {
          n1: ["%FSLAX36Y36*%", "«RS-274X Aperture»", ["D10: Ø0.40 mm trace", "D11: 1.2x0.8 mm pad"]],
          n2: ["Flashed SMD Pads", "«D03 Flash Ops»", ["(10,10) & (30,20) mm", "Top Copper F.Cu"]],
          n3: ["Interpolated Trace", "«D01 Linear Draw»", ["L = 30.0 mm, W = 0.4 mm", "Copper A = 12.96 mm²"]],
          n4: ["IPC-2221 Physics", "«Electrical DAE»", ["R_dc = 37.8 mOhm @20C", "Thermal rise delta-T"]],
          n5: ["CAM / KiCad / SPICE", "«PCB Signoff»", ["Zero acute acid traps", "DFM & DRC pass"]],
          e1: "select aperture",
          e2: "flash pads",
          e3: "route trace",
          e4: "IPC-2221 DAE",
          e5: "export CAM",
        },
        dxf: {
          n1: ["ENTITIES Section", "«AutoCAD DXF R12»", ["Layer OUTER_PROFILE", "Layer BORE"]],
          n2: ["Boundary Contour", "«LINE Entities»", ["Span 120.0 mm", "2D planar profile"]],
          n3: ["Central Bore", "«CIRCLE R = 20 mm»", ["Center (60, 40)", "Circumference 125.7mm"]],
          n4: ["CAD Geometry Check", "«Constraint Solver»", ["Closed contour QA", "Zero duplicate entities"]],
          n5: ["STEP / G-Code CAM", "«Extrusion & Toolpath»", ["Ready for pocket CAM", "2D-to-3D projection"]],
          e1: "parse entities",
          e2: "extract edges",
          e3: "validate profile",
          e4: "extrude B-Rep",
          e5: "generate CAM",
        },
        gcode: {
          n1: ["O9001 Header", "«ISO 6983 Setup»", ["G21 mm, G90 abs, G54", "S10000 RPM M03"]],
          n2: ["Plunge & Feed G01", "«Linear Pocket Cut»", ["Z = -3.0 mm @ F300", "Feed F600 mm/min"]],
          n3: ["Circular Arcs G03", "«Radius R = 10 mm»", ["I/J center offsets", "Corner fillet blends"]],
          n4: ["Kinematics DAE", "«Trajectory Profiler»", ["Cycle time & jerk", "Feed-rate envelope"]],
          n5: ["Toolpath Plot / STEP", "«Digital Twin CNC»", ["Bounds [0..80, 0..60]", "Zero collision path"]],
          e1: "modal init",
          e2: "linear cut",
          e3: "helical/arc",
          e4: "time integrate",
          e5: "G-code verify",
        },
        gridlabd: {
          n1: ["bus_source (SWING)", "«GridLAB-D Powerflow»", ["Phases ABCN, 7.2 kV", "Conductor ACSR"]],
          n2: ["line_1_2 (2000 ft)", "«Overhead Line»", ["Carson Z-matrix", "Geometric mean rad"]],
          n3: ["bus_load (PQ)", "«Three-Phase Load»", ["S_A = 150 + j75 kVA", "Unbalanced solver"]],
          n4: ["DAE Powerflow", "«Newton-Raphson»", ["Voltage drop & angle", "Line thermal loading"]],
          n5: ["OpenDSS / Modelica", "«Feeder Co-Sim»", ["ANSI C84.1 within ±5%", "Zero overload"]],
          e1: "line params",
          e2: "feeder segment",
          e3: "build Ybus",
          e4: "solve ABCN",
          e5: "export OpenDSS",
        },
        cyme: {
          n1: ["SUB_1 @ N1", "«CYME Source»", ["12.47 kV L-L balanced", "Coords (0, 0)"]],
          n2: ["SEC_1 & SEC_2", "«Overhead OH_ACSR»", ["750 m feeder backbone", "N1 -> N2 -> N3"]],
          n3: ["Spot Load LD_1", "«Customer Aggregator»", ["P = 850 kW, Q = 210 kVAR", "Bus N3 (240, 40)"]],
          n4: ["Distribution DAE", "«Forward-Backward»", ["Bus voltage profile", "Loss allocation"]],
          n5: ["CGMES / GridLAB-D", "«Grid Interop»", ["12.47 kV compliant", "Zero branch flags"]],
          e1: "energizes",
          e2: "sec1 -> sec2",
          e3: "feeds load",
          e4: "lowerToDAE",
          e5: "voltage profile",
        },
        powerworld: {
          n1: ["Bus 1 GEN_SLACK", "«PowerWorld .aux»", ["138.0 kV, Vset=1.02 pu", "Pgen = 125.0 MW"]],
          n2: ["Branch 1 -> 2", "«Transmission Line»", ["R = 0.02, X = 0.14 pu", "Circuit '1'"]],
          n3: ["Bus 2 LOAD_CITY", "«PQ Load Bus»", ["P = 120.0 MW, Q = 40 MVAR", "138.0 kV nominal"]],
          n4: ["AC Powerflow DAE", "«Sparse Jacobian»", ["Max mismatch < 1e-6", "Loss = 5.0 MW"]],
          n5: ["PSS/E .raw / PSLF", "«Grid Exchange»", ["N-1 contingency ready", "Converged flat start"]],
          e1: "gen inject",
          e2: "branch flow",
          e3: "solve Ybus",
          e4: "jacobian step",
          e5: "export .raw",
        },
        pypsa: {
          n1: ["North Bus (380 kV)", "«Generator G1»", ["p_nom = 250 MW", "mc = 42.0 EUR/MWh"]],
          n2: ["Corridor_NS", "«AC Transmission»", ["x = 0.12, r = 0.015", "s_nom = 300 MVA"]],
          n3: ["South Bus (380 kV)", "«Load L1 + BESS1»", ["Demand = 180 MW", "BESS = 50 MW / 4h"]],
          n4: ["DC-OPF Solver", "«Linear Optimization»", ["Least-cost dispatch", "Thermal limit pass"]],
          n5: ["MATPOWER / Modelica", "«Grid Projection»", ["LMP price signal", "SoC dynamics"]],
          e1: "dispatches",
          e2: "line flow",
          e3: "storage charge",
          e4: "solve OPF",
          e5: "DAE time-series",
        },
        rtds: {
          n1: ["AC_SRC_230kV", "«RTDS EMT Source»", ["Vll = 230 kV @ 60 Hz", "dt = 50 us real-time"]],
          n2: ["LINE_PI_1", "«Distributed/Pi Line»", ["R = 1.2 Ohm, X = 12.4", "BUS_A -> BUS_B"]],
          n3: ["LOAD_3PH", "«RL Three-Phase»", ["P = 150 MW, Q = 30 MVAR", "Hard real-time rack"]],
          n4: ["Dommel EMT DAE", "«Trapezoidal Rule»", ["Sub-50 us step budget", "Relay HIL I/O"]],
          n5: ["COMTRADE / PSCAD", "«Transient Export»", ["Point-on-wave traces", "Protection trip test"]],
          e1: "50us EMT step",
          e2: "line current",
          e3: "norton equiv",
          e4: "solve G*v=I",
          e5: "export C37.111",
        },
        simscript: {
          n1: ["PREAMBLE Schema", "«SIMSCRIPT II.5»", ["Process: SHIP", "Resource: BERTH (N=3)"]],
          n2: ["Vessel Arrivals", "«Process Entity»", ["ACTIVATE A SHIP NOW", "Poisson interarrival"]],
          n3: ["Berth Resource Pool", "«M/M/c Queue»", ["c = 3 parallel servers", "FIFO berth request"]],
          n4: ["Event Calendar", "«Discrete-Event Sim»", ["Erlang-C waiting prob", "Utilization rho = L/mu"]],
          n5: ["Queueing Analytics", "«DAE & Throughput»", ["Avg wait time Wq", "Zero deadlock"]],
          e1: "creates berth",
          e2: "spawns ship",
          e3: "request/relinquish",
          e4: "event step",
          e5: "metrics report",
        },
        sparql: {
          n1: ["RDF Triple Store", "«SPARQL 1.1 Graph»", ["PREFIX ms, req, prov", "SysML2 + ReqIF triples"]],
          n2: ["BGP Pattern Match", "«WHERE Clause»", ["?req ms:verifiedBy ?m", "?run ms:peakTemperatureK"]],
          n3: ["FILTER & ORDER", "«Relational Algebra»", ["maxTempK < 333.15 K", "Sorted bindings"]],
          n4: ["Query Planner", "«Join & Index»", ["Hash-join over IRIs", "Federated endpoints"]],
          n5: ["Traceability Table", "«Digital Thread QA»", ["Req -> Model -> Run", "Audit proof rows"]],
          e1: "bind triples",
          e2: "filter bindings",
          e3: "index lookup",
          e4: "join provenance",
          e5: "emit bindings",
        },
        c37118: {
          n1: ["PMU_SUB_A (60 Hz)", "«IEEE C37.118.2»", ["idcode=101, rate=30fps", "GPS PPS time sync"]],
          n2: ["Phasors V1 & I1", "«Synchrophasor»", ["V1 = 79.67 kV @ 0.0 deg", "I1 = 420.5 A @ -14.2"]],
          n3: ["Power Telemetry", "«Analog Channels»", ["P = 96.4 MW, Q = 24.1", "BREAKER_52A = 1"]],
          n4: ["Phasor DAE Arena", "«Real/Imag Split»", ["V_re/V_im algebraic", "ROCOF df/dt monitor"]],
          n5: ["WAMS / PSS/E Sync", "«Grid State Est»", ["Sub-cycle phase angle", "Oscillation damping"]],
          e1: "decode frame",
          e2: "compute P, Q",
          e3: "map polar",
          e4: "align GPS tag",
          e5: "stream WAMS",
        },
        iec104: {
          n1: ["RTU_NORTH (ca=101)", "«IEC 60870-5-104»", ["TCP/IP port 2404", "APCI I-frame control"]],
          n2: ["IOA 1001..1002", "«M_SP_TB_1 / DP»", ["Breaker_52A = CLOSED", "Disconnect_89B = ON"]],
          n3: ["IOA 2001..2002", "«M_ME_TF_1 Float»", ["Bus_138kV = 138.4 kV", "Feeder_MW = 48.2 MW"]],
          n4: ["SCADA Point Arena", "«DAE State Map»", ["C_SC_NA_1 command", "Quality/IV flag lints"]],
          n5: ["EMS / Substation Twin", "«Control Interlock»", ["Trip_52A verified", "Live state sync"]],
          e1: "parse ASDU",
          e2: "scale telemetry",
          e3: "index IOA",
          e4: "check quality",
          e5: "command loop",
        },
        plscadd: {
          n1: ["CORRIDOR_230KV", "«PLS-CADD Line»", ["ACSR Drake 16.0 N/m", "r = 0.072 Ohm/km"]],
          n2: ["Towers T101 - T102", "«Structure Span»", ["320 m span, H = 32 m", "Elevation dz = 4.5 m"]],
          n3: ["Catenary Solver", "«Sag-Tension DAE»", ["H0 = 31.5 kN tension", "Max sag <= 9.2 m"]],
          n4: ["Clearance Audit", "«NESC Thermal Rule»", ["T_cond = 75.0 C", "Ground >= 7.6 m pass"]],
          n5: ["PSS/E / Modelica", "«Line Impedance»", ["Z_pos & thermal rating", "3D corridor export"]],
          e1: "span geometry",
          e2: "solve catenary",
          e3: "thermal creep",
          e4: "sag check",
          e5: "export line",
        },
        las: {
          n1: ["~WELL & ~CURVE", "«CWLS LAS 2.0»", ["2400.0 - 2402.0 m", "DEPT, GR, RHOB, RT"]],
          n2: ["Sandstone Zone", "«2400.5 - 2401.5m»", ["Low GR = 29.4 GAPI", "High RT = 54.8 Ohm-m"]],
          n3: ["Archie Petrophysics", "«Porosity & Sw»", ["RHOB = 2.18 g/cm3", "Clean pay interval"]],
          n4: ["Well-Log Validator", "«LAS Linter»", ["Null = -999.25 check", "Monotonic depth step"]],
          n5: ["ECLIPSE Reservoir", "«Grid Property Map»", ["Perm/Poro upscaling", "Pay flag export"]],
          e1: "parse curves",
          e2: "petrophysics",
          e3: "depth QA",
          e4: "compute Sw",
          e5: "export ECLIPSE",
        },
        acsl: {
          n1: ["INITIAL Block", "«ACSL Program»", ["wn = 2.0, zeta = 0.1", "x_init = 1.0"]],
          n2: ["DERIVATIVE ODEs", "«INTEG Operators»", ["acc = -wn^2*x - 2*z*wn*v", "v = INTEG(acc, 0.0)"]],
          n3: ["REALPL Filter", "«Continuous Lag»", ["y_filt = REALPL(0.5, x)", "TERMT(t >= 10.0)"]],
          n4: ["DAE Arena Lowering", "«der() Translation»", ["3 states, 4 equations", "Index-1 causalized"]],
          n5: ["CVODE Trajectory", "«Modelica / FMU»", ["Damped sinusoid", "Step-exact match"]],
          e1: "init states",
          e2: "filter output",
          e3: "lower INTEG",
          e4: "DAE residual",
          e5: "simulate ODE",
        },
        csmp: {
          n1: ["PARAM & INCON", "«IBM CSMP III»", ["M=2.0, C=0.5, K=8.0", "X0=1.5, V0=0.0"]],
          n2: ["SORT Equations", "«INTGRL Blocks»", ["FORCE = -C*XD - K*X", "XDD = FORCE / M"]],
          n3: ["RKS Integrator", "«TIMER Control»", ["FINTIM=5.0, DELT=0.01", "Runge-Kutta-Simpson"]],
          n4: ["Topological Sort", "«BLT Causalization»", ["Algebraic loop free", "2 states lowered"]],
          n5: ["Modelica / DAE", "«Cleanroom Parity»", ["Eigenfreq 2.0 rad/s", "Trajectory verified"]],
          e1: "sort blocks",
          e2: "integrate RKS",
          e3: "build BLT",
          e4: "check units",
          e5: "export DAE",
        },
        dynamo: {
          n1: ["Level POP.K", "«DYNAMO Stock»", ["N POP = 100", "L POP.K = POP.J + DT*(...)"]],
          n2: ["Rates BIRTH & DEATH", "«Flow Equations»", ["BIRTH.KL = POP*RMAX*(1-P/C)", "DEATH.KL = POP*DR"]],
          n3: ["Aux & Constants", "«RMAX=0.2, CAP=1000»", ["RATIO.K = POP.K / CAP", "DT=0.1, LENGTH=50"]],
          n4: ["System Dynamics DAE", "«Euler / RK Solver»", ["S-curve trajectory", "Equilibrium = 750"]],
          n5: ["Modelica / Plot", "«Continuous Twin»", ["Carrying capacity", "Zero negative stock"]],
          e1: "net flow",
          e2: "feedback ratio",
          e3: "lower .J/.K/.KL",
          e4: "step DT=0.1",
          e5: "steady state",
        },
        esl: {
          n1: ["SUBMODEL Scale", "«ESL Modularity»", ["IN REAL: x, OUT: y", "y = 2.0 * x"]],
          n2: ["MODEL Bouncer", "«Ballistic ODE»", ["v' = -9.81, h' = v", "h0 = 10.0, e = 0.8"]],
          n3: ["Event WHEN / IF", "«Zero-Crossing»", ["IF h <= 0 THEN v := -e*v", "Inelastic bounce"]],
          n4: ["Hybrid Event DAE", "«Root-Finding»", ["Exact impact time", "Zeno guard check"]],
          n5: ["Modelica when()", "«FMU Co-Simulation»", ["Reinit(v, -e*pre(v))", "Trajectory verified"]],
          e1: "instantiate",
          e2: "impact event",
          e3: "bind submodel",
          e4: "detect h=0",
          e5: "export hybrid",
        },
        gpss: {
          n1: ["GENERATE 18,6", "«GPSS Source»", ["Uniform [12, 24] min", "Transaction stream"]],
          n2: ["QUEUE & SEIZE", "«LATHE Facility»", ["MACH_Q wait stats", "Single-server lock"]],
          n3: ["ADVANCE & RELEASE", "«Service Time»", ["16 +/- 4 min work", "TERMINATE 1, START 100"]],
          n4: ["Discrete Event Core", "«FEC / CEC Chains»", ["Utilization rho = 0.89", "Avg queue length Lq"]],
          n5: ["Throughput Report", "«Queueing KPIs»", ["100 jobs completed", "Zero starvation"]],
          e1: "enter queue",
          e2: "seize & advance",
          e3: "FEC schedule",
          e4: "CEC scan",
          e5: "utilization KPI",
        },
        slam: {
          n1: ["CONTINUOUS DAE", "«SLAM II State»", ["DD(1)=100*XX(1)-25", "SS(1)=10, SS(2)=50"]],
          n2: ["NETWORK Nodes", "«RESOURCE DOCK(2)»", ["QUEUE(1) cap=20", "Hybrid threshold"]],
          n3: ["Combined Solver", "«RKF45 + Events»", ["DT=0.01..0.1 adaptive", "Discrete-cont sync"]],
          n4: ["State Crossing", "«Event Calendar»", ["Tank depletion trigger", "Dock allocation"]],
          n5: ["Hybrid Trace", "«DAE & Queue Stats»", ["Combined timeline", "Resource balanced"]],
          e1: "couple network",
          e2: "step RKF45",
          e3: "check thresholds",
          e4: "allocate dock",
          e5: "export trace",
        },
        lustre: {
          n1: ["Inputs (u, dt, tick)", "«Lustre Synchronous»", ["Base clock stream", "Real & Bool signals"]],
          n2: ["Arrow & Pre Ops", "«0.0 -> pre(y)+dt*u»", ["Causal init operator", "Unit-delay memory"]],
          n3: ["Clock Sampling", "«y when tick»", ["Sub-clock stream ys", "Clock calculus check"]],
          n4: ["Clock Typechecker", "«Static Causality»", ["Zero algebraic cycle", "Memory-bounded"]],
          n5: ["Modelica Clocked", "«Synchronous DAE»", ["Sample(u, tick)", "Hard real-time C"]],
          e1: "init -> pre",
          e2: "when tick",
          e3: "verify clocks",
          e4: "clock align",
          e5: "export synchronous",
        },
        esterel: {
          n1: ["Inputs A, B, R", "«Esterel Reactive»", ["Pure signal events", "Deterministic tick"]],
          n2: ["Parallel [A || B]", "«Synchrony»", ["Await A & B barrier", "Instantaneous join"]],
          n3: ["Preemption each R", "«Strong Abort»", ["Reset on signal R", "Emit output O"]],
          n4: ["Constructive FSM", "«Cycle Analysis»", ["Zero causality loop", "3-state automaton"]],
          n5: ["Modelica StateGraph", "«Verified Control»", ["Deterministic step", "Safety proved"]],
          e1: "fork parallel",
          e2: "abort on R",
          e3: "build FSM",
          e4: "check causal",
          e5: "emit O",
        },
        sdl: {
          n1: ["SYSTEM WatchdogSys", "«ITU-T SDL-88»", ["Signals: Kick, Alarm", "Env boundary"]],
          n2: ["CHANNEL C_WD", "«Async FIFO»", ["WdBlock -> ENV", "Signal routing"]],
          n3: ["PROCESS Watchdog", "«EFSM State Armed»", ["DCL misses Integer", "INPUT Kick -> Armed"]],
          n4: ["EFSM Reachability", "«SDL Linter»", ["Deadlock-free check", "Unhandled signal QA"]],
          n5: ["SysML2 StateMachine", "«Protocol Export»", ["Async message trace", "Timer verified"]],
          e1: "route channel",
          e2: "dispatch signal",
          e3: "verify EFSM",
          e4: "state transition",
          e5: "export SysML2",
        },
        edif: {
          n1: ["cell TOP_RC", "«EDIF 2.0.0»", ["Ports: VIN, VOUT, GND", "Library MAIN_LIB"]],
          n2: ["Instances R1 & C1", "«RES & CAP Prims»", ["Series R1 (A->B)", "Shunt C1 (A->B)"]],
          n3: ["Joined Nets", "«N_IN, N_OUT, N_GND»", ["Topological netlist", "Zero floating pins"]],
          n4: ["Netlist Linter", "«Connectivity QA»", ["Pin direction check", "MNA matrix stamp"]],
          n5: ["SPICE / KiCad", "«Schematic Sync»", ["1st-order RC filter", "BOM & net export"]],
          e1: "instantiate",
          e2: "join nets",
          e3: "stamp MNA",
          e4: "verify pins",
          e5: "export SPICE",
        },
        gdsii: {
          n1: ["LIB CMOS_STDCELL", "«GDSII v600»", ["DBU = 1e-9 m (1 nm)", "User unit = 1e-3"]],
          n2: ["STR UNIT_RECT", "«BOUNDARY Layer 5»", ["500 x 250 nm rect", "Datatype 0"]],
          n3: ["Polygon Manifold", "«CAD B-Rep Lower»", ["Area = 0.125 um^2", "Closed CW ring"]],
          n4: ["DRC Geometry Check", "«Layer Rules»", ["Min width >= 180 nm", "Manhattan aligned"]],
          n5: ["STEP / CIF / Parasitic", "«IC Layout Bridge»", ["3D layer extrusion", "R/C extraction"]],
          e1: "read struct",
          e2: "build polygon",
          e3: "run DRC",
          e4: "extrude layer",
          e5: "export 3D/RC",
        },
        cif: {
          n1: ["DS 1 100/1", "«CIF 2.0 Symbol»", ["Layer CMF: 400x200", "Layer CAA: 300x120"]],
          n2: ["Transform Calls", "«C 1 MX T 1000 0»", ["Mirror X + translate", "90-deg rot (0, 1000)"]],
          n3: ["Flattened Polygons", "«2D Layer Stack»", ["3 cell instances", "Exact Manhattan boxes"]],
          n4: ["Overlap & DRC QA", "«Mask Verifier»", ["Layer alignment pass", "Zero self-overlap"]],
          n5: ["GDSII / SVG Mask", "«Lithography Export»", ["Clean mask output", "Parasitic cap est"]],
          e1: "define boxes",
          e2: "apply transforms",
          e3: "flatten cells",
          e4: "verify DRC",
          e5: "export GDSII",
        },
        mcnp: {
          n1: ["CSG Surfaces", "«MCNP6 Sphere»", ["1 SO 8.741 cm (HEU)", "2 SO 15.0 cm (H2O)"]],
          n2: ["Cells 1, 2, 3", "«Boolean Zones»", ["Cell 1: -1 (18.74 g/cc)", "Cell 2: 1 -2 (IMP:N=1)"]],
          n3: ["KCODE Criticality", "«Monte Carlo N»", ["1000 hist / 50 cyc", "M1 U-235, M2 H2O"]],
          n4: ["CSG & Tally Check", "«Volume & Material»", ["Zero lost particles", "k_eff ~ 1.000"]],
          n5: ["SCALE / OpenMC", "«Reactor Neutronics»", ["3D CSG geometry", "Fission source map"]],
          e1: "bound cells",
          e2: "assign mats",
          e3: "check CSG",
          e4: "run KCODE",
          e5: "k_eff benchmark",
        },
        melcor: {
          n1: ["CVH 'Primary' 100", "«MELCOR Volume»", ["P = 15.5 MPa, T = 580 K", "Vol = 50.0 m3"]],
          n2: ["FL 'BreakPath'", "«Flow Junction»", ["100 -> 200 (A=0.05 m2)", "Choked critical flow"]],
          n3: ["CVH 'Containment'", "«MELCOR Volume»", ["P = 0.1 MPa, T = 300 K", "Vol = 5000.0 m3"]],
          n4: ["Mass-Energy DAE", "«Two-Phase Balance»", ["Blowdown transient", "Pressurization rate"]],
          n5: ["RELAP5 / Modelica", "«Containment Twin»", ["Peak P <= design limit", "Transient CSV"]],
          e1: "blowdown flow",
          e2: "pressurize 200",
          e3: "lower CVH/FL",
          e4: "critical flow",
          e5: "safety margin",
        },
        scale: {
          n1: ["Initial Inventory", "«SCALE / ORIGEN»", ["i135 = 1.0e16 atoms", "Zero neutron flux"]],
          n2: ["Bateman Decay ODE", "«I-135 -> Xe-135»", ["t1/2(I)=6.57h", "t1/2(Xe)=9.14h"]],
          n3: ["Time Grid [1..24h]", "«Matrix Exponential»", ["CRAM / Padé solver", "Cs-135 daughter"]],
          n4: ["Nuclide Mass Audit", "«Atom Conservation»", ["Sum(N_i) conserved", "Activity Bq & Ci"]],
          n5: ["DAE / Safety Report", "«Decay Heat Curve»", ["Peak Xe at ~11 h", "Zero negative N_i"]],
          e1: "build Bateman",
          e2: "solve exp(A*t)",
          e3: "check balance",
          e4: "compute activity",
          e5: "decay curve",
        },
        sinda: {
          n1: ["Boundary Nodes -1,-4", "«SINDA Fixed Temp»", ["T1 = 500 K (hot)", "T4 = 300 K (sink)"]],
          n2: ["Diffusion Nodes 2,3", "«Thermal Cap»", ["C2 = C3 = 120 J/K", "Initial 400K, 350K"]],
          n3: ["Conductors 101,102", "«Linear + Rad»", ["G101 = 12.5 W/K", "G102 = -0.85 (T^4)"]],
          n4: ["Thermal Network DAE", "«Energy Balance»", ["C*dT/dt = sum(G*dT)", "Stefan-Boltzmann T^4"]],
          n5: ["Modelica HeatTransfer", "«Orbital Thermal»", ["Steady-state T2, T3", "Spacecraft margin"]],
          e1: "conduct heat",
          e2: "radiate T^4",
          e3: "stamp G-matrix",
          e4: "integrate ODE",
          e5: "export Modelica",
        },
        trasys: {
          n1: ["Disks D1 & D2", "«TRASYS Surfaces»", ["R = 1.0 m, sep = 1.0 m", "Active TOP / BOTTOM"]],
          n2: ["Shield Cylinder", "«Enclosure Zone»", ["R = 1.2 m, Node 3", "alpha=0.2, eps=0.9"]],
          n3: ["Monte Carlo / Gebhart", "«View Factor F_ij»", ["Analytical F12=0.382", "Reciprocity A1*F12"]],
          n4: ["Enclosure Closure", "«sum(F_ij) = 1.0»", ["RADK script-F matrix", "Zero energy leak"]],
          n5: ["SINDA Conductor Deck", "«Thermal Coupling»", ["Radiation conductors", "Orbital heat flux"]],
          e1: "ray trace",
          e2: "compute F_ij",
          e3: "verify closure",
          e4: "build RADK",
          e5: "export SINDA",
        },
        nec2: {
          n1: ["GW Wire Segment", "«NEC-2 Geometry»", ["31 segments, L=0.5m", "Radius a = 0.1 mm"]],
          n2: ["FR & EX Excitation", "«300 MHz Source»", ["Center segment 16", "V = 1.0 + j0.0 V"]],
          n3: ["EFIE MoM Matrix", "«Current Dist I(z)»", ["31x31 impedance Z", "Half-wave resonance"]],
          n4: ["RP Far-Field Sweep", "«Gain & VSWR»", ["Z_in ~ 73 + j42 Ohm", "D_max = 2.15 dBi"]],
          n5: ["Touchstone S11", "«RF Co-Design»", ["Return loss export", "Radiation pattern"]],
          e1: "excite seg 16",
          e2: "solve Z*I=V",
          e3: "integrate E_far",
          e4: "compute Z_in",
          e5: "export .s1p",
        },
        datcom: {
          n1: ["WGPLNF & NACA 0012", "«Digital DATCOM»", ["Span b=12m, c=1.0m", "Zero sweep/twist"]],
          n2: ["FLTCON Conditions", "«Mach 0.05, Alt 0»", ["Alpha = [-2..+6] deg", "Subsonic regime"]],
          n3: ["Aero Synthesis", "«Lift & Drag Polar»", ["CL_alpha ~ 5.6 /rad", "Induced drag CDi"]],
          n4: ["Stability Derivatives", "«CM_alpha & Pitch»", ["Static margin check", "Linear/nonlinear fit"]],
          n5: ["JSBSim / Modelica", "«Flight Aero Table»", ["6-DOF aero lookup", "Trim verified"]],
          e1: "build planform",
          e2: "compute CL/CD",
          e3: "extract derivs",
          e4: "check trim",
          e5: "export JSBSim",
        },
        cea: {
          n1: ["Reactants LH2 / LOX", "«NASA CEA»", ["O/F = 6.0, T = 20K/90K", "Pc = 200 bar"]],
          n2: ["Gibbs Minimization", "«Chamber Eq»", ["H2O, OH, H, O2 eq", "Tc ~ 3580 K, gamma"]],
          n3: ["Isentropic Nozzle", "«supar = 77.5»", ["Isp_vac ~ 452 s", "c* = 2320 m/s"]],
          n4: ["Transport Properties", "«Cp, Visc, Prandtl»", ["Frozen vs shifting eq", "Mass conservation"]],
          n5: ["ROCETS / Modelica", "«Propulsion Deck»", ["Thrust chamber data", "Cycle balance sync"]],
          e1: "minimize G",
          e2: "expand nozzle",
          e3: "mass balance",
          e4: "transport props",
          e5: "export ROCETS",
        },
        gams: {
          n1: ["Sets f, n & Params", "«GAMS Algebraic»", ["bread, milk, eggs", "cost = [2, 3, 4]"]],
          n2: ["Equation obj ..", "«LP Formulation»", ["z =e= sum(f, c*x)", "Positive var x(f)"]],
          n3: ["Simplex / IPM Solve", "«Minimize Cost»", ["Optimal x* & duals", "Zero infeasibility"]],
          n4: ["Index Bounds Check", "«Domain Linter»", ["Set coverage audit", "Unit consistency"]],
          n5: ["MPS / CPLEX Export", "«Solver Interchange»", ["Primal-dual gap=0", "Solution report"]],
          e1: "compile model",
          e2: "solve LP",
          e3: "check domain",
          e4: "dual sensitivity",
          e5: "export MPS",
        },
        mps: {
          n1: ["ROWS (COST, R09, R10)", "«IBM MPS Format»", ["N COST, E R09, E R10", "L X05 inequality"]],
          n2: ["COLUMNS Sparse A", "«X01, X02 Coeffs»", ["A[R09,X01] = 1.0", "c = [-0.4, -0.2]"]],
          n3: ["RHS & Bounds", "«b = [80, 40]»", ["Primal Simplex", "Optimal z* = -40.0"]],
          n4: ["Matrix Sparsity QA", "«MPS Validator»", ["Column order check", "Feasibility audit"]],
          n5: ["CPLEX LP / GAMS", "«LP Interchange»", ["Basis & shadow price", "Optimal tableau"]],
          e1: "build sparse A",
          e2: "solve simplex",
          e3: "verify cols",
          e4: "dual prices",
          e5: "export .lp",
        },
        "cplex-lp": {
          n1: ["MAX 20 ASTRO + 30 COSMO", "«CPLEX LP Objective»", ["2 decision variables", "Non-negative bounds"]],
          n2: ["SUBJECT TO Cuts", "«3 Linear Constraints»", ["ASTRO<=60, COSMO<=50", "ASTRO+2*COSMO<=120"]],
          n3: ["Simplex Vertex Solver", "«Optimal Corner»", ["ASTRO*=60, COSMO*=30", "Obj* = 2100.0"]],
          n4: ["Constraint Binding", "«Slack & Shadow»", ["ASTRO_CAP & LABOR", "Binding duals > 0"]],
          n5: ["MPS / Optimization", "«Verified Solution»", ["Convex polytope", "Exact optimum"]],
          e1: "intersect cuts",
          e2: "walk vertices",
          e3: "check slacks",
          e4: "compute duals",
          e5: "report optimum",
        },
        iges: {
          n1: ["Start & Global (S/G)", "«IGES 5.3 Header»", ["Units = MM (code 2)", "Tol = 1e-6, ModelScript"]],
          n2: ["Directory Entry 110", "«3D Line Entity»", ["Pointer -> P1", "Status 000000000"]],
          n3: ["Parameter Data (P)", "«(0,0,0)->(100,0,0)»", ["Exact 80-col cards", "T-record checksum"]],
          n4: ["CAD Geometry Lower", "«B-Rep Wire Edge»", ["Length = 100.0 mm", "Pointer integrity QA"]],
          n5: ["STEP AP242 / STL", "«CAD Exchange»", ["Lossless geometry", "Mesh / CAM ready"]],
          e1: "link D -> P",
          e2: "build B-Rep",
          e3: "verify cards",
          e4: "check tolerance",
          e5: "export STEP",
        },
        apt: {
          n1: ["PARTNO & P0, P1", "«ISO 4342 APT»", ["UNITS/MM, CUTTER/10", "P0=(0,0,25)"]],
          n2: ["Geometric Surfaces", "«LINE L1, CIRCLE C1»", ["L1 -> (80,15,-5)", "C1 center (80,35)"]],
          n3: ["Motion & Spindle", "«FROM/P0, GOTO/P1»", ["8000 RPM CLW", "FEDRAT 450 mm/min"]],
          n4: ["CLDATA Kinematix", "«Toolpath Verifier»", ["Cutter offset R=5mm", "Gouge & limit check"]],
          n5: ["ISO G-Code / STEP", "«5-Axis Post»", ["Collision-free path", "Cycle time est"]],
          e1: "define geom",
          e2: "gen CLDATA",
          e3: "offset cutter",
          e4: "check gouge",
          e5: "post G-Code",
        },
        lsdyna: {
          n1: ["*PART SteelBar", "«LS-DYNA Keyword»", ["PID=1, SECID=1, MID=1", "*SECTION_BEAM 1"]],
          n2: ["*MAT_ELASTIC", "«Steel Constitutive»", ["rho = 7850 kg/m3", "E = 210 GPa, nu=0.3"]],
          n3: ["Explicit Central Diff", "«*CONTROL_TERM»", ["t_end = 10.0 ms", "Wave speed c = 5172m/s"]],
          n4: ["Courant dt Limit", "«Stability Check»", ["dt <= L_elem / c", "Energy balance QA"]],
          n5: ["APDL / Modelica", "«Structural Modal»", ["Axial stress wave", "Impact force trace"]],
          e1: "bind material",
          e2: "step explicit",
          e3: "check Courant",
          e4: "wave propagation",
          e5: "stress history",
        },
        apdl: {
          n1: ["/PREP7 Parameters", "«ANSYS APDL»", ["B=0.05m, H=0.10m", "L=2.0m, P=5000 N"]],
          n2: ["ET 1 BEAM188", "«Timoshenko Beam»", ["EX = 210 GPa, PRXY=0.3", "SECTYPE RECT"]],
          n3: ["Euler-Bernoulli DAE", "«Static Deflection»", ["I = BH^3/12 = 4.17e-6", "Tip w = PL^3/3EI"]],
          n4: ["Mesh & BC Audit", "«Pre-Solve Lints»", ["Fix UX..ROTZ @ x=0", "Consistent SI units"]],
          n5: ["LS-DYNA / STEP", "«Structural Twin»", ["Tip delta = 15.2 mm", "Max sigma = 120 MPa"]],
          e1: "assign section",
          e2: "assemble K*u=F",
          e3: "check BCs",
          e4: "solve deflection",
          e5: "stress contour",
        },
        plot3d: {
          n1: ["2-Block Grid Header", "«NASA PLOT3D»", ["Block 1: 17 x 9 x 5", "Block 2: 9 x 9 x 5"]],
          n2: ["Reference Q State", "«Mach 0.82, Re 6.5M»", ["Alpha = 2.50 deg", "Compressible flow"]],
          n3: ["Curvilinear X,Y,Z", "«Structured Mesh»", ["1170 grid nodes", "Jacobian det(J) > 0"]],
          n4: ["Block Interface QA", "«Metric & Skewness»", ["Cell aspect ratio", "Zero negative vol"]],
          n5: ["CFD / ParaView", "«Aerodynamic Post»", ["Cp surface contour", "Shock capture"]],
          e1: "read blocks",
          e2: "compute metrics",
          e3: "check det(J)",
          e4: "map Q vector",
          e5: "surface Cp",
        },
        trnsys: {
          n1: ["SIMULATION 0..24h", "«TRNSYS 18 Deck»", ["dt = 0.5 hr", "TOLERANCES 1e-6"]],
          n2: ["UNIT 1 TYPE 4", "«Stratified Tank»", ["V = 0.50 m3, UA=1.8", "T_init = 60.0 C"]],
          n3: ["Thermal Balance ODE", "«Energy Storage»", ["m*cp*dT/dt = Q_loss", "Amb T = 20.0 C"]],
          n4: ["Convergence Loop", "«LIMITS 30 30 30»", ["Successive subst", "Mass/energy check"]],
          n5: ["EnergyPlus / Modelica", "«Building Twin»", ["24h tank decay", "Load fraction KPI"]],
          e1: "step inputs",
          e2: "integrate tank",
          e3: "check tol",
          e4: "energy balance",
          e5: "export Modelica",
        },
        doe2: {
          n1: ["MATERIALS BRICK/INSUL", "«DOE-2 BDL»", ["Brick k=1.311 W/mK", "Insul R=2.50 m2K/W"]],
          n2: ["EXT_WALL LAYERS", "«Composite Stack»", ["Brick + Insul + Gypsum", "Total R = 2.68 m2K/W"]],
          n3: ["Conduction Transfer", "«CTF Response»", ["U-value = 0.35 W/m2K", "Thermal mass lag"]],
          n4: ["ASHRAE 90.1 Audit", "«Envelope Check»", ["Layer order verified", "SI unit parity"]],
          n5: ["EnergyPlus IDF", "«Whole-Building Sim»", ["Peak cooling load", "Annual kWh/m2"]],
          e1: "stack layers",
          e2: "compute U-val",
          e3: "verify ASHRAE",
          e4: "CTF coefficients",
          e5: "export IDF",
        },
        chemkin: {
          n1: ["ELEMENTS & SPECIES", "«CHEMKIN II»", ["H, O, N elements", "8 reactive species"]],
          n2: ["Arrhenius Reactions", "«H+O2 <=> O+OH»", ["A=1.915e14, b=0, Ea=16.4k", "Third-body M eff"]],
          n3: ["Stiff Chemical ODE", "«CVODE Jacobian»", ["dY_k/dt = W_k * omega", "Ignition delay tau"]],
          n4: ["Elemental Balance", "«Stoichiometry QA»", ["Atom conservation", "Troe falloff valid"]],
          n5: ["Cantera / Modelica", "«Combustion Twin»", ["Laminar flame speed", "Adiabatic flame T"]],
          e1: "build rate law",
          e2: "integrate stiff",
          e3: "check atoms",
          e4: "falloff curve",
          e5: "export Cantera",
        },
        molfile: {
          n1: ["Counts Line (5, 4)", "«MDL Molfile V2000»", ["5 Heavy Atoms (C, O)", "4 Covalent Bonds"]],
          n2: ["Atom Block 2D", "«Cartesian (x, y)»", ["Ester C=O & C-O", "Carboxyl backbone"]],
          n3: ["Bond Topology Matrix", "«Single & Double»", ["Bond (2,4) order = 2", "Bond (1,5) order = 2"]],
          n4: ["Valence & Ring QA", "«Chemical Linter»", ["Octet rule satisfied", "Exact mass 180.16"]],
          n5: ["SMILES / Gaussian", "«Cheminformatics»", ["3D conformer opt", "QSAR descriptors"]],
          e1: "parse atoms",
          e2: "link bonds",
          e3: "check valence",
          e4: "aromaticity",
          e5: "export SMILES",
        },
        gaussian: {
          n1: ["#p B3LYP/6-31G(d)", "«Gaussian Route»", ["DFT Hybrid functional", "Harmonic freq job"]],
          n2: ["Z-Matrix Geometry", "«H2O (0, 1) Singlet»", ["r(O-H) = 0.9572 A", "theta(H-O-H)=104.52"]],
          n3: ["SCF & Hessian", "«Normal Modes»", ["3N-6 = 3 vibrations", "Bend + Sym/Asym Str"]],
          n4: ["Thermochemistry", "«ZPE & Enthalpy»", ["Zero imaginary freq", "Delta-G @ 298.15 K"]],
          n5: ["CHEMKIN / Cantera", "«Ab-Initio Kinetics»", ["NASA 7-term poly", "Partition functions"]],
          e1: "build basis",
          e2: "converge SCF",
          e3: "diagonalize H",
          e4: "verify minima",
          e5: "export NASA7",
        },
        "ieee-cdf": {
          n1: ["BUS 1..3 (230 kV)", "«IEEE CDF Card»", ["1 SLACK, 2 GEN, 3 LOAD", "Sbase = 100 MVA"]],
          n2: ["BRANCH 1-2 & 2-3", "«Pi Equivalent»", ["Z12 = 0.01+j0.08 pu", "Z23 = 0.02+j0.12 pu"]],
          n3: ["AC Power Flow", "«Newton-Raphson»", ["V3 = 0.981 pu", "Slack P = 41.2 MW"]],
          n4: ["Y-Bus Singularity QA", "«CDF Validator»", ["Card column check", "Q-limits verified"]],
          n5: ["PSS/E .raw / CGMES", "«Grid Interop»", ["Bus voltage profile", "Branch MVA loading"]],
          e1: "stamp Y-bus",
          e2: "solve AC NR",
          e3: "audit cards",
          e4: "check Q-lims",
          e5: "export .raw",
        },
        hec1: {
          n1: ["SUBBASIN_1 (12.4 mi2)", "«USACE HEC-1»", ["SCS CN = 74.0", "dt = 15 min (96 steps)"]],
          n2: ["Clark Unit Hydro", "«TC=2.4h, R=1.8h»", ["Excess rainfall -> Q", "Time-area histogram"]],
          n3: ["CHANNEL_1 Routing", "«Muskingum 3-Reach»", ["K = 1.5 hr, X = 0.22", "Peak attenuation"]],
          n4: ["Mass Conservation", "«Runoff Volume QA»", ["V_out = V_excess", "Courant stability"]],
          n5: ["HEC-HMS / SWMM", "«Flood Hydrograph»", ["Peak Q & time-to-pk", "100-yr flood stage"]],
          e1: "compute excess",
          e2: "route Muskingum",
          e3: "check volume",
          e4: "convolve UH",
          e5: "flood hydrograph",
        },
        hec2: {
          n1: ["Flow Q = 150 cfs", "«USACE HEC-2»", ["Start WSEL = 105.0 ft", "Manning n = 0.030"]],
          n2: ["Cross-Sections X1/GR", "«Stn 100 & 200»", ["30 ft top width", "500 ft reach length"]],
          n3: ["Standard Step ODE", "«1D Energy Eq»", ["Friction slope S_f", "Contraction/exp loss"]],
          n4: ["Froude Regime Check", "«Subcritical Fr<1»", ["Critical depth y_c", "Zero dry-bed error"]],
          n5: ["HEC-RAS / SWMM", "«Floodplain Map»", ["WSEL profile table", "Bridge clearance"]],
          e1: "build stations",
          e2: "step energy",
          e3: "check Froude",
          e4: "solve Manning",
          e5: "export profile",
        },
        segy: {
          n1: ["3200-Byte Text Hdr", "«SEG-Y Rev 2»", ["NS-2D-042 survey", "dt = 2000 us (2 ms)"]],
          n2: ["Binary & Trace Hdr", "«IBM 32-bit Float»", ["1500 samples/trace", "CDP 1001..2450"]],
          n3: ["NMO & Velocity", "«Kirchhoff PSTM»", ["Offset 150..3200 m", "v_water = 1495 m/s"]],
          n4: ["IEEE <-> IBM Codec", "«Bit-Exact Audit»", ["Rel err < 1e-6", "Byte-order BE check"]],
          n5: ["ECLIPSE Horizon", "«Subsurface Twin»", ["Picked reflectors", "Reservoir top depth"]],
          e1: "decode EBCDIC",
          e2: "convert IBM float",
          e3: "verify header",
          e4: "stack CMP",
          e5: "map horizon",
        },
        fits: {
          n1: ["Primary HDU Header", "«FITS 4.0 Standard»", ["BITPIX=16, 2048x2048", "TRAPPIST-1 / JWST"]],
          n2: ["80-Byte Keyword Cards", "«BSCALE / BZERO»", ["Physical = m*raw + b", "WCS sky projection"]],
          n3: ["Image & Binary Ext", "«2D CCD Array»", ["4.19M pixel aperture", "Flux calibration"]],
          n4: ["Header Checksum QA", "«FITS Validator»", ["Mandatory keywords", "END card alignment"]],
          n5: ["Light Curve / SED", "«Astrophysics DAE»", ["Transit depth ppm", "Photometry export"]],
          e1: "parse HDU",
          e2: "apply BSCALE",
          e3: "audit 80-col",
          e4: "WCS transform",
          e5: "extract flux",
        },
        netcdf: {
          n1: ["Dimensions lat, lon", "«NetCDF Classic CDL»", ["lat = 2, lon = 3", "Unlimited time opt"]],
          n2: ["Variables & Attrs", "«CF-1.8 Metadata»", ["lat, lon, temp(lat,lon)", "units = 'kelvin'"]],
          n3: ["2D Thermal Slab", "«[293.8 .. 296.0] K»", ["Row-major array", "Coordinate bounds"]],
          n4: ["CF Convention Lint", "«Schema Checker»", ["Valid units check", "Shape match verified"]],
          n5: ["GRIB / HDF4 / CFD", "«Climate Boundary»", ["2D raster field", "Interpolated BCs"]],
          e1: "bind dims",
          e2: "validate CF",
          e3: "check shapes",
          e4: "slice array",
          e5: "export field",
        },
        "nasa-cdf": {
          n1: ["#header MMS1 FGM", "«NASA CDF 3.8.0»", ["NETWORK encoding", "ROW_MAJOR single"]],
          n2: ["Global Attributes", "«Space Physics»", ["Project = MMS", "Magnetospheric burst"]],
          n3: ["zVariables & Epoch", "«TT2000 + B_GSE[3]»", ["REAL4 3-vector", "Nanosecond Epoch"]],
          n4: ["ISTP Metadata Lint", "«Schema Validator»", ["Record variance T/T", "Pad value check"]],
          n5: ["Time-Series / Orbit", "«Space Weather DAE»", ["|B| field magnitude", "CCSDS orbit sync"]],
          e1: "parse skeleton",
          e2: "bind zVars",
          e3: "check ISTP",
          e4: "align TT2000",
          e5: "vector plot",
        },
        grib: {
          n1: ["PDS Section 1", "«WMO GRIB Ed. 1»", ["Center 7 (NCEP)", "Param HGT @ 500 hPa"]],
          n2: ["GDS Grid Def", "«Regular Lat/Lon»", ["ni=3 x nj=2 grid", "40N..42N, 100W..98W"]],
          n3: ["BDS Packed Field", "«Decimal Scale 0»", ["Bit-packed floats", "500 hPa geopotential"]],
          n4: ["WMO Table Lookup", "«GRIB Validator»", ["ISO timestamp valid", "Grid stride match"]],
          n5: ["NetCDF / EnergyPlus", "«Weather Forcing»", ["Isobaric height map", "NWP boundary grid"]],
          e1: "decode PDS",
          e2: "unpack BDS",
          e3: "verify GDS",
          e4: "regrid lat/lon",
          e5: "export NetCDF",
        },
        bufr: {
          n1: ["Section 1 Header", "«WMO BUFR Ed. 4»", ["Centre 7, Cat 2", "2026-07-01 12:00 UTC"]],
          n2: ["Section 3 Descriptors", "«Table B FXY Codes»", ["007004 P, 012101 T", "011001/2 Wind vector"]],
          n3: ["Sounding Subset", "«SONDE_KOAK»", ["P=500 hPa, T=258.4 K", "Wind 275 deg @ 24.5m/s"]],
          n4: ["Bit-Stream Unpack", "«Table B/D Check»", ["Scale & ref offset", "Units SI normalized"]],
          n5: ["Skew-T / GRIB", "«Upper-Air Assim»", ["Atmospheric profile", "NWP obs ingest"]],
          e1: "resolve FXY",
          e2: "unpack subset",
          e3: "check Table B",
          e4: "apply scale",
          e5: "sounding profile",
        },
        "usgs-dem": {
          n1: ["Type-A Header", "«USGS 7.5-Min DEM»", ["SIERRA RIDGE CA", "30m x 30m UTM grid"]],
          n2: ["Type-B Profiles", "«Elevation Columns»", ["Prof 1: 1240..1265 m", "Prof 2: 1242..1272 m"]],
          n3: ["Terrain Surface", "«Bilinear Mesh»", ["UTM Zone 11N", "Slope & aspect grad"]],
          n4: ["Datum & Void QA", "«DEM Validator»", ["Min/max elevation", "Grid spacing parity"]],
          n5: ["HEC-HMS / STL Mesh", "«Watershed Terrain»", ["Catchment delineation", "3D topo export"]],
          e1: "parse profiles",
          e2: "build heightmap",
          e3: "verify bounds",
          e4: "compute slope",
          e5: "export mesh",
        },
        hdf4: {
          n1: ["HDF4 TerraSurface", "«NCSA HDF4 v4.2»", ["Producer = NASA", "MODIS EOS schema"]],
          n2: ["SDS LST (REF=10)", "«2x2 FLOAT32 Grid»", ["scale = 0.02, off=250", "[270.0 .. 276.0] K"]],
          n3: ["SDS Emissivity", "«2x2 Dimless»", ["[0.98, 0.97, 0.96]", "Band 31/32 ratio"]],
          n4: ["Calibration DAE", "«Scale-Offset Check»", ["y = scale*x + offset", "Dim parity lat/lon"]],
          n5: ["NetCDF / Thermal", "«Surface Radiance»", ["Land surface temp", "Albedo & flux map"]],
          e1: "index SDS",
          e2: "calibrate K",
          e3: "check dims",
          e4: "couple emis",
          e5: "export NetCDF",
        },
        arinc429: {
          n1: ["BUS FLIGHT_DECK_1", "«ARINC 429 High-Spd»", ["100 kbps bipolar RZ", "32-bit word framing"]],
          n2: ["Label 203 & 205", "«BNR Octal Labels»", ["Alt 0..131072 ft @20Hz", "Mach 0..4.096 @ 20Hz"]],
          n3: ["Label 206 Airspeed", "«0..1024 kt BNR»", ["Res = 0.00390625 kt", "Odd parity bit 32"]],
          n4: ["Bus Schedule Lint", "«Bandwidth & Parity»", ["Bus load < 15%", "SSM & SDI bit checks"]],
          n5: ["SysML2 / Modelica", "«Avionics HIL Bus»", ["Real-time word pack", "Flight display sync"]],
          e1: "encode BNR",
          e2: "schedule 20Hz",
          e3: "check parity",
          e4: "verify range",
          e5: "avionics HIL",
        },
        nmea0183: {
          n1: ["$GPGGA Fix", "«NMEA 0183 / IEC 61162»", ["48°07.038'N, 11°31'E", "8 Sats, HDOP 0.9"]],
          n2: ["$GPRMC & $GPVTG", "«Track & Velocity»", ["SOG = 22.4 kt (41.5kph)", "COG = 084.4 deg True"]],
          n3: ["XOR Checksum *XX", "«Frame Integrity»", ["*47, *6A, *4C valid", "Geoid sep = 46.9 m"]],
          n4: ["WGS84 Kinematics", "«ECEF / ENU DAE»", ["Lat/Lon -> meters", "Velocity vector"]],
          n5: ["SIMA / OpenDRIVE", "«Marine Trajectory»", ["Vessel track plot", "Autopilot heading"]],
          e1: "parse GGA/RMC",
          e2: "verify XOR",
          e3: "project ENU",
          e4: "filter track",
          e5: "export track",
        },
        rinex: {
          n1: ["RINEX v2.11 Header", "«GPS Observation»", ["ROOF_STATION_01", "Approx XYZ [m]"]],
          n2: ["Observables L1/L2", "«Phase & Code»", ["C1 = 21483912.11 m", "P2 = 21483915.84 m"]],
          n3: ["Epoch 2026-06-15", "«Sats G07 & G14»", ["Cycle slip L1/L2", "Ionosphere-free LC"]],
          n4: ["Pseudorange DAE", "«WLS / Kalman PVT»", ["Clock bias dt_r", "PDOP geometry"]],
          n5: ["NMEA / CCSDS", "«Position Solution»", ["Sub-meter pseudorange", "Carrier phase PPP"]],
          e1: "parse epochs",
          e2: "form LC combo",
          e3: "check SNR",
          e4: "solve PVT",
          e5: "export solution",
        },
        irig106: {
          n1: ["TMATS Header G\\PN", "«IRIG 106 Ch. 9»", ["FLIGHT_TEST_01", "PCM_MAIN @ 256 kbps"]],
          n2: ["Minor Frame P-1", "«16-bit / 256 words»", ["4 minor frames/major", "Sync FE6B2840 (32-b)"]],
          n3: ["Measurand D-1", "«ACCEL_Z Word 1»", ["7-bit word mask", "Commutation map"]],
          n4: ["Frame Sync & Bitrate", "«TMATS Linter»", ["256*16*rate budget", "Zero word collision"]],
          n5: ["CSV / Modelica HIL", "«Decommutated Trace»", ["Channel engineering", "Flight test replay"]],
          e1: "define PCM",
          e2: "map word slot",
          e3: "check bitrate",
          e4: "verify sync",
          e5: "decommutate",
        },
        endf6: {
          n1: ["MAT 9228 (U-235)", "«ENDF-6 Standard»", ["AWI = 233.025", "BNL ENDF/B-VIII.1"]],
          n2: ["MF=3, MT=18", "«Fission Cross-Sec»", ["E = 0.0253 eV: 585.1 b", "E = 2.0 MeV: 1.28 b"]],
          n3: ["TAB1 Interpolation", "«Lin-Lin (INT=2)»", ["3 energy-sigma pairs", "Thermal to fast"]],
          n4: ["80-Col Format Audit", "«MAT/MF/MT/NS»", ["Sequence numbers QA", "Positivity sigma > 0"]],
          n5: ["MCNP / SCALE", "«ACE Group Constant»", ["Multigroup collapse", "Reactor physics"]],
          e1: "parse MF3/MT18",
          e2: "interp TAB1",
          e3: "audit columns",
          e4: "group collapse",
          e5: "export MCNP",
        },
        "jcamp-dx": {
          n1: ["##TITLE & ##JCAMP-DX", "«JCAMP-DX v4.24»", ["INFRARED SPECTRUM", "1/CM vs ABSORBANCE"]],
          n2: ["AFFN / ASDF Table", "«1750 -> 1690 cm^-1»", ["7 spectral points", "YFACTOR = 0.01"]],
          n3: ["Peak Detection", "«Carbonyl C=O Band»", ["Max A=0.95 @ 1720", "FWHM ~ 22 cm^-1"]],
          n4: ["Spectral Checksum", "«NPOINTS & Bounds»", ["FIRSTX/LASTX parity", "Monotonic X step"]],
          n5: ["Gaussian / Molfile", "«IR Band Assignment»", ["Calc vs exp freq", "Functional group ID"]],
          e1: "unpack XYDATA",
          e2: "scale YFACTOR",
          e3: "check NPOINTS",
          e4: "find peaks",
          e5: "match functional",
        },
        "iucr-cif": {
          n1: ["_cell_length_a/b/c", "«IUCr CIF Lattice»", ["a=b=c = 5.4309 A", "alpha=beta=gamma=90"]],
          n2: ["Space Group F d -3 m", "«Cubic Diamond»", ["Symmetry #227", "8 Si atoms / cell"]],
          n3: ["loop_ _atom_site", "«Fractional Coords»", ["Si1 (0, 0, 0)", "Bond d = 2.352 A"]],
          n4: ["Symmetry & CIF Lint", "«Crystallography QA»", ["Duplicate tag check", "Volume = 160.18 A^3"]],
          n5: ["Gaussian / STL Cell", "«3D Crystal Lattice»", ["Bravais lattice", "XRD powder pattern"]],
          e1: "build metric",
          e2: "apply sym ops",
          e3: "lint CIF tags",
          e4: "compute XRD",
          e5: "3D crystal cell",
        },
        ihex: {
          n1: ["Rec 04 (0x0800)", "«Intel HEX 32-Bit»", ["Upper base 0x08000000", "STM32 Cortex-M Flash"]],
          n2: ["Rec 00 Data Payload", "«Vector Table»", ["SP = 0x20002000", "Reset = 0x080001D1"]],
          n3: ["Rec 05 & 01 EOF", "«Start Linear Addr»", ["Entry 0x080001D1", ":00000001FF EOF"]],
          n4: ["Two's-Comp CRC", "«Per-Line Checksum»", ["sum(bytes) & 0xFF == 0", "Zero overlap ranges"]],
          n5: ["SREC / ELF Image", "«Firmware Segment»", ["32-byte flash image", "Boot vector valid"]],
          e1: "set base addr",
          e2: "decode bytes",
          e3: "verify CRC",
          e4: "map segments",
          e5: "export SREC",
        },
        srec: {
          n1: ["S0 Header Record", "«Motorola S-Record»", ["ECU_BOOT.S19", "16-bit S1 addressing"]],
          n2: ["S1 Firmware Blocks", "«0x0000 .. 0x001F»", ["2x16 byte payloads", "ECU reset vectors"]],
          n3: ["S5 Count & S9 End", "«Record Count = 2»", ["Start addr 0x0000", "One's-comp checksum"]],
          n4: ["Checksum & Count QA", "«S-Record Verifier»", ["~sum(len+addr+data)", "S5 count match = 2"]],
          n5: ["Intel HEX / Flash", "«ECU Binary Map»", ["Contiguous 32 B", "Bootloader verified"]],
          e1: "parse header",
          e2: "load payload",
          e3: "verify 1s-comp",
          e4: "check S5 count",
          e5: "export HEX",
        },
        jedec: {
          n1: ["QP20 & QF2048", "«JEDEC JESD3-C»", ["20-pin PAL16L8", "2048 total fuses"]],
          n2: ["L0000 & L0032 Rows", "«AND-OR Fuse Map»", ["F0 default = 0", "Product term array"]],
          n3: ["C1A4F Checksum", "«16-Bit Fuse CRC»", ["STX..ETX framing", "Transmission CRC"]],
          n4: ["Fuse Bounds Linter", "«JESD3 Validator»", ["Address < QF2048", "Parity & bit-width"]],
          n5: ["Verilog / VHDL", "«PLD Logic Recovery»", ["Boolean SOP eqs", "Address decoder"]],
          e1: "init QF2048",
          e2: "program rows",
          e3: "verify C1A4F",
          e4: "extract SOP",
          e5: "export RTL",
        },
        asn1: {
          n1: ["GooseMini Module", "«ASN.1 X.680»", ["IMPLICIT TAGS", "IEC 61850 GOOSE PDU"]],
          n2: ["GooseHeader SEQ", "«Typed Fields»", ["gocbRef (1..64 chars)", "stNum, sqNum uint32"]],
          n3: ["Flags & Revision", "«BOOLEAN / INT»", ["simulation, confRev", "needsCommission"]],
          n4: ["BER / DER Codec", "«TLV Wire Encoder»", ["Tag-Length-Value", "Size bounds check"]],
          n5: ["IEC 61850 SCL", "«Substation Comms»", ["Sub-4 ms trip frame", "Wire-format audit"]],
          e1: "compile ASN.1",
          e2: "check bounds",
          e3: "encode BER TLV",
          e4: "decode PDU",
          e5: "bind SCL GOOSE",
        },
        "asam-osi": {
          n1: ["GroundTruth Frame", "«ASAM OSI 3.5»", ["Host vehicle ID 1", "MovingObject list"]],
          n2: ["OSI Proto / JSON", "«ISO 8859/8855»", ["Monotonic timestamp", "Finite kinematics"]],
          n3: ["DAE Kinematic State", "«Arena Lowering»", ["Position & velocity", "Lane offset bounds"]],
          n4: ["OpenSCENARIO Sync", "«XOSC Trajectory»", ["Actor maneuvers", "TTC / RSS envelope"]],
          n5: ["AV Safety Report", "«Verified Stream»", ["Zero lint errors", "XOSC exported"]],
          e1: "parse OSI",
          e2: "check ISO rules",
          e3: "lower DAE",
          e4: "project XOSC",
          e5: "verify safety",
        },
        "can-dbc": {
          n1: ["PowertrainBus.dbc", "«Vector CAN / FD»", ["VCU, Inverter, BMS", "BO_ 256 / BO_ 512"]],
          n2: ["Signal Bit Matrix", "«Intel / Motorola»", ["TargetTorque_Nm", "DCBusVoltage_V"]],
          n3: ["Bit & DLC Linter", "«Frame Integrity»", ["Zero bit overlaps", "DLC <= 8 / 64 B"]],
          n4: ["AUTOSAR / Modelica", "«Cross-Projection»", ["ARXML system spec", "Bus connectors"]],
          n5: ["DAE Signal Bindings", "«HIL Ready»", ["Physical scaling", "Simulation verified"]],
          e1: "parse DBC",
          e2: "check bit layout",
          e3: "pack/unpack",
          e4: "export ARXML/MO",
          e5: "lower to DAE",
        },
        mcap: {
          n1: ["AutonomyDriveLog", "«MCAP Container»", ["ros2msg schemas", "/ego/odom, /ego/imu"]],
          n2: ["CDR Decoder", "«ROS 2 Payload»", ["Chunk index scan", "Monotonic log time"]],
          n3: ["STL Safety Monitor", "«Temporal Logic»", ["speed <= 35.0 m/s", "ttc_front >= 1.5 s"]],
          n4: ["OpenSCENARIO Link", "«Scenario Replay»", ["Extracted trajectory", "Entity timelines"]],
          n5: ["Verified Drive Trace", "«DAE & Report»", ["Zero framing errors", "STL satisfied"]],
          e1: "read MCAP",
          e2: "decode CDR",
          e3: "evaluate STL",
          e4: "extract XOSC",
          e5: "lower trace",
        },
        mdf4: {
          n1: ["DynoSweep.mf4", "«ASAM MDF 4.1»", ["ID/HD/DG/CG/CN", "Powertrain_100Hz"]],
          n2: ["CAN Frame Decoder", "«PowertrainBus.dbc»", ["CAN_ID & DLC", "Physical units"]],
          n3: ["MDF4 Block Linter", "«Timebase Audit»", ["Monotonic Time_s", "Valid conversions"]],
          n4: ["STL & Signal Audit", "«Bounds Monitor»", ["PackTemp_C limits", "PhaseCurrent_A"]],
          n5: ["DAE State Table", "«Calibration Ready»", ["Float64 signals", "Verified export"]],
          e1: "parse blocks",
          e2: "decode CAN",
          e3: "lint timebase",
          e4: "check STL",
          e5: "lower to DAE",
        },
        dexpi: {
          n1: ["PlantModel Unit_100", "«DEXPI / Proteus»", ["P-101 CentrifugalPump", "R-101 ChemicalReactor"]],
          n2: ["Piping 100-P-001-A", "«DN80 Segment»", ["NZ_P101_D -> NZ_R101_IN", "DesignFlow = 25 m3/h"]],
          n3: ["DEXPI Linter", "«M8901–M8908 QA»", ["Tag & ID uniqueness", "Nozzle connectivity"]],
          n4: ["Hydraulic DAE", "«DAEBuilder Arena»", ["P_<tag>, Q_<seg>, V_<tag>", "Darcy-Weisbach drop"]],
          n5: ["DWSIM / ISA-5.1 SVG", "«Process Bridge»", ["dexpiToDwsimFlowsheet", "buildDexpiPidDiagram"]],
          e1: "parse P&ID",
          e2: "connect nozzles",
          e3: "lint topology",
          e4: "lower flow DAE",
          e5: "export SVG/DWSIM",
        },
        batchml: {
          n1: ["MR_Polymer_01", "«ISA-88 BatchML»", ["Product PolyesterResin", "TargetTempC = 85.0"]],
          n2: ["EquipmentRequirement", "«ER_REACTOR_1»", ["JacketedReactor", "Volume >= 10"]],
          n3: ["ProcedureLogic FSM", "«Begin -> Charge -> React»", ["Reachability M8953", "Transition guards"]],
          n4: ["ArenaStateMachine", "«DAEBuilder Lower»", ["step_<id>_active flags", "phase_time dwell ODE"]],
          n5: ["21 CFR Part 11", "«GxP Batch Dossier»", ["validateBatchRecipe", "Ed25519 attestation"]],
          e1: "parse recipe",
          e2: "bind equipment",
          e3: "check reachability",
          e4: "lower FSM DAE",
          e5: "GxP dossier",
        },
        pharmml: {
          n1: ["Variability & Param", "«PharmML 0.8.1»", ["KA=1.2, CL=5.0, V=40", "indiv RandomVariable"]],
          n2: ["StructuralModel ODE", "«OneCompOralPK»", ["dAd/dt = -KA*Ad", "dAc/dt = KA*Ad-(CL/V)*Ac"]],
          n3: ["PK/PD Linter", "«M9401–M9407 QA»", ["CL/V > 0 positivity", "Symbol ref closure"]],
          n4: ["Compartmental DAE", "«DAEBuilder Arena»", ["DerivativeVariable", "Observation outputs"]],
          n5: ["NLME / Virtual Pop", "«QSP Simulation»", ["fitNlmePopulation", "CVODE / WebGPU sweep"]],
          e1: "parse NLME",
          e2: "link parameters",
          e3: "check bounds",
          e4: "lower PK ODEs",
          e5: "simulate cohort",
        },
        lammps: {
          n1: ["FCC LJ Box (10x10x10)", "«LAMMPS .in Script»", ["units lj, atom_style", "mass 1 = 1.0"]],
          n2: ["Pair Style lj/cut 2.5", "«Force Field»", ["eps=1.0, sig=1.0", "pair_coeff 1 1"]],
          n3: ["NVT Fix & Timestep", "«dt = 0.005 tau»", ["fix 1 all nvt 1.44", "M9501–M9507 Linter"]],
          n4: ["Thermodynamic DAE", "«Ensemble Observables»", ["T, P, E_kin, E_pot", "Thermostat relaxation"]],
          n5: ["Velocity-Verlet", "«MD Trajectory»", ["runLammpsLjStep", "Energy drift check"]],
          e1: "init lattice",
          e2: "bind potential",
          e3: "lint dt & fix",
          e4: "lower observables",
          e5: "step Verlet",
        },
        dwsim: {
          n1: ["FEED-1 & SteamTables", "«DWSIM XML»", ["T=298.15 K, P=101.3 kPa", "Water flow = 2.5 kg/s"]],
          n2: ["PreHeater HX-101", "«Unit Operation»", ["dP = 5000 Pa", "Energy stream Q-101"]],
          n3: ["Flowsheet Linter", "«M9601–M9608 QA»", ["PropertyPkg lookup", "Stream T/P/flow checks"]],
          n4: ["Mass & Energy DAE", "«DAEBuilder Arena»", ["Material & enthalpy eqs", "solvePTFlash coupling"]],
          n5: ["DEXPI P&ID Bridge", "«Bidirectional Sync»", ["dwsimToDexpiPlant", "Sequential-modular"]],
          e1: "parse streams",
          e2: "route unit ops",
          e3: "lint thermo",
          e4: "lower balance DAE",
          e5: "bridge DEXPI",
        },
        ifc: {
          n1: ["IFC4 STEP Part-21", "«ISO 16739 BIM»", ["Project -> Site -> Building", "Storeys & SweptSolid Spaces"]],
          n2: ["Spatial & MEP Graph", "«IfcRelAggregates»", ["Placements & Pset_*/Qto_*", "3D B-Rep geometry tree"]],
          n3: ["BIM / IDS / Code QA", "«Linter & Z3 Verify»", ["Schema & IDS XML checks", "Clash & egress compliance"]],
          n4: ["Thermal Zone DAE", "«DAEBuilder Arena»", ["Envelope U-value & capacitance", "Multi-zone HVAC ODEs"]],
          n5: ["Floorplan / USD / FEA", "«Polyglot Export»", ["2D SVG storey slices", "3D USD / BCF / EnergyPlus"]],
          e1: "parse STEP-21",
          e2: "build spatial tree",
          e3: "lint & verify",
          e4: "lower thermal DAE",
          e5: "export SVG/USD",
        },
        thermoml: {
          n1: ["DataReport (v2.0)", "«IUPAC ThermoML»", ["Water + Ethanol", "InChIKey indexed"]],
          n2: ["PureOrMixtureData", "«T, P, x1 -> rho»", ["T=298.15K, P=101.3kPa", "rho = 935.2 kg/m3"]],
          n3: ["ThermoML Linter", "«M9651–M9658 QA»", ["Mole fraction sum = 1", "Compound RegNum check"]],
          n4: ["Observable DAE", "«DAEBuilder Lower»", ["Property variables", "95% uncertainty bounds"]],
          n5: ["EOS Calibration", "«PR / PC-SAFT Fit»", ["NIST TRC validation", "Flash benchmark"]],
          e1: "index compounds",
          e2: "extract points",
          e3: "lint mole frac",
          e4: "lower data DAE",
          e5: "calibrate EOS",
        },
        gromacs: {
          n1: ["NPT Run (.mdp/.top)", "«GROMACS MD»", ["integrator=md, dt=2fs", "50,000 steps (100 ps)"]],
          n2: ["PME & Constraints", "«Interactions»", ["coulombtype = PME", "rcoulomb = 1.0 nm"]],
          n3: ["V-rescale & P-R", "«Thermostat/Barostat»", ["ref_t = 300 K", "ref_p = 1.0 bar"]],
          n4: ["GROMACS Linter", "«M9601–M9608 QA»", ["dt <= 0.004 ps check", "tc-grps parity audit"]],
          n5: ["Ensemble DAE", "«DAEBuilder Arena»", ["T, P, E_kin, E_pot", "Relaxation ODEs"]],
          e1: "parse mdp/top",
          e2: "bind PME/groups",
          e3: "lint stability",
          e4: "couple bath ODEs",
          e5: "lower observables",
        },
        mmcif: {
          n1: ["data_1DEMO Header", "«PDBx / mmCIF»", ["_entity: Alanine Dipeptide", "_struct_asym: Chain A"]],
          n2: ["_atom_site loop_", "«3D Coordinates»", ["Cartn_x/y/z [Angstrom]", "ALA 1, GLY 2 residues"]],
          n3: ["Loop & Ref Linter", "«M9701–M9707 QA»", ["Column multiple check", "Entity/chain refs"]],
          n4: ["Structural DAE", "«DAEBuilder Arena»", ["Center-of-mass (com)", "Radius of gyration Rg"]],
          n5: ["PDB / OpenSCAD", "«Macromolecular Twin»", ["B-factor profile", "3D ribbon export"]],
          e1: "parse loops",
          e2: "index chains",
          e3: "lint coords/refs",
          e4: "compute Rg & COM",
          e5: "lower structural",
        },
        inchi: {
          n1: ["InChI=1S/C2H6O/...", "«IUPAC InChI»", ["Ethanol & Ammonium", "InChIKey SHA-256"]],
          n2: ["SMARTS / SMIRKS", "«Substructure & Rxn»", ["Benzene ring query", "AmideCoupling A>>B"]],
          n3: ["Atom/Charge Linter", "«M9601–M9608 QA»", ["Bracket/ring balance", "Stoichiometry check"]],
          n4: ["Stoichiometry DAE", "«DAEBuilder Arena»", ["Element counts C/H/N/O", "MW & unsaturation"]],
          n5: ["Ontology & Flash", "«ChEBI / Thermo»", ["CHEBI.inchiKey link", "Balanced reaction"]],
          e1: "parse layers",
          e2: "match SMARTS",
          e3: "check atom bal",
          e4: "compute MW/DoU",
          e5: "lower inventory",
        },
        cobra: {
          n1: ["Metabolites & Comps", "«COBRA JSON GEM»", ["glc__D, g6p, atp, adp", "Formula & charge tags"]],
          n2: ["Reactions & GPR", "«EX_glc, GLCt2, HEX1»", ["lb..ub flux bounds", "obj = 1.0 on HEX1"]],
          n3: ["Metabolic Linter", "«M9701–M9708 QA»", ["Bound consistency", "Metabolite/gene refs"]],
          n4: ["Stoichiometric DAE", "«d[M]/dt = S * v»", ["Flux variables v_r", "Objective Z_obj"]],
          n5: ["FBA / pFBA / dFBA", "«Metabolic Solvers»", ["solveFluxBalanceAnalysis", "runDynamicFba"]],
          e1: "parse GEM JSON",
          e2: "bind bounds/GPR",
          e3: "lint stoichiometry",
          e4: "lower S*v ODEs",
          e5: "solve FBA/dFBA",
        },
        kappa: {
          n1: ["%agent: L(r), R(l,Y)", "«Kappa Site-Graph»", ["Internal states {u, p}", "Seed %init: L & R"]],
          n2: ["Rules bind & phos", "«Graph Rewriting»", ["Bond index [1] pairs", "Rates k_on, k_off, k_p"]],
          n3: ["Site-Graph Linter", "«M9521–M9528 QA»", ["Dangling bond check", "Agent/state closure"]],
          n4: ["Network Expansion", "«Reachable Species»", ["Mass-action ODEs", "%obs: BoundComplex"]],
          n5: ["SBML / CVODE", "«Signaling Trajectory»", ["Zero-GC DAEBuilder", "PhosphoR timecourse"]],
          e1: "declare agents",
          e2: "apply rules",
          e3: "lint bonds",
          e4: "expand species",
          e5: "lower ODEs",
        },
        autoprotocol: {
          n1: ["Refs: master_mix, plate", "«Autoprotocol JSON»", ["micro-1.5 @ cold_4", "96-pcr @ ambient"]],
          n2: ["Liquid Instructions", "«dispense & pipette»", ["20 uL water dispense", "10 uL master_mix xfer"]],
          n3: ["Spin & Thermocycle", "«30x PCR Cycles»", ["1500 g for 60 s", "95 C denaturation"]],
          n4: ["Protocol Safety QA", "«M9541–M9547 QA»", ["Container ref check", "Temp [-196..110] C"]],
          n5: ["Container State DAE", "«DAEBuilder Arena»", ["V_<c>_uL & Q_net", "T_<c>_C thermal ODE"]],
          e1: "declare refs",
          e2: "dispense/pipette",
          e3: "lint safety bounds",
          e4: "thermocycle",
          e5: "lower volume/T",
        },
        allotrope: {
          n1: ["$asm.manifest", "«Allotrope ASM JSON»", ["LC_RUN_01 HPLC", "MAB_BATCH_42"]],
          n2: ["Peak List & Cube", "«UV 280 nm»", ["PK_MONOMER @ 6.42 min", "Area = 1450.5 mAU*s"]],
          n3: ["ASM Schema Linter", "«M9601–M9608 QA»", ["Unit validation", "Peak positivity check"]],
          n4: ["Channel & Peak DAE", "«Gaussian Reconstruct»", ["Signal channel eqs", "Retention time curve"]],
          n5: ["GxP QC Dossier", "«21 CFR Part 11»", ["Monomer purity %", "Batch release trace"]],
          e1: "parse ASM JSON",
          e2: "extract peaks",
          e3: "validate units",
          e4: "reconstruct signal",
          e5: "lower channels",
        },
        physicell: {
          n1: ["Domain [-500..500] um", "«PhysiCell XML»", ["dx=dy=dz = 20 um", "dt_diff = 0.01 min"]],
          n2: ["Microenvironment", "«oxygen Substrate»", ["D = 1e5 um^2/min", "decay = 0.1 /min"]],
          n3: ["Cell Definitions", "«tumor_cell (N0=250)»", ["birth = 0.00072 /min", "apoptosis = 5.3e-5"]],
          n4: ["Domain & PDE Linter", "«M9701–M9708 QA»", ["Bounds x_min < x_max", "D >= 0, dt > 0"]],
          n5: ["Reaction-Diff DAE", "«DAEBuilder Arena»", ["dC/dt diffusion-decay", "dN/dt = (b - d)*N"]],
          e1: "setup domain",
          e2: "bind substrates",
          e3: "lint rates/dt",
          e4: "couple cell cycle",
          e5: "lower PDE/ODE",
        },
      };
      const meta = domainMeta[slug] ?? {
        n1: [spec.filename, "«Source Artifact»", [`slug = ${slug}`]],
        n2: [spec.title.slice(0, 22), "«Semantic AST»", ["WASM GLR + Lint"]],
        n3: ["Verified Output", "«ModelScript Pipeline»", ["Digital Thread"]],
        n4: ["Domain Constraints", "«Static & Unit Rules»", ["Zero diagnostics"]],
        n5: ["DAE & Projections", "«Downstream Target»", ["Simulation ready"]],
        e1: "parse & index",
        e2: "lower model",
        e3: "lint rules",
        e4: "couple constraints",
        e5: "verify & export",
      };
      const data: DiagramData = {
        nodes: [
          makeNode({
            id: "n1",
            label: meta.n1[0],
            stereotype: meta.n1[1],
            x: 25,
            y: 30,
            width: 210,
            height: 86,
            stroke: "#38bdf8",
            sections: [{ header: "Inputs & Spec", entries: meta.n1[2] }],
            ports: [
              { id: "out", x: 210, y: 43, direction: "out" },
              { id: "bot", x: 105, y: 86, direction: "out" },
            ],
          }),
          makeNode({
            id: "n2",
            label: meta.n2[0],
            stereotype: meta.n2[1],
            x: 280,
            y: 30,
            width: 215,
            height: 86,
            stroke: "#8b5cf6",
            sections: [{ header: "Core Formulation", entries: meta.n2[2] }],
            ports: [
              { id: "in", x: 0, y: 43, direction: "in" },
              { id: "out", x: 215, y: 43, direction: "out" },
              { id: "bot", x: 107, y: 86, direction: "in" },
            ],
          }),
          makeNode({
            id: "n3",
            label: meta.n3[0],
            stereotype: meta.n3[1],
            x: 545,
            y: 30,
            width: 215,
            height: 86,
            stroke: "#10b981",
            sections: [{ header: "Solver & Analysis", entries: meta.n3[2] }],
            ports: [
              { id: "in", x: 0, y: 43, direction: "in" },
              { id: "bot", x: 107, y: 86, direction: "out" },
            ],
          }),
          makeNode({
            id: "n4",
            label: meta.n4[0],
            stereotype: meta.n4[1],
            x: 150,
            y: 155,
            width: 225,
            height: 84,
            stroke: "#f59e0b",
            sections: [{ header: "Coupled Subsystem", entries: meta.n4[2] }],
            ports: [
              { id: "top", x: 60, y: 0, direction: "in" },
              { id: "topOut", x: 175, y: 0, direction: "out" },
              { id: "out", x: 225, y: 42, direction: "out" },
            ],
          }),
          makeNode({
            id: "n5",
            label: meta.n5[0],
            stereotype: meta.n5[1],
            x: 455,
            y: 155,
            width: 235,
            height: 84,
            stroke: "#ec4899",
            sections: [{ header: "Verified Output", entries: meta.n5[2] }],
            ports: [
              { id: "in", x: 0, y: 42, direction: "in" },
              { id: "top", x: 155, y: 0, direction: "in" },
            ],
          }),
        ],
        edges: [
          makeEdge({
            id: "e1",
            source: "n1",
            sourcePort: "out",
            target: "n2",
            targetPort: "in",
            label: meta.e1,
            stroke: "#38bdf8",
          }),
          makeEdge({
            id: "e2",
            source: "n2",
            sourcePort: "out",
            target: "n3",
            targetPort: "in",
            label: meta.e2,
            stroke: "#10b981",
          }),
          makeEdge({
            id: "e3",
            source: "n1",
            sourcePort: "bot",
            target: "n4",
            targetPort: "top",
            label: meta.e3,
            stroke: "#f59e0b",
          }),
          makeEdge({
            id: "e4",
            source: "n4",
            sourcePort: "topOut",
            target: "n2",
            targetPort: "bot",
            label: meta.e4,
            stroke: "#8b5cf6",
          }),
          makeEdge({
            id: "e5",
            source: "n3",
            sourcePort: "bot",
            target: "n5",
            targetPort: "top",
            label: meta.e5,
            stroke: "#ec4899",
          }),
        ],
        coordinateSystem: null,
        diagramBackground: null,
      };
      return renderBothThemesFromDiagramData(data);
    }
  }
}

function escapeHtmlForCode(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function createExamplesHighlighter(): Promise<Highlighter> {
  const ideSyntaxesDir = path.resolve(__dirname, "../../../apps/ide/dist/extension/syntaxes");
  const languagesDir = path.resolve(__dirname, "../../../languages");
  const customLangs: Record<string, unknown>[] = [];
  const loadedSlugs = new Set<string>();
  const skipBuiltins = new Set(["c", "fortran", "smiles", "srec"]);

  if (fs.existsSync(ideSyntaxesDir)) {
    for (const file of fs.readdirSync(ideSyntaxesDir)) {
      if (!file.endsWith(".tmLanguage.json")) continue;
      const slug = file.replace(/\.tmLanguage\.json$/, "");
      if (skipBuiltins.has(slug) || loadedSlugs.has(slug)) continue;
      try {
        const g = JSON.parse(fs.readFileSync(path.join(ideSyntaxesDir, file), "utf8")) as Record<string, unknown>;
        g["name"] = slug;
        g["scopeName"] = g["scopeName"] || `source.${slug}`;
        customLangs.push(g);
        loadedSlugs.add(slug);
      } catch {
        // ignore
      }
    }
  }
  if (fs.existsSync(languagesDir)) {
    for (const entry of fs.readdirSync(languagesDir)) {
      if (skipBuiltins.has(entry) || loadedSlugs.has(entry)) continue;
      const tmPath = path.join(languagesDir, entry, "as-gen", "tmLanguage.json");
      if (!fs.existsSync(tmPath)) continue;
      try {
        const g = JSON.parse(fs.readFileSync(tmPath, "utf8")) as Record<string, unknown>;
        g["name"] = entry;
        g["scopeName"] = g["scopeName"] || `source.${entry}`;
        customLangs.push(g);
        loadedSlugs.add(entry);
      } catch {
        // ignore
      }
    }
  }

  return createHighlighter({
    themes: ["github-light", "github-dark"],
    langs: [
      "c",
      "f90",
      "yaml",
      "xml",
      "ini",
      "matlab",
      "pascal",
      "sparql",
      "lisp",
      {
        name: "smiles",
        scopeName: "source.smiles",
        patterns: [
          { match: "\\t.*$", name: "string.unquoted.name.smiles" },
          { match: "\\[[^\\]]+\\]", name: "entity.name.type.atom.smiles" },
          { match: "[A-Z][a-z]?", name: "keyword.control.atom.smiles" },
          { match: "[bcnops]", name: "variable.other.aromatic.smiles" },
          { match: "[0-9]+", name: "constant.numeric.ring.smiles" },
          { match: "[=#@+\\-/\\\\()]+", name: "keyword.operator.bond.smiles" },
        ],
      } as any,
      {
        name: "srec",
        scopeName: "source.srec",
        patterns: [
          { match: "^S[0-9]", name: "keyword.control.record-type.srec" },
          { match: "(?<=^S[0-9])[0-9A-Fa-f]{2}", name: "constant.numeric.count.srec" },
          { match: "(?<=^S[0-9][0-9A-Fa-f]{2})[0-9A-Fa-f]{4,8}", name: "entity.name.type.address.srec" },
          { match: "[0-9A-Fa-f]{2}$", name: "string.quoted.checksum.srec" },
          { match: "[0-9A-Fa-f]+", name: "constant.numeric.hex.srec" },
        ],
      } as any,
      ...(customLangs as any[]),
    ],
  });
}

const SHIKI_LANG_OVERRIDES: Record<string, string> = {
  fortran: "f90",
  cantera: "yaml",
  matpower: "matlab",
  plcopen: "pascal",
};

const MAX_HIGHLIGHTED_LINES = 300;

function renderHighlightedLines(highlighter: Highlighter, slug: string, code: string): string[] {
  const lines = code.split("\n");
  const cappedCode = lines.length > MAX_HIGHLIGHTED_LINES ? lines.slice(0, MAX_HIGHLIGHTED_LINES).join("\n") : code;
  const targetLang = SHIKI_LANG_OVERRIDES[slug] ?? slug;
  const loaded = highlighter.getLoadedLanguages();
  const lang = loaded.includes(targetLang) ? targetLang : "text";
  const { tokens } = highlighter.codeToTokens(cappedCode, {
    lang: lang as any,
    themes: { light: "github-light", dark: "github-dark" },
  });
  return tokens.map((lineTokens) => {
    if (lineTokens.length === 0) return " ";
    return lineTokens
      .map((tok) => {
        const light = tok.htmlStyle?.["--shiki-light"] ?? tok.htmlStyle?.["color"] ?? tok.color ?? "";
        const dark = tok.htmlStyle?.["--shiki-dark"] ?? tok.color ?? "";
        const styleParts: string[] = [];
        if (light) styleParts.push(`--shiki-light:${light}`);
        if (dark) styleParts.push(`--shiki-dark:${dark}`);
        const text = escapeHtmlForCode(tok.content);
        return styleParts.length > 0 ? `<span style="${styleParts.join(";")}">${text}</span>` : text;
      })
      .join("");
  });
}

function isReadmeFile(filename: string): boolean {
  const base = filename.trim().replace(/^\/+/, "").split("/").pop() ?? filename;
  return base.toLowerCase() === "readme.md";
}

function buildExampleReadme(
  lang: { slug: string; name: string; ext: string; role: string },
  spec: Pick<LanguageExampleSpec, "filename" | "title" | "description" | "viewLabel" | "companionFiles">,
): CompanionFileSpec {
  const companions = (spec.companionFiles ?? []).filter((cf) => !isReadmeFile(cf.filename));
  const filesLines = [
    `- \`${spec.filename}\` — Primary ${lang.name} model (${spec.viewLabel})`,
    ...companions.map((cf) => `- \`${cf.filename}\` — Companion ${cf.langSlug} file`),
    `- \`README.md\` — Project overview and example documentation`,
  ];
  const code = [
    `# ${spec.title}`,
    "",
    spec.description,
    "",
    "## Workspace Files",
    "",
    ...filesLines,
    "",
    "## Language Overview",
    "",
    `- **Language:** ${lang.name} (\`${lang.ext}\`)`,
    `- **Role:** ${lang.role}`,
    `- **Primary View:** ${spec.viewLabel}`,
    "",
  ].join("\n");

  return {
    filename: "README.md",
    langSlug: "markdown",
    code,
  };
}

function synthesizeExampleSpec(lang: {
  slug: string;
  name: string;
  ext: string;
  role: string;
}): Omit<LanguageExampleSpec, "slug"> {
  const examplesDir = path.resolve(__dirname, "../../../languages", lang.slug, "examples");
  if (fs.existsSync(examplesDir)) {
    const files = fs
      .readdirSync(examplesDir)
      .filter((f) => !f.startsWith(".") && fs.statSync(path.join(examplesDir, f)).isFile())
      .sort();
    if (files.length > 0) {
      const first = files[0]!;
      const raw = fs.readFileSync(path.join(examplesDir, first), "utf8");
      const lines = raw.split("\n").slice(0, 40).join("\n").trim();
      if (lines.length > 0) {
        return {
          filename: first,
          title: `${lang.name} Example`,
          description: lang.role,
          viewLabel: `${lang.name} Pipeline Graph`,
          code: lines,
        };
      }
    }
  }
  const ext = lang.ext.split(/[,\s]+/)[0] || ".txt";
  return {
    filename: `example${ext}`,
    title: `${lang.name} Example`,
    description: lang.role,
    viewLabel: `${lang.name} Pipeline Graph`,
    code: `// ${lang.name} (${ext})\n// ${lang.role}`,
  };
}

async function generateAllExamples(): Promise<GeneratedLanguageExample[]> {
  const highlighter = await createExamplesHighlighter();
  const results: GeneratedLanguageExample[] = [];
  for (const lang of LANGUAGES) {
    let spec = EXAMPLE_SPECS[lang.slug];
    if (!spec) {
      spec = synthesizeExampleSpec(lang);
      EXAMPLE_SPECS[lang.slug] = spec;
    }
    if (process.env["DEBUG_EXAMPLES"]) {
      console.error(`[gen-examples] rendering ${lang.slug}...`);
    }
    const { svgDark, svgLight } = await renderExampleSvgs(lang.slug, spec.code);
    if (!svgDark.includes("<svg") || !svgLight.includes("<svg")) {
      throw new Error(`Invalid SVG output generated for '${lang.slug}'`);
    }
    const trimmedCode = spec.code.trim();
    const existingCompanions = spec.companionFiles ?? [];
    const hasReadme = existingCompanions.some((cf) => isReadmeFile(cf.filename));
    const companionFiles = hasReadme ? existingCompanions : [...existingCompanions, buildExampleReadme(lang, spec)];
    results.push({
      slug: lang.slug,
      name: lang.name,
      ext: lang.ext,
      filename: spec.filename,
      title: spec.title,
      description: spec.description,
      viewLabel: spec.viewLabel,
      code: trimmedCode,
      companionFiles,
      lineCount: trimmedCode.split("\n").length,
      highlightedLines: renderHighlightedLines(highlighter, lang.slug, trimmedCode),
      permalinkToken: encodePermalinkToken(lang.slug, spec.filename, trimmedCode),
      svgDark: namespaceSvgIds(svgDark, `${lang.slug}-d`),
      svgLight: namespaceSvgIds(svgLight, `${lang.slug}-l`),
    });
  }
  highlighter.dispose();
  return results;
}

interface MonarchGrammarSpec {
  keywords: string[];
  types: string[];
  lineComments: string[];
  blockComment?: [string, string];
}

function extractWordListFromTmMatch(matchPattern: unknown): string[] {
  if (typeof matchPattern !== "string") return [];
  const m = matchPattern.match(/^\\b\((.+)\)\\b$/);
  if (!m?.[1]) return [];
  return m[1]
    .split("|")
    .map((w) => w.replace(/\\(.)/g, "$1"))
    .filter((w) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(w));
}

function buildMonarchGrammarsMap(): Record<string, MonarchGrammarSpec> {
  const ideSyntaxesDir = path.resolve(__dirname, "../../../apps/ide/dist/extension/syntaxes");
  const languagesDir = path.resolve(__dirname, "../../../languages");
  const map: Record<string, MonarchGrammarSpec> = {};

  const ingest = (slug: string, tm: Record<string, any>) => {
    if (map[slug] || slug === "sysml") return;
    const repo = tm.repository ?? {};
    const keywords = extractWordListFromTmMatch(repo.keywords?.patterns?.[0]?.match);
    const types = extractWordListFromTmMatch(repo.types?.patterns?.[0]?.match);
    const lineComments: string[] = [];
    let blockComment: [string, string] | undefined;
    for (const c of repo.comments?.patterns ?? []) {
      if (typeof c?.match === "string") {
        lineComments.push(c.match);
      } else if (typeof c?.begin === "string" && typeof c?.end === "string" && !blockComment) {
        blockComment = [c.begin, c.end];
      }
    }
    map[slug] = {
      keywords,
      types,
      lineComments,
      ...(blockComment ? { blockComment } : {}),
    };
  };

  if (fs.existsSync(ideSyntaxesDir)) {
    for (const file of fs.readdirSync(ideSyntaxesDir).sort()) {
      if (!file.endsWith(".tmLanguage.json")) continue;
      const slug = file.replace(/\.tmLanguage\.json$/, "");
      try {
        ingest(slug, JSON.parse(fs.readFileSync(path.join(ideSyntaxesDir, file), "utf8")));
      } catch {
        // ignore
      }
    }
  }
  if (fs.existsSync(languagesDir)) {
    for (const entry of fs.readdirSync(languagesDir).sort()) {
      if (map[entry]) continue;
      const tmPath = path.join(languagesDir, entry, "as-gen", "tmLanguage.json");
      if (!fs.existsSync(tmPath)) continue;
      try {
        ingest(entry, JSON.parse(fs.readFileSync(tmPath, "utf8")));
      } catch {
        // ignore
      }
    }
  }
  return map;
}

const examples = await generateAllExamples();
const jsonOutput = JSON.stringify(examples, null, 2) + "\n";
const monarchOutputPath = path.resolve(__dirname, "../docs/.vitepress/theme/data/monarch-grammars.generated.json");
const monarchMap = buildMonarchGrammarsMap();
const monarchOutput = JSON.stringify(monarchMap, null, 2) + "\n";

if (process.argv.includes("--check")) {
  const current = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : "";
  if (current !== jsonOutput) {
    console.error(
      "✖ language-examples.generated.json is out of date. Run `npm run gen:examples --workspace=@modelscript/docs`.",
    );
    process.exit(1);
  }
  const currentMonarch = fs.existsSync(monarchOutputPath) ? fs.readFileSync(monarchOutputPath, "utf8") : "";
  if (currentMonarch !== monarchOutput) {
    console.error(
      "✖ monarch-grammars.generated.json is out of date. Run `npm run gen:examples --workspace=@modelscript/docs`.",
    );
    process.exit(1);
  }
  console.log(`✓ language-examples.generated.json is up to date (${examples.length} languages).`);
  process.exit(0);
}

fs.writeFileSync(outputPath, jsonOutput, "utf8");
fs.writeFileSync(monarchOutputPath, monarchOutput, "utf8");
console.log(
  `✓ Wrote ${examples.length} language examples + ${Object.keys(monarchMap).length} Monarch grammars to docs/.vitepress/theme/data/`,
);
process.exit(0);
