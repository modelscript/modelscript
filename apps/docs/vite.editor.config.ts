// SPDX-License-Identifier: AGPL-3.0-or-later

import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";

const NODE_BUILTIN_SPECIFIERS = new Set([
  "path",
  "node:path",
  "url",
  "node:url",
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "child_process",
  "node:child_process",
  "os",
  "node:os",
  "crypto",
  "node:crypto",
  "http",
  "node:http",
  "module",
  "node:module",
  "worker_threads",
  "node:worker_threads",
  "tty",
  "node:tty",
  "zlib",
  "node:zlib",
  "readline",
  "node:readline",
  "readline/promises",
  "node:readline/promises",
  "assert",
  "node:assert",
  "vm",
  "node:vm",
  "net",
  "node:net",
  "events",
  "node:events",
]);

function createBrowserNodeBuiltinsShimPlugin() {
  const shimPath = path.resolve(import.meta.dirname, "docs/.vitepress/theme/util/node-shims.ts");
  const occtWasmVirtualId = "\0opencascade-wasm-url-shim";
  return {
    name: "browser-node-builtins-shim",
    enforce: "pre" as const,
    resolveId(source: string) {
      if (NODE_BUILTIN_SPECIFIERS.has(source)) {
        return shimPath;
      }
      if (source.endsWith("opencascade.wasm.wasm")) {
        return occtWasmVirtualId;
      }
      return null;
    },
    load(id: string) {
      if (id === occtWasmVirtualId) {
        // opencascade.wasm.wasm (63 MB) is intentionally excluded from docs assets;
        // return an inert empty stub instead of an HTTP 404 URL while leaving
        // occt-import-js.wasm (7.3 MB, staged by stage-lsp-assets.ts) intact.
        return 'export default "";\n';
      }
      return null;
    },
    resolveDynamicImport(specifier: string | unknown) {
      if (typeof specifier === "string") {
        if (NODE_BUILTIN_SPECIFIERS.has(specifier)) {
          return shimPath;
        }
        if (specifier.endsWith("opencascade.wasm.wasm")) {
          return occtWasmVirtualId;
        }
      }
      return null;
    },
  };
}

const DISABLED_MODULE_STUBS = {
  webLlm: "\0docs-stub:web-llm",
  wllama: "\0docs-stub:wllama",
  rotundaCatalog: "\0docs-stub:rotunda-catalog",
  rotundaSpatial: "\0docs-stub:rotunda-spatial",
  rotundaSpatialAuthoring: "\0docs-stub:rotunda-spatial-authoring",
  rotundaTypes: "\0docs-stub:rotunda-types",
  rotundaComponent: "\0docs-stub:rotunda-component",
  mqtt: "\0docs-stub:mqtt",
  pcbRetro64Examples: "\0docs-stub:pcb-retro64-examples",
  languageDefaultsGenerated: "\0docs-stub:language-defaults-generated",
} as const;

function resolveDisabledStubId(source: string): string | null {
  if (
    source.endsWith("/language-defaults.generated") ||
    source.endsWith("/language-defaults.generated.js") ||
    source.endsWith("/language-defaults.generated.ts") ||
    source === "./generated/language-defaults.generated" ||
    source === "./generated/language-defaults.generated.js"
  ) {
    return DISABLED_MODULE_STUBS.languageDefaultsGenerated;
  }
  if (
    source.endsWith("/pcb-retro64-examples") ||
    source.endsWith("/pcb-retro64-examples.js") ||
    source.endsWith("/pcb-retro64-examples.ts") ||
    source === "./pcb-retro64-examples" ||
    source === "./pcb-retro64-examples.js"
  ) {
    return DISABLED_MODULE_STUBS.pcbRetro64Examples;
  }
  if (source === "mqtt" || source.startsWith("mqtt/")) {
    return DISABLED_MODULE_STUBS.mqtt;
  }
  if (source === "@mlc-ai/web-llm" || source.startsWith("@mlc-ai/web-llm/")) {
    return DISABLED_MODULE_STUBS.webLlm;
  }
  if (source === "@wllama/wllama" || source.startsWith("@wllama/wllama/")) {
    return DISABLED_MODULE_STUBS.wllama;
  }
  if (source === "@modelscript/rotunda" || source.startsWith("@modelscript/rotunda/")) {
    if (source.includes("componentGalleryCatalog")) {
      return DISABLED_MODULE_STUBS.rotundaCatalog;
    }
    if (source.includes("spatial-diagram-state")) {
      return DISABLED_MODULE_STUBS.rotundaSpatial;
    }
    if (source.includes("spatial-authoring")) {
      return DISABLED_MODULE_STUBS.rotundaSpatialAuthoring;
    }
    if (source.includes("types")) {
      return DISABLED_MODULE_STUBS.rotundaTypes;
    }
    return DISABLED_MODULE_STUBS.rotundaComponent;
  }
  return null;
}

/**
 * Replaces modules disabled in the docs workbench (VR Rotunda, WebLLM, Wllama)
 * with tiny virtual no-op stubs so Vite/Rollup does not emit multi-MB unused chunks.
 */
function createDisabledDocsModulesStubPlugin() {
  return {
    name: "disabled-docs-modules-stub",
    enforce: "pre" as const,
    resolveId(source: string) {
      return resolveDisabledStubId(source);
    },
    resolveDynamicImport(specifier: string | unknown) {
      return typeof specifier === "string" ? resolveDisabledStubId(specifier) : null;
    },
    load(id: string) {
      switch (id) {
        case DISABLED_MODULE_STUBS.webLlm:
          return `
export const prebuiltAppConfig = { model_list: [] };
export async function CreateMLCEngine() {
  throw new Error("@mlc-ai/web-llm is disabled in docs-editor");
}
export default { prebuiltAppConfig, CreateMLCEngine };
`;
        case DISABLED_MODULE_STUBS.wllama:
          return `
export class Wllama {
  async loadModel() {
    throw new Error("@wllama/wllama is disabled in docs-editor");
  }
}
export default { Wllama };
`;
        case DISABLED_MODULE_STUBS.rotundaCatalog:
          return `
export const DOMAIN_FILTERS = [
  {
    id: "all",
    label: "All",
    accent: "#3b82f6",
    svgInner:
      '<rect x="2" y="2" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.4"/><rect x="9" y="2" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.4"/><rect x="2" y="9" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.4"/><rect x="9" y="9" width="5" height="5" rx="1" stroke="currentColor" stroke-width="1.4"/>',
  },
  {
    id: "electrical",
    label: "Electrical",
    accent: "#2563eb",
    svgInner:
      '<path d="M9.2 1.5L3.8 8.6h3.8L6.8 14.5l5.4-7.1H8.4L9.2 1.5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
  },
  {
    id: "mechanics",
    label: "Mechanics",
    accent: "#0891b2",
    svgInner:
      '<circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.4"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  },
  {
    id: "fluids-thermal",
    label: "Fluids & Thermal",
    accent: "#0284c7",
    svgInner:
      '<path d="M8 2C8 2 3.5 6.8 3.5 10a4.5 4.5 0 009 0C12.5 6.8 8 2 8 2z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
  },
  {
    id: "control",
    label: "Control Blocks",
    accent: "#6366f1",
    svgInner:
      '<rect x="2.5" y="3" width="11" height="10" rx="1.8" stroke="currentColor" stroke-width="1.4"/><path d="M4.8 10.5c1.2-3.5 2.4-4.2 6.4-4.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  },
  {
    id: "power-grids",
    label: "Power Grids",
    accent: "#d97706",
    svgInner:
      '<circle cx="6" cy="8" r="3.5" stroke="currentColor" stroke-width="1.4"/><circle cx="10" cy="8" r="3.5" stroke="currentColor" stroke-width="1.4"/>',
  },
  {
    id: "robotics-cad",
    label: "Robotics & CAD",
    accent: "#10b981",
    svgInner:
      '<path d="M8 2L13.5 5.2v5.6L8 14 2.5 10.8V5.2L8 2z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M2.5 5.2L8 8.4l5.5-3.2M8 8.4V14" stroke="currentColor" stroke-width="1.3"/>',
  },
  {
    id: "systems",
    label: "Systems",
    accent: "#8b5cf6",
    svgInner:
      '<rect x="2" y="2.5" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="9" y="9.5" width="5" height="4" rx="1" stroke="currentColor" stroke-width="1.3"/><path d="M7 4.5h3.5v5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
  },
];
export const GALLERY_COMPONENTS = [];
export const CURATED_PACKAGES = [];
export const CURATED_STDLIB_PACKAGES = CURATED_PACKAGES;
export function inferDomainForFqn(fqn = "") {
  const s = String(fqn).toLowerCase();
  if (/(power|grid|ieee|psse|pscad|bus|generator|transformer|substation|transmission|feeder)/.test(s)) {
    return "power-grids";
  }
  if (/(electrical|analog|digital|circuit|spice|kicad|pcb|resistor|capacitor|inductor|diode|transistor|voltage|current|opamp)/.test(s)) {
    return "electrical";
  }
  if (/(fluid|thermal|heat|pipe|valve|pump|hvac|cooling|thermodynamic|convection|conduction|media)/.test(s)) {
    return "fluids-thermal";
  }
  if (/(robot|urdf|mjcf|mujoco|cad|step|scad|joint|link|arm|kinematic|actuator|manipulator)/.test(s)) {
    return "robotics-cad";
  }
  if (/(mechanic|rotational|translational|multibody|spring|damper|inertia|mass|torque|force|gear|bearing)/.test(s)) {
    return "mechanics";
  }
  if (/(control|block|pid|transfer|state|feedback|filter|integrator|gain|sum|lim|sensor|signal|clock)/.test(s)) {
    return "control";
  }
  return "systems";
}
function escapeSvgText(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
export function buildGenericSchematicSvg(name = "", kind = "", domain = "systems") {
  const domainMeta = DOMAIN_FILTERS.find((d) => d.id === domain) || DOMAIN_FILTERS[DOMAIN_FILTERS.length - 1];
  const accent = domainMeta ? domainMeta.accent : "#8b5cf6";
  const rawLabel = String(name || kind || "Block").split(".").pop() || "Block";
  const label = rawLabel.length > 10 ? rawLabel.slice(0, 9) + "…" : rawLabel;
  const sub = kind ? String(kind).slice(0, 11) : domainMeta ? domainMeta.label : "Component";
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 56" width="80" height="56">' +
    '<line x1="2" y1="28" x2="12" y2="28" stroke="' + accent + '" stroke-width="1.6" stroke-linecap="round"/>' +
    '<line x1="68" y1="28" x2="78" y2="28" stroke="' + accent + '" stroke-width="1.6" stroke-linecap="round"/>' +
    '<circle cx="12" cy="28" r="2.2" fill="' + accent + '"/>' +
    '<circle cx="68" cy="28" r="2.2" fill="' + accent + '"/>' +
    '<rect x="12" y="8" width="56" height="40" rx="5" fill="none" stroke="' + accent + '" stroke-width="1.6"/>' +
    '<text x="40" y="27" text-anchor="middle" font-family="ui-sans-serif, system-ui, sans-serif" font-size="9.5" font-weight="600" fill="currentColor">' +
    escapeSvgText(label) +
    "</text>" +
    '<text x="40" y="39" text-anchor="middle" font-family="ui-sans-serif, system-ui, sans-serif" font-size="7" fill="currentColor" opacity="0.65">' +
    escapeSvgText(sub) +
    "</text>" +
    "</svg>"
  );
}
`;
        case DISABLED_MODULE_STUBS.rotundaSpatial:
          return `
export function diagramPaletteToGalleryCatalog(_palette, _dialect, fallback = []) {
  return fallback;
}
`;
        case DISABLED_MODULE_STUBS.rotundaSpatialAuthoring:
          return `
export class CadGizmoSpatialAdapter {}
export class DiagramSpatialAdapter {}
export class SpatialAuthoringHost {}
`;
        case DISABLED_MODULE_STUBS.rotundaTypes:
          return `
export function buildRotundaCanvasDocument() {
  return { tiles: {} };
}
`;
        case DISABLED_MODULE_STUBS.rotundaComponent:
          return `
export function EngineeringRotunda() {
  return null;
}
export default EngineeringRotunda;
`;
        case DISABLED_MODULE_STUBS.mqtt:
          return `
export function connect() {
  throw new Error("mqtt is disabled in docs-editor");
}
export default { connect };
`;
        case DISABLED_MODULE_STUBS.pcbRetro64Examples:
          return `
export const RETRO64_KICAD_PCB = \`(kicad_pcb
  (version 20241229)
  (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (net 0 "") (net 1 "GND") (net 2 "VCC")
  (gr_rect (start 0 0) (end 40 25) (layer "Edge.Cuts"))
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 12 12)
    (property "Reference" "R1")
    (property "Value" "1k")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu" "F.Mask") (net 2 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu" "F.Mask") (net 1 "GND"))
  )
)\`;

export const RETRO64_ATOPILE_CODE = \`# Minimal starter board for docs preview
module Board:
    signal gnd
    signal vcc
    r1 = new Resistor
    r1.resistance = 1kohm +/- 5%
    vcc ~ r1.p1
    r1.p2 ~ gnd
\`;

export const RETRO64_GERBER_CODE = \`%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.2500*%
G04 Minimal starter Gerber preview*
D10*
X0Y0D02*
X25000000Y0D01*
X25000000Y15000000D01*
X0Y15000000D01*
X0Y0D01*
M02*
\`;
`;
        case DISABLED_MODULE_STUBS.languageDefaultsGenerated:
          return `export const GENERATED_LANGUAGE_DEFAULTS = {};`;
        default:
          return null;
      }
    },
  };
}

function computeLanguageUiFingerprint(languagesRoot: string): { fingerprint: string; uiDirs: string[] } {
  if (!fs.existsSync(languagesRoot)) return { fingerprint: "empty", uiDirs: [] };
  const parts: string[] = [];
  const uiDirs: string[] = [];
  const entries = fs.readdirSync(languagesRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const langDir = path.join(languagesRoot, entry.name);
    const srcLang = path.join(langDir, "src", "language.ts");
    const rootLang = path.join(langDir, "language.ts");
    const target = fs.existsSync(srcLang) ? srcLang : fs.existsSync(rootLang) ? rootLang : null;
    if (!target) continue;
    try {
      const st = fs.statSync(target);
      const raw = fs.readFileSync(target, "utf-8");
      if (/\bui\s*:/.test(raw)) {
        uiDirs.push(langDir);
        parts.push(`${entry.name}:${Math.trunc(st.mtimeMs)}:${st.size}`);
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return { fingerprint: parts.join("|"), uiDirs };
}

function modelscriptLanguageUiPlugin() {
  const virtualId = "virtual:modelscript-language-ui";
  const resolvedVirtualId = `\0${virtualId}`;
  const cacheFilePath = path.resolve(import.meta.dirname, "node_modules/.cache/docs-editor-language-ui-v1.json");
  let memCache: { fingerprint: string; code: string } | null = null;

  return {
    name: "modelscript-language-ui",
    resolveId(id: string) {
      if (id === virtualId) return resolvedVirtualId;
      return null;
    },
    async load(id: string) {
      if (id !== resolvedVirtualId) return null;
      const languagesRoot = path.resolve(import.meta.dirname, "../../languages");
      const { fingerprint, uiDirs } = computeLanguageUiFingerprint(languagesRoot);
      if (memCache && memCache.fingerprint === fingerprint) {
        return memCache.code;
      }
      try {
        if (fs.existsSync(cacheFilePath)) {
          const parsed = JSON.parse(fs.readFileSync(cacheFilePath, "utf-8")) as {
            fingerprint?: string;
            code?: string;
          };
          if (parsed.fingerprint === fingerprint && typeof parsed.code === "string" && parsed.code.length > 0) {
            memCache = { fingerprint, code: parsed.code };
            return parsed.code;
          }
        }
      } catch {
        // ignore cache read error
      }

      try {
        const { discoverSingleLanguage } = await import("@modelscript/ide-packager");
        const batchSize = 16;
        const singles: NonNullable<Awaited<ReturnType<typeof discoverSingleLanguage>>>[] = [];
        for (let i = 0; i < uiDirs.length; i += batchSize) {
          const slice = uiDirs.slice(i, i + batchSize);
          const batchResults = await Promise.all(slice.map((d) => discoverSingleLanguage(d)));
          for (const r of batchResults) {
            if (r) singles.push(r);
          }
        }

        const modelscriptLoaderEntries: string[] = [];
        const artifactLoaderEntries: string[] = [];
        const stencilsByLanguage: Record<string, unknown> = {};
        const toolbarButtonsByLanguage: Record<string, unknown> = {};
        const simCardEntries: string[] = [];
        const seenModelScriptKeys = new Set<string>();
        const seenArtifactKeys = new Set<string>();

        for (const single of singles) {
          if (single.ui.stencils.length > 0) {
            stencilsByLanguage[single.language.id] = single.ui.stencils;
          }
          if (single.ui.toolbarButtons.length > 0) {
            toolbarButtonsByLanguage[single.language.id] = single.ui.toolbarButtons;
          }
          for (const panel of single.ui.panels) {
            const importSpec = JSON.stringify(panel.resolvedEntryPath);
            const loaderExpr =
              panel.exportName === "default"
                ? `() => import(${importSpec})`
                : `() => import(${importSpec}).then((m) => ({ default: m[${JSON.stringify(panel.exportName)}] }))`;

            if (panel.targets.includes("editor") || (panel.targets as readonly string[]).includes("modelscript")) {
              for (const key of [panel.languageId, `${panel.languageId}:${panel.id}`]) {
                if (!seenModelScriptKeys.has(key)) {
                  seenModelScriptKeys.add(key);
                  modelscriptLoaderEntries.push(`${JSON.stringify(key)}: ${loaderExpr}`);
                }
              }
            }

            if (panel.targets.includes("artifact")) {
              const artifactKeys = [panel.languageId, panel.viewType, ...panel.artifactViewTypes];
              for (const key of artifactKeys) {
                if (key && !seenArtifactKeys.has(key)) {
                  seenArtifactKeys.add(key);
                  artifactLoaderEntries.push(`${JSON.stringify(key)}: ${loaderExpr}`);
                }
              }
            }
          }

          for (const card of single.ui.simulationCards) {
            const importSpec = JSON.stringify(card.resolvedEntryPath);
            const loaderExpr =
              card.exportName === "default"
                ? `() => import(${importSpec})`
                : `() => import(${importSpec}).then((m) => ({ default: m[${JSON.stringify(card.exportName)}] }))`;
            simCardEntries.push(
              `{ languageId: ${JSON.stringify(card.languageId)}, id: ${JSON.stringify(card.id)}, title: ${JSON.stringify(card.title)}, load: ${loaderExpr} }`,
            );
          }
        }

        const code = `
export const EDITOR_PANEL_LOADERS = {\n  ${modelscriptLoaderEntries.join(",\n  ")}\n};
export const ARTIFACT_PANEL_LOADERS = {\n  ${artifactLoaderEntries.join(",\n  ")}\n};
export const LANGUAGE_STENCILS = ${JSON.stringify(stencilsByLanguage, null, 2)};
export const LANGUAGE_SIMULATION_CARDS = [${simCardEntries.join(",\n")}];
export const LANGUAGE_TOOLBAR_BUTTONS = ${JSON.stringify(toolbarButtonsByLanguage, null, 2)};
`;
        memCache = { fingerprint, code };
        try {
          fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
          fs.writeFileSync(cacheFilePath, JSON.stringify({ fingerprint, code }), "utf-8");
        } catch {
          // ignore cache write error
        }
        return code;
      } catch (err) {
        console.warn("[modelscript-language-ui] Discovery fallback (empty registry):", err);
        return `
export const EDITOR_PANEL_LOADERS = {};
export const ARTIFACT_PANEL_LOADERS = {};
export const LANGUAGE_STENCILS = {};
export const LANGUAGE_SIMULATION_CARDS = [];
export const LANGUAGE_TOOLBAR_BUTTONS = {};
`;
      }
    },
  };
}

/**
 * Replaces multi-megabyte static catalog JSON/snapshot tables (kerml-snapshot, PSCAD Master Library)
 * with empty mutable arrays in the docs-editor client & worker bundles. PscadPanel hydrates diagram
 * SVGs lazily on demand from `/lsp/server/dist/pscad-master-lib-diagrams.json.gz`.
 */
function createExternalizeHeavyCatalogsPlugin() {
  const VIRTUAL_IDS = {
    kerml: "\0ext-catalog:sysml2-kerml-snapshot",
    pscadSymbols: "\0ext-catalog:pscad-master-lib-symbols",
    pscadDiagrams: "\0ext-catalog:pscad-master-lib-diagrams",
  } as const;

  const RE_KERML = /[/\\]languages[/\\]sysml2[/\\](?:src-gen|dist[/\\]src-gen)[/\\]kerml-snapshot\.(?:ts|js)$/;
  const RE_PSCAD_SYMBOLS =
    /[/\\]languages[/\\]pscad[/\\](?:src|dist(?:[/\\]src)?)[/\\]catalog[/\\]pscad-master-lib-symbols\.json$/;
  const RE_PSCAD_DIAGRAMS =
    /[/\\]languages[/\\]pscad[/\\](?:src|dist(?:[/\\]src)?)[/\\]catalog[/\\]pscad-master-lib-diagrams\.json$/;

  function matchVirtual(resolvedId: string | undefined): string | null {
    if (!resolvedId) return null;
    const clean = resolvedId.split("?")[0];
    if (RE_KERML.test(clean)) return VIRTUAL_IDS.kerml;
    if (RE_PSCAD_SYMBOLS.test(clean)) return VIRTUAL_IDS.pscadSymbols;
    if (RE_PSCAD_DIAGRAMS.test(clean)) return VIRTUAL_IDS.pscadDiagrams;
    return null;
  }

  return {
    name: "externalize-heavy-catalogs",
    enforce: "pre" as const,
    async resolveId(
      this: { resolve: (s: string, imp?: string, opts?: { skipSelf?: boolean }) => Promise<{ id: string } | null> },
      source: string,
      importer?: string,
    ) {
      if (source.startsWith("\0ext-catalog:")) return source;
      const direct = matchVirtual(source);
      if (direct) return direct;
      if (
        source.includes("kerml-snapshot") ||
        source.includes("pscad-master-lib-symbols") ||
        source.includes("pscad-master-lib-diagrams")
      ) {
        const resolved = await this.resolve(source, importer, { skipSelf: true });
        return matchVirtual(resolved?.id);
      }
      return null;
    },
    load(id: string) {
      if (id === VIRTUAL_IDS.kerml) {
        return 'export const KERML_STDLIB_URI = "sysml2://stdlib/KerML.sysml";\nexport const kermlStdlibEntries = [];\n';
      }
      if (id === VIRTUAL_IDS.pscadSymbols || id === VIRTUAL_IDS.pscadDiagrams) {
        return "export default [];\n";
      }
      return null;
    },
  };
}

export default defineConfig({
  base: "./",
  publicDir: false,
  define: {
    "process.env": {},
    "process.browser": true,
    "process.versions": {},
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  plugins: [
    react(),
    createBrowserNodeBuiltinsShimPlugin(),
    createDisabledDocsModulesStubPlugin(),
    createExternalizeHeavyCatalogsPlugin(),
    modelscriptLanguageUiPlugin(),
  ],
  worker: {
    format: "es",
    plugins: () => [
      createBrowserNodeBuiltinsShimPlugin(),
      createDisabledDocsModulesStubPlugin(),
      createExternalizeHeavyCatalogsPlugin(),
    ],
  },
  resolve: {
    dedupe: ["react", "react-dom", "@primer/react", "three"],
    alias: {
      "@modelscript/dsl/xml": path.resolve(import.meta.dirname, "docs/.vitepress/theme/util/xml-browser.ts"),
    },
  },
  build: {
    outDir:
      process.env.DOCS_EDITOR_OUT_DIR || path.resolve(import.meta.dirname, "docs/.vitepress/dist/assets/docs-editor"),
    emptyOutDir: true,
    target: ["es2020", "safari15"],
    reportCompressedSize: false,
    chunkSizeWarningLimit: 5000,
    cssCodeSplit: false,
    rollupOptions: {
      input: {
        "docs-editor-mount": path.resolve(import.meta.dirname, "docs/.vitepress/theme/util/docs-editor-mount.tsx"),
      },
      output: {
        format: "es",
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        manualChunks(id) {
          if (
            id.includes("node_modules/@primer/") ||
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/") ||
            id.includes("node_modules/scheduler/") ||
            id.includes("node_modules/react-is/") ||
            id.includes("node_modules/use-sync-external-store/") ||
            id.includes("node_modules/@radix-ui/")
          ) {
            return "vendor-ui";
          }
          return undefined;
        },
        assetFileNames: (assetInfo) => {
          const name = assetInfo.names?.[0] ?? assetInfo.name ?? "";
          return name.endsWith(".css") ? "docs-editor-mount.css" : "assets/[name]-[hash][extname]";
        },
      },
      preserveEntrySignatures: "exports-only",
    },
  },
});
