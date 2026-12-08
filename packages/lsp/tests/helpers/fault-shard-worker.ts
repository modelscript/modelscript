// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import { Context } from "@modelscript/modelica";
import * as modelicaDiagramOps from "@modelscript/modelica/diagram";
import { AnnotationEvaluator, clearIconCache } from "@modelscript/modelica/diagram";
import {
  createModelicaQueryEngine,
  createModelicaWorkspaceIndex,
  injectPredefinedTypes,
} from "@modelscript/modelica/factory";
import { FIELD_NAMES as modelicaFieldNames, SYNTAX_NAMES as modelicaSyntaxNames } from "@modelscript/modelica/parser";
import * as sysml2DiagramOps from "@modelscript/sysml2/diagram";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex } from "@modelscript/sysml2/factory";
import { FIELD_NAMES as sysml2FieldNames, SYNTAX_NAMES as sysml2SyntaxNames } from "@modelscript/sysml2/parser";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Diagnostic } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerCoreLanguagePlugins } from "../../src/registry/core-plugins.js";
import { DocumentManager } from "../../src/services/document-manager.js";
import { ParserService } from "../../src/services/parser-service.js";
import { ValidationService } from "../../src/services/validation-service.js";
import { WorkspaceManager } from "../../src/services/workspace-manager.js";
import { applyStackedFaults, getFaultCatalogForLanguage } from "../../src/utils/fault-catalog.js";
import { BrowserFileSystem } from "../../src/vfs/browser-file-system.js";
import { loadMSL } from "../../src/vfs/library-loader.js";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const EXAMPLES_JSON = path.join(REPO_ROOT, "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json");

const KNOWN_SYNC_HANG_SLUGS = new Set<string>();

interface CompanionFileEntry {
  filename: string;
  langSlug: string;
  code: string;
}

interface GeneratedExample {
  slug: string;
  filename: string;
  code: string;
  companionFiles?: CompanionFileEntry[];
}

export interface ShardResult {
  shardIdx: number;
  totalFaults: number;
  cleanFailures: Array<{ slug: string; filename: string; errors: string[] }>;
  rangeErrors: string[];
  zeroDiagFaults: Array<{ slug: string; faultId: string; code?: string }>;
  codeMismatches: Array<{ slug: string; faultId: string; expectedCode: string; actualCodes: string[] }>;
  errors: Array<{ slug: string; faultId: string; error: string }>;
}

function checkRangeValid(diag: Diagnostic, contextLabel: string): string | null {
  if (!diag.range) return `${contextLabel}: diagnostic missing range`;
  const { start, end } = diag.range;
  if (start.line < 0 || start.character < 0) {
    return `${contextLabel}: negative range start ${start.line}:${start.character}`;
  }
  const ordered = end.line > start.line || (end.line === start.line && end.character >= start.character);
  if (!ordered) {
    return `${contextLabel}: reversed range ${start.line}:${start.character}-${end.line}:${end.character}`;
  }
  return null;
}

async function main(): Promise<void> {
  const shardIdx = Number.parseInt(process.argv[2] ?? "0", 10);
  const shardCount = Number.parseInt(process.argv[3] ?? "1", 10);

  const allExamples = JSON.parse(fs.readFileSync(EXAMPLES_JSON, "utf8")) as GeneratedExample[];
  const shardExamples = allExamples.filter((_, idx) => idx % shardCount === shardIdx);

  const seenDiagsByUri = new Map<string, Diagnostic[]>();
  const docMap = new Map<string, TextDocument>();

  const connection = {
    onRequest: () => {},
    onNotification: () => {},
    sendNotification: () => {},
    sendDiagnostics: (p: { uri: string; diagnostics?: Diagnostic[] }) => {
      const batch = p.diagnostics ?? [];
      if (batch.length > 0) {
        const prev = seenDiagsByUri.get(p.uri) ?? [];
        seenDiagsByUri.set(p.uri, [...prev, ...batch]);
      } else if (!seenDiagsByUri.has(p.uri)) {
        seenDiagsByUri.set(p.uri, []);
      }
    },
    console: { info: () => {}, log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as any;

  const documents = {
    get: (uri: string) => docMap.get(uri),
    all: () => Array.from(docMap.values()),
    keys: () => Array.from(docMap.keys()),
  } as any;

  const g = globalThis as Record<string, unknown>;
  g.injectPredefinedTypes = injectPredefinedTypes;
  g.clearIconCache = clearIconCache;
  g.createModelicaQueryEngine = createModelicaQueryEngine;
  g.create_modelica_query_engine = createModelicaQueryEngine;
  g.createSysML2QueryEngine = createSysML2QueryEngine;
  g.createSysML2WorkspaceIndex = createSysML2WorkspaceIndex;
  g.AnnotationEvaluator = AnnotationEvaluator;
  g.create_modelica_workspace_index = createModelicaWorkspaceIndex;
  g.createModelicaWorkspaceIndex = createModelicaWorkspaceIndex;
  g.modelicaDiagramOps = modelicaDiagramOps;
  g.sysml2DiagramOps = sysml2DiagramOps;
  g.modelicaSyntaxNames = modelicaSyntaxNames;
  g.modelicaFieldNames = modelicaFieldNames;
  g.documents = documents;
  g.sharedFs = new BrowserFileSystem();

  let parserService!: ParserService;
  const documentManager = new DocumentManager(documents, () => parserService.getSharedCstTreeWrapper());
  const workspaceManager = new WorkspaceManager(documentManager);
  parserService = new ParserService(connection, documentManager, workspaceManager, documents);
  parserService.disableRemoteLookups = true;
  const validationService = new ValidationService(connection, documentManager, workspaceManager, parserService);

  registerCoreLanguagePlugins({ workspaceManager, parserService, connection });

  const shardNeedsModelica = shardExamples.some(
    (ex) => ex.slug === "modelica" || (ex.companionFiles ?? []).some((cf) => cf.langSlug === "modelica"),
  );
  if (shardNeedsModelica) {
    const moWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
    const { parser: moParser, facade: moFacade } = await createWasmParser(moWasmPath, {
      syntaxNames: modelicaSyntaxNames,
      fieldNames: modelicaFieldNames,
    });
    Context.registerParser(".mo", moParser as Parameters<typeof Context.registerParser>[1]);
    parserService.registerParser("modelica", moParser, moFacade);
    workspaceManager.unifiedWorkspace.registerParser(".mo", moParser);
    workspaceManager.unifiedWorkspace.registerLanguageExtension(".mo", "modelica");
    (parserService as unknown as { ensureSharedContext(): void }).ensureSharedContext();

    const scriptsDir = path.join(REPO_ROOT, "scripts");
    if (fs.existsSync(path.join(scriptsDir, "ModelicaStandardLibrary_v4.1.0.zip"))) {
      const loaderCtx = (parserService as any).getOrCreateLoaderContext();
      await loadMSL(scriptsDir, loaderCtx, "4.1.0");
      validationService.markDependencyLoaded("Modelica", "4.1.0");
    }
  } else {
    (parserService as unknown as { ensureSharedContext(): void }).ensureSharedContext();
  }

  const shardNeedsSysml = shardExamples.some(
    (ex) => ex.slug === "sysml2" || (ex.companionFiles ?? []).some((cf) => cf.langSlug === "sysml2"),
  );
  if (shardNeedsSysml) {
    const sysmlWasmPath = require.resolve("@modelscript/sysml2/parser.tables.bin");
    const { parser: sysmlParser, facade: sysmlFacade } = await createWasmParser(sysmlWasmPath, {
      syntaxNames: sysml2SyntaxNames,
      fieldNames: sysml2FieldNames,
    });
    parserService.registerParser("sysml2", sysmlParser, sysmlFacade);
    parserService.registerParser("sysml", sysmlParser, sysmlFacade);
    workspaceManager.unifiedWorkspace.registerParser(".sysml", sysmlParser);
    workspaceManager.unifiedWorkspace.registerParser(".sysml2", sysmlParser);
  }

  let version = 1;
  const ensuredLangs = new Set<string>();

  async function validateFaultedFiles(
    files: Array<{ uri: string; langSlug: string; code: string }>,
    targetUri: string,
    timeoutMs = 20_000,
  ): Promise<Diagnostic[]> {
    // Warm up parsers before starting the validation timeout so cold WASM/cluster loads
    // under multi-shard CI contention do not consume the per-document validation budget.
    for (const f of files) {
      if (f.langSlug === "markdown" || f.uri.toLowerCase().endsWith(".md")) continue;
      if (!ensuredLangs.has(f.langSlug) && !parserService.isParserReady(f.langSlug)) {
        await parserService.ensureLanguageParserLoaded(f.langSlug).catch(() => {});
      }
      ensuredLangs.add(f.langSlug);
    }

    const run = async (): Promise<Diagnostic[]> => {
      for (const prevUri of Array.from(docMap.keys())) {
        validationService.disposeDocument(prevUri);
      }
      documentManager.documentTrees.clear();
      docMap.clear();
      seenDiagsByUri.clear();

      for (const f of files) {
        if (f.langSlug === "markdown" || f.uri.toLowerCase().endsWith(".md")) continue;
        docMap.set(f.uri, TextDocument.create(f.uri, f.langSlug, version++, f.code));
      }

      const targetDoc = docMap.get(targetUri)!;
      await validationService.validateTextDocument(targetDoc);
      const pending = validationService.activeValidationPromises.get(targetUri);
      if (pending) await pending;

      return [...(seenDiagsByUri.get(targetUri) ?? [])];
    };

    return Promise.race([
      run(),
      new Promise<Diagnostic[]>((_, reject) =>
        setTimeout(() => reject(new Error(`Validation timeout (${timeoutMs}ms) for ${targetUri}`)), timeoutMs),
      ),
    ]);
  }

  const result: ShardResult = {
    shardIdx,
    totalFaults: 0,
    cleanFailures: [],
    rangeErrors: [],
    zeroDiagFaults: [],
    codeMismatches: [],
    errors: [],
  };

  for (const ex of shardExamples) {
    // 1. Clean validation pass (primary + non-markdown companion files)
    if (!KNOWN_SYNC_HANG_SLUGS.has(ex.slug)) {
      const cleanFiles = [
        { uri: `file:///sandbox/${ex.filename}`, filename: ex.filename, langSlug: ex.slug, code: ex.code },
        ...(ex.companionFiles ?? []).map((cf) => ({
          uri: `file:///sandbox/${cf.filename}`,
          filename: cf.filename,
          langSlug: cf.langSlug,
          code: cf.code,
        })),
      ];
      for (const f of cleanFiles) {
        if (f.langSlug === "markdown" || f.filename.toLowerCase().endsWith(".md")) continue;
        try {
          const diags = await validateFaultedFiles(cleanFiles, f.uri);
          const errorDiags = diags.filter((d) => (d.severity ?? 1) === 1);
          if (errorDiags.length > 0) {
            result.cleanFailures.push({
              slug: ex.slug,
              filename: f.filename,
              errors: errorDiags.slice(0, 5).map((d) => `[${d.code ?? "?"}] ${d.message}`),
            });
          }
        } catch (err) {
          result.cleanFailures.push({
            slug: ex.slug,
            filename: f.filename,
            errors: [err instanceof Error ? err.message : String(err)],
          });
        }
      }
    }

    // 2. Fault-injection verification pass
    const catalog = getFaultCatalogForLanguage(ex.slug);
    for (const fault of catalog) {
      result.totalFaults++;
      const mutated = applyStackedFaults(ex.slug, ex.code, [fault.id]);
      if (mutated.code === ex.code) {
        result.errors.push({ slug: ex.slug, faultId: fault.id, error: "Mutated code equals original code" });
        continue;
      }
      if (KNOWN_SYNC_HANG_SLUGS.has(ex.slug)) continue;

      const targetUri = `file:///sandbox/${ex.filename}`;
      const files = [
        { uri: targetUri, langSlug: ex.slug, code: mutated.code },
        ...(ex.companionFiles ?? []).map((cf) => ({
          uri: `file:///sandbox/${cf.filename}`,
          langSlug: cf.langSlug,
          code: cf.code,
        })),
      ];

      let diags: Diagnostic[];
      try {
        diags = await validateFaultedFiles(files, targetUri);
      } catch (err) {
        result.errors.push({
          slug: ex.slug,
          faultId: fault.id,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      for (const d of diags) {
        const rangeErr = checkRangeValid(d, `${ex.slug}/${fault.id}`);
        if (rangeErr) result.rangeErrors.push(rangeErr);
      }

      if (diags.length === 0) {
        result.zeroDiagFaults.push({
          slug: ex.slug,
          faultId: fault.id,
          ...(fault.code !== undefined ? { code: fault.code } : {}),
        });
      } else if (fault.code) {
        const codes = diags.map((d) => String(d.code ?? "")).filter(Boolean);
        const expectedNorm = fault.code.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
        const matched = codes.some((c) => {
          const norm = c.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
          return norm === expectedNorm || norm.includes(expectedNorm) || expectedNorm.includes(norm);
        });
        if (!matched) {
          result.codeMismatches.push({
            slug: ex.slug,
            faultId: fault.id,
            expectedCode: fault.code,
            actualCodes: codes,
          });
        }
      }
    }
  }

  process.stdout.write(`\n__SHARD_RESULT__${JSON.stringify(result)}\n`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
