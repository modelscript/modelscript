// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 7B)
 *
 * Implements Phase 7B public Golden I/O verification suites for:
 *   csv, sparql, fortran, c
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText`, runs
 * ModelScript's native parser + solver/evaluator APIs, and verifies
 * mathematical & semantic invariants without loosening tolerances.
 */

import { createRequire } from "node:module";

import {
  compileCStep,
  lintCSource,
  parseC,
  parseCScript,
  preprocessCSegment,
  tokenizeC,
  verifyCRoutine,
} from "@modelscript/c";
import { lintCsv, parseCsvMeasurements, parseCsvRecords, parseCsvRows } from "@modelscript/csv";
import {
  compileFortranStep,
  parseFortranAst,
  parseFortranModule,
  preprocessFortran,
  simulateFortranRoutine,
  tokenizeFortran,
} from "@modelscript/fortran";
import {
  createArrayTripleSource,
  evalColumnarNumericAggregates,
  executeSparqlQuery,
  lintSparqlDocument,
  lowerSparqlCst,
  type GenericSyntaxNode,
  type SparqlQuad,
} from "@modelscript/sparql";
import { createWasmParser as createSparqlWasmParser } from "@modelscript/sparql/parser";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE7B_LANGS = ["csv", "sparql", "fortran", "c"] as const;

const require = createRequire(import.meta.url);
const XSD_INT = "http://www.w3.org/2001/XMLSchema#integer";
const XSD_DOUBLE = "http://www.w3.org/2001/XMLSchema#double";

function errorResult(language: string, caseId: string, source: string, t0: number, err: unknown): CaseResult {
  return {
    language,
    caseId,
    source,
    status: "ERROR",
    keyMetric: "-",
    notes: err instanceof Error ? err.message : String(err),
    durationMs: Math.round(performance.now() - t0),
  };
}

function hasSyntaxError(node: { hasError?: boolean | (() => boolean) | undefined } | null | undefined): boolean {
  if (!node) return true;
  if (typeof node.hasError === "function") return Boolean(node.hasError());
  return Boolean(node.hasError);
}

// ── Suite 7B-1: CSV (seaborn-data/iris.csv Anderson Iris Dataset) ─────────────

async function runCsvSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/mwaskom/seaborn-data/master/iris.csv";
  const caseId = "seaborn-data/iris.csv";
  const source = "mwaskom/seaborn-data";

  try {
    const res = await helpers.fetchCachedText("csv/iris.csv", url, force);
    const rows = parseCsvRows(res.text);
    const records = parseCsvRecords(res.text);
    const measurements = parseCsvMeasurements(res.text, { timeColumn: "sepal_length" });
    const diagnostics = lintCsv(res.text);

    const header = rows[0] ?? [];
    const expectedHeaders = ["sepal_length", "sepal_width", "petal_length", "petal_width", "species"];
    const headersMatch =
      header.length === expectedHeaders.length && expectedHeaders.every((col, idx) => header[idx] === col);

    let sumSL = 0;
    let sumSW = 0;
    let sumPL = 0;
    let sumPW = 0;
    let allFinite = records.length === 150;
    const speciesCounts = new Map<string, number>();

    for (const rec of records) {
      const sl = Number(rec["sepal_length"]);
      const sw = Number(rec["sepal_width"]);
      const pl = Number(rec["petal_length"]);
      const pw = Number(rec["petal_width"]);
      const sp = (rec["species"] ?? "").trim();

      if (!Number.isFinite(sl) || !Number.isFinite(sw) || !Number.isFinite(pl) || !Number.isFinite(pw) || !sp) {
        allFinite = false;
      } else {
        sumSL += sl;
        sumSW += sw;
        sumPL += pl;
        sumPW += pw;
        speciesCounts.set(sp, (speciesCounts.get(sp) ?? 0) + 1);
      }
    }

    const n = records.length;
    const meanSL = n > 0 ? sumSL / n : Number.NaN;
    const meanSW = n > 0 ? sumSW / n : Number.NaN;
    const meanPL = n > 0 ? sumPL / n : Number.NaN;
    const meanPW = n > 0 ? sumPW / n : Number.NaN;

    const colSW = measurements.columnar.get("sepal_width");
    const colPL = measurements.columnar.get("petal_length");
    const colPW = measurements.columnar.get("petal_width");
    const colSpecies = measurements.stringData?.get("species");

    let columnarParityErr = 0;
    if (
      measurements.timeBuffer.length === n &&
      colSW?.length === n &&
      colPL?.length === n &&
      colPW?.length === n &&
      colSpecies?.length === n
    ) {
      for (let i = 0; i < n; i++) {
        const rec = records[i]!;
        columnarParityErr = Math.max(
          columnarParityErr,
          Math.abs(measurements.timeBuffer[i]! - Number(rec["sepal_length"])),
          Math.abs(colSW[i]! - Number(rec["sepal_width"])),
          Math.abs(colPL[i]! - Number(rec["petal_length"])),
          Math.abs(colPW[i]! - Number(rec["petal_width"])),
        );
      }
    } else {
      columnarParityErr = Number.POSITIVE_INFINITY;
    }

    const setosaCount = speciesCounts.get("setosa") ?? 0;
    const versicolorCount = speciesCounts.get("versicolor") ?? 0;
    const virginicaCount = speciesCounts.get("virginica") ?? 0;

    // Published Fisher/UCI Iris dataset exact means:
    // sepal_length = 876.5 / 150 = 5.843333333333333
    // sepal_width  = 458.6 / 150 = 3.057333333333333
    // petal_length = 563.7 / 150 = 3.758
    // petal_width  = 179.9 / 150 = 1.199333333333333
    const pass =
      rows.length === 151 &&
      records.length === 150 &&
      headersMatch &&
      allFinite &&
      diagnostics.length === 0 &&
      Math.abs(meanSL - 5.843333333333333) < 1e-6 &&
      Math.abs(meanSW - 3.057333333333333) < 1e-6 &&
      Math.abs(meanPL - 3.758) < 1e-6 &&
      Math.abs(meanPW - 1.199333333333333) < 1e-6 &&
      speciesCounts.size === 3 &&
      setosaCount === 50 &&
      versicolorCount === 50 &&
      virginicaCount === 50 &&
      measurements.columnTypes.get("sepal_width") === "Real" &&
      measurements.columnTypes.get("species") === "String" &&
      columnarParityErr < 1e-12;

    return [
      {
        language: "csv",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `rows=${n} cols=${header.length} meanSL=${meanSL.toFixed(4)} meanPL=${meanPL.toFixed(4)}`,
        notes: `species=[${setosaCount},${versicolorCount},${virginicaCount}] meanSW=${meanSW.toFixed(4)} meanPW=${meanPW.toFixed(4)} diags=${diagnostics.length} colErr=${helpers.formatSci(columnarParityErr)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          rows: n,
          columns: header.length,
          meanSepalLength: meanSL,
          meanSepalWidth: meanSW,
          meanPetalLength: meanPL,
          meanPetalWidth: meanPW,
          speciesCount: speciesCounts.size,
          setosaCount,
          versicolorCount,
          virginicaCount,
          lintDiagnostics: diagnostics.length,
          columnarParityMaxErr: columnarParityErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("csv", caseId, source, t0, err)];
  }
}

// ── Suite 7B-2: SPARQL (W3C rdf-tests SPARQL 1.1 Aggregates agg01.rq) ────────

function parseSimpleTurtleTriples(ttlText: string): SparqlQuad[] {
  const prefixes = new Map<string, string>();
  const bodyLines: string[] = [];

  for (const rawLine of ttlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const prefixMatch = /^@prefix\s+([A-Za-z0-9_-]*:)\s+<([^>]+)>\s*\.$/i.exec(trimmed);
    if (prefixMatch) {
      prefixes.set(prefixMatch[1]!, prefixMatch[2]!);
      continue;
    }
    bodyLines.push(trimmed);
  }

  const expandTerm = (token: string): { termType: "NamedNode"; value: string } => {
    const t = token.trim();
    if (t.startsWith("<") && t.endsWith(">")) {
      return { termType: "NamedNode", value: t.slice(1, -1) };
    }
    const colonIdx = t.indexOf(":");
    if (colonIdx !== -1) {
      const pfx = t.slice(0, colonIdx + 1);
      const local = t.slice(colonIdx + 1);
      const ns = prefixes.get(pfx);
      if (ns !== undefined) {
        return { termType: "NamedNode", value: `${ns}${local}` };
      }
    }
    return { termType: "NamedNode", value: t };
  };

  const quads: SparqlQuad[] = [];
  const statements = bodyLines
    .join(" ")
    .split(".")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const stmt of statements) {
    const poGroups = stmt
      .split(";")
      .map((g) => g.trim())
      .filter(Boolean);
    if (poGroups.length === 0) continue;
    const firstParts = poGroups[0]!.split(/\s+/).filter(Boolean);
    if (firstParts.length < 3) continue;
    const subj = expandTerm(firstParts[0]!);
    poGroups[0] = firstParts.slice(1).join(" ");

    for (const po of poGroups) {
      const predMatch = /^([^\s]+)\s+(.+)$/.exec(po);
      if (!predMatch) continue;
      const pred = expandTerm(predMatch[1]!);
      const objects = predMatch[2]!
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean);
      for (const objTok of objects) {
        quads.push({
          subject: subj,
          predicate: pred,
          object: expandTerm(objTok),
        });
      }
    }
  }

  return quads;
}

function parseSrxSingleScalarBinding(srxText: string, varName: string): string | undefined {
  const re = new RegExp(`<binding\\s+name=["']${varName}["'][^>]*>\\s*<literal[^>]*>([^<]+)</literal>`, "i");
  const match = re.exec(srxText);
  return match?.[1]?.trim();
}

async function runSparqlSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const baseUrl = "https://raw.githubusercontent.com/w3c/rdf-tests/main/sparql/sparql11/aggregates";
  const caseId = "w3c/sparql11/agg01.rq";
  const source = "w3c/rdf-tests";

  try {
    const [rqRes, ttlRes, srxRes] = await Promise.all([
      helpers.fetchCachedText("sparql/agg01.rq", `${baseUrl}/agg01.rq`, force),
      helpers.fetchCachedText("sparql/agg01.ttl", `${baseUrl}/agg01.ttl`, force),
      helpers.fetchCachedText("sparql/agg01.srx", `${baseUrl}/agg01.srx`, force),
    ]);

    const sparqlWasmPath = require.resolve("@modelscript/sparql/parser.wasm");
    const { parser } = await createSparqlWasmParser(sparqlWasmPath);
    const tree = parser.parse(rqRes.text);
    const root = tree?.rootNode as GenericSyntaxNode | undefined;
    if (!root) {
      throw new Error("SPARQL parser returned empty root node");
    }

    const parseError = hasSyntaxError(root);
    const lintDiags = lintSparqlDocument(root, rqRes.text);
    const algebra = lowerSparqlCst(root, rqRes.text);

    const quads = parseSimpleTurtleTriples(ttlRes.text);
    const expectedCountStr = parseSrxSingleScalarBinding(srxRes.text, "C");
    const tripleSource = createArrayTripleSource(quads);
    const execResult = executeSparqlQuery(
      parser as unknown as { parse(text: string): { rootNode: GenericSyntaxNode } },
      rqRes.text,
      tripleSource,
    );

    let actualCountStr: string | undefined;
    let actualCountDatatype: string | undefined;
    if (execResult.queryType === "SELECT" && execResult.bindings.length === 1) {
      const cTerm = execResult.bindings[0]?.["C"];
      if (cTerm?.termType === "Literal") {
        actualCountStr = cTerm.value;
        actualCountDatatype = cTerm.datatype;
      }
    }

    // Cross-verify columnar numeric aggregate kernel against SPARQL SELECT aggregates
    const numericSamples = new Float64Array([10, 20, 30, 40, 50]);
    const colAgg = evalColumnarNumericAggregates(numericSamples);
    const numQuads: SparqlQuad[] = Array.from(numericSamples, (val, idx) => ({
      subject: { termType: "NamedNode", value: `http://www.example.org/item${idx + 1}` },
      predicate: { termType: "NamedNode", value: "http://www.example.org/val" },
      object: { termType: "Literal", value: String(val), datatype: XSD_DOUBLE },
    }));
    const numQuery = `
      PREFIX ex: <http://www.example.org/>
      SELECT (COUNT(?v) AS ?cnt) (SUM(?v) AS ?sum) (AVG(?v) AS ?avg) (MIN(?v) AS ?min) (MAX(?v) AS ?max)
      WHERE { ?s ex:val ?v }
    `;
    const numResult = executeSparqlQuery(
      parser as unknown as { parse(text: string): { rootNode: GenericSyntaxNode } },
      numQuery,
      createArrayTripleSource(numQuads),
    );
    const numRow = numResult.queryType === "SELECT" ? numResult.bindings[0] : undefined;
    const numParityValid =
      numResult.queryType === "SELECT" &&
      numResult.bindings.length === 1 &&
      Number(numRow?.["cnt"]?.value) === colAgg.count &&
      Math.abs(Number(numRow?.["sum"]?.value) - colAgg.sum) < 1e-12 &&
      Math.abs(Number(numRow?.["avg"]?.value) - colAgg.avg) < 1e-12 &&
      Math.abs(Number(numRow?.["min"]?.value) - colAgg.min) < 1e-12 &&
      Math.abs(Number(numRow?.["max"]?.value) - colAgg.max) < 1e-12;

    const proj0 = algebra.projections?.[0];
    const astValid =
      algebra.queryType === "SELECT" &&
      algebra.prefixes.get(":") === "http://www.example.org" &&
      algebra.projections?.length === 1 &&
      proj0?.variable === "C" &&
      proj0.expr?.kind === "call" &&
      proj0.expr.fn === "COUNT" &&
      algebra.where.kind === "bgp" &&
      algebra.where.triples.length === 1;

    const pass =
      root.type === "QueryUnit" &&
      !parseError &&
      lintDiags.length === 0 &&
      astValid &&
      quads.length === 5 &&
      expectedCountStr === "5" &&
      actualCountStr === expectedCountStr &&
      actualCountDatatype === XSD_INT &&
      colAgg.count === 5 &&
      colAgg.sum === 150 &&
      colAgg.avg === 30 &&
      colAgg.min === 10 &&
      colAgg.max === 50 &&
      numParityValid;

    return [
      {
        language: "sparql",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `COUNT(?O)=${actualCountStr ?? "-"} (ref=${expectedCountStr ?? "-"}) colSum=${colAgg.sum} colAvg=${colAgg.avg}`,
        notes: `triples=${quads.length} diags=${lintDiags.length} ast=${algebra.queryType}/${proj0?.expr?.kind === "call" ? proj0.expr.fn : "-"} colKernel=[n=${colAgg.count},min=${colAgg.min},max=${colAgg.max}]`,
        durationMs: Math.round(performance.now() - t0),
        cached: rqRes.cached && ttlRes.cached && srxRes.cached,
        metrics: {
          tripleCount: quads.length,
          expectedCount: Number(expectedCountStr ?? Number.NaN),
          actualCount: Number(actualCountStr ?? Number.NaN),
          lintDiagnostics: lintDiags.length,
          columnarCount: colAgg.count,
          columnarSum: colAgg.sum,
          columnarAvg: colAgg.avg,
          columnarMin: colAgg.min,
          columnarMax: colAgg.max,
          numericQueryParity: numParityValid,
        },
      },
    ];
  } catch (err) {
    return [errorResult("sparql", caseId, source, t0, err)];
  }
}

// ── Suite 7B-3: Fortran (jacobwilliams/bspline-fortran bspline_test.f90) ──────

async function runFortranSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/jacobwilliams/bspline-fortran/master/test/bspline_test.f90";
  const caseId = "bspline-fortran/bspline_test.f90";
  const source = "jacobwilliams/bspline-fortran";

  try {
    const res = await helpers.fetchCachedText("fortran/bspline_test.f90", url, force);
    const lines = res.text.split(/\r?\n/);
    const tokens = tokenizeFortran(res.text);
    const prep = preprocessFortran(res.text);
    const modAst = parseFortranModule(res.text);
    const flatAst = parseFortranAst(res.text);

    const progUnit = modAst.units.get("BSPLINE_TEST");
    const expectedFunctions: Array<{
      key: string;
      args: string[];
      inputs: Record<string, number>;
      expected: (inp: Record<string, number>) => number;
    }> = [
      {
        key: "F1",
        args: ["x"],
        inputs: { x: 1.5 },
        expected: (v) => 0.5 * (v["x"]! * Math.exp(-v["x"]!) + Math.sin(v["x"]!)),
      },
      {
        key: "F2",
        args: ["x", "y"],
        inputs: { x: 1.0, y: 0.5 },
        expected: (v) => {
          const piov2 = 2.0 * Math.atan(1.0);
          return 0.5 * (v["y"]! * Math.exp(-v["x"]!) + Math.sin(piov2 * v["y"]!));
        },
      },
      {
        key: "F3",
        args: ["x", "y", "z"],
        inputs: { x: 1.0, y: 0.5, z: 2.0 },
        expected: (v) => {
          const piov2 = 2.0 * Math.atan(1.0);
          return 0.5 * (v["y"]! * Math.exp(-v["x"]!) + v["z"]! * Math.sin(piov2 * v["y"]!));
        },
      },
      {
        key: "F4",
        args: ["x", "y", "z", "q"],
        inputs: { x: 1.0, y: 0.5, z: 2.0, q: 3.0 },
        expected: (v) => {
          const piov2 = 2.0 * Math.atan(1.0);
          return 0.5 * (v["y"]! * Math.exp(-v["x"]!) + v["z"]! * Math.sin(piov2 * v["y"]!) + v["q"]!);
        },
      },
      {
        key: "F5",
        args: ["x", "y", "z", "q", "r"],
        inputs: { x: 1.0, y: 0.5, z: 2.0, q: 3.0, r: 4.0 },
        expected: (v) => {
          const piov2 = 2.0 * Math.atan(1.0);
          return 0.5 * (v["y"]! * Math.exp(-v["x"]!) + v["z"]! * Math.sin(piov2 * v["y"]!) + v["q"]! * v["r"]!);
        },
      },
      {
        key: "F6",
        args: ["x", "y", "z", "q", "r", "s"],
        inputs: { x: 1.0, y: 0.5, z: 2.0, q: 3.0, r: 4.0, s: 5.0 },
        expected: (v) => {
          const piov2 = 2.0 * Math.atan(1.0);
          return (
            0.5 *
            (v["y"]! * Math.exp(-v["x"]!) + v["z"]! * Math.sin(piov2 * v["y"]!) + v["q"]! * v["r"]! + 2.0 * v["s"]!)
          );
        },
      },
    ];

    let maxEvalErr = 0;
    let functionsVerified = 0;

    for (const spec of expectedFunctions) {
      const unit = modAst.units.get(spec.key);
      if (!unit || unit.kind !== "function") {
        maxEvalErr = Number.POSITIVE_INFINITY;
        continue;
      }
      const argsMatch =
        unit.signature.args.length === spec.args.length &&
        spec.args.every((a, idx) => unit.signature.args[idx]?.toLowerCase() === a);
      const returnMatch = unit.returnVar?.toLowerCase() === spec.key.toLowerCase();
      if (!argsMatch || !returnMatch || unit.stmts.length === 0) {
        maxEvalErr = Number.POSITIVE_INFINITY;
        continue;
      }

      const fnSrc = lines.slice(unit.startLine - 1, unit.endLine).join("\n");
      const compiled = compileFortranStep(fnSrc);
      const sim = await simulateFortranRoutine(fnSrc, {
        startTime: 0,
        stopTime: 0,
        dt: 1,
        inputs: spec.inputs,
      });
      const retKey = spec.key.toLowerCase();
      const got = sim.finalLocals[retKey];
      const ref = spec.expected(spec.inputs);
      if (compiled.ast.length === 0 || got === undefined || !Number.isFinite(got)) {
        maxEvalErr = Number.POSITIVE_INFINITY;
        continue;
      }
      maxEvalErr = Math.max(maxEvalErr, Math.abs(got - ref));
      functionsVerified++;
    }

    const astSubprograms = flatAst.filter((s) => s.kind === "function" || s.kind === "subroutine").length;
    const expectedCalls = ["F1", "F2", "F3", "F4", "F5", "F6", "DB1INK", "DB6INK", "DB1VAL", "DB6VAL"];
    const hasExpectedCalls =
      progUnit !== undefined &&
      expectedCalls.every((c) => progUnit.calledRoutines.includes(c)) &&
      progUnit.usedModules.includes("bspline_module") &&
      progUnit.usedModules.includes("bspline_kinds_module");

    const pass =
      tokens.length > 0 &&
      prep.lines.length > 0 &&
      modAst.units.size === 7 &&
      modAst.entryUnit.kind === "program" &&
      modAst.entryUnit.name.toLowerCase() === "bspline_test" &&
      progUnit !== undefined &&
      progUnit.kind === "program" &&
      progUnit.stmts.length > 40 &&
      hasExpectedCalls &&
      flatAst.length > 50 &&
      astSubprograms === 6 &&
      functionsVerified === 6 &&
      maxEvalErr < 1e-12;

    return [
      {
        language: "fortran",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `units=${modAst.units.size} progStmts=${progUnit?.stmts.length ?? 0} fnsSim=${functionsVerified}/6 maxErr=${helpers.formatSci(maxEvalErr)}`,
        notes: `tokens=${tokens.length} flatAst=${flatAst.length} subprograms=${astSubprograms} calls=${progUnit?.calledRoutines.length ?? 0} modules=[${progUnit?.usedModules.join(",") ?? ""}]`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          unitCount: modAst.units.size,
          programStatements: progUnit?.stmts.length ?? 0,
          flatAstStatements: flatAst.length,
          astSubprogramNodes: astSubprograms,
          calledRoutines: progUnit?.calledRoutines.length ?? 0,
          functionsSimulated: functionsVerified,
          maxEvalError: maxEvalErr,
          tokenCount: tokens.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("fortran", caseId, source, t0, err)];
  }
}

// ── Suite 7B-4: C (rswier/c4 hello.c Minimal C Program) ──────────────────────

async function runCSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/rswier/c4/master/hello.c";
  const caseId = "c4/hello.c";
  const source = "rswier/c4";

  try {
    const res = await helpers.fetchCachedText("c/hello.c", url, force);
    const tokens = tokenizeC(res.text);
    const prep = preprocessCSegment(res.text);
    const prepSource = prep.lines.join("\n");

    const cstRoot = await parseC(prepSource);
    const cstError = hasSyntaxError(cstRoot);
    const firstChild = cstRoot?.child(0) ?? null;

    const cAst = parseCScript(prepSource);
    const lintDiags = lintCSource(prepSource);
    const compiled = compileCStep(res.text);
    const verification = verifyCRoutine(res.text);

    // Execute compiled step function cleanly
    let stepExecuted = false;
    compiled.step({
      time: 0,
      dt: 0.01,
      firstStep: true,
      setOutput: () => {},
      statesReal: new Float64Array(compiled.numRealStates),
      statesInt: new Int32Array(compiled.numIntStates),
    });
    stepExecuted = true;

    const mainAst = cAst[0];
    const mainValid =
      cAst.length === 1 &&
      mainAst?.kind === "func" &&
      mainAst.name === "main" &&
      mainAst.returnType === "int" &&
      mainAst.params.length === 0 &&
      mainAst.body.length === 2 &&
      mainAst.body[0]?.kind === "call" &&
      mainAst.body[0].callee === "printf" &&
      mainAst.body[1]?.kind === "return";

    const pass =
      tokens.length > 0 &&
      prep.includes.includes("stdio.h") &&
      cstRoot?.type === "SourceFile" &&
      !cstError &&
      cstRoot.childCount === 1 &&
      firstChild?.type === "FunctionDefinition" &&
      mainValid &&
      lintDiags.length === 0 &&
      compiled.ast.length === 1 &&
      stepExecuted &&
      verification.verified &&
      verification.diagnostics.length === 0;

    return [
      {
        language: "c",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `cst=${cstRoot?.type ?? "-"}(${firstChild?.type ?? "-"}) astFuncs=${cAst.length} diags=${lintDiags.length}`,
        notes: `tokens=${tokens.length} includes=[${prep.includes.join(",")}] mainBody=${mainAst?.kind === "func" ? mainAst.body.length : 0} verified=${verification.verified}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          tokenCount: tokens.length,
          includeCount: prep.includes.length,
          cstChildCount: cstRoot?.childCount ?? 0,
          cstHasError: cstError,
          astFuncCount: cAst.length,
          mainBodyStatements: mainAst?.kind === "func" ? mainAst.body.length : 0,
          lintDiagnostics: lintDiags.length,
          formallyVerified: verification.verified,
        },
      },
    ];
  } catch (err) {
    return [errorResult("c", caseId, source, t0, err)];
  }
}

export function createPhase7BRunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["csv", (force) => runCsvSuite(helpers, force)],
    ["sparql", (force) => runSparqlSuite(helpers, force)],
    ["fortran", (force) => runFortranSuite(helpers, force)],
    ["c", (force) => runCSuite(helpers, force)],
  ];
}
