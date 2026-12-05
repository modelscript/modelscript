// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Isolated SyriaGrid400kV PSS/E Power-Flow & OpenIPSL Projection Parity Helper.
 * Run from packages/lsp:
 *   npx tsx scripts/syria-parity-bench.ts <output-json-path>
 */

import { createWasmParser } from "@modelscript/dsl/bindings";
import * as modelicaDiagramOps from "@modelscript/modelica/diagram";
import { AnnotationEvaluator, clearIconCache } from "@modelscript/modelica/diagram";
import {
  createModelicaQueryEngine,
  createModelicaWorkspaceIndex,
  injectPredefinedTypes,
} from "@modelscript/modelica/factory";
import { FIELD_NAMES as modelicaFieldNames, SYNTAX_NAMES as modelicaSyntaxNames } from "@modelscript/modelica/parser";
import { ensureBuiltInPsseLibraryRegistered, parseRaw, psseLanguage, solvePowerFlow } from "@modelscript/psse";
import { initBltWasm } from "@modelscript/runtime";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerProjectionParityEndpoints } from "../src/handlers/projectionParityEndpoints.js";
import { globalLanguageRegistry } from "../src/registry/LanguageRegistry.js";
import { registerModelicaCorePlugin } from "../src/registry/modelica-core-plugin.js";
import { DocumentManager } from "../src/services/document-manager.js";
import { ParserService } from "../src/services/parser-service.js";
import { ValidationService } from "../src/services/validation-service.js";
import { WorkspaceManager } from "../src/services/workspace-manager.js";
import { BrowserFileSystem } from "../src/vfs/browser-file-system.js";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../../..");

const round = (n: number, digits = 3) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

async function main() {
  const outPath = process.argv[2];
  if (!outPath) {
    throw new Error("Usage: npx tsx scripts/syria-parity-bench.ts <output-json-path>");
  }

  await initBltWasm();

  const examplesPath = path.resolve(repoRoot, "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json");
  const parsedExamples = JSON.parse(fs.readFileSync(examplesPath, "utf-8"));
  const psseEx = Array.isArray(parsedExamples)
    ? parsedExamples.find((x: any) => x.slug === "psse")
    : parsedExamples.psse;
  const rawCode = psseEx?.code as string;
  const dyrCode = psseEx?.companionFiles?.find((c: any) => String(c.filename).endsWith(".dyr"))?.code as string;
  if (!rawCode || !dyrCode) {
    throw new Error(`Missing SyriaGrid400kV .raw/.dyr example in ${examplesPath}`);
  }

  // 1. Power-flow solve benchmark
  const parsedCase = parseRaw(rawCode);
  const pf0 = performance.now();
  const pf = solvePowerFlow(parsedCase);
  const pfMs = round(performance.now() - pf0, 2);

  // 2. LSP projection parity setup (matching tests/projection-parity.test.ts)
  const handlers = new Map<string, (...args: any[]) => any>();
  const connection: any = {
    onRequest: (method: string, fn: any) => handlers.set(method, fn),
    onNotification: () => {},
    sendNotification: () => {},
    sendDiagnostics: () => {},
    console: { info: () => {}, log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };

  const syriaRawUri = "file:///sandbox/SyriaGrid400kV.raw";
  const syriaDyrUri = "file:///sandbox/SyriaGrid400kV.dyr";
  const docMap = new Map<string, TextDocument>([
    [syriaRawUri, TextDocument.create(syriaRawUri, "psse", 1, rawCode)],
    [syriaDyrUri, TextDocument.create(syriaDyrUri, "psse", 1, dyrCode)],
  ]);
  const documents: any = {
    get: (uri: string) => docMap.get(uri),
    all: () => Array.from(docMap.values()),
    keys: () => Array.from(docMap.keys()),
  };

  Object.assign(globalThis, {
    injectPredefinedTypes,
    clearIconCache,
    createModelicaQueryEngine,
    create_modelica_query_engine: createModelicaQueryEngine,
    AnnotationEvaluator,
    create_modelica_workspace_index: createModelicaWorkspaceIndex,
    createModelicaWorkspaceIndex,
    modelicaDiagramOps,
    modelicaSyntaxNames,
    modelicaFieldNames,
    documents,
    sharedFs: new BrowserFileSystem(),
  });

  const documentManager = new DocumentManager(documents, () => parserService.getSharedCstTreeWrapper());
  const workspaceManager = new WorkspaceManager(documentManager);
  const parserService = new ParserService(connection, documentManager, workspaceManager, documents);
  const validationService = new ValidationService(connection, documentManager, workspaceManager, parserService);
  registerModelicaCorePlugin({ workspaceManager, parserService, connection });
  ensureBuiltInPsseLibraryRegistered?.();
  globalLanguageRegistry.register({
    id: "psse",
    name: "PSSE",
    extensions: [".raw", ".dyr", ".seq", ".con", ".mon", ".sub", ".sav", ".out"],
    languageDef: psseLanguage,
    get workspaceIndex() {
      return workspaceManager.unifiedWorkspace;
    },
  });

  const wasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
  const { parser, facade } = await createWasmParser(wasmPath, {
    syntaxNames: modelicaSyntaxNames,
    fieldNames: modelicaFieldNames,
  });
  parserService.registerParser("modelica", parser, facade);
  workspaceManager.unifiedWorkspace.registerParser(".mo", parser);
  workspaceManager.unifiedWorkspace.registerLanguageExtension(".mo", "modelica");
  (parserService as any).ensureSharedContext();
  (parserService as any).getServerDistBase = () => path.resolve(repoRoot, "scripts");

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
  const verifyHandler = handlers.get("modelscript/verifyProjectionParity");
  if (!verifyHandler) {
    throw new Error("modelscript/verifyProjectionParity handler not registered");
  }

  const plantRes = await verifyHandler({
    uri: syriaRawUri,
    scope: "plant",
    stopTime: 2.0,
    interval: 0.02,
    tolerance: 0.15,
  });
  const fullRes = await verifyHandler({
    uri: syriaRawUri,
    scope: "full",
    stopTime: 2.0,
    interval: 0.02,
    tolerance: 0.15,
  });

  const summarizeParity = (res: any, label: string) => {
    if (res.projectedError) {
      throw new Error(`SyriaGrid400kV ${label} OpenIPSL error: ${res.projectedError}`);
    }
    const b101 = res.overlay.series.find((s: any) => s.nativeSignal === "Vm_Bus101_pu");
    const m101 = res.perSignalMetrics.find((m: any) => m.nativeSignal === "Vm_Bus101_pu");
    const efd101 = res.perSignalMetrics.find((m: any) => m.nativeSignal === "Efd_Bus101_pu");
    const passedCount = res.perSignalMetrics.filter((m: any) => m.passed).length;
    const maxNrmse = Math.max(0, ...res.perSignalMetrics.map((m: any) => (Number.isFinite(m.nrmse) ? m.nrmse : 0)));
    return {
      passed: res.passed,
      passedSignals: passedCount,
      totalSignals: res.perSignalMetrics.length,
      overallRmse: round(res.summary.overallRmse, 4),
      maxNrmse: round(maxNrmse, 4),
      nativeMs: res.summary.nativeMs,
      projectedMs: res.summary.projectedMs,
      bus101Rmse: round(m101?.rmse ?? 0, 5),
      bus101MaxErr: round(m101?.maxAbsError ?? 0, 5),
      efd101Rmse: round(efd101?.rmse ?? 0, 4),
      t: res.overlay.t,
      bus101Native: b101?.native ?? [],
      bus101Projected: b101?.projected ?? [],
    };
  };

  const payload = {
    powerFlow: {
      converged: pf.converged,
      iterations: pf.iterations,
      maxMismatchPu: pf.maxMismatchPu,
      totalGenMw: round(pf.totalGenMw, 1),
      totalLoadMw: round(pf.totalLoadMw, 1),
      lossesMw: round(pf.totalLossMw, 2),
      solveMs: pfMs,
    },
    plant: summarizeParity(plantRes, "plant"),
    full: summarizeParity(fullRes, "full"),
  };

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
