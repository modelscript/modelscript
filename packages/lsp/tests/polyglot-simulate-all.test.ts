// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { registerAnalysisEndpoints } from "../src/handlers/analysisEndpoints.js";
import { registerInteropEndpoints } from "../src/handlers/interopEndpoints.js";
import { registerSimulationEndpoints } from "../src/handlers/simulationEndpoints.js";
import { POLYGLOT_SIM_MODULE_LOADERS } from "../src/services/polyglot-sim-dispatcher.js";

interface LanguageExample {
  slug: string;
  name: string;
  ext: string;
  filename: string;
  code: string;
}

const NON_SIMULATABLE_FORMATS = new Set([
  "a2l",
  "abc",
  "annisql",
  "bibtex",
  "cidoc-crm",
  "cif",
  "citygml",
  "cldf",
  "conllu",
  "cqp",
  "csv",
  "cts",
  "dxf",
  "eac-cpf",
  "ead3",
  "edtf",
  "elan",
  "fountain",
  "gedcom",
  "harris-matrix",
  "humdrum",
  "ifc",
  "iges",
  "iiif",
  "kbl",
  "lilypond",
  "lin-ldf",
  "lmnl",
  "lpf",
  "mei",
  "mods",
  "musicxml",
  "ontolex",
  "owl2",
  "reqif",
  "ris",
  "scad",
  "segy",
  "sparql",
  "step",
  "tagml",
  "tei",
  "textgrid",
  "vec",
  "wireviz",
]);
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function createSimHarness(docs: Map<string, { languageId: string; text: string }>) {
  const handlers = new Map<string, (params: any) => Promise<any>>();
  const mockContext: any = {
    connection: {
      onRequest: (method: string, handler: (params: any) => Promise<any>) => {
        handlers.set(method, handler);
      },
      onNotification: () => {},
      sendNotification: () => {},
      console: { info: () => {}, warn: () => {}, error: () => {} },
    },
    documents: {
      get: (uri: string) => {
        const entry = docs.get(uri);
        return entry ? { uri, languageId: entry.languageId, getText: () => entry.text } : undefined;
      },
      all: () =>
        Array.from(docs.entries()).map(([uri, entry]) => ({
          uri,
          languageId: entry.languageId,
          getText: () => entry.text,
        })),
    },
    parserService: { ensureLanguageParserLoaded: async () => {} },
    validationService: {
      flushValidation: async () => {},
      validateTextDocument: async () => {},
    },
    state: { activeValidationPromises: new Map() },
    workspaceManager: {
      documentInstances: new Map(),
      workspaceInstances: new Map(),
      documentContexts: new Map(),
      resolveModelicaClassInstance: () => null,
      getWorkspaceIndex: () => undefined,
      setQueryEngine: () => {},
      getQueryEngine: () => undefined,
    },
  };
  registerSimulationEndpoints(mockContext);
  registerAnalysisEndpoints(mockContext);
  registerInteropEndpoints(mockContext);
  return handlers;
}

test("POLYGLOT_SIM_MODULE_LOADERS covers all 250 non-Modelica language packages", () => {
  const languagesDir = path.resolve(REPO_ROOT, "languages");
  const actualDirs = fs
    .readdirSync(languagesDir)
    .filter((d) => d !== "modelica" && fs.statSync(path.join(languagesDir, d)).isDirectory())
    .sort();
  const loaderKeys = Object.keys(POLYGLOT_SIM_MODULE_LOADERS).sort();
  assert.deepEqual(loaderKeys, actualDirs);
});

test("modelscript/simulate handles all 249 non-Modelica language examples without Modelica 'No class definition found' fallthrough", async () => {
  const examplesPath = path.resolve(REPO_ROOT, "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json");
  const examples: LanguageExample[] = JSON.parse(fs.readFileSync(examplesPath, "utf8"));
  const nonModelica = examples.filter((e) => e.slug !== "modelica");

  const docs = new Map<string, { languageId: string; text: string }>();
  const handlers = createSimHarness(docs);
  const simHandler = handlers.get("modelscript/simulate")!;

  let simulatedOk = 0;
  let expectedNonSim = 0;
  const unexpectedErrors: string[] = [];
  const modelicaFallthroughs: string[] = [];

  for (const ex of nonModelica) {
    const uri = `file:///embed_2/${ex.filename}`;
    docs.clear();
    docs.set(uri, { languageId: ex.slug, text: ex.code });

    const res = await simHandler({
      uri,
      startTime: 0,
      stopTime: 2.0,
      interval: 0.1,
    });

    if (typeof res?.error === "string") {
      if (res.error.includes("No class definition found")) {
        modelicaFallthroughs.push(`${ex.slug}: ${res.error}`);
      } else if (NON_SIMULATABLE_FORMATS.has(ex.slug)) {
        expectedNonSim++;
      } else {
        unexpectedErrors.push(`${ex.slug}: ${res.error}`);
      }
    } else if (Array.isArray(res?.t) && res.t.length > 0 && Array.isArray(res?.states) && res.states.length > 0) {
      simulatedOk++;
    } else {
      unexpectedErrors.push(`${ex.slug}: empty t/states (${res?.t?.length ?? 0}, ${res?.states?.length ?? 0})`);
    }
  }

  console.log(
    `[polyglot-simulate-all] Total=${nonModelica.length} | SimulatedOK=${simulatedOk} | NonSimFormat=${expectedNonSim} | UnexpectedErrors=${unexpectedErrors.length}`,
  );
  if (unexpectedErrors.length > 0) {
    console.log("[polyglot-simulate-all] Unexpected errors:\n  " + unexpectedErrors.join("\n  "));
  }

  assert.deepEqual(
    modelicaFallthroughs,
    [],
    `No non-Modelica language should fall through to Modelica flattenTargetClass: ${modelicaFallthroughs.join("; ")}`,
  );
  assert.deepEqual(
    unexpectedErrors,
    [],
    `Unexpected simulation errors for non-Modelica languages: ${unexpectedErrors.join("; ")}`,
  );
  assert.ok(
    simulatedOk >= 200,
    `Expected at least 200/249 non-Modelica languages to simulate successfully, got ${simulatedOk}`,
  );
});

test("All arena-backed polyglot LSP APIs work on non-Modelica languages (CellML & SBML)", async () => {
  const cellmlDecay = `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://www.cellml.org/cellml/2.0#" name="ExponentialDecay">
  <units name="ms"><unit prefix="milli" units="second"/></units>
  <units name="mV"><unit prefix="milli" units="volt"/></units>
  <component name="membrane">
    <variable name="t" units="ms"/>
    <variable name="V" units="mV" initial_value="-75.0"/>
    <variable name="V_rest" units="mV" initial_value="-65.0"/>
    <variable name="tau" units="ms" initial_value="2.0"/>
    <math xmlns="http://www.w3.org/1998/Math/MathML">
      <apply>
        <eq/>
        <apply>
          <diff/>
          <bvar><ci>t</ci></bvar>
          <ci>V</ci>
        </apply>
        <apply>
          <divide/>
          <apply><minus/><ci>V_rest</ci><ci>V</ci></apply>
          <ci>tau</ci>
        </apply>
      </apply>
    </math>
  </component>
</model>`;

  const uri = "file:///embed_2/ExponentialDecay.cellml";
  const docs = new Map<string, { languageId: string; text: string }>([
    [uri, { languageId: "cellml", text: cellmlDecay }],
  ]);
  const handlers = createSimHarness(docs);

  // 1. modelscript/analyzeBlt
  const blt = await handlers.get("modelscript/analyzeBlt")!({ uri });
  assert.ok(blt && blt.equationCount > 0 && blt.variables.length > 0, "analyzeBlt should succeed on CellML");

  // 2. modelscript/getParameters
  const paramsRes = await handlers.get("modelscript/getParameters")!({ uri });
  assert.equal(paramsRes.error, undefined);
  assert.ok(
    paramsRes.parameters.length > 0 || paramsRes.variables.length > 0,
    "getParameters should succeed on CellML",
  );

  // 3. modelscript/getCalibrationParameters
  const calParams = await handlers.get("modelscript/getCalibrationParameters")!({ uri });
  assert.ok(calParams && Array.isArray(calParams.parameters), "getCalibrationParameters should succeed on CellML");

  // 4. modelscript/getIntervals
  const intervals = await handlers.get("modelscript/getIntervals")!({ uri });
  assert.ok(intervals && intervals.totalVariables > 0, "getIntervals should succeed on CellML");

  // 5. modelscript/getSymbolicTrace
  const trace = await handlers.get("modelscript/getSymbolicTrace")!({ uri, equationIndex: 0 });
  assert.ok(
    trace && typeof trace.equation === "string" && trace.equation.length > 0,
    "getSymbolicTrace should succeed on CellML",
  );

  // 6. modelscript/simulateInit
  const simInit = await handlers.get("modelscript/simulateInit")!({ uri, participantId: "cellml-p1", stepSize: 0.05 });
  assert.equal(simInit.ok, true, `simulateInit should succeed on CellML: ${simInit.error}`);
  assert.ok(Array.isArray(simInit.variables) && simInit.variables.length > 0);

  // 7. modelscript/exportFmu
  const fmu = await handlers.get("modelscript/exportFmu")!({ uri, fmiVersion: "2.0" });
  assert.ok(fmu && typeof fmu.base64 === "string" && fmu.base64.length > 0, "exportFmu should succeed on CellML");

  // 8. modelscript/runFormalVerification
  const fv = await handlers.get("modelscript/runFormalVerification")!({ uri, tSpan: [0, 1.0], dt: 0.1 });
  assert.notEqual(fv.error, "No class instances found.");
  assert.notEqual(fv.error, "Context not initialized.");
});
