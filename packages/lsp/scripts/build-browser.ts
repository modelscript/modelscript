// SPDX-License-Identifier: AGPL-3.0-or-later

import { BROWSER_PROCESS_BANNER, createNodeBuiltinsIgnorePlugin } from "@modelscript/dsl";
import * as esbuild from "esbuild";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import * as zlib from "zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgDir, "../..");

const ignorePlugin = createNodeBuiltinsIgnorePlugin();

/**
 * Replaces multi-megabyte static catalog JSON/snapshot tables with empty mutable arrays
 * in the browser LSP bundle so they are lazy-fetched on demand from `.json.gz` assets.
 */
const externalizeHeavyCatalogsPlugin: esbuild.Plugin = {
  name: "externalize-heavy-catalogs",
  setup(build) {
    build.onLoad(
      { filter: /[/\\]languages[/\\]sysml2[/\\](?:src-gen|dist[/\\]src-gen)[/\\]kerml-snapshot\.(?:ts|js)$/ },
      () => ({
        contents:
          'export const KERML_STDLIB_URI = "sysml2://stdlib/KerML.sysml";\nexport const kermlStdlibEntries = [];\n',
        loader: "js",
      }),
    );
    build.onLoad(
      {
        filter:
          /[/\\]languages[/\\]pscad[/\\](?:src|dist(?:[/\\]src)?)[/\\]catalog[/\\]pscad-master-lib-symbols\.json$/,
      },
      () => ({ contents: "[]", loader: "json" }),
    );
    build.onLoad(
      {
        filter:
          /[/\\]languages[/\\]pscad[/\\](?:src|dist(?:[/\\]src)?)[/\\]catalog[/\\]pscad-master-lib-diagrams\.json$/,
      },
      () => ({ contents: "[]", loader: "json" }),
    );
  },
};

async function writeCompressedCatalogAssets(fs: typeof import("fs")) {
  const distDir = path.join(pkgDir, "dist");
  fs.mkdirSync(distDir, { recursive: true });

  // 1. SysML2 KerML stdlib snapshot
  const sysmlSnapshotCandidates = [
    path.join(repoRoot, "languages/sysml2/dist/src-gen/kerml-snapshot.js"),
    path.join(repoRoot, "languages/sysml2/src-gen/kerml-snapshot.ts"),
  ];
  const sysmlSnapshotPath = sysmlSnapshotCandidates.find((p) => fs.existsSync(p));
  if (sysmlSnapshotPath) {
    const mod = (await import(pathToFileURL(sysmlSnapshotPath).href)) as { kermlStdlibEntries?: unknown[] };
    const entries = mod.kermlStdlibEntries ?? [];
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(entries), "utf-8"), { level: 9 });
    fs.writeFileSync(path.join(distDir, "sysml2-kerml-snapshot.json.gz"), gz);
    console.log(
      `Generated dist/sysml2-kerml-snapshot.json.gz (${entries.length} entries, ${(gz.length / 1024).toFixed(1)} KB)`,
    );
  }

  // 2. PSCAD Master Library symbols + diagrams
  for (const [srcRel, outName] of [
    ["languages/pscad/src/catalog/pscad-master-lib-symbols.json", "pscad-master-lib-symbols.json.gz"],
    ["languages/pscad/src/catalog/pscad-master-lib-diagrams.json", "pscad-master-lib-diagrams.json.gz"],
  ] as const) {
    const srcPath = path.join(repoRoot, srcRel);
    if (fs.existsSync(srcPath)) {
      const gz = zlib.gzipSync(fs.readFileSync(srcPath), { level: 9 });
      fs.writeFileSync(path.join(distDir, outName), gz);
      console.log(`Generated dist/${outName} (${(gz.length / 1024).toFixed(1)} KB)`);
    }
  }

  // 3. MSL 4.1.0 compact precompiled symbol index (avoids parsing ~86 transitive .mo files on cold open)
  const mslSnapOut = path.join(distDir, "msl-4.1.0-symbol-index.json.gz");
  const mslRoot = path.join(repoRoot, "data/libraries/Modelica/4.1.0/extracted/Modelica");
  const forceMslSnap = process.argv.includes("--force-msl-snapshot");
  if ((!fs.existsSync(mslSnapOut) || forceMslSnap) && fs.existsSync(mslRoot)) {
    const [{ createModelicaWorkspaceIndex }, { createWasmParser }] = await Promise.all([
      import("@modelscript/modelica"),
      import("@modelscript/modelica/parser"),
    ]);
    const tablesPath = path.join(repoRoot, "languages/modelica/dist/parser.tables.bin");
    if (fs.existsSync(tablesPath)) {
      const { parser } = await createWasmParser(tablesPath);
      const ws = createModelicaWorkspaceIndex() as {
        register: (uri: string, loader: () => unknown, parentFQN?: string) => void;
        getIndex: (opts?: { eager?: boolean }) => { symbols: Map<number, any> };
      };
      const walkMo = (dir: string, pkgPrefix: string): void => {
        for (const entry of fs.readdirSync(dir)) {
          const full = path.join(dir, entry);
          const st = fs.statSync(full);
          if (st.isDirectory()) {
            walkMo(full, pkgPrefix ? `${pkgPrefix}.${entry}` : entry);
          } else if (entry.endsWith(".mo")) {
            const parts = pkgPrefix.split(".");
            if (entry === "package.mo") parts.pop();
            const parentFQN = parts.join(".");
            const uri = "modelica:/lib/Modelica 4.1.0/" + full.slice(mslRoot.length + 1).replace(/\\/g, "/");
            const text = fs.readFileSync(full, "utf-8");
            const tree = parser.parse(text);
            ws.register(uri, () => tree?.rootNode ?? null, parentFQN);
          }
        }
      };
      walkMo(mslRoot, "Modelica");
      const idx = ws.getIndex({ eager: true });
      const fileIdxMap = new Map<string, number>();
      const fileList: string[] = [];
      const compactEntries: unknown[] = [];
      for (const e of idx.symbols.values()) {
        let fIdx = -1;
        if (e.resourceId) {
          fIdx = fileIdxMap.get(e.resourceId) ?? -1;
          if (fIdx === -1) {
            fIdx = fileList.length;
            fileList.push(e.resourceId);
            fileIdxMap.set(e.resourceId, fIdx);
          }
        }
        const meta = e.metadata ? { ...e.metadata } : undefined;
        if (meta) {
          delete meta.description;
          delete meta.documentation;
        }
        compactEntries.push([
          e.id,
          e.parentId ?? null,
          e.kind,
          e.name,
          e.ruleName,
          e.startOffset,
          e.endOffset,
          fIdx,
          meta && Object.keys(meta).length > 0 ? meta : undefined,
        ]);
      }
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ files: fileList, entries: compactEntries }), "utf-8"), {
        level: 9,
      });
      fs.writeFileSync(mslSnapOut, gz);
      console.log(
        `Generated dist/msl-4.1.0-symbol-index.json.gz (${compactEntries.length} entries, ${(gz.length / 1024).toFixed(1)} KB)`,
      );
    }
  }
}

async function run() {
  const fs = await import("fs");
  await writeCompressedCatalogAssets(fs);
  const commonOptions: esbuild.BuildOptions = {
    bundle: true,
    platform: "browser",
    target: "es2022",
    minify: true,
    keepNames: true,
    sourcemap: "linked",
    banner: {
      js: `${BROWSER_PROCESS_BANNER}\n`,
    },
    define: {
      "process.env": "{}",
      "process.browser": "true",
    },
    inject: [path.join(__dirname, "process-polyfill.js")],
    logOverride: {
      "empty-import-meta": "silent",
    },
    plugins: [externalizeHeavyCatalogsPlugin, ignorePlugin],
  };

  const browserOutDir = path.join(pkgDir, "dist", "browser");
  if (fs.existsSync(browserOutDir)) {
    fs.rmSync(browserOutDir, { recursive: true, force: true });
  }
  console.log("Bundling classic IIFE browserServerMain.ts, simWorker.ts, and reasonerWorkerEntry.ts with esbuild...");
  await esbuild.build({
    ...commonOptions,
    entryPoints: [
      path.resolve(pkgDir, "src/browserServerMain.ts"),
      path.resolve(pkgDir, "src/simWorker.ts"),
      path.resolve(pkgDir, "src/reasonerWorkerEntry.ts"),
    ],
    outdir: browserOutDir,
    format: "iife",
    banner: {
      js: `${BROWSER_PROCESS_BANNER}\nvar process = globalThis.process;\n`,
    },
    define: {
      ...commonOptions.define,
      "import.meta.url": "self.location.href",
    },
  });

  const esmOutDir = path.join(pkgDir, "dist", "esm");
  if (fs.existsSync(esmOutDir)) {
    fs.rmSync(esmOutDir, { recursive: true, force: true });
  }
  console.log("Bundling code-split ESM browserServerMain.ts and reasonerWorkerEntry.ts with esbuild...");
  await esbuild.build({
    ...commonOptions,
    entryPoints: [path.resolve(pkgDir, "src/browserServerMain.ts"), path.resolve(pkgDir, "src/reasonerWorkerEntry.ts")],
    outdir: esmOutDir,
    format: "esm",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
  });
  console.log("Bundle completed successfully!");

  const assetGz = path.resolve(pkgDir, "assets/msl-icons.json.gz");
  const distGz = path.resolve(pkgDir, "dist/msl-icons.json.gz");
  if (fs.existsSync(assetGz)) {
    fs.copyFileSync(assetGz, distGz);
    console.log("Copied msl-icons.json.gz to dist/");
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
