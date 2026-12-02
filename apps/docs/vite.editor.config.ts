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
        return 'export default "/lsp/server/dist/opencascade.wasm.wasm";\n';
      }
      return null;
    },
    resolveDynamicImport(specifier: string | unknown) {
      if (typeof specifier === "string" && NODE_BUILTIN_SPECIFIERS.has(specifier)) {
        return shimPath;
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
} as const;

function resolveDisabledStubId(source: string): string | null {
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
  { id: "all", label: "All", accent: "#3b82f6", svgInner: "" },
];
export const GALLERY_COMPONENTS = [];
export const CURATED_PACKAGES = [];
export const CURATED_STDLIB_PACKAGES = CURATED_PACKAGES;
export function inferDomainForFqn() {
  return "systems";
}
export function buildGenericSchematicSvg() {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 56"></svg>';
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

            if (
              panel.targets.includes("editor") ||
              (panel.targets as readonly string[]).includes("modelscript") ||
              (panel.targets as readonly string[]).includes("modelscript")
            ) {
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
    modelscriptLanguageUiPlugin(),
  ],
  worker: {
    format: "es",
    plugins: () => [createBrowserNodeBuiltinsShimPlugin(), createDisabledDocsModulesStubPlugin()],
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
        assetFileNames: (assetInfo) => {
          const name = assetInfo.names?.[0] ?? assetInfo.name ?? "";
          return name.endsWith(".css") ? "docs-editor-mount.css" : "assets/[name]-[hash][extname]";
        },
      },
      preserveEntrySignatures: "exports-only",
    },
  },
});
