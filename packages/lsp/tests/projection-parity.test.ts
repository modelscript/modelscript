// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import * as modelicaDiagramOps from "@modelscript/modelica/diagram";
import { AnnotationEvaluator, clearIconCache } from "@modelscript/modelica/diagram";
import {
  createModelicaQueryEngine,
  createModelicaWorkspaceIndex,
  injectPredefinedTypes,
} from "@modelscript/modelica/factory";
import { FIELD_NAMES as modelicaFieldNames, SYNTAX_NAMES as modelicaSyntaxNames } from "@modelscript/modelica/parser";
import { initBltWasm } from "@modelscript/runtime";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerProjectionParityEndpoints } from "../src/handlers/projectionParityEndpoints.js";
import { flattenTargetClass } from "../src/handlers/simulation/target-resolution.js";
import { registerBuiltinLanguagePlugins } from "../src/registry/builtin-plugins.js";
import { DocumentManager } from "../src/services/document-manager.js";
import { ParserService } from "../src/services/parser-service.js";
import { ValidationService } from "../src/services/validation-service.js";
import { WorkspaceManager } from "../src/services/workspace-manager.js";
import { BrowserFileSystem } from "../src/vfs/browser-file-system.js";

const require = createRequire(import.meta.url);

const TEST_RAW = [
  "0, 100.0, 35, 0, 1, 50.0 / Test 2-bus 50 Hz case",
  "PARITY_TEST",
  "SYNTHETIC",
  "101, 'GEN_A_400', 400.000, 2, 1, 1, 1, 1.025, 0.0",
  "102, 'SLACK_400', 400.000, 3, 1, 1, 1, 1.010, 0.0",
  "0 / END OF BUS DATA, BEGIN LOAD DATA",
  "101, '1 ', 1, 1, 1, 40.0, 10.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0",
  "0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA",
  "0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA",
  "101, '1 ', 300.0, 0.0, 200.0, -150.0, 1.025, 0, 0, 500.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 450.0, 50.0, 1, 1.0",
  "102, '1 ', 0.0, 0.0, 500.0, -500.0, 1.010, 0, 0, 1000.0, 0.0, 0.05, 0.0, 0.0, 1.0, 1, 100.0, 900.0, -900.0, 1, 1.0",
  "0 / END OF GENERATOR DATA, BEGIN BRANCH DATA",
  "101, 102, '1 ', 0.002, 0.080, 0.0, 1000.0, 1000.0, 1000.0, 0, 0, 0, 0, 1, 1, 10.0, 1, 1.0",
  "0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA",
  "0 / END OF TRANSFORMER DATA",
  "Q",
].join("\n");

const TEST_DYR = [
  "101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 10.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /",
  "101 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /",
  "101 'TGOV1'  1  0.05 0.50 1.05 0.10 1.0 3.0 0.0 /",
  "102 'GENCLS' 1  200.0 0.0 /",
].join("\n");

test("LSP modelscript/verifyProjectionParity runs end-to-end PSS/E <-> OpenIPSL parity verification", async () => {
  await initBltWasm();

  const handlers = new Map<string, (...args: any[]) => any>();
  const connection: any = {
    onRequest: (method: string, fn: any) => handlers.set(method, fn),
    onNotification: () => {},
    sendNotification: () => {},
    sendDiagnostics: () => {},
    console: { info: () => {}, log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };

  const rawUri = "file:///sandbox/ParityTest.raw";
  const dyrUri = "file:///sandbox/ParityTest.dyr";
  const docMap = new Map<string, TextDocument>([
    [rawUri, TextDocument.create(rawUri, "psse", 1, TEST_RAW)],
    [dyrUri, TextDocument.create(dyrUri, "psse", 1, TEST_DYR)],
  ]);
  const documents: any = {
    get: (uri: string) => docMap.get(uri),
    all: () => Array.from(docMap.values()),
    keys: () => Array.from(docMap.keys()),
  };

  (globalThis as any).injectPredefinedTypes = injectPredefinedTypes;
  (globalThis as any).clearIconCache = clearIconCache;
  (globalThis as any).createModelicaQueryEngine = createModelicaQueryEngine;
  (globalThis as any).create_modelica_query_engine = createModelicaQueryEngine;
  (globalThis as any).AnnotationEvaluator = AnnotationEvaluator;
  (globalThis as any).create_modelica_workspace_index = createModelicaWorkspaceIndex;
  (globalThis as any).createModelicaWorkspaceIndex = createModelicaWorkspaceIndex;
  (globalThis as any).modelicaDiagramOps = modelicaDiagramOps;
  (globalThis as any).modelicaSyntaxNames = modelicaSyntaxNames;
  (globalThis as any).modelicaFieldNames = modelicaFieldNames;
  (globalThis as any).documents = documents;

  const sharedFs = new BrowserFileSystem();
  (globalThis as any).sharedFs = sharedFs;

  const documentManager = new DocumentManager(documents, () => parserService.getSharedCstTreeWrapper());
  const workspaceManager = new WorkspaceManager(documentManager);
  const parserService = new ParserService(connection, documentManager, workspaceManager, documents);
  const validationService = new ValidationService(connection, documentManager, workspaceManager, parserService);
  registerBuiltinLanguagePlugins({ workspaceManager, parserService, connection });

  const wasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
  const { parser, facade } = await createWasmParser(wasmPath, {
    syntaxNames: modelicaSyntaxNames,
    fieldNames: modelicaFieldNames,
  });
  parserService.registerParser("modelica", parser, facade);
  workspaceManager.unifiedWorkspace.registerParser(".mo", parser);
  workspaceManager.unifiedWorkspace.registerLanguageExtension(".mo", "modelica");
  (parserService as any).ensureSharedContext();

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const scriptsDir = path.resolve(repoRoot, "scripts");
  (parserService as any).getServerDistBase = () => scriptsDir;

  const context: any = {
    connection,
    documents,
    documentManager,
    workspaceManager,
    parserService,
    validationService,
    state: {
      get sharedContext() {
        return parserService.sharedContext;
      },
      get parser() {
        return parserService.getParser("modelica");
      },
      get parserReady() {
        return parserService.isParserReady("modelica");
      },
      get facade() {
        return parserService.getFacade("modelica");
      },
    },
  };

  registerProjectionParityEndpoints(context);

  const listHandler = handlers.get("modelscript/listProjectionProviders");
  assert.ok(listHandler);
  const listed = await listHandler();
  assert.ok(listed.languages.some((l: any) => l.languageId === "psse" && l.supportsParity === true));

  const verifyHandler = handlers.get("modelscript/verifyProjectionParity");
  assert.ok(verifyHandler);

  // Regression guard: flattening & disposing a Modelica document BEFORE MSL (Complex.mo)
  // and OpenIPSL mount must not leave stale `_globalHasOperatorRecords = false` on QueryDB.
  const preMslUri = "file:///sandbox/DummyPreMsl.mo";
  const preMslDoc = TextDocument.create(
    preMslUri,
    "modelica",
    1,
    "model DummyPreMsl\n  Real x(start = 1.0);\nequation\n  der(x) = -(x + 0.5);\nend DummyPreMsl;\n",
  );
  docMap.set(preMslUri, preMslDoc);
  await validationService.validateTextDocument(preMslDoc);
  const preFlat = flattenTargetClass(context, preMslUri, "DummyPreMsl");
  assert.ok("arena" in preFlat, "Pre-MSL dummy model should flatten cleanly");
  docMap.delete(preMslUri);
  validationService.disposeDocument(preMslUri);
  workspaceManager.disposeDocument(preMslUri);

  const res = await verifyHandler({
    uri: rawUri,
    scope: "plant",
    stopTime: 1.5,
    interval: 0.02,
    tolerance: 0.2,
    disturbance: { faultBus: 101, faultStartSec: 0.25, faultClearSec: 0.4, faultSusceptancePu: 4.0 },
  });

  assert.strictEqual(res.languageId, "psse");
  assert.strictEqual(res.targetName, "OpenIPSL 3.1.0");
  assert.ok(res.generatedModel.source.includes("OpenIPSL.Electrical.Machines.PSSE.GENROU gen_101_1"));
  assert.ok(res.generatedModel.traceMap?.["gen:101:1"]);
  assert.strictEqual(res.projectedError, undefined, `Unexpected OpenIPSL error: ${res.projectedError}`);
  assert.strictEqual(res.passed, true, `Expected parity pass, got maxNrmse=${res.summary?.maxNrmse}`);
  assert.ok(
    typeof res.summary?.maxNrmse === "number" && res.summary.maxNrmse < 0.05,
    `Expected maxNrmse < 0.05, got ${res.summary?.maxNrmse}`,
  );
  assert.ok(res.overlay.t.length > 10);
  assert.ok(res.overlay.series.length > 0);
  assert.ok(res.perSignalMetrics.some((m: any) => m.nativeSignal === "Vm_Bus101_pu" && Number.isFinite(m.rmse)));

  // Also test the landing-page SyriaGrid400kV.raw + SyriaGrid400kV.dyr example (plant SMIB + full 28-bus grid)
  const examplesPath = path.resolve(repoRoot, "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json");
  if (fs.existsSync(examplesPath)) {
    const parsedExamples = JSON.parse(fs.readFileSync(examplesPath, "utf-8"));
    const psseEx = Array.isArray(parsedExamples)
      ? parsedExamples.find((x: any) => x.slug === "psse")
      : parsedExamples.psse;
    const dyrCompanion = psseEx?.companionFiles?.find((c: any) => String(c.filename).endsWith(".dyr"));
    if (psseEx?.code && dyrCompanion?.code) {
      const syriaRawUri = "file:///sandbox/SyriaGrid400kV.raw";
      const syriaDyrUri = "file:///sandbox/SyriaGrid400kV.dyr";
      docMap.set(syriaRawUri, TextDocument.create(syriaRawUri, "psse", 1, psseEx.code));
      docMap.set(syriaDyrUri, TextDocument.create(syriaDyrUri, "psse", 1, dyrCompanion.code));

      const syriaPlant = await verifyHandler({
        uri: syriaRawUri,
        scope: "plant",
        stopTime: 1.5,
        interval: 0.02,
        tolerance: 0.25,
      });
      assert.strictEqual(
        syriaPlant.projectedError,
        undefined,
        `SyriaGrid400kV plant OpenIPSL error: ${syriaPlant.projectedError}`,
      );
      assert.ok(syriaPlant.generatedModel.source.includes("GENROU gen_101_1"));
      assert.ok(
        syriaPlant.perSignalMetrics.some((m: any) => m.nativeSignal === "Vm_Bus101_pu" && Number.isFinite(m.rmse)),
      );

      const syriaFull = await verifyHandler({
        uri: syriaRawUri,
        scope: "full",
        stopTime: 1.0,
        interval: 0.02,
        tolerance: 0.25,
      });
      assert.strictEqual(
        syriaFull.projectedError,
        undefined,
        `SyriaGrid400kV full OpenIPSL error: ${syriaFull.projectedError}`,
      );
      assert.ok(syriaFull.generatedModel.source.includes("bus_101"));
      assert.ok(syriaFull.generatedModel.source.includes("bus_401"));
      assert.ok(syriaFull.perSignalMetrics.some((m: any) => Number.isFinite(m.rmse)));
    }
  }
});
