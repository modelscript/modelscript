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
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerAnalysisEndpoints } from "../src/handlers/analysisEndpoints.js";
import { registerDiagramHandlers } from "../src/handlers/diagramHandler.js";
import { registerBuiltinLanguagePlugins } from "../src/registry/builtin-plugins.js";
import { DiagramService } from "../src/services/diagram-service.js";
import { DocumentManager } from "../src/services/document-manager.js";
import { ParserService } from "../src/services/parser-service.js";
import { ValidationService } from "../src/services/validation-service.js";
import { WorkspaceManager } from "../src/services/workspace-manager.js";
import { BrowserFileSystem } from "../src/vfs/browser-file-system.js";

const require = createRequire(import.meta.url);

async function main() {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const zipBytes = new Uint8Array(fs.readFileSync(path.join(repoRoot, "scripts/ModelicaStandardLibrary_v4.1.0.zip")));

  const vueSrc = fs.readFileSync(
    path.join(repoRoot, "apps/docs/docs/.vitepress/theme/components/HomePolyglotSandbox.vue"),
    "utf-8",
  );
  const codeMatch = vueSrc.match(/code:\s*`([\s\S]*?)`,\n\s*files:/);
  if (!codeMatch) throw new Error("Could not extract 3-DOF RoboticArmMultiBody.mo");
  const modelCode = codeMatch[1]!;

  type HandlerFn = (...args: unknown[]) => unknown;
  const handlers = new Map<string, HandlerFn>();
  const docMap = new Map<string, TextDocument>();
  const connection = {
    onRequest: (m: string, fn: HandlerFn) => handlers.set(m, fn),
    onNotification: () => {},
    sendNotification: () => {},
    sendDiagnostics: () => {},
    console: { info: () => {}, log: () => {}, warn: console.warn, error: console.error, debug: () => {} },
  } as any;
  const documents = {
    get: (u: string) => docMap.get(u),
    all: () => Array.from(docMap.values()),
    keys: () => Array.from(docMap.keys()),
  } as any;

  const g = globalThis as Record<string, unknown>;
  g.injectPredefinedTypes = injectPredefinedTypes;
  g.clearIconCache = clearIconCache;
  g.createModelicaQueryEngine = createModelicaQueryEngine;
  g.create_modelica_query_engine = createModelicaQueryEngine;
  g.AnnotationEvaluator = AnnotationEvaluator;
  g.create_modelica_workspace_index = createModelicaWorkspaceIndex;
  g.createModelicaWorkspaceIndex = createModelicaWorkspaceIndex;
  g.modelicaDiagramOps = modelicaDiagramOps;
  g.modelicaSyntaxNames = modelicaSyntaxNames;
  g.modelicaFieldNames = modelicaFieldNames;
  g.documents = documents;
  const sharedFs = new BrowserFileSystem();
  g.sharedFs = sharedFs;

  let parserService!: ParserService;
  const documentManager = new DocumentManager(documents, () => parserService.getSharedCstTreeWrapper());
  const workspaceManager = new WorkspaceManager(documentManager);
  parserService = new ParserService(connection, documentManager, workspaceManager, documents);
  const validationService = new ValidationService(connection, documentManager, workspaceManager, parserService);
  const diagramService = new DiagramService(
    connection,
    documentManager,
    workspaceManager,
    validationService,
    parserService,
    { modelicaDiagramOps },
  );
  registerBuiltinLanguagePlugins({ workspaceManager, parserService, connection });
  const moWasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
  const { parser: moParser, facade: moFacade } = await createWasmParser(moWasmPath, {
    syntaxNames: modelicaSyntaxNames,
    fieldNames: modelicaFieldNames,
  });
  Context.registerParser(".mo", moParser as any);
  parserService.registerParser("modelica", moParser, moFacade);
  workspaceManager.unifiedWorkspace.registerParser(".mo", moParser);
  workspaceManager.unifiedWorkspace.registerLanguageExtension(".mo", "modelica");
  (parserService as any).ensureSharedContext();

  const ctx = (parserService as any).sharedContext;
  const moIdx = workspaceManager.getWorkspaceIndex("modelica") as any;

  // Instrument ensureIndexed / ensureFQNIndexed / getIndex
  const origEnsureIndexed = moIdx.ensureIndexed.bind(moIdx);
  let ensureCount = 0;
  moIdx.ensureIndexed = (uri: string) => {
    ensureCount++;
    if (uri.includes("Fluid") || ensureCount === 100 || ensureCount === 500) {
      console.log(`[TRACE] ensureIndexed #${ensureCount}: ${uri}`);
      console.log(new Error("stack").stack?.split("\n").slice(1, 8).join("\n"));
    }
    return origEnsureIndexed(uri);
  };
  const origGetIndex = moIdx.getIndex.bind(moIdx);
  moIdx.getIndex = (opts?: { eager?: boolean }) => {
    if (opts?.eager) {
      console.log("[TRACE] moIdx.getIndex({ eager: true }) called!");
      console.log(new Error("eager stack").stack?.split("\n").slice(1, 8).join("\n"));
    }
    return origGetIndex(opts);
  };

  // Mount zip like library-loader.ts
  const mounted = sharedFs.mountZipArchive("/lib", zipBytes);
  const moFiles: { fullPath: string; uri: string; parentFQN: string }[] = [];
  for (const name of mounted.entryNames) {
    if (!name.endsWith(".mo") || name.startsWith("ModelicaReference")) continue;
    const fullPath = `/lib/${name}`;
    const uri = `modelica:/${fullPath}`;
    const parts = name.split("/");
    if (parts[parts.length - 1] === "package.mo") {
      parts.pop();
      parts.pop();
    } else {
      parts.pop();
    }
    if (parts.length > 0) parts[0] = parts[0]!.split(" ")[0]!;
    moFiles.push({ fullPath, uri, parentFQN: parts.join(".") });
  }
  moFiles.sort((a, b) => {
    const aIsPkg = a.uri.endsWith("/package.mo") ? 0 : 1;
    const bIsPkg = b.uri.endsWith("/package.mo") ? 0 : 1;
    return aIsPkg !== bIsPkg ? aIsPkg - bIsPkg : a.parentFQN.length - b.parentFQN.length;
  });
  for (const f of moFiles) {
    moIdx.register(
      f.uri,
      () => {
        const text = sharedFs.read(f.fullPath);
        const tree = text ? ctx.parse(".mo", text) : null;
        tree?.delete?.();
        return tree?.rootNode ?? null;
      },
      f.parentFQN,
    );
  }
  moIdx.ensureIndexed("modelica:///lib/Modelica 4.1.0/package.mo");
  moIdx.ensureIndexed("modelica:///lib/Complex.mo");
  console.log("After MSL register, ensureCount =", ensureCount);

  registerDiagramHandlers({
    connection,
    documents,
    documentManager,
    workspaceManager,
    parserService,
    validationService,
    diagramService,
    state: { sharedContext: ctx } as any,
  } as any);
  registerAnalysisEndpoints({
    connection,
    documents,
    documentManager,
    workspaceManager,
    parserService,
    validationService,
    diagramService,
    state: { sharedContext: ctx } as any,
  } as any);

  const uri = "file:///embed_2/RoboticArmMultiBody.mo";
  const doc = TextDocument.create(uri, "modelica", 1, modelCode);
  docMap.set(uri, doc);
  const readmeUri = "file:///embed_2/README.md";
  const readmeDoc = TextDocument.create(readmeUri, "modelica", 1, "# README");
  docMap.set(readmeUri, readmeDoc);

  console.log("--- validating RoboticArmMultiBody.mo ---");
  await validationService.validateTextDocument(doc);
  await validationService.flushPendingRevalidations();
  console.log("After validate RoboticArmMultiBody, ensureCount =", ensureCount);

  console.log("--- validating README.md ---");
  await validationService.validateTextDocument(readmeDoc);
  await validationService.flushPendingRevalidations();
  console.log("After validate README, ensureCount =", ensureCount);

  console.log("--- diagram ---");
  await diagramService.getDiagram({ textDocument: { uri } } as any);
  console.log("After diagram, ensureCount =", ensureCount);

  console.log("--- verifyAll ---");
  const verifyAllHandler = handlers.get("modelscript/verifyAll");
  if (verifyAllHandler) {
    await verifyAllHandler({ uri, options: { all: false } });
  }
  console.log("After verifyAll, ensureCount =", ensureCount);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
