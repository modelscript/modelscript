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
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerSimulationEndpoints } from "../src/handlers/simulationEndpoints.js";
import { registerBuiltinLanguagePlugins } from "../src/registry/builtin-plugins.js";
import { DiagramService } from "../src/services/diagram-service.js";
import { DocumentManager } from "../src/services/document-manager.js";
import { ParserService } from "../src/services/parser-service.js";
import { ValidationService } from "../src/services/validation-service.js";
import { WorkspaceManager } from "../src/services/workspace-manager.js";
import { BrowserFileSystem } from "../src/vfs/browser-file-system.js";

const require = createRequire(import.meta.url);

describe("Landing page RoboticArmMultiBody simulation (MSL 4.1.0)", () => {
  it("preserves predefined types across workspace sync and produces non-flat trajectories", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const mslZipPath = path.join(repoRoot, "scripts/ModelicaStandardLibrary_v4.1.0.zip");
    if (!fs.existsSync(mslZipPath)) {
      return;
    }

    const vueSrc = fs.readFileSync(
      path.join(repoRoot, "apps/docs/docs/.vitepress/theme/components/HomePolyglotSandbox.vue"),
      "utf-8",
    );
    const startIdx = vueSrc.indexOf("code: `model RoboticArmMultiBody");
    const endIdx = vueSrc.indexOf("end RoboticArmMultiBody;`", startIdx);
    assert.ok(startIdx >= 0 && endIdx > startIdx, "Expected RoboticArmMultiBody example in HomePolyglotSandbox.vue");
    const modelCode = vueSrc.slice(startIdx + "code: `".length, endIdx + "end RoboticArmMultiBody;".length);

    type HandlerFn = (...args: unknown[]) => unknown;
    const handlers = new Map<string, HandlerFn>();
    const docMap = new Map<string, TextDocument>();
    const connection = {
      onRequest: (m: string, fn: HandlerFn) => handlers.set(m, fn),
      onNotification: () => {},
      sendNotification: () => {},
      sendDiagnostics: () => {},
      console: { info: () => {}, log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    } as never;
    const documents = {
      get: (u: string) => docMap.get(u),
      all: () => Array.from(docMap.values()),
      keys: () => Array.from(docMap.keys()),
    } as never;

    const sharedFs = new BrowserFileSystem();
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
    g.sharedFs = sharedFs;

    let parserService!: ParserService;
    const documentManager = new DocumentManager(documents, () => parserService.getSharedCstTreeWrapper());
    const workspaceManager = new WorkspaceManager(documentManager);
    parserService = new ParserService(connection, documentManager, workspaceManager, documents);
    parserService.sharedFs = sharedFs;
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
    Context.registerParser(".mo", moParser as never);
    parserService.registerParser("modelica", moParser, moFacade);
    workspaceManager.unifiedWorkspace.registerParser(".mo", moParser);
    workspaceManager.unifiedWorkspace.registerLanguageExtension(".mo", "modelica");
    (parserService as unknown as { ensureSharedContext: () => void }).ensureSharedContext();

    const ctx = parserService.sharedContext!;
    const moIdx = workspaceManager.getWorkspaceIndex("modelica") as unknown as {
      register: (uri: string, loader: () => unknown, parentFQN: string) => void;
      ensureIndexed: (uri: string) => void;
    };

    const zipBytes = new Uint8Array(fs.readFileSync(mslZipPath));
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
    // Mirror eagerly-hydrated registry lsp-bundle where MultiBody.Frames.Orientation and
    // MultiBody.Frames.nullRotation are already indexed before flattening runs.
    moIdx.ensureIndexed("modelica://lib/Modelica 4.1.0/Mechanics/MultiBody/Frames/package.mo");
    moIdx.ensureIndexed("modelica://lib/Modelica 4.1.0/Mechanics/MultiBody/Frames/Orientation.mo");
    moIdx.ensureIndexed("modelica://lib/Modelica 4.1.0/Mechanics/MultiBody/Frames/nullRotation.mo");

    registerSimulationEndpoints({
      connection,
      documents,
      documentManager,
      workspaceManager,
      parserService,
      validationService,
      diagramService,
      state: {
        sharedContext: ctx,
        sharedFs,
        activeValidationPromises: new Map(),
        lazyLibTrees: new Map(),
        documentTrees: new Map(),
        globalWorkspaceIndex: moIdx,
      },
    } as never);

    const uri = "file:///embed_2/RoboticArmMultiBody.mo";
    const doc = TextDocument.create(uri, "modelica", 1, modelCode);
    docMap.set(uri, doc);
    await validationService.validateTextDocument(doc);
    await validationService.flushPendingRevalidations();

    // Predefined types (such as String) must survive workspace sync after validation
    const qe = workspaceManager.getQueryEngine("modelica");
    assert.ok(qe, "Expected Modelica QueryEngine");
    const stringSyms = qe.index.byName.get("String") ?? [];
    assert.ok(
      stringSyms.some((id) => qe.index.symbols.get(id)?.kind === "Class"),
      "Predefined type 'String' must remain indexed in Modelica QueryEngine after validation",
    );

    const simHandler = handlers.get("modelscript/simulate");
    assert.ok(simHandler, "Expected modelscript/simulate handler");
    const res = (await simHandler({
      uri,
      options: { startTime: 0, stopTime: 6, stepSize: 0.02 },
    })) as { t: number[]; y: number[][]; states: string[]; error?: string };

    assert.equal(res.error, undefined, `Simulation failed: ${res.error}`);
    assert.ok(res.t.length > 50, `Expected >50 time steps, got ${res.t.length}`);

    const rangeOf = (name: string): number => {
      const col = res.states.indexOf(name);
      assert.ok(col >= 0, `Expected simulated variable '${name}'`);
      let min = Infinity;
      let max = -Infinity;
      for (const row of res.y) {
        const v = row[col]!;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      return max - min;
    };

    assert.ok(rangeOf("tau") > 1.5, "Expected cycle timer tau to vary over [0, 2)");
    assert.ok(rangeOf("yawJoint.phi") > 1.0, "Expected yawJoint.phi to move through pick-and-place yaw swing");
    assert.ok(rangeOf("yawJoint.w") > 1.0, "Expected non-zero yawJoint.w velocity");
    assert.ok(rangeOf("shoulderJoint.phi") > 0.01, "Expected shoulderJoint.phi to move");
    assert.ok(rangeOf("can1X") > 0.3, "Expected soda can 1 to move from conveyor to packing box");
  });
});
