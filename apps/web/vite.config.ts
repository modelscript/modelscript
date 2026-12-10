// SPDX-License-Identifier: AGPL-3.0-or-later

import react from "@vitejs/plugin-react";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import { defineConfig, type Plugin } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

const gzipAsync = promisify(gzip);
const brotliCompressAsync = promisify(brotliCompress);

interface StaticCopyTarget {
  src?: string;
  content?: string;
  dest: string;
  rename?: string;
}

const BASE_LANGUAGE_EXTENSIONS_MAP: Record<string, string[]> = {
  adams: [".adm", ".cmd", ".acf"],
  aspen: [".bkp", ".inp", ".apw"],
  autosar: [".arxml"],
  c: [".c", ".h"],
  ccsds: [".oem", ".omm", ".opm", ".ocm", ".tdm", ".ndm"],
  cfd: [".su2", ".cfg"],
  csv: [".csv", ".tsv"],
  easy5: [".ezmf", ".ez5", ".easy5"],
  eclipse: [".data", ".inc", ".grdecl"],
  energyplus: [".idf", ".epJSON"],
  epanet: [".inp", ".net"],
  fea: [".inp", ".bdf", ".dat", ".fem", ".k"],
  fortran: [".f90", ".f95", ".f03", ".f08", ".f", ".for"],
  gensys: [".gen", ".tsimf", ".runf", ".mplotf", ".optif", ".fresf"],
  gtsuite: [".gtm", ".gtp"],
  ibis: [".ibs", ".ebd", ".pkg"],
  jsbsim: [".xml"],
  lps: [".lps", ".lpsx"],
  modelica: [".mo"],
  modelscript: [".msx", ".modelscript"],
  olga: [".genkey", ".key", ".inp"],
  opendrive: [".xodr"],
  opendss: [".dss"],
  openscenario: [".xosc"],
  owl2: [".ofn", ".owl", ".owl2", ".fss", ".ttl"],
  plcopen: [".st", ".iec", ".plcopen"],
  pscad: [".pscx", ".pslx"],
  psse: [".raw", ".dyr", ".seq"],
  relap5: [".i", ".relap"],
  reqif: [".reqif", ".reqifz"],
  rocets: [".roc", ".rocets", ".inp"],
  sbml: [".sbml", ".xml"],
  scad: [".scad"],
  sima: [".sima", ".stask"],
  simpack: [".spck", ".sim", ".sub"],
  simulink: [".slx", ".mdl"],
  spice: [".sp", ".cir", ".net", ".lib", ".sub"],
  ssp: [".ssd", ".ssv", ".ssm", ".ssp"],
  step: [".step", ".stp", ".p21"],
  swmm: [".inp", ".swmm"],
  sysml2: [".sysml", ".kerml", ".sysml2"],
  touchstone: [".s1p", ".s2p", ".s3p", ".s4p", ".snp", ".ts"],
  urdf: [".urdf", ".sdf", ".xacro"],
  "verilog-a": [".va", ".vams"],
};

function parseLanguageTsExtensions(langDir: string): string[] {
  const langTsPath = path.join(langDir, "src", "language.ts");
  if (!fs.existsSync(langTsPath)) return [];
  try {
    const src = fs.readFileSync(langTsPath, "utf-8");
    const match = src.match(/fileExtensions\s*:\s*\[([^\]]*)\]/);
    if (!match?.[1]) return [];
    const exts: string[] = [];
    for (const token of match[1].matchAll(/["']([^"']+)["']/g)) {
      if (token[1]) exts.push(token[1]);
    }
    return exts;
  } catch {
    return [];
  }
}

function buildLanguageExtensionsMap(): Record<string, string[]> {
  const result: Record<string, string[]> = { ...BASE_LANGUAGE_EXTENSIONS_MAP };
  const languagesRoot = path.resolve(import.meta.dirname, "../../languages");
  if (!fs.existsSync(languagesRoot)) return result;

  for (const entry of fs.readdirSync(languagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const lang = entry.name;
    const langDir = path.join(languagesRoot, lang);
    const merged = new Set<string>();

    const pkgPath = path.join(langDir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
          modelscript?: { extensions?: unknown };
        };
        if (Array.isArray(pkg.modelscript?.extensions)) {
          for (const ext of pkg.modelscript.extensions) {
            if (typeof ext === "string" && ext.trim()) {
              merged.add(ext.trim());
            }
          }
        }
      } catch {
        // Ignore malformed package.json
      }
    }

    for (const ext of parseLanguageTsExtensions(langDir)) {
      merged.add(ext);
    }

    for (const ext of BASE_LANGUAGE_EXTENSIONS_MAP[lang] ?? []) {
      merged.add(ext);
    }

    if (merged.size > 0) {
      result[lang] = Array.from(merged);
    }
  }
  return result;
}

const LANGUAGE_EXTENSIONS_MAP: Record<string, string[]> = buildLanguageExtensionsMap();

function discoverAvailableFileIcons(): Record<string, string> {
  const iconsDir = path.resolve(import.meta.dirname, "public/file-icons");
  if (!fs.existsSync(iconsDir)) return {};
  const map: Record<string, string> = {};
  for (const f of fs.readdirSync(iconsDir).sort()) {
    const lower = f.toLowerCase();
    if (lower.endsWith(".svg")) {
      map[lower.slice(0, -4)] = f;
    } else if (lower.endsWith(".png")) {
      const name = lower.slice(0, -4);
      if (!(name in map)) map[name] = f;
    }
  }
  return map;
}

function discoverLanguageMaturityTiers(): Record<string, "beta" | "alpha" | "pre-alpha"> {
  const languagesRoot = path.resolve(import.meta.dirname, "../../languages");
  const map: Record<string, "beta" | "alpha" | "pre-alpha"> = {};
  if (!fs.existsSync(languagesRoot)) return map;
  for (const entry of fs.readdirSync(languagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgPath = path.join(languagesRoot, entry.name, "package.json");
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        modelscript?: { tier?: unknown };
      };
      const tier = pkg.modelscript?.tier;
      map[entry.name.toLowerCase()] = tier === "beta" || tier === "alpha" || tier === "pre-alpha" ? tier : "pre-alpha";
    } catch {
      map[entry.name.toLowerCase()] = "pre-alpha";
    }
  }
  return map;
}

function discoverLanguageWasmTargets(): {
  targets: StaticCopyTarget[];
  manifest: { id: string; extensions: string[]; wasm: string; tables?: string }[];
} {
  const languagesRoot = path.resolve(import.meta.dirname, "../../languages");
  const targets: StaticCopyTarget[] = [];
  const manifest: { id: string; extensions: string[]; wasm: string; tables?: string }[] = [];

  if (fs.existsSync(languagesRoot)) {
    const entries = fs.readdirSync(languagesRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lang = entry.name;
      const distTables = path.join(languagesRoot, lang, "dist", "parser.tables.bin");
      const distWasm = path.join(languagesRoot, lang, "dist", "parser.wasm");
      const rootWasm = path.join(languagesRoot, lang, "parser.wasm");

      if (fs.existsSync(distTables)) {
        const tablesFileName = `${lang}.tables.bin`;
        targets.push({
          src: `../../languages/${lang}/dist/parser.tables.bin`,
          dest: "lsp/server/dist",
          rename: tablesFileName,
        });
        manifest.push({
          id: lang,
          extensions: LANGUAGE_EXTENSIONS_MAP[lang] ?? [`.${lang}`],
          wasm: "modelscript-core.wasm",
          tables: tablesFileName,
        });
      } else {
        const wasmPath = fs.existsSync(distWasm)
          ? `../../languages/${lang}/dist/parser.wasm`
          : fs.existsSync(rootWasm)
            ? `../../languages/${lang}/parser.wasm`
            : null;
        if (wasmPath) {
          const wasmFileName = `${lang}.wasm`;
          targets.push({
            src: wasmPath,
            dest: "lsp/server/dist",
            rename: wasmFileName,
          });
          manifest.push({
            id: lang,
            extensions: LANGUAGE_EXTENSIONS_MAP[lang] ?? [`.${lang}`],
            wasm: wasmFileName,
          });
        } else {
          continue;
        }
      }

      const distBindings = path.join(languagesRoot, lang, "dist", "src-gen", "bindings.js");
      const srcGenBindings = path.join(languagesRoot, lang, "src-gen", "bindings.js");
      const bindingsPath = fs.existsSync(distBindings)
        ? `../../languages/${lang}/dist/src-gen/bindings.js`
        : fs.existsSync(srcGenBindings)
          ? `../../languages/${lang}/src-gen/bindings.js`
          : null;
      if (bindingsPath) {
        targets.push({
          src: bindingsPath,
          dest: "lsp/server/dist",
          rename: `${lang}.bindings.js`,
        });
      }
    }
  }

  // Serve the shared XML v2 parser tables for the Dedicated CST Edit Worker (covers all ~25 XML languages)
  const sharedXmlTables = path.resolve(import.meta.dirname, "../../packages/dsl/dist/xml/parser.tables.bin");
  const sharedXmlWasm = path.resolve(import.meta.dirname, "../../packages/dsl/dist/xml/parser.wasm");
  if (fs.existsSync(sharedXmlTables)) {
    targets.push({
      src: "../../packages/dsl/dist/xml/parser.tables.bin",
      dest: "lsp/server/dist",
      rename: "xml.tables.bin",
    });
  } else if (fs.existsSync(sharedXmlWasm)) {
    targets.push({
      src: "../../packages/dsl/dist/xml/parser.wasm",
      dest: "lsp/server/dist",
      rename: "xml.wasm",
    });
  }

  return { targets, manifest };
}

function collectLspEsmTargets(): StaticCopyTarget[] {
  const esmRoot = path.resolve(import.meta.dirname, "../../packages/lsp/dist/esm");
  if (!fs.existsSync(esmRoot)) return [];
  const targets: StaticCopyTarget[] = [];
  const walk = (dir: string, relDir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, nextRel);
      } else if (entry.name.endsWith(".js") && !entry.name.endsWith(".map")) {
        targets.push({
          src: `../../packages/lsp/dist/esm/${nextRel}`,
          dest: relDir ? `lsp/server/dist/esm/${relDir}` : "lsp/server/dist/esm",
        });
      }
    }
  };
  walk(esmRoot, "");
  return targets;
}

function inlineStaticCopy(targets: StaticCopyTarget[]): Plugin {
  return {
    name: "inline-static-copy",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = req.url?.split("?")[0] || "";
        for (const target of targets) {
          const fileName = target.rename || (target.src ? path.basename(target.src) : "");
          const servedPath = "/" + path.join(target.dest, fileName).replace(/\\/g, "/");
          if (reqPath === servedPath) {
            if (target.content !== undefined) {
              if (fileName.endsWith(".json")) {
                res.setHeader("Content-Type", "application/json");
              }
              res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
              res.end(target.content);
              return;
            }
            if (target.src) {
              const fullSrc = path.resolve(import.meta.dirname, target.src);
              if (fs.existsSync(fullSrc)) {
                if (fileName.endsWith(".wasm")) {
                  res.setHeader("Content-Type", "application/wasm");
                  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
                } else if (fileName.endsWith(".js")) {
                  res.setHeader("Content-Type", "application/javascript");
                  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
                } else if (fileName.endsWith(".json")) {
                  res.setHeader("Content-Type", "application/json");
                  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
                } else if (fileName.endsWith(".zip")) {
                  res.setHeader("Content-Type", "application/zip");
                }
                fs.createReadStream(fullSrc).pipe(res);
                return;
              }
            }
          }
        }
        // Dynamically serve freshly built LSP ESM chunks so rebuilding packages/lsp
        // while the Vite dev server is running does not 404 on updated chunk hashes.
        if (reqPath.startsWith("/lsp/server/dist/esm/") && reqPath.endsWith(".js")) {
          const esmRoot = path.resolve(import.meta.dirname, "../../packages/lsp/dist/esm");
          const relPath = reqPath.slice("/lsp/server/dist/esm/".length);
          const fullSrc = path.resolve(esmRoot, relPath);
          if (fullSrc.startsWith(esmRoot + path.sep) && fs.existsSync(fullSrc)) {
            res.setHeader("Content-Type", "application/javascript");
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
            fs.createReadStream(fullSrc).pipe(res);
            return;
          }
        }
        if (
          reqPath.startsWith("/lsp/server/dist/") &&
          (reqPath.endsWith(".wasm") ||
            reqPath.endsWith(".js") ||
            reqPath.endsWith(".json") ||
            reqPath.endsWith(".zip") ||
            reqPath.endsWith(".gz"))
        ) {
          res.statusCode = 404;
          res.end("Asset not found");
          return;
        }
        next();
      });
    },
    async writeBundle() {
      const outDir = path.resolve(import.meta.dirname, "dist");
      for (const target of targets) {
        const fileName = target.rename || (target.src ? path.basename(target.src) : "");
        if (!fileName) continue;
        if (target.content !== undefined) {
          const destDir = path.resolve(outDir, target.dest);
          await fs.promises.mkdir(destDir, { recursive: true });
          const destFile = path.resolve(destDir, fileName);
          await fs.promises.writeFile(destFile, target.content, "utf-8");
          continue;
        }
        if (target.src) {
          const fullSrc = path.resolve(import.meta.dirname, target.src);
          if (fs.existsSync(fullSrc)) {
            const destDir = path.resolve(outDir, target.dest);
            await fs.promises.mkdir(destDir, { recursive: true });
            const destFile = path.resolve(destDir, fileName);
            await fs.promises.copyFile(fullSrc, destFile);
          }
        }
      }
    },
  };
}

const PRECOMPRESS_MIN_BYTES = 10 * 1024;
const PRECOMPRESS_EXTENSIONS = new Set([".js", ".css", ".wasm", ".svg", ".json"]);
const PRECOMPRESS_SKIP_EXTENSIONS = new Set([".gz", ".br", ".zip"]);

async function collectPrecompressFiles(dir: string, out: string[]): Promise<void> {
  if (!fs.existsSync(dir)) return;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectPrecompressFiles(fullPath, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (PRECOMPRESS_SKIP_EXTENSIONS.has(ext) || !PRECOMPRESS_EXTENSIONS.has(ext)) {
      continue;
    }
    const stat = await fs.promises.stat(fullPath);
    if (stat.size > PRECOMPRESS_MIN_BYTES) {
      out.push(fullPath);
    }
  }
}

/**
 * Precompresses static build artifacts (> 10 KB) under `dist/assets/`,
 * `dist/lsp/server/dist/`, and `dist/wasm/` into `.gz` and `.br` sidecars during `vite build`.
 */
function precompressDistPlugin(): Plugin {
  return {
    name: "precompress-dist",
    apply: "build",
    async closeBundle() {
      const outDir = path.resolve(import.meta.dirname, "dist");
      const candidates: string[] = [];
      await collectPrecompressFiles(path.join(outDir, "assets"), candidates);
      await collectPrecompressFiles(path.join(outDir, "lsp", "server", "dist"), candidates);
      await collectPrecompressFiles(path.join(outDir, "wasm"), candidates);
      if (candidates.length === 0) return;

      const concurrency = 8;
      let nextIndex = 0;
      const worker = async () => {
        while (nextIndex < candidates.length) {
          const idx = nextIndex++;
          const filePath = candidates[idx];
          if (!filePath) continue;
          const raw = await fs.promises.readFile(filePath);
          const [gzBuf, brBuf] = await Promise.all([
            gzipAsync(raw, { level: 6 }),
            brotliCompressAsync(raw, {
              params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
            }),
          ]);
          await Promise.all([
            fs.promises.writeFile(`${filePath}.gz`, gzBuf),
            fs.promises.writeFile(`${filePath}.br`, brBuf),
          ]);
        }
      };

      const workerCount = Math.min(concurrency, candidates.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    },
  };
}

const DOCS_ROUTE_PREFIXES = [
  "/docs",
  "/blog",
  "/guide",
  "/modelscript",
  "/architecture",
  "/algorithms",
  "/cli",
  "/languages",
  "/reference",
  "/industries",
  "/network",
  "/pricing",
  "/contact",
  "/trademark",
  "/terms",
  "/privacy",
  "/cookies",
  "/vp-icons",
  // Docs-portal runtime data (per-language examples, OG cards). Without these, requests fall through
  // to the SPA `index.html` fallback and binary/JSON consumers receive HTML (`<!doctype …`).
  "/data",
  "/og",
  "/wasm/mujoco",
];

const DOCS_EXACT_PATHS = new Set([
  "/",
  "/docs",
  "/docs/",
  "/vp-icons.css",
  "/sitemap.xml",
  "/hashmap.json",
  "/modelscript-reference-manual.pdf",
  "/favicon.svg",
  "/sandbox-empty-placeholder.svg",
]);

function getMimeTypeForDocFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".ico":
      return "image/x-icon";
    case ".pdf":
      return "application/pdf";
    case ".xml":
      return "application/xml; charset=utf-8";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}

function unifiedDocsPlugin(): Plugin {
  const docsWorkspaceDir = path.resolve(import.meta.dirname, "../docs");
  const docsSourceDir = path.resolve(docsWorkspaceDir, "docs");
  const docsDistDir = path.resolve(docsSourceDir, ".vitepress/dist");

  let isBuildingDocs = false;
  let pendingRebuild = false;
  let devServer: import("vite").ViteDevServer | null = null;

  const triggerDocsBuild = (_fullBuild: boolean) => {
    if (isBuildingDocs) {
      pendingRebuild = true;
      return;
    }
    isBuildingDocs = true;
    const child = spawn("pnpm", ["nx", "build", "@modelscript/docs"], {
      cwd: docsWorkspaceDir,
      stdio: "ignore",
      env: { ...process.env, NODE_ENV: "production", INCLUDE_DRAFTS: "1" },
    });
    child.on("close", (code) => {
      isBuildingDocs = false;
      if (code === 0) {
        devServer?.ws.send({ type: "full-reload" });
      }
      if (pendingRebuild) {
        pendingRebuild = false;
        triggerDocsBuild(true);
      }
    });
  };

  return {
    name: "unified-docs-portal",
    configureServer(server) {
      devServer = server;
      if (fs.existsSync(docsWorkspaceDir) && !fs.existsSync(path.join(docsDistDir, "index.html"))) {
        try {
          execFileSync("pnpm", ["nx", "build", "@modelscript/docs"], {
            cwd: docsWorkspaceDir,
            stdio: "inherit",
            env: { ...process.env, NODE_ENV: "production", INCLUDE_DRAFTS: "1" },
          });
        } catch {
          triggerDocsBuild(true);
        }
      } else if (fs.existsSync(docsWorkspaceDir) && !fs.existsSync(path.join(docsDistDir, ".drafts-included"))) {
        triggerDocsBuild(true);
      }

      if (fs.existsSync(docsSourceDir)) {
        server.watcher.add(docsSourceDir);
        server.watcher.on("change", (changedPath) => {
          const norm = changedPath.replace(/\\/g, "/");
          if (
            norm.startsWith(docsSourceDir.replace(/\\/g, "/")) &&
            !norm.includes("/.vitepress/dist/") &&
            !norm.includes("/.vitepress/cache/") &&
            !norm.includes("/.vitepress/.temp/") &&
            !norm.includes("/.temp/") &&
            !norm.includes("/public/lsp/") &&
            !norm.includes("/public/assets/docs-editor/") &&
            !norm.includes("/public/og/") &&
            !norm.includes("/public/blog/og/") &&
            !norm.includes("/public/data/") &&
            !norm.includes("/public/assets/slm-datasets/") &&
            !norm.endsWith("/public/modelscript-reference-manual.pdf") &&
            !norm.includes("/public/blog/rss.xml") &&
            !norm.includes("/public/blog/atom.xml") &&
            !norm.includes("/public/blog/feed.json")
          ) {
            triggerDocsBuild(false);
          }
        });
      }

      server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") {
          next();
          return;
        }
        const rawUrl = req.url?.split("?")[0] || "";
        if (!rawUrl) {
          next();
          return;
        }

        if (rawUrl === "/docs" || rawUrl === "/docs/") {
          res.statusCode = 302;
          res.setHeader("Location", "/guide/introduction");
          res.end();
          return;
        }

        const matchesPrefix = DOCS_ROUTE_PREFIXES.some((p) => rawUrl === p || rawUrl.startsWith(`${p}/`));
        const matchesExact = DOCS_EXACT_PATHS.has(rawUrl);
        const isDocsAsset = rawUrl.startsWith("/assets/");

        if (!matchesPrefix && !matchesExact && !isDocsAsset) {
          next();
          return;
        }

        const strippedPath =
          rawUrl === "/"
            ? "index.html"
            : rawUrl.startsWith("/docs/")
              ? rawUrl.slice("/docs/".length)
              : rawUrl.replace(/^\/+/, "");

        const safeRel = path
          .normalize(strippedPath)
          .replace(/^(\.\.[/\\])+/, "")
          .replace(/^[/\\]+/, "");

        if (fs.existsSync(docsDistDir)) {
          const candidates = [
            path.resolve(docsDistDir, safeRel),
            path.resolve(docsDistDir, `${safeRel}.html`),
            path.resolve(docsDistDir, safeRel, "index.html"),
          ];

          for (const candidate of candidates) {
            const relToRoot = path.relative(docsDistDir, candidate);
            if (!relToRoot || relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
              continue;
            }
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              if (
                candidate.endsWith(".html") ||
                rawUrl === "/assets/docs-editor/docs-editor-mount.js" ||
                rawUrl === "/assets/docs-editor/docs-editor-mount.css"
              ) {
                res.setHeader("Cache-Control", "no-store");
              }
              res.setHeader("Content-Type", getMimeTypeForDocFile(candidate));
              fs.createReadStream(candidate).pipe(res);
              return;
            }
          }
        }

        if (rawUrl.startsWith("/assets/docs-editor/")) {
          const cachedEditorRoot = path.resolve(docsWorkspaceDir, ".cache/docs-editor");
          const editorRel = path
            .normalize(rawUrl.slice("/assets/docs-editor/".length))
            .replace(/^(\.\.[/\\])+/, "")
            .replace(/^[/\\]+/, "");
          const cachedCandidate = path.resolve(cachedEditorRoot, editorRel);
          const relToCache = path.relative(cachedEditorRoot, cachedCandidate);
          if (
            relToCache &&
            !relToCache.startsWith("..") &&
            !path.isAbsolute(relToCache) &&
            fs.existsSync(cachedCandidate) &&
            fs.statSync(cachedCandidate).isFile()
          ) {
            if (
              rawUrl === "/assets/docs-editor/docs-editor-mount.js" ||
              rawUrl === "/assets/docs-editor/docs-editor-mount.css"
            ) {
              res.setHeader("Cache-Control", "no-store");
            }
            res.setHeader("Content-Type", getMimeTypeForDocFile(cachedCandidate));
            fs.createReadStream(cachedCandidate).pipe(res);
            return;
          }
        }

        if (rawUrl.startsWith("/lsp/server/dist/")) {
          const assetFile = rawUrl.slice("/lsp/server/dist/".length);
          if (
            assetFile === "ModelicaStandardLibrary_v4.1.0.zip" ||
            assetFile === "OpenIPSL_v3.1.0.zip" ||
            assetFile === "SysML-v2-Release-2026-03.zip" ||
            assetFile === "SPICE-Standard-1.0.0.zip"
          ) {
            const scriptZipPath = path.resolve(import.meta.dirname, "../../scripts", assetFile);
            if (fs.existsSync(scriptZipPath)) {
              res.setHeader("Content-Type", "application/zip");
              fs.createReadStream(scriptZipPath).pipe(res);
              return;
            }
          }
        }

        if (
          rawUrl.startsWith("/assets/docs-editor/") ||
          rawUrl.startsWith("/lsp/") ||
          rawUrl.startsWith("/data/") ||
          rawUrl.startsWith("/wasm/mujoco/")
        ) {
          res.statusCode = 404;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end("Not found");
          return;
        }

        next();
      });
    },
  };
}

const { targets: languageWasmTargets, manifest: languagesManifest } = discoverLanguageWasmTargets();

/**
 * Discovers declarative `language({ ui: { panels, stencils, simulationCards } })`
 * contributions across `languages/*` and exposes them via `virtual:modelscript-language-ui`
 * as lazy-loaded `import(...)` factories for ModelScript Editor and Artifact viewers.
 */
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

function modelscriptLanguageUiPlugin(): Plugin {
  const virtualId = "virtual:modelscript-language-ui";
  const resolvedVirtualId = `\0${virtualId}`;
  const cacheFilePath = path.resolve(import.meta.dirname, "node_modules/.cache/modelscript-language-ui-v3.json");
  let memCache: { fingerprint: string; code: string } | null = null;
  let inFlightLoad: Promise<string> | null = null;

  const generateVirtualModule = async (): Promise<string> => {
    const languagesRoot = path.resolve(import.meta.dirname, "../../languages");
    const { fingerprint, uiDirs } = computeLanguageUiFingerprint(languagesRoot);
    if (memCache && memCache.fingerprint === fingerprint) {
      return memCache.code;
    }
    try {
      if (fs.existsSync(cacheFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(cacheFilePath, "utf-8")) as { fingerprint?: string; code?: string };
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

      const panelMetaEntries: string[] = [];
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
        const safeJsStr = (s: string): string =>
          JSON.stringify(s)
            .replace(/</g, "\\u003c")
            .replace(/>/g, "\\u003e")
            .replace(/\u2028/g, "\\u2028")
            .replace(/\u2029/g, "\\u2029");
        for (const panel of single.ui.panels) {
          const importSpec = safeJsStr(panel.resolvedEntryPath);
          const safeExportName = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(panel.exportName) ? panel.exportName : "default";
          const loaderExpr =
            safeExportName === "default"
              ? `() => import(${importSpec})`
              : `() => import(${importSpec}).then((m) => ({ default: m[${safeJsStr(safeExportName)}] }))`;

          panelMetaEntries.push(
            JSON.stringify({
              languageId: panel.languageId,
              id: panel.id,
              viewType: panel.viewType,
              title: panel.title,
              shortTitle: panel.shortTitle,
              targets: panel.targets,
              artifactViewTypes: panel.artifactViewTypes,
            }),
          );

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
          const importSpec = safeJsStr(card.resolvedEntryPath);
          const safeExportName = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(card.exportName) ? card.exportName : "default";
          const loaderExpr =
            safeExportName === "default"
              ? `() => import(${importSpec})`
              : `() => import(${importSpec}).then((m) => ({ default: m[${safeJsStr(safeExportName)}] }))`;
          simCardEntries.push(
            `{ languageId: ${JSON.stringify(card.languageId)}, id: ${JSON.stringify(card.id)}, title: ${JSON.stringify(card.title)}, load: ${loaderExpr} }`,
          );
        }
      }

      const code = `
export const LANGUAGE_PANEL_META = [${panelMetaEntries.join(",\n")}];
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
export const LANGUAGE_PANEL_META = [];
export const EDITOR_PANEL_LOADERS = {};
export const ARTIFACT_PANEL_LOADERS = {};
export const LANGUAGE_STENCILS = {};
export const LANGUAGE_SIMULATION_CARDS = [];
export const LANGUAGE_TOOLBAR_BUTTONS = {};
`;
    }
  };

  const getCachedOrLoad = (): Promise<string> => {
    if (!inFlightLoad) {
      inFlightLoad = generateVirtualModule().finally(() => {
        inFlightLoad = null;
      });
    }
    return inFlightLoad;
  };

  return {
    name: "modelscript-language-ui",
    configureServer() {
      // Pre-warm virtual language UI module asynchronously on dev server startup
      void getCachedOrLoad();
    },
    resolveId(id) {
      if (id === virtualId) return resolvedVirtualId;
      return null;
    },
    async load(id) {
      if (id !== resolvedVirtualId) return null;
      return getCachedOrLoad();
    },
  };
}

// Only mount the unified VitePress docs/landing/blog portal in dev:flagship (`VITE_SERVE_DOCS_PORTAL=true`).
// In local, federated, and corporate environments, `/` jumps straight into the social platform SPA.
const serveDocsPortal = process.env["VITE_SERVE_DOCS_PORTAL"] === "true";

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    ...(serveDocsPortal ? [unifiedDocsPlugin()] : []),
    modelscriptLanguageUiPlugin(),
    react(),
    tsconfigPaths({ root: import.meta.dirname }),
    inlineStaticCopy(
      [
        // LSP WebWorker bundle + assets (WASM, standard library zips)
        // The LSP server resolves paths as ${extensionUri}/server/dist/...
        // With extensionUri = origin + "/lsp", files are served at /lsp/server/dist/...
        {
          content: fs
            .readFileSync(path.resolve(import.meta.dirname, "../../node_modules/assemblyscript/dist/asc.js"), "utf-8")
            .replace(/from"assemblyscript"/g, 'from"./assemblyscript.js"')
            .replace(/from"binaryen"/g, 'from"./binaryen.js"')
            .replace(/from"long"/g, 'from"./long.js"'),
          dest: "assets/asc",
          rename: "asc.js",
        },
        {
          content: fs
            .readFileSync(
              path.resolve(import.meta.dirname, "../../node_modules/assemblyscript/dist/assemblyscript.js"),
              "utf-8",
            )
            .replace(/from"binaryen"/g, 'from"./binaryen.js"')
            .replace(/from"long"/g, 'from"./long.js"'),
          dest: "assets/asc",
          rename: "assemblyscript.js",
        },
        {
          src: "../../node_modules/binaryen/index.js",
          dest: "assets/asc",
          rename: "binaryen.js",
        },
        {
          src: "../../node_modules/long/index.js",
          dest: "assets/asc",
          rename: "long.js",
        },
        {
          src: "../../packages/lsp/dist/browser/browserServerMain.js",
          dest: "lsp/server/dist",
        },
        {
          src: "../../packages/lsp/dist/browser/simWorker.js",
          dest: "lsp/server/dist",
        },
        ...collectLspEsmTargets(),
        {
          content: JSON.stringify(languagesManifest, null, 2),
          dest: "lsp/server/dist",
          rename: "languages-manifest.json",
        },
        ...languageWasmTargets,
        {
          src: "../../packages/dsl/dist/modelscript-core.wasm",
          dest: "lsp/server/dist",
        },
        {
          src: "../../packages/runtime/build/release.wasm",
          dest: "lsp/server/dist",
          rename: "release.wasm",
        },
        {
          src: "../../node_modules/occt-import-js/dist/occt-import-js.wasm",
          dest: "lsp/server/dist",
        },
        {
          src: "../../node_modules/sql.js/dist/sql-wasm-browser.wasm",
          dest: "lsp/server/dist",
        },
        {
          src: "../../scripts/ModelicaStandardLibrary_v4.1.0.zip",
          dest: "lsp/server/dist",
        },
        {
          src: "../../packages/lsp/dist/msl-icons.json.gz",
          dest: "lsp/server/dist",
        },
        {
          src: "../../packages/lsp/dist/sysml2-kerml-snapshot.json.gz",
          dest: "lsp/server/dist",
        },
        {
          src: "../../packages/lsp/dist/pscad-master-lib-symbols.json.gz",
          dest: "lsp/server/dist",
        },
        {
          src: "../../packages/lsp/dist/pscad-master-lib-diagrams.json.gz",
          dest: "lsp/server/dist",
        },
        {
          src: "../../scripts/OpenIPSL_v3.1.0.zip",
          dest: "lsp/server/dist",
        },
        {
          src: "../../scripts/SysML-v2-Release-2026-03.zip",
          dest: "lsp/server/dist",
        },
        {
          src: "../../scripts/SPICE-Standard-1.0.0.zip",
          dest: "lsp/server/dist",
        },
        // SUNDIALS CVODE WebAssembly solver binaries and ES module glue for browser simulation
        {
          src: "../../packages/simulate/src/wasm/sundials.js",
          dest: "wasm",
        },
        {
          src: "../../packages/simulate/src/wasm/sundials.wasm",
          dest: "wasm",
        },
        // MuJoCo WASM runtime and ES module glue for 6-DOF Physical AI browser rollouts
        {
          src: "../docs/docs/public/wasm/mujoco/mujoco.js",
          dest: "wasm/mujoco",
        },
        {
          src: "../docs/docs/public/wasm/mujoco/mujoco.wasm",
          dest: "wasm/mujoco",
        },
      ].filter((t) => {
        if (t.content !== undefined) return true;
        if (!t.src) return false;
        const resolved = path.resolve(import.meta.dirname, t.src);
        const exists = fs.existsSync(resolved);
        if (!exists && process.env["VITE_REQUIRE_STDLIBS"] === "true") {
          throw new Error(
            `[vite.config.ts] Required standard library asset is missing: ${resolved}. Run scripts/fetch-stdlibs.sh first.`,
          );
        }
        if (!exists && process.env["NODE_ENV"] === "production" && !process.env["VITEST"]) {
          console.warn(`[vite.config.ts] Optional standard library asset not found: ${t.src}`);
        }
        return exists;
      }),
    ),
    precompressDistPlugin(),
  ],
  worker: {
    format: "es",
  },
  build: {
    target: ["es2022", "safari15"],
    minify: "esbuild",
    reportCompressedSize: false,
    chunkSizeWarningLimit: 15000,
    modulePreload: {
      resolveDependencies(_filename, deps, { hostType }) {
        if (hostType !== "html") return deps;
        const lazyOnlyChunks = [
          "vendor-three",
          "vendor-charts",
          "vendor-monaco",
          "vendor-webllm",
          "vendor-graph-layout",
          "vendor-mermaid",
          "vendor-antv",
        ];
        return deps.filter((dep) => !lazyOnlyChunks.some((chunk) => dep.includes(chunk)));
      },
    },
    rolldownOptions: {
      preserveEntrySignatures: "allow-extension",
      onwarn(warning, warn) {
        if (warning.code === "INEFFECTIVE_DYNAMIC_IMPORT") return;
        warn(warning);
      },
      output: {
        strictExecutionOrder: true,
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            {
              name: "core-react",
              priority: 100,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return (
                  normId.includes("vite/preload-helper") ||
                  /\/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom|styled-components|stylis|@emotion\/is-prop-valid|shallowequal|@oxc-project\/runtime|clsx|react-is)\//.test(
                    normId,
                  )
                );
              },
            },
            {
              name: "vendor-primer",
              priority: 95,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return normId.includes("/node_modules/") && normId.includes("@primer");
              },
            },
            {
              name: "vendor-dompurify",
              priority: 90,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return normId.includes("/node_modules/") && normId.includes("dompurify");
              },
            },
            {
              name: "vendor-three",
              priority: 80,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return (
                  normId.includes("/node_modules/") && (normId.includes("three") || normId.includes("@react-three"))
                );
              },
            },
            {
              name: "vendor-charts",
              priority: 75,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return (
                  normId.includes("/node_modules/") &&
                  (normId.includes("recharts") || normId.includes("d3-scale") || normId.includes("vega"))
                );
              },
            },
            {
              name: "vendor-antv",
              priority: 70,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return normId.includes("/node_modules/") && normId.includes("@antv");
              },
            },
            {
              name: "vendor-graph-layout",
              priority: 68,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return normId.includes("/node_modules/") && (normId.includes("dagre") || normId.includes("elkjs"));
              },
            },
            {
              name: "vendor-mermaid",
              priority: 65,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return (
                  normId.includes("/node_modules/") &&
                  (normId.includes("mermaid") || normId.includes("cytoscape") || normId.includes("katex"))
                );
              },
            },
            {
              name: "vendor-monaco",
              priority: 60,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return (
                  normId.includes("/node_modules/") &&
                  (normId.includes("monaco-editor") || normId.includes("@monaco-editor"))
                );
              },
            },
            {
              name: "vendor-webllm",
              priority: 55,
              test(id: string) {
                const normId = id.replace(/\\/g, "/");
                return normId.includes("/node_modules/") && normId.includes("@mlc-ai/web-llm");
              },
            },
          ],
        },
      },
    },
  },
  define: {
    "process.env": {},
    "process.browser": true,
    "process.versions": {},
    __AVAILABLE_FILE_ICONS__: JSON.stringify(discoverAvailableFileIcons()),
    __LANGUAGE_MATURITY_TIERS__: JSON.stringify(discoverLanguageMaturityTiers()),
    __APP_RELEASE__: JSON.stringify(
      process.env["VITE_APP_RELEASE"] || process.env["GITHUB_SHA"]?.slice(0, 12) || "dev",
    ),
  },
  resolve: {
    alias: [
      { find: /^node:url$/, replacement: path.resolve(import.meta.dirname, "src/util/node-url-shim.ts") },
      { find: /^url$/, replacement: path.resolve(import.meta.dirname, "src/util/node-url-shim.ts") },
      { find: /^node:child_process$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^child_process$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:fs\/promises$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^fs\/promises$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:fs$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^fs$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:os$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^os$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:path$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^path$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:readline\/promises$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^readline\/promises$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:readline$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^readline$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:zlib$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^zlib$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:crypto$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^crypto$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:net$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^net$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:events$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^events$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:module$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^module$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^node:worker_threads$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
      { find: /^worker_threads$/, replacement: path.resolve(import.meta.dirname, "src/util/node-shims.ts") },
    ],
    dedupe: ["react", "react-dom", "react-router-dom", "styled-components", "@primer/react", "three"],
  },
  optimizeDeps: {
    entries: ["index.html"],
    holdUntilCrawlEnd: false,
    include: [
      "@antv/layout",
      "@mlc-ai/web-llm",
      "@monaco-editor/react",
      "@primer/octicons-react",
      "@primer/react",
      "@react-three/drei",
      "@react-three/fiber",
      "@react-three/xr",
      "@svgdotjs/svg.js",
      "@tanstack/react-virtual",
      "adm-zip",
      "assemblyscript/asc",
      "assemblyscript/dist/asc.js",
      "axios",
      "cytoscape",
      "d3-scale",
      "dompurify",
      "emoji-picker-react",
      "fflate",
      "katex",
      "lodash/debounce",
      "marked",
      "media-typer",
      "mermaid",
      "monaco-editor",
      "monaco-editor/editor/editor.worker.js",
      "mqtt",
      "occt-import-js",
      "pako",
      "papaparse",
      "parse-data-url",
      "qrcode",
      "react",
      "react-dom",
      "react-dom/client",
      "react-dropzone",
      "react-markdown",
      "react-router-dom",
      "react-simple-maps",
      "react-vega",
      "react/jsx-dev-runtime",
      "react/jsx-runtime",
      "recharts",
      "remark-directive",
      "remark-gfm",
      "sql.js",
      "styled-components",
      "three",
      "three-stdlib",
      "three/examples/jsm/loaders/GCodeLoader.js",
      "three/examples/jsm/loaders/GLTFLoader.js",
      "three/examples/jsm/postprocessing/EffectComposer.js",
      "three/examples/jsm/postprocessing/OutputPass.js",
      "three/examples/jsm/postprocessing/RenderPass.js",
      "three/examples/jsm/postprocessing/SSAOPass.js",
      "three/examples/jsm/utils/BufferGeometryUtils.js",
      "three/webgpu",
      "typescript",
      "unist-util-visit",
      "vega",
      "vega-embed",
      "vega-lite",
      "vscode-languageserver",
      "vscode-languageserver-protocol/browser",
      "vscode-languageserver-types",
      "ws",
      "yaml",
      "zustand",
    ],
    exclude: ["@sparkjsdev/spark"],
  },
  server: {
    host: "0.0.0.0",
    port: 3000,
    strictPort: true,
    allowedHosts: [".trycloudflare.com", ".ts.net", ".ngrok-free.app", ".ngrok.io"],
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
        xfwd: true,
        configure(proxy) {
          // Suppress default noisy proxy error logging when running frontend-only (`pnpm run dev:web`)
          proxy.removeAllListeners("error");
          proxy.on("error", (_err, req, res) => {
            if (!res || !("writeHead" in res) || res.headersSent) return;
            const url = (req.url || "").split("?")[0] || "";
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-ModelScript-Offline-Dev", "1");
            if (url === "/api/v1/analytics/pageview" || url === "/api/v1/analytics/client-error") {
              res.writeHead(204);
              res.end();
              return;
            }
            if (url === "/api/v1/waitlist/config") {
              res.writeHead(200);
              res.end(JSON.stringify({ turnstileEnabled: false }));
              return;
            }
            if (
              url === "/api/v1/instance/capabilities" ||
              url === "/api/v1/flags" ||
              url === "/api/v1/instance/banner" ||
              url === "/api/v1/instance/branding"
            ) {
              res.writeHead(200);
              res.end("{}");
              return;
            }
            if (url === "/api/v1/libraries/models/stream") {
              res.writeHead(200);
              res.end(
                JSON.stringify({
                  total: 0,
                  offset: 0,
                  limit: 48,
                  hasMore: false,
                  models: [],
                  availablePackages: [],
                  packageDependencies: {},
                }),
              );
              return;
            }
            if (url === "/api/v1/libraries" || url === "/api/v1/packages") {
              res.writeHead(200);
              res.end(JSON.stringify({ packages: [], total: 0 }));
              return;
            }
            res.writeHead(503);
            res.end(JSON.stringify({ error: "Local backend API (:3001) is not running." }));
          });
        },
      },
      "/.well-known": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
        xfwd: true,
      },
      "/nodeinfo": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
        xfwd: true,
      },
      "/actor": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
        xfwd: true,
      },
      "/thumbnails": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
        xfwd: true,
      },
      "/vscode": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
        xfwd: true,
        ws: true,
      },
      "/vscode-static": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
        xfwd: true,
      },
      "/static": {
        target: "http://127.0.0.1:3001",
        changeOrigin: true,
        xfwd: true,
      },
    },
  },
});
