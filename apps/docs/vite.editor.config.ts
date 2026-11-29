// SPDX-License-Identifier: AGPL-3.0-or-later

import react from "@vitejs/plugin-react";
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
  return {
    name: "browser-node-builtins-shim",
    enforce: "pre" as const,
    resolveId(source: string) {
      if (NODE_BUILTIN_SPECIFIERS.has(source)) {
        return shimPath;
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

function modelscriptLanguageUiPlugin() {
  const virtualId = "virtual:modelscript-language-ui";
  const resolvedVirtualId = `\0${virtualId}`;

  return {
    name: "modelscript-language-ui",
    resolveId(id: string) {
      if (id === virtualId) return resolvedVirtualId;
      return null;
    },
    async load(id: string) {
      if (id !== resolvedVirtualId) return null;
      const languagesRoot = path.resolve(import.meta.dirname, "../../languages");
      try {
        const { discoverWorkspaceLanguages } = await import("@modelscript/ide-packager");
        const discovered = await discoverWorkspaceLanguages(languagesRoot);

        const modelscriptLoaderEntries: string[] = [];
        const artifactLoaderEntries: string[] = [];
        const seenModelScriptKeys = new Set<string>();
        const seenArtifactKeys = new Set<string>();

        for (const panel of discovered.ui.panels) {
          const importSpec = JSON.stringify(panel.resolvedEntryPath);
          const loaderExpr =
            panel.exportName === "default"
              ? `() => import(${importSpec})`
              : `() => import(${importSpec}).then((m) => ({ default: m[${JSON.stringify(panel.exportName)}] }))`;

          if (panel.targets.includes("modelscript")) {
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

        const simCardEntries = discovered.ui.simulationCards.map((card) => {
          const importSpec = JSON.stringify(card.resolvedEntryPath);
          const loaderExpr =
            card.exportName === "default"
              ? `() => import(${importSpec})`
              : `() => import(${importSpec}).then((m) => ({ default: m[${JSON.stringify(card.exportName)}] }))`;
          return `{ languageId: ${JSON.stringify(card.languageId)}, id: ${JSON.stringify(card.id)}, title: ${JSON.stringify(card.title)}, load: ${loaderExpr} }`;
        });

        return `
export const EDITOR_PANEL_LOADERS = {\n  ${modelscriptLoaderEntries.join(",\n  ")}\n};
export const ARTIFACT_PANEL_LOADERS = {\n  ${artifactLoaderEntries.join(",\n  ")}\n};
export const LANGUAGE_STENCILS = ${JSON.stringify(discovered.ui.stencilsByLanguage, null, 2)};
export const LANGUAGE_SIMULATION_CARDS = [${simCardEntries.join(",\n")}];
export const LANGUAGE_TOOLBAR_BUTTONS = ${JSON.stringify(discovered.ui.toolbarButtonsByLanguage ?? {}, null, 2)};
`;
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
  plugins: [react(), createBrowserNodeBuiltinsShimPlugin(), modelscriptLanguageUiPlugin()],
  worker: {
    format: "es",
    plugins: () => [createBrowserNodeBuiltinsShimPlugin()],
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
