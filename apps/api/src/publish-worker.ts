// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Child process script for processing a published library.
 *
 * Runs SVG rendering + metadata extraction in a separate process
 * so the main API event loop stays completely unblocked.
 *
 * Receives job data via IPC message: { name, version, libraryPath }
 * Sends IPC messages: { type: 'progress', classesProcessed } and { type: 'complete', classesProcessed }
 */

import { createWasmParser } from "@modelscript/dsl";
import {
  QueryEngine,
  UnifiedWorkspace,
  type ManufacturingManifestSection,
  type MemoryShardContract,
} from "@modelscript/runtime";
import { indexStepDocument, stepLanguage } from "@modelscript/step";
import {
  createSysML2WorkspaceIndex,
  loadEmbeddedKerMLStdlib,
  queryHooks as sysml2QueryHooks,
} from "@modelscript/sysml2/factory";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { initializeArtifactSystem } from "./artifacts/index.js";
import { getArtifactRegistry } from "./artifacts/registry.js";
import type { ClassMetadata } from "./database.js";
import { LibraryDatabase } from "./database.js";
import { enqueueBtxDerivation } from "./routes/btx.js";
import { collectPackageSourceFiles, compileDatasetShards } from "./services/dataset-compiler.js";
import { DiskAnnMemoryService } from "./services/diskann-memory.js";
import { evaluatePublishedRlvrEnvironment, writeRlvrCardArtifact } from "./services/rlvr-publish-ci.js";
import { LibraryStorage } from "./storage.js";
import { convertStepBufferToJson } from "./util/cad-converter.js";
import { extractModelicaComponentsFromSource } from "./util/class-source-inspector.js";
import { indexDataPackageResources } from "./util/datapackage-indexer.js";
import { logger, reportError } from "./util/logger.js";
import { exportLspBundle } from "./util/lsp-bundle-exporter.js";
import {
  indexRemainingPolyglotFiles,
  indexSysmlFiles,
  renderPolyglotClassDiagramSvg,
} from "./util/polyglot-doc-indexer.js";
import { exportSalsaIndex } from "./util/salsa-index-exporter.js";
import { processLibrary } from "./util/svg-renderer.js";
import { readZipFileEntries } from "./util/zip-helpers.js";

const log = logger.child("publish-worker");

initializeArtifactSystem();
const artifactRegistry = getArtifactRegistry();

function getArtifactType(filename: string): string | null {
  const detected = artifactRegistry.detectType(filename);
  if (detected) return detected;
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".step" || ext === ".stp") return "cad";
  if (ext === ".sysml") return "sysml";
  if (ext === ".fmu") return "fmu";
  if (ext === ".csv") return "dataset";
  if (ext === ".tei" || ext === ".xml") return "tei-document";
  return null;
}

function sendErrorAndExit(msg: string, code: number = 1): void {
  if (typeof process.send === "function") {
    try {
      process.send({ type: "error", error: msg }, undefined, undefined, () => {
        process.exit(code);
      });
      setTimeout(() => process.exit(code), 500).unref();
      return;
    } catch {
      // Fall through to immediate exit
    }
  }
  process.exit(code);
}

process.on("uncaughtException", (err) => {
  const msg = err instanceof Error ? err.stack || err.message : String(err);
  log.fatal("Uncaught exception in publish-worker", { error: err });
  reportError(err, { component: "publish-worker", event: "uncaughtException", fatal: true });
  sendErrorAndExit(msg, 1);
});

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
  log.fatal("Unhandled rejection in publish-worker", { error: reason });
  reportError(reason, { component: "publish-worker", event: "unhandledRejection", fatal: true });
  sendErrorAndExit(msg, 1);
});

process.on(
  "message",
  async (data: {
    name: string;
    version: string;
    libraryPath: string;
    storageDir?: string | undefined;
    dbDir?: string | undefined;
    skipSvg?: boolean | undefined;
  }) => {
    const { name, version, libraryPath, storageDir, dbDir, skipSvg } = data;
    let exitCode = 0;

    const database = new LibraryDatabase(dbDir);
    const storage = LibraryStorage.fromEnv(storageDir);

    try {
      log.info("Processing published package", { package: name, version });

      const existingClasses = database.getClasses(name, version);
      const processedClassNames = new Set(existingClasses.map((c) => c.class_name));

      log.info("Checkpoint resume evaluated", {
        package: name,
        version,
        alreadyProcessed: processedClassNames.size,
      });

      let metadataBatch: ClassMetadata[] = [];
      let classCount = processedClassNames.size;

      let rootMetadata: { description: string | null; documentation: string | null } | null = null;

      const ignorePath = path.join(libraryPath, ".modelscriptignore");
      const ignorePatterns = ["node_modules", "dist", ".git"];
      if (fs.existsSync(ignorePath)) {
        const lines = fs.readFileSync(ignorePath, "utf-8").split("\n");
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith("#")) {
            ignorePatterns.push(trimmed.replace(/\/$/, ""));
          }
        }
      }

      const findPackageFiles = (currentDir: string, relPrefix = ""): string[] => {
        const found: string[] = [];
        if (!fs.existsSync(currentDir)) return found;
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        for (const entry of entries) {
          const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          const shouldIgnore = ignorePatterns.some(
            (p) => relPath === p || relPath.startsWith(p + "/") || entry.name === p || entry.name.startsWith(p + "/"),
          );
          if (shouldIgnore) continue;

          const fullPath = path.join(currentDir, entry.name);
          if (entry.isDirectory()) {
            found.push(...findPackageFiles(fullPath, relPath));
          } else if (entry.isFile()) {
            found.push(fullPath);
          }
        }
        return found;
      };

      const packageFiles = findPackageFiles(libraryPath);
      const modelicaFiles = packageFiles.filter((f) => f.endsWith(".mo"));
      const sysmlFiles = packageFiles.filter((f) => f.endsWith(".sysml") || f.endsWith(".kerml"));
      const stepFiles = packageFiles.filter((f) => f.endsWith(".step") || f.endsWith(".stp"));
      const msFiles = packageFiles.filter((f) => f.endsWith(".ms") || f.endsWith(".msx"));

      const hasModelica = modelicaFiles.length > 0;
      const hasSysML = sysmlFiles.length > 0;
      const hasStep = stepFiles.length > 0;

      log.info("Discovered package source files", {
        package: name,
        version,
        modelicaCount: modelicaFiles.length,
        sysmlCount: sysmlFiles.length,
        stepCount: stepFiles.length,
        msCount: msFiles.length,
      });

      // Extract declared cross-library dependencies from package.mo uses(...) and manifest before indexing
      const rootDependencies: Record<string, string> = {};
      const packageMoPath = path.join(libraryPath, "package.mo");
      if (fs.existsSync(packageMoPath)) {
        const content = fs.readFileSync(packageMoPath, "utf-8");
        const depRegex = /([a-zA-Z0-9_]+)\s*\(\s*version\s*=\s*"([^"]+)"/g;
        let match;
        while ((match = depRegex.exec(content)) !== null) {
          if (match[1] && match[2] && match[1] !== "conversion" && match[1] !== "from") {
            rootDependencies[match[1]] = match[2];
          }
        }
      }
      for (const mName of ["package.json", "modelscript.json"]) {
        const mPath = path.join(libraryPath, mName);
        if (fs.existsSync(mPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(mPath, "utf-8"));
            if (parsed?.dependencies && typeof parsed.dependencies === "object") {
              for (const [depKey, depVer] of Object.entries(parsed.dependencies)) {
                if (typeof depVer === "string" && !rootDependencies[depKey]) {
                  rootDependencies[depKey] = depVer;
                }
              }
            }
          } catch {
            // Optional package.json may be missing or malformed
          }
        }
      }

      const unifiedWs = new UnifiedWorkspace();
      unifiedWs.domainPartitioning = true;

      let queryEngineRef: QueryEngine | null = null;

      // 1. Process Modelica (if present)
      if (hasModelica) {
        log.info("Processing Modelica library", { package: name, version });

        // Resolve cross-library dependencies for hydration & boundary Merkle hashing
        const resolvedDeps: NonNullable<Parameters<typeof processLibrary>[4]>["dependencies"] = [];
        for (const [depName, requestedVer] of Object.entries(rootDependencies)) {
          if (depName === name) continue;
          const cleanReqVer = requestedVer.replace(/^[~^>=<\s]+/, "");
          const availableVers = await storage.versionsAsync(depName);
          let resolvedVer: string | undefined = availableVers.includes(cleanReqVer) ? cleanReqVer : availableVers[0];
          if (!resolvedVer) {
            const depPkg = database.getPackage(depName);
            if (depPkg) {
              const verRow = database.getPackageVersion(depPkg.id, cleanReqVer);
              if (verRow) resolvedVer = cleanReqVer;
            }
          }
          if (!resolvedVer) continue;

          const depExtracted = storage.getExtractedPath(depName, resolvedVer);
          const depBundlePath = path.join(path.dirname(storage.getIndexPath(depName, resolvedVer)), "lsp-bundle.zip");
          let bundleIndexJson:
            | {
                symbols: [number, unknown][];
                byName: [string, number[]][];
                childrenOf: [number | null, number[]][];
              }
            | undefined;
          if (fs.existsSync(depBundlePath)) {
            try {
              const entries = await readZipFileEntries(depBundlePath, (entryName) => entryName === "index.json");
              const idxBuf = entries.get("index.json");
              if (idxBuf) {
                bundleIndexJson = JSON.parse(idxBuf.toString("utf-8"));
              }
            } catch {
              // Dependency bundle index.json is optional; proceed without it
            }
          }
          const depIconHashes = database.getClassIconHashes(depName, resolvedVer);
          resolvedDeps.push({
            name: depName,
            version: resolvedVer,
            extractedPath: fs.existsSync(depExtracted) ? depExtracted : undefined,
            bundleIndexJson,
            iconHashes: depIconHashes,
          });
        }

        const prevVerInfo = database.getPreviousVersionClassHashes(name, version);
        const previousVersion = prevVerInfo
          ? {
              version: prevVerInfo.version,
              classes: prevVerInfo.classes,
              readSvg: (clsName: string, type: "icon" | "diagram") =>
                storage.readSvg(name, prevVerInfo.version, clsName, type),
            }
          : undefined;

        await processLibrary(
          libraryPath,
          processedClassNames,
          async (_className, metadata, svgs) => {
            if (metadata.className === name) {
              rootMetadata = metadata;
            }
            await storage.storeSvgAsync(name, version, metadata.className, svgs.icon, svgs.diagram);

            metadataBatch.push(metadata);
            if (metadataBatch.length >= 50) {
              database.storeClassBatch(name, version, metadataBatch);
              classCount += metadataBatch.length;
              metadataBatch = [];

              process.send?.({ type: "progress", classesProcessed: classCount });

              if (classCount % 100 === 0) {
                log.info("Processed class batch", { package: name, version, classesProcessed: classCount });
              }
            }
          },
          async (readyContext) => {
            queryEngineRef = readyContext.queryEngine;
          },
          {
            dependencies: resolvedDeps,
            previousVersion,
            skipSvg: Boolean(skipSvg),
          },
        );

        type SymbolIndexType = ConstructorParameters<typeof QueryEngine>[0];
        type SymbolEntryType = SymbolIndexType["symbols"] extends Map<number, infer E> ? E : never;

        if (queryEngineRef) {
          const qeWithIndex = queryEngineRef as unknown as { index: SymbolIndexType };
          unifiedWs.registerWorkspace("modelica", {
            version: 1,
            getIndex: () => qeWithIndex.index,
          });
        } else {
          // Fallback for polyglot packages with loose .mo files without a root package.mo
          const symbols = new Map<number, SymbolEntryType>();
          const byName = new Map<string, number[]>();
          const childrenOf = new Map<number | null, number[]>();
          let nextSeq = 1;

          for (const file of modelicaFiles) {
            try {
              const content = fs.readFileSync(file, "utf-8");
              const fileUri = "file://" + path.resolve(file);
              const classMatch = content.match(/\b(?:model|block|class|record|connector)\s+([A-Za-z_][A-Za-z0-9_]*)/);
              const className = classMatch ? (classMatch[1] ?? path.basename(file, ".mo")) : path.basename(file, ".mo");
              const baseClassMatch = content.match(/\bextends\s+([A-Za-z_][A-Za-z0-9_.:]*)/);
              const baseClasses = baseClassMatch ? [baseClassMatch[1]!] : [];

              if (!processedClassNames.has(className)) {
                const extractedComps = extractModelicaComponentsFromSource(content).map((c) => ({
                  name: c.component_name,
                  typeName: c.type_name,
                  description: c.description,
                  causality: c.causality,
                  variability: c.variability,
                  modifiers: c.modifiers.map((m) => ({ name: m.modifier_name, value: m.modifier_value })),
                }));
                metadataBatch.push({
                  className,
                  classKind: "model",
                  description: `Modelica model: ${className}`,
                  documentation: null,
                  baseClasses,
                  components: extractedComps,
                });
                processedClassNames.add(className);
              }

              const symId = nextSeq++;
              const entry = {
                id: symId,
                name: className,
                kind: "Class",
                ruleName: "class_definition",
                namePath: className,
                fieldName: null,
                startOffset: classMatch?.index ?? 0,
                endOffset: content.length,
                parentId: null,
                exports: [],
                inherits: baseClasses,
                resourceId: fileUri,
                metadata: {
                  qualifiedName: className,
                },
              } as unknown as SymbolEntryType;
              symbols.set(symId, entry);
              const existing = byName.get(className) || [];
              existing.push(symId);
              byName.set(className, existing);
              const roots = childrenOf.get(null) || [];
              roots.push(symId);
              childrenOf.set(null, roots);
            } catch (err) {
              log.warn("Failed to index Modelica file", { package: name, version, file, error: err });
            }
          }
          const modelicaIndex = { symbols, byName, childrenOf } as unknown as SymbolIndexType;
          unifiedWs.registerWorkspace("modelica", {
            version: 1,
            getIndex: () => modelicaIndex,
          });
        }
      }

      // 2. Process SysML v2 (if present)
      if (hasSysML) {
        log.info("Indexing SysML v2 files", { package: name, version, fileCount: sysmlFiles.length });
        const sysmlWs = createSysML2WorkspaceIndex();

        let sysmlParser: Awaited<ReturnType<typeof createWasmParser>>["parser"] | null = null;
        try {
          const require = createRequire(import.meta.url);
          const wasmPath = require.resolve("@modelscript/sysml2/parser.tables.bin");
          const sysmlResult = await createWasmParser(wasmPath);
          sysmlParser = sysmlResult.parser;
        } catch (e) {
          log.warn("Failed to initialize SysML2 parser wasm", { package: name, version, error: e });
        }

        if (sysmlParser) {
          loadEmbeddedKerMLStdlib(sysmlWs, sysmlParser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
        }

        const sysmlTextByUri = new Map<string, string>();
        type RegisterTreeReturn = ReturnType<NonNullable<Parameters<typeof sysmlWs.register>[1]>>;
        for (const file of sysmlFiles) {
          try {
            const text = fs.readFileSync(file, "utf-8");
            const fileUri = "file://" + path.resolve(file);
            sysmlTextByUri.set(fileUri, text);
            if (sysmlParser) {
              const tree = sysmlParser.parse(text);

              sysmlWs.register(fileUri, () => (tree ? (tree.rootNode as unknown as RegisterTreeReturn) : null));
            } else {
              sysmlWs.register(fileUri);
            }
          } catch (err) {
            log.warn("Failed to index SysML file", { package: name, version, file, error: err });
          }
        }
        unifiedWs.registerWorkspace("sysml2", sysmlWs);

        const sysmlIndexed = await indexSysmlFiles({
          extractedDir: libraryPath,
          packageName: name,
          version,
        });
        for (const item of sysmlIndexed) {
          if (!processedClassNames.has(item.metadata.className)) {
            if (item.metadata.className === name) {
              rootMetadata = item.metadata;
            }
            await storage.storeSvgAsync(name, version, item.metadata.className, item.iconSvg, item.diagramSvg);
            metadataBatch.push(item.metadata);
            processedClassNames.add(item.metadata.className);
          }
        }
      }

      // 3. Process STEP CAD (if present)
      if (hasStep) {
        log.info("Indexing STEP CAD files", { package: name, version, fileCount: stepFiles.length });
        const stepWs = new UnifiedWorkspace(stepLanguage);
        for (const file of stepFiles) {
          try {
            const fileBuf = fs.readFileSync(file);
            const fileUri = "file://" + path.resolve(file);
            await indexStepDocument(stepWs, fileUri, fileBuf);

            // Pre-tessellate CAD WebGL mesh and store in cache
            const relPath = path.relative(libraryPath, file);
            try {
              const text = fileBuf.toString("utf-8");
              const meshData = await convertStepBufferToJson(new Uint8Array(fileBuf), text);
              await storage.storeCadMeshAsync(name, version, relPath, JSON.stringify(meshData));
              log.info("Cached pre-tessellated CAD mesh", { package: name, version, relPath });
            } catch (meshErr) {
              log.warn("Failed to pre-tessellate CAD mesh", { package: name, version, relPath, error: meshErr });
            }
          } catch (err) {
            log.warn("Failed to index STEP file", { package: name, version, file, error: err });
          }
        }
        unifiedWs.registerWorkspace("step", stepWs);

        const stepIndex = stepWs.getIndex({ eager: true });
        for (const entry of stepIndex.symbols.values()) {
          if (entry.parentId === null || entry.parentId === 0) {
            if (!processedClassNames.has(entry.name)) {
              const childIds = stepIndex.childrenOf.get(entry.id) || [];
              const stepComps = childIds
                .map((cid) => stepIndex.symbols.get(cid))
                .filter((c): c is NonNullable<typeof c> => Boolean(c && c.name))
                .map((c) => ({
                  name: c.name,
                  typeName: c.kind || "STEPPart",
                  description: (c.metadata?.["description"] as string) || null,
                  causality: null,
                  variability: null,
                  modifiers: [],
                }));
              const stepMeta: ClassMetadata = {
                className: entry.name,
                classKind: "cad-assembly",
                description: `STEP CAD assembly: ${entry.name}`,
                documentation: `<p>ISO 10303 STEP CAD assembly <code>${entry.name}</code> with ${stepComps.length} structural B-Rep components.</p>`,
                baseClasses: [],
                components: stepComps,
              };
              const { iconSvg, diagramSvg } = renderPolyglotClassDiagramSvg(stepMeta, "STEP ISO 10303", "#0f766e");
              await storage.storeSvgAsync(name, version, stepMeta.className, iconSvg, diagramSvg);
              metadataBatch.push(stepMeta);
              processedClassNames.add(entry.name);
            }
          }
        }
      }

      // 3b. Process remaining 41 polyglot engineering languages (PSCAD, SSP, SPICE, OpenSCAD, URDF, SBML, ReqIF, AUTOSAR, PLCopen, Verilog-A, Simulink, C, Fortran, OWL2, CFD, FEA, PSS/E, OpenDSS, etc.)
      const polyglotItems = indexRemainingPolyglotFiles({
        extractedDir: libraryPath,
        packageName: name,
        version,
      });
      for (const item of polyglotItems) {
        if (!processedClassNames.has(item.metadata.className)) {
          await storage.storeSvgAsync(name, version, item.metadata.className, item.iconSvg, item.diagramSvg);
          metadataBatch.push(item.metadata);
          processedClassNames.add(item.metadata.className);
        }
      }

      // Flush remaining metadata batch
      if (metadataBatch.length > 0) {
        database.storeClassBatch(name, version, metadataBatch);
        classCount += metadataBatch.length;
        metadataBatch = [];
      }

      // 4. Build and export unified polyglot Salsa index and LSP bundle
      const unifiedSymbolIndex = unifiedWs.getIndex({ eager: true });
      log.info("Created unified symbol index", {
        package: name,
        version,
        symbolCount: unifiedSymbolIndex.symbols.size,
      });

      type HooksMapType = NonNullable<ConstructorParameters<typeof QueryEngine>[1]>;
      type HookValueType = HooksMapType extends Map<string, infer V> ? V : never;
      const polyglotHooks: HooksMapType = new Map<string, HookValueType>();
      if (queryEngineRef) {
        const qeWithHooks = queryEngineRef as unknown as { hooksByRule?: HooksMapType | undefined };
        for (const [k, v] of qeWithHooks.hooksByRule?.entries?.() ?? []) {
          polyglotHooks.set(k, v);
        }
      }
      for (const [k, v] of sysml2QueryHooks.entries()) {
        polyglotHooks.set(k, v as Parameters<typeof polyglotHooks.set>[1]);
      }

      const polyglotEngine = new QueryEngine(unifiedSymbolIndex, polyglotHooks);
      const indexPath = storage.getIndexPath(name, version);

      log.info("Exporting polyglot salsa-index.db & index.msidx", { package: name, version });
      await exportSalsaIndex(polyglotEngine, indexPath, libraryPath);
      try {
        const { encodePackageIndex, extractPackageSummaries } = await import("@modelscript/runtime");
        const msidxPath = storage.getBinaryIndexPath(name, version);
        const summaries = extractPackageSummaries(polyglotEngine.index, libraryPath);
        const msidxBytes = encodePackageIndex(polyglotEngine.index, { libraryPath, summaries });
        const msidxTmp = `${msidxPath}.${process.pid}.${Date.now()}.tmp`;
        fs.mkdirSync(path.dirname(msidxPath), { recursive: true });
        fs.writeFileSync(msidxTmp, msidxBytes);
        fs.renameSync(msidxTmp, msidxPath);
      } catch (err) {
        log.warn("Failed to export index.msidx", { package: name, version, error: err });
      }

      log.info("Exporting polyglot lsp-bundle.zip", { package: name, version });
      const bundlePath = path.join(path.dirname(indexPath), "lsp-bundle.zip");
      try {
        const bundleIcons: Record<string, string> = {};
        for (const cls of storage.listClasses(name, version)) {
          const svg = storage.readSvg(name, version, cls, "icon");
          if (svg) bundleIcons[cls] = svg;
        }
        await exportLspBundle(polyglotEngine, libraryPath, bundlePath, bundleIcons);
      } catch (err) {
        log.warn("Failed to export lsp-bundle", { package: name, version, error: err });
      }

      // --- Automatic Artifact Scanning ---
      log.info("Scanning package artifacts", { package: name, version });
      const { id: packageId } = database.getOrCreatePackage(name);
      const versionRow = database.getPackageVersion(packageId, version);
      let versionId: number;
      let manifestStr = "{}";
      if (versionRow) {
        versionId = versionRow.id;
        manifestStr = versionRow.manifest;
      } else {
        const pkgJsonPath = path.join(libraryPath, "package.json");
        const msJsonPath = path.join(libraryPath, "modelscript.json");
        const manifestPath = fs.existsSync(pkgJsonPath) ? pkgJsonPath : fs.existsSync(msJsonPath) ? msJsonPath : null;
        manifestStr = manifestPath ? fs.readFileSync(manifestPath, "utf-8") : "{}";
        versionId = database.storePackageVersion(packageId, version, "", "", null, 0, manifestStr, null, null);
      }

      // --- Update package metadata and dependencies from annotations or manifest ---

      if (!rootMetadata) {
        const rootClassRow = database.getClass(name, version, name);
        if (rootClassRow) {
          rootMetadata = {
            description: rootClassRow.description,
            documentation: rootClassRow.documentation,
          };
        }
      }

      if (!rootMetadata) {
        try {
          const manifestObj = JSON.parse(manifestStr);
          if (manifestObj.description) {
            rootMetadata = {
              description: manifestObj.description,
              documentation: null,
            };
          }
        } catch {
          // Optional manifest JSON may be unreadable or malformed
        }
      }

      const readmePath = path.join(libraryPath, "README.md");
      if (fs.existsSync(readmePath)) {
        const readmeText = fs.readFileSync(readmePath, "utf-8");
        if (!rootMetadata) {
          rootMetadata = { description: "", documentation: readmeText };
        } else if (!rootMetadata.documentation) {
          rootMetadata.documentation = readmeText;
        }
      }

      if (!rootMetadata?.documentation) {
        const indexedClasses = database.getClasses(name, version);
        if (indexedClasses.length > 0) {
          const topClasses = indexedClasses.filter((c) => !c.class_name.includes(".")).slice(0, 40);
          const summaryLines = [
            `# ${name} (\`v${version}\`)`,
            "",
            rootMetadata?.description ||
              `Engineering artifact package containing ${indexedClasses.length} indexed symbols.`,
            "",
            "## Indexed Modules & Definitions",
            "",
            ...(topClasses.length > 0 ? topClasses : indexedClasses.slice(0, 40)).map(
              (c) => `- **\`${c.class_name}\`** (_${c.class_kind}_)${c.description ? ` — ${c.description}` : ""}`,
            ),
          ];
          rootMetadata = {
            description: rootMetadata?.description || `Engineering artifact package (${indexedClasses.length} symbols)`,
            documentation: summaryLines.join("\n"),
          };
        }
      }

      if (rootMetadata) {
        const currentLatest = database.getDistTags(packageId)["latest"];
        const isLatest = !currentLatest || currentLatest === version;
        if (isLatest) {
          database.updatePackageMeta(packageId, {
            description: rootMetadata.description,
            readme: rootMetadata.documentation,
          });
        }

        try {
          const manifestObj = JSON.parse(manifestStr);
          if (Object.keys(rootDependencies).length > 0) {
            manifestObj.dependencies = { ...manifestObj.dependencies, ...rootDependencies };
          }
          database.updatePackageVersionManifest(versionId, JSON.stringify(manifestObj));
        } catch (_e) {
          log.warn("Failed to update manifest", { package: name, version });
        }
      }

      // Scan individual artifact files into artifacts table
      for (const fullPath of packageFiles) {
        const relPath = path.relative(libraryPath, fullPath).replace(/\\/g, "/");
        const filename = path.basename(fullPath);
        const type = getArtifactType(filename);
        if (type) {
          let details: Record<string, unknown> = {};
          try {
            const fileBuf = fs.readFileSync(fullPath);
            const meta = await artifactRegistry.extractMetadata(type, fileBuf, relPath);
            if (meta?.details) {
              details = meta.details;
            }
          } catch (extractErr) {
            log.warn("Failed to extract metadata for artifact", { package: name, version, relPath, error: extractErr });
          }
          database.storeArtifact(versionId, type, relPath, JSON.stringify(details));
          if (type === "study-template") {
            const cleanBase = path.basename(relPath).replace(/\.(sedml|ssv|dakota)$/i, "");
            const studySlug = String(details["slug"] || `${name}-${cleanBase}`)
              .toLowerCase()
              .replace(/[^a-z0-9-_]/g, "-");
            const studyName = String(details["name"] || cleanBase);
            const studyDesc = String(details["description"] || `Study template from ${name}@${version}`);
            const studyCategory = String(details["category"] || "simulation");
            database.createScriptTemplate(studyName, studySlug, studyDesc, studyCategory, "sliders", {
              ...details,
              sourceType: "package",
              packageName: name,
              packageVersion: version,
              artifactPath: relPath,
            });
          }
        }
      }

      // Merge any declared Data Package resources (datapackage.json / CAS / S3 / explicit Table Schemas)
      try {
        await indexDataPackageResources(database, versionId, libraryPath, manifestStr);
      } catch (dpErr) {
        log.warn("Failed to index Data Package resources", { package: name, version, error: dpErr });
      }

      // Index published package docs/models/OWL2 axioms into DiskANN Vector Memory & compile ML dataset / memory shards
      try {
        const parsedManifest = manifestStr ? (JSON.parse(manifestStr) as Record<string, unknown>) : {};
        const mfgSection = parsedManifest["manufacturing"] as ManufacturingManifestSection | undefined;
        if (mfgSection && typeof mfgSection === "object" && typeof mfgSection.kind === "string") {
          database.upsertManufacturingCapability(name, version, mfgSection);
        }
        const msMeta = (parsedManifest["modelscript"] as Record<string, unknown> | undefined) ?? parsedManifest;
        const category =
          typeof msMeta["category"] === "string"
            ? msMeta["category"]
            : typeof msMeta["kind"] === "string"
              ? msMeta["kind"]
              : "library";
        const aiGov = msMeta["aiGovernance"] as
          | {
              allowRag?: boolean;
              allowPretrain?: boolean;
              allowPosttrain?: boolean;
              tenantScope?: "public" | "org" | "project-private";
            }
          | undefined;
        const effectiveStorageDir = storageDir ?? path.join(path.dirname(libraryPath), "..", "ml-storage");
        const sourceFiles = collectPackageSourceFiles(libraryPath, name, version);

        if (sourceFiles.length > 0 && aiGov?.allowRag !== false) {
          const diskann = new DiskAnnMemoryService(database, effectiveStorageDir);
          const diffRes = diskann.indexGitDiff({
            packageName: name,
            packageVersion: version,
            tenantScope: aiGov?.tenantScope ?? "public",
            formalVerified: true,
            changes: sourceFiles.map((f) => ({
              path: f.uri.replace(`pkg://${name}@${version}/`, ""),
              status: "M" as const,
              content: f.source,
              dialect: f.dialect,
            })),
          });
          log.info("DiskANN indexed package chunks", {
            package: name,
            version,
            indexedChunks: diffRes.indexedChunks,
          });
        }

        if (category === "memory-shard" && aiGov?.allowRag !== false) {
          database.db.exec(`
            CREATE TABLE IF NOT EXISTS memory_shard_manifests (
              shard_id TEXT PRIMARY KEY,
              recipe_name TEXT NOT NULL,
              recipe_version TEXT NOT NULL DEFAULT '0.1.0',
              dataset_kind TEXT NOT NULL DEFAULT 'memory-shard',
              dialect TEXT NOT NULL DEFAULT 'polyglot',
              origin_node TEXT NOT NULL DEFAULT 'local',
              signer_pubkey TEXT NOT NULL DEFAULT '',
              memory_contract_json TEXT NOT NULL,
              ai_governance_json TEXT NOT NULL,
              example_count INTEGER NOT NULL DEFAULT 0,
              byte_size INTEGER NOT NULL DEFAULT 0,
              tenant_scope TEXT NOT NULL DEFAULT 'public',
              provenance_json TEXT NOT NULL DEFAULT '{}',
              created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
          `);

          const rawContract = msMeta["memoryContract"] as Partial<MemoryShardContract> | undefined;
          const memoryContract: MemoryShardContract = {
            embedderId:
              typeof rawContract?.embedderId === "string" && rawContract.embedderId.trim()
                ? rawContract.embedderId.trim()
                : "modelscript-embed-v1",
            embedderHash:
              typeof rawContract?.embedderHash === "string" && rawContract.embedderHash.trim()
                ? rawContract.embedderHash.trim()
                : "sha256:deterministic-256",
            dimension:
              typeof rawContract?.dimension === "number" && rawContract.dimension > 0 ? rawContract.dimension : 256,
            quantization:
              rawContract?.quantization === "pq-diskann" || rawContract?.quantization === "fp16-diskann"
                ? rawContract.quantization
                : "int8-diskann",
            sourcePackages: Array.isArray(rawContract?.sourcePackages) ? rawContract.sourcePackages : [],
          };

          const originNode =
            (typeof msMeta["originNode"] === "string" && msMeta["originNode"].trim()) ||
            process.env["MODELSCRIPT_INSTANCE_DOMAIN"] ||
            "local";
          const signerPubkey = typeof msMeta["signerPubkey"] === "string" ? msMeta["signerPubkey"].trim() : "";
          const uniqueDialects = Array.from(new Set(sourceFiles.map((f) => f.dialect).filter(Boolean)));
          const dialect = uniqueDialects.length === 1 ? uniqueDialects[0]! : "polyglot";
          const totalBytes = sourceFiles.reduce((acc, f) => acc + Buffer.byteLength(f.source ?? "", "utf8"), 0);
          const shardId = crypto
            .createHash("sha256")
            .update(
              JSON.stringify({
                datasetKind: "memory-shard",
                recipeName: name,
                recipeVersion: version,
                originNode,
                memoryContract,
                fileUris: sourceFiles.map((f) => f.uri).sort(),
              }),
              "utf8",
            )
            .digest("hex");

          const effectiveGov = {
            allowRag: aiGov?.allowRag ?? true,
            allowPretrain: aiGov?.allowPretrain ?? false,
            allowPosttrain: aiGov?.allowPosttrain ?? false,
            tenantScope: aiGov?.tenantScope ?? "public",
          };

          database.db
            .prepare(
              `
              INSERT INTO memory_shard_manifests (
                shard_id, recipe_name, recipe_version, dataset_kind, dialect,
                origin_node, signer_pubkey, memory_contract_json, ai_governance_json,
                example_count, byte_size, tenant_scope, provenance_json
              ) VALUES (?, ?, ?, 'memory-shard', ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(shard_id) DO UPDATE SET
                origin_node = excluded.origin_node,
                signer_pubkey = excluded.signer_pubkey,
                memory_contract_json = excluded.memory_contract_json,
                ai_governance_json = excluded.ai_governance_json,
                example_count = excluded.example_count,
                byte_size = excluded.byte_size,
                provenance_json = excluded.provenance_json
            `,
            )
            .run(
              shardId,
              name,
              version,
              dialect,
              originNode,
              signerPubkey,
              JSON.stringify(memoryContract),
              JSON.stringify(effectiveGov),
              sourceFiles.length,
              totalBytes,
              effectiveGov.tenantScope,
              JSON.stringify({
                compilerVersion: "modelscript-memory-shard-v1",
                memoryBackend: "diskann",
                releaseId: `${name}@${version}`,
                originNode,
                signerPubkey,
                memoryContract,
                aiGovernance: effectiveGov,
                independentReproductions: 0,
              }),
            );
          log.info("Registered memory-shard manifest", {
            package: name,
            version,
            shardIdPrefix: shardId.slice(0, 12),
            embedderId: memoryContract.embedderId,
          });
        } else if (
          sourceFiles.length > 0 &&
          (category === "dataset-pretrain" || category === "dataset-posttrain" || category === "training-recipe")
        ) {
          const compiled = compileDatasetShards(database, effectiveStorageDir, {
            recipeName: name,
            recipeVersion: version,
            datasetKind: category,
            files: sourceFiles,
            aiGovernance: {
              allowRag: aiGov?.allowRag ?? true,
              allowPretrain: aiGov?.allowPretrain ?? category === "dataset-pretrain",
              allowPosttrain: aiGov?.allowPosttrain ?? true,
              tenantScope: aiGov?.tenantScope ?? "public",
            },
          });
          log.info("Compiled dataset shards", {
            package: name,
            version,
            shardCount: compiled.shards.length,
            verifiedExamples: compiled.verifiedExamples,
            rejectedExamples: compiled.rejectedExamples,
          });
        } else if (category === "btx-expert" || category === "btx-composite" || category === "btx-model") {
          let compiledShardIds: string[] = [];
          if (sourceFiles.length > 0 && category === "btx-expert") {
            const compiled = compileDatasetShards(database, effectiveStorageDir, {
              recipeName: name,
              recipeVersion: version,
              datasetKind: "dataset-pretrain",
              files: sourceFiles,
              aiGovernance: {
                allowRag: aiGov?.allowRag ?? true,
                allowPretrain: aiGov?.allowPretrain ?? true,
                allowPosttrain: aiGov?.allowPosttrain ?? true,
                tenantScope: aiGov?.tenantScope ?? "public",
              },
            });
            compiledShardIds = compiled.shards.map((s) => s.shardId);
          }

          const mlMeta = (msMeta["ml"] as Record<string, unknown> | undefined) ?? {};
          const btxMeta = (mlMeta["btx"] as Record<string, unknown> | undefined) ?? {};
          const baseSeed = (btxMeta["baseSeed"] as Record<string, unknown> | undefined) ?? {};
          const quantSpec = (btxMeta["quantization"] as Record<string, unknown> | undefined) ?? {};

          const baseSeedPackage =
            typeof baseSeed["package"] === "string" && baseSeed["package"].trim()
              ? baseSeed["package"].trim()
              : "@modelscript/seed-0.6b@^1.0.0";
          const baseSeedCid =
            typeof baseSeed["baseSeedCid"] === "string" && baseSeed["baseSeedCid"].trim()
              ? baseSeed["baseSeedCid"].trim()
              : `sha256:${crypto.createHash("sha256").update(baseSeedPackage).digest("hex")}`;
          const defaultProfile =
            typeof quantSpec["defaultProfile"] === "string" ? quantSpec["defaultProfile"] : "bipolar-1bit";

          const releaseRow = database.getLibraryRelease(name, version);
          const enqueued = enqueueBtxDerivation(database, {
            packageName: name,
            packageVersion: version,
            btxKind: category,
            baseSeedPackage,
            baseSeedCid,
            quantProfile: defaultProfile as Parameters<typeof enqueueBtxDerivation>[1]["quantProfile"],
            datasetShardCids: compiledShardIds,
            triggerMode: "publish_auto",
            requestedByUserId: releaseRow?.published_by ?? null,
            isPublicPackage: (aiGov?.tenantScope ?? "public") === "public",
          });
          log.info("Auto-enqueued BTX derivation", {
            package: name,
            version,
            category,
            derivationKey: enqueued.derivation.derivation_key,
            status: enqueued.derivation.status,
            quantProfile: defaultProfile,
          });
        }
      } catch (mlErr) {
        log.warn("DiskANN / dataset shard indexing skipped", { package: name, version, error: mlErr });
      }

      // Automated RLVR Anti-Hack Publish CI (zero-overhead no-op for non-RLVR packages)
      let rlvrCiSummary: { badge: string; passed: boolean; cardPath: string } | undefined;
      try {
        const rlvrReport = await evaluatePublishedRlvrEnvironment(libraryPath);
        if (rlvrReport) {
          const cardPath = writeRlvrCardArtifact(libraryPath, rlvrReport);
          rlvrCiSummary = {
            badge: rlvrReport.ciBadge,
            passed: rlvrReport.passed,
            cardPath: path.relative(libraryPath, cardPath),
          };
          log.info("RLVR Anti-Hack Publish CI evaluated", {
            package: name,
            version,
            badge: rlvrReport.ciBadge,
            passed: rlvrReport.passed,
            p50Ms: rlvrReport.p50Ms,
            p95Ms: rlvrReport.p95Ms,
            manifestSha256Prefix: rlvrReport.manifestSha256.slice(0, 12),
            cardPath: rlvrCiSummary.cardPath,
          });
        }
      } catch (rlvrErr) {
        log.warn("RLVR Anti-Hack Publish CI skipped", { package: name, version, error: rlvrErr });
      }
      // -----------------------------------
      // -----------------------------------

      log.info("Publish worker processing completed", { package: name, version, classesProcessed: classCount });
      process.send?.({
        type: "complete",
        classesProcessed: classCount,
        ...(rlvrCiSummary ? { rlvrCi: rlvrCiSummary } : {}),
      });
    } catch (err) {
      exitCode = 1;
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      log.error("Fatal error in publish-worker", { package: name, version, error: err });
      reportError(err, { component: "publish-worker", package: name, version, fatal: true });
      try {
        process.send?.({ type: "error", error: msg });
      } catch {
        // Parent IPC channel may already be closed
      }
    } finally {
      try {
        database.close();
      } catch {
        // Database may already be closed
      }
      process.exit(exitCode);
    }
  },
);
