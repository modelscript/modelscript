// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stages @modelscript/lsp browser worker artifacts and per-language WASM parsers
 * into `docs/public/lsp/server/dist/` so VitePress can lazy-boot the full 93+
 * language LSP & digital-thread verifier on user interaction without bloating the
 * initial landing-page JS bundle.
 */

import fs from "node:fs";
import path from "node:path";
import { stageAnatomyAtlasAssets } from "../../../scripts/fetch-anatomy-atlas.js";
import { LANGUAGES } from "../docs/.vitepress/theme/data/languages.js";
import { buildSemanticCodePreviewLines, type SemanticPreviewStats } from "./semantic-code-preview.js";
import { stageSlmDatasets } from "./stage-slm-datasets.js";

const LANGUAGE_EXTENSIONS_MAP: Record<string, string[]> = {
  adams: [".adm", ".cmd", ".acf"],
  aspen: [".bkp", ".inp", ".apw"],
  autosar: [".arxml"],
  c: [".c", ".h"],
  ccsds: [".oem", ".omm", ".opm", ".ocm", ".tdm", ".ndm"],
  cfd: [".su2", ".cfg"],
  csv: [".csv", ".tsv"],
  easy5: [".ezmf", ".ez5", ".easy5"],
  eclipse: [".data", ".inc", ".grdecl"],
  intersect: [".ixf", ".ixpy"],
  tnavigator: [".tnav"],
  cmg: [".cmg"],
  nexus: [".fcs", ".nx"],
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
  qif: [".qif"],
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

// Populate extensions for all 170 languages from the canonical docs language registry
for (const lang of LANGUAGES) {
  const parsed = lang.ext
    .split(/[\s,/]+/)
    .map((e) => e.trim())
    .filter((e) => e.startsWith(".") && e.length > 1);
  if (parsed.length > 0) {
    const existing = LANGUAGE_EXTENSIONS_MAP[lang.slug] ?? [];
    const merged = Array.from(new Set([...existing, ...parsed]));
    LANGUAGE_EXTENSIONS_MAP[lang.slug] = merged;
  }
}

const docsRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(docsRoot, "../..");
const args = new Set(process.argv.slice(2));
const stageToDist = args.has("--dist");
const cleanPublic = args.has("--clean-public");
const includeOfflineStdlibs = args.has("--offline-stdlibs");
const publicLspDir = path.join(docsRoot, "docs", "public", "lsp");
const publicExamplesDir = path.join(docsRoot, "docs", "public", "data", "examples");
const publicSlmDatasetsDir = path.join(docsRoot, "docs", "public", "assets", "slm-datasets");

if (cleanPublic) {
  fs.rmSync(publicLspDir, { recursive: true, force: true });
  fs.rmSync(publicExamplesDir, { recursive: true, force: true });
  fs.rmSync(publicSlmDatasetsDir, { recursive: true, force: true });
  console.log(`[stage-lsp-assets] Cleaned ${path.relative(repoRoot, publicLspDir)} before build`);
  process.exit(0);
}

const outDir = stageToDist
  ? path.join(docsRoot, "docs", ".vitepress", "dist", "lsp", "server", "dist")
  : path.join(publicLspDir, "server", "dist");

fs.mkdirSync(outDir, { recursive: true });

let copiedCount = 0;
let skippedCount = 0;

function copyIfChanged(src: string, dest: string): boolean {
  if (!fs.existsSync(src)) return false;
  const srcStat = fs.statSync(src);
  if (fs.existsSync(dest)) {
    const destStat = fs.statSync(dest);
    if (destStat.ino === srcStat.ino && destStat.dev === srcStat.dev) {
      skippedCount++;
      return true;
    }
    if (destStat.size === srcStat.size && srcStat.mtimeMs <= destStat.mtimeMs) {
      skippedCount++;
      return true;
    }
    fs.unlinkSync(dest);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.linkSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
  }
  copiedCount++;
  return true;
}

copyIfChanged(
  path.join(repoRoot, "packages/lsp/dist/browser/browserServerMain.js"),
  path.join(outDir, "browserServerMain.js"),
);
copyIfChanged(path.join(repoRoot, "packages/lsp/dist/browser/simWorker.js"), path.join(outDir, "simWorker.js"));
copyIfChanged(path.join(repoRoot, "packages/runtime/build/release.wasm"), path.join(outDir, "release.wasm"));
copyIfChanged(path.join(repoRoot, "packages/webgpu-slm/build/release.wasm"), path.join(outDir, "slm-release.wasm"));
copyIfChanged(
  path.join(repoRoot, "node_modules/occt-import-js/dist/occt-import-js.wasm"),
  path.join(outDir, "occt-import-js.wasm"),
);
// browserServerMain sets serverDistBase to `.../server/dist`, so getOcct resolves
// `occt-import-js.wasm` from outDir rather than outDir/esm/. Remove any stale duplicate.
const staleEsmOcct = path.join(outDir, "esm", "occt-import-js.wasm");
if (fs.existsSync(staleEsmOcct)) {
  fs.unlinkSync(staleEsmOcct);
}
copyIfChanged(
  path.join(repoRoot, "node_modules/sql.js/dist/sql-wasm-browser.wasm"),
  path.join(outDir, "sql-wasm-browser.wasm"),
);
copyIfChanged(
  path.join(repoRoot, "packages/dsl/dist/modelscript-core.wasm"),
  path.join(outDir, "modelscript-core.wasm"),
);
copyIfChanged(path.join(repoRoot, "packages/lsp/dist/msl-icons.json.gz"), path.join(outDir, "msl-icons.json.gz"));
for (const catalogName of [
  "sysml2-kerml-snapshot.json.gz",
  "pscad-master-lib-symbols.json.gz",
  "pscad-master-lib-diagrams.json.gz",
]) {
  const srcCatalog = path.join(repoRoot, "packages/lsp/dist", catalogName);
  if (!copyIfChanged(srcCatalog, path.join(outDir, catalogName))) {
    console.warn(
      `[stage-lsp-assets] Missing externalized catalog ${path.relative(repoRoot, srcCatalog)} — run @modelscript/lsp build first.`,
    );
  }
}
const sharedXmlTables = path.join(repoRoot, "packages/dsl/dist/xml/parser.tables.bin");
const sharedXmlWasm = path.join(repoRoot, "packages/dsl/dist/xml/parser.wasm");
if (fs.existsSync(sharedXmlTables)) {
  copyIfChanged(sharedXmlTables, path.join(outDir, "xml.tables.bin"));
} else {
  copyIfChanged(sharedXmlWasm, path.join(outDir, "xml.wasm"));
}
if (includeOfflineStdlibs) {
  copyIfChanged(
    path.join(repoRoot, "scripts/ModelicaStandardLibrary_v4.1.0.zip"),
    path.join(outDir, "ModelicaStandardLibrary_v4.1.0.zip"),
  );
  copyIfChanged(path.join(repoRoot, "scripts/OpenIPSL_v3.1.0.zip"), path.join(outDir, "OpenIPSL_v3.1.0.zip"));
  copyIfChanged(
    path.join(repoRoot, "scripts/SysML-v2-Release-2026-03.zip"),
    path.join(outDir, "SysML-v2-Release-2026-03.zip"),
  );
  copyIfChanged(path.join(repoRoot, "scripts/SPICE-Standard-1.0.0.zip"), path.join(outDir, "SPICE-Standard-1.0.0.zip"));
} else {
  for (const zipName of [
    "ModelicaStandardLibrary_v4.1.0.zip",
    "OpenIPSL_v3.1.0.zip",
    "SysML-v2-Release-2026-03.zip",
    "SPICE-Standard-1.0.0.zip",
  ]) {
    const destZip = path.join(outDir, zipName);
    if (fs.existsSync(destZip)) {
      fs.unlinkSync(destZip);
    }
  }
}

// Stage ESM LSP server + chunks so worker `{ type: "module" }` loads on first try
const lspEsmRoot = path.join(repoRoot, "packages/lsp/dist/esm");
const outEsmRoot = path.join(outDir, "esm");
if (fs.existsSync(lspEsmRoot)) {
  const expectedEsmFiles = new Set<string>();
  const walkEsm = (dir: string, rel: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const nextRel = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) {
        walkEsm(full, nextRel);
      } else if (entry.name.endsWith(".js") && !entry.name.endsWith(".map")) {
        expectedEsmFiles.add(nextRel);
        copyIfChanged(full, path.join(outEsmRoot, nextRel));
      }
    }
  };
  walkEsm(lspEsmRoot, "");

  // Prune stale hashed ESM chunks from prior builds
  if (fs.existsSync(outEsmRoot)) {
    const pruneEsm = (dir: string, rel: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const nextRel = rel ? path.join(rel, entry.name) : entry.name;
        if (entry.isDirectory()) {
          pruneEsm(full, nextRel);
        } else if (!expectedEsmFiles.has(nextRel)) {
          fs.unlinkSync(full);
        }
      }
    };
    pruneEsm(outEsmRoot, "");
  }
}

// Stage SUNDIALS CVODE WASM solver assets for in-browser simulation
const lspWasmDir = stageToDist
  ? path.join(docsRoot, "docs", ".vitepress", "dist", "lsp", "wasm")
  : path.join(publicLspDir, "wasm");
copyIfChanged(path.join(repoRoot, "packages/simulate/src/wasm/sundials.js"), path.join(lspWasmDir, "sundials.js"));
copyIfChanged(path.join(repoRoot, "packages/simulate/src/wasm/sundials.wasm"), path.join(lspWasmDir, "sundials.wasm"));

const languagesRoot = path.join(repoRoot, "languages");
const manifest: { id: string; extensions: string[]; wasm: string; tables?: string }[] = [];

if (fs.existsSync(languagesRoot)) {
  for (const entry of fs.readdirSync(languagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const lang = entry.name;
    const distTables = path.join(languagesRoot, lang, "dist", "parser.tables.bin");
    const distWasm = path.join(languagesRoot, lang, "dist", "parser.wasm");
    const rootWasm = path.join(languagesRoot, lang, "parser.wasm");
    let staged = false;

    if (fs.existsSync(distTables)) {
      const tablesFileName = `${lang}.tables.bin`;
      copyIfChanged(distTables, path.join(outDir, tablesFileName));
      manifest.push({
        id: lang,
        extensions: LANGUAGE_EXTENSIONS_MAP[lang] ?? [`.${lang}`],
        wasm: "modelscript-core.wasm",
        tables: tablesFileName,
      });
      staged = true;
    } else {
      const wasmSrc = fs.existsSync(distWasm) ? distWasm : fs.existsSync(rootWasm) ? rootWasm : null;
      if (wasmSrc) {
        const wasmFileName = `${lang}.wasm`;
        copyIfChanged(wasmSrc, path.join(outDir, wasmFileName));
        manifest.push({
          id: lang,
          extensions: LANGUAGE_EXTENSIONS_MAP[lang] ?? [`.${lang}`],
          wasm: wasmFileName,
        });
        staged = true;
      }
    }

    if (staged) {
      const distBindings = path.join(languagesRoot, lang, "dist", "src-gen", "bindings.js");
      const srcGenBindings = path.join(languagesRoot, lang, "src-gen", "bindings.js");
      const bindingsSrc = fs.existsSync(distBindings)
        ? distBindings
        : fs.existsSync(srcGenBindings)
          ? srcGenBindings
          : null;
      if (bindingsSrc) {
        copyIfChanged(bindingsSrc, path.join(outDir, `${lang}.bindings.js`));
      }
    }
  }
}

const manifestPath = path.join(outDir, "languages-manifest.json");
const manifestJson = JSON.stringify(manifest, null, 2);
if (!fs.existsSync(manifestPath) || fs.readFileSync(manifestPath, "utf-8") !== manifestJson) {
  fs.writeFileSync(manifestPath, manifestJson, "utf-8");
}
console.log(
  `[stage-lsp-assets] Staged ${manifest.length} language WASM parsers (${copiedCount} updated, ${skippedCount} cached) in ${path.relative(repoRoot, outDir)}`,
);

// Split language-examples.generated.json into per-slug static JSON files so VitePress
// does not inline 31 MB of example payloads into page frontmatter JS chunks.
const examplesJsonPath = path.join(docsRoot, "docs", ".vitepress", "theme", "data", "language-examples.generated.json");
const examplesOutDir = stageToDist
  ? path.join(docsRoot, "docs", ".vitepress", "dist", "data", "examples")
  : publicExamplesDir;

if (fs.existsSync(examplesJsonPath)) {
  const srcStat = fs.statSync(examplesJsonPath);
  const stampPath = path.join(examplesOutDir, ".stamp");
  const expectedStamp = `v4:${Math.trunc(srcStat.mtimeMs)}:${srcStat.size}`;
  const currentStamp = fs.existsSync(stampPath) ? fs.readFileSync(stampPath, "utf-8").trim() : "";
  if (currentStamp !== expectedStamp) {
    fs.mkdirSync(examplesOutDir, { recursive: true });
    const examples = JSON.parse(fs.readFileSync(examplesJsonPath, "utf-8")) as Array<Record<string, unknown>>;
    const codePreviews: Record<string, { filename: string; lines: string[] }> = {};
    const semStats: SemanticPreviewStats = { wasmEnhanced: 0, shikiFallback: 0 };
    for (const ex of examples) {
      if (!ex?.slug || typeof ex.slug !== "string") continue;
      fs.writeFileSync(path.join(examplesOutDir, `${ex.slug}.json`), JSON.stringify(ex), "utf-8");
      const livePayload = {
        slug: ex.slug,
        name: ex.name,
        ext: ex.ext,
        filename: ex.filename,
        title: ex.title,
        description: ex.description,
        viewLabel: ex.viewLabel,
        code: ex.code,
        lineCount: ex.lineCount,
        permalinkToken: ex.permalinkToken,
        companionFiles: ex.companionFiles,
      };
      fs.writeFileSync(path.join(examplesOutDir, `${ex.slug}.live.json`), JSON.stringify(livePayload), "utf-8");

      if (typeof ex.svgDark === "string" && ex.svgDark.trim()) {
        fs.writeFileSync(path.join(examplesOutDir, `${ex.slug}.dark.svg`), ex.svgDark, "utf-8");
      }
      if (typeof ex.svgLight === "string" && ex.svgLight.trim()) {
        fs.writeFileSync(path.join(examplesOutDir, `${ex.slug}.light.svg`), ex.svgLight, "utf-8");
      }

      const filename = typeof ex.filename === "string" ? ex.filename : "";
      const rawCode = typeof ex.code === "string" ? ex.code : "";
      const previewLines = await buildSemanticCodePreviewLines(
        repoRoot,
        ex.slug,
        rawCode,
        ex.highlightedLines,
        semStats,
      );
      codePreviews[ex.slug] = { filename, lines: previewLines };
    }
    fs.writeFileSync(path.join(examplesOutDir, "code-previews.json"), JSON.stringify(codePreviews), "utf-8");
    fs.writeFileSync(stampPath, expectedStamp, "utf-8");
    console.log(
      `[stage-lsp-assets] Staged ${examples.length} per-slug language examples in ${path.relative(repoRoot, examplesOutDir)} (${semStats.wasmEnhanced} WASM semantic, ${semStats.shikiFallback} Shiki fallback)`,
    );
  }
}

const slmBundlePath = await stageSlmDatasets();
console.log(`[stage-lsp-assets] Staged SLM starter datasets in ${path.relative(repoRoot, slmBundlePath)}`);

const anatomyStage = await stageAnatomyAtlasAssets({
  repoRoot,
  distAssetsDir: stageToDist ? path.join(docsRoot, "docs", ".vitepress", "dist", "assets", "anatomy") : undefined,
});
console.log(
  `[stage-lsp-assets] Staged anatomy GLB atlas in ${path.relative(repoRoot, anatomyStage.outDir)} (${anatomyStage.stagedGlbs} fetched, ${anatomyStage.cachedGlbs} cached)`,
);

if (stageToDist) {
  const publicMujocoDir = path.join(docsRoot, "docs", "public", "wasm", "mujoco");
  const distMujocoDir = path.join(docsRoot, "docs", ".vitepress", "dist", "wasm", "mujoco");
  const mjJs = path.join(publicMujocoDir, "mujoco.js");
  const mjWasm = path.join(publicMujocoDir, "mujoco.wasm");
  if (fs.existsSync(mjJs) && fs.existsSync(mjWasm)) {
    fs.mkdirSync(distMujocoDir, { recursive: true });
    for (const fileName of ["mujoco.js", "mujoco.wasm", "LICENSE", "NOTICE", "manifest.json"]) {
      const srcFile = path.join(publicMujocoDir, fileName);
      if (fs.existsSync(srcFile)) {
        fs.copyFileSync(srcFile, path.join(distMujocoDir, fileName));
      }
    }
    console.log(`[stage-lsp-assets] Staged MuJoCo WASM assets in ${path.relative(repoRoot, distMujocoDir)}`);
  }
}
