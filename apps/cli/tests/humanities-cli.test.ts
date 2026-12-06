// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CLI integration tests for `msx humanities` (`chronology`, `harris`, `stemma`, `standoff`, `quant`, `--help`).
 *
 * Note: In Wave 1, `apps/cli` imports the new quantitative humanities symbols from `@modelscript/runtime`;
 * these tests run after Wave 2 wires `packages/runtime/src/index.ts` and rebuilds `@modelscript/runtime`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import HumanitiesCommand, { runHumanitiesAction, runHumanitiesCommand } from "../src/commands/humanities.js";

async function captureLogs(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => outLines.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errLines.push(args.map(String).join(" "));
  try {
    const code = await fn();
    return { code, stdout: outLines.join("\n"), stderr: errLines.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("msx humanities CLI command", () => {
  let tmpDir = "";

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-humanities-cli-"));
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("0. --help: prints usage covering all 5 humanities actions and exits 0", async () => {
    const res = await captureLogs(() => runHumanitiesCommand(["--help"]));
    assert.equal(res.code, 0);
    for (const action of ["chronology", "harris", "stemma", "standoff", "quant"]) {
      assert.ok(res.stdout.includes(action), `Expected --help output to mention '${action}'`);
    }
  });

  it("1. chronology: verifies EDTF intervals and Allen/lifespan relations (SAT & UNSAT)", async () => {
    const validChronology = {
      entities: [
        { id: "da_vinci", edtf: "1452/1519" },
        { id: "mona_lisa", edtf: "1503~/1517~" },
      ],
      relations: [{ kind: "withinLifespan", a: "mona_lisa", b: "da_vinci" }],
    };

    const okRes = await captureLogs(() =>
      runHumanitiesCommand(["chronology", "--json", JSON.stringify(validChronology)]),
    );
    assert.equal(okRes.code, 0);
    const okParsed = JSON.parse(okRes.stdout) as { isSat: boolean; parsedEdtf: Record<string, unknown> };
    assert.equal(okParsed.isSat, true);
    assert.ok(okParsed.parsedEdtf["da_vinci"]);

    const anachronism = {
      entities: [
        { id: "author", minYear: 1450, maxYear: 1500 },
        { id: "work", minYear: 1550, maxYear: 1560 },
      ],
      relations: [{ kind: "withinLifespan", a: "work", b: "author" }],
    };
    const failRes = runHumanitiesAction("chronology", JSON.stringify(anachronism), { json: true });
    assert.equal(failRes.passed, false);
    assert.equal(failRes.exitCode, 1);
  });

  it("2. harris: verifies stratigraphic DAG, computes transitive reduction, and renders SVG", () => {
    const harrisPayload = {
      title: "Trench A Stratigraphy",
      units: [
        { id: "101", label: "Topsoil", type: "deposit" },
        { id: "102", label: "Pit Fill", type: "fill" },
        { id: "103", label: "Pit Cut", type: "cut" },
        { id: "104", label: "Natural Clay", type: "natural" },
      ],
      edges: [
        { kind: "above", upper: "101", lower: "102" },
        { kind: "above", upper: "102", lower: "103" },
        { kind: "above", upper: "101", lower: "103" }, // redundant transitive edge
        { kind: "cuts", upper: "103", lower: "104" },
      ],
    };

    const inputPath = path.join(tmpDir, "harris.json");
    const svgPath = path.join(tmpDir, "harris.svg");
    fs.writeFileSync(inputPath, JSON.stringify(harrisPayload), "utf-8");

    const res = runHumanitiesAction("harris", inputPath, { json: true, svg: svgPath, theme: "dark" });
    assert.equal(res.passed, true);
    assert.equal(res.exitCode, 0);
    const data = JSON.parse(res.text) as {
      isSat: boolean;
      reducedEdges: Array<{ upper: string; lower: string }>;
      svgPath: string;
    };
    assert.equal(data.isSat, true);
    assert.equal(data.reducedEdges.length, 3);
    assert.equal(fs.existsSync(svgPath), true);
    const svg = fs.readFileSync(svgPath, "utf-8");
    assert.ok(svg.startsWith("<svg"));
    assert.ok(svg.includes('data-diagram="harris-matrix"'));
  });

  it("3. stemma: verifies stemma acyclicity, detects contamination, and renders SVG", () => {
    const stemmaPayload = {
      title: "Codex Stemma",
      witnesses: [
        { id: "Omega", siglum: "Ω", kind: "archetype" },
        { id: "Alpha", siglum: "α", kind: "hyparchetype" },
        { id: "A", siglum: "A", kind: "extant" },
        { id: "B", siglum: "B", kind: "extant" },
      ],
      stemmaEdges: [
        { parent: "Omega", child: "Alpha", kind: "descent" },
        { parent: "Alpha", child: "A", kind: "descent" },
        { parent: "Alpha", child: "B", kind: "descent" },
        { parent: "A", child: "B", kind: "contamination" },
      ],
    };

    const svgPath = path.join(tmpDir, "stemma.svg");
    const res = runHumanitiesAction("stemma", JSON.stringify(stemmaPayload), {
      json: true,
      svg: svgPath,
      theme: "light",
    });
    assert.equal(res.passed, true);
    assert.equal(res.exitCode, 0);
    const data = JSON.parse(res.text) as {
      isSat: boolean;
      contaminatedWitnesses: string[];
    };
    assert.equal(data.isSat, true);
    assert.deepEqual(data.contaminatedWitnesses, ["B"]);
    assert.equal(fs.existsSync(svgPath), true);
    const svg = fs.readFileSync(svgPath, "utf-8");
    assert.ok(svg.startsWith("<svg"));
    assert.ok(svg.includes('data-diagram="stemma"'));
  });

  it("4. standoff: indexes multi-layer spans in StandoffGraphArena and queries overlaps/containment", () => {
    const standoffPayload = {
      text: "Arma virumque cano, Troiae qui primus ab oris",
      spans: [
        { layer: "tei", kind: "line", start: 0, end: 18 },
        { layer: "syntax", kind: "clause", start: 0, end: 44 },
        { layer: "tei", kind: "app", start: 5, end: 13 },
      ],
      edges: [{ kind: "gloss", sourceSpanId: 2, targetSpanId: 0, label: "first-hemistich" }],
      query: { start: 4, end: 20, mode: "both" },
    };

    const outPath = path.join(tmpDir, "standoff-out.json");
    const res = runHumanitiesAction("standoff", JSON.stringify(standoffPayload), {
      json: true,
      out: outPath,
    });
    assert.equal(res.passed, true);
    assert.equal(res.exitCode, 0);
    const data = JSON.parse(res.text) as {
      stats: { spanCount: number; edgeCount: number; layerCount: number };
      overlapping: Array<{ id: number }>;
      contained: Array<{ id: number }>;
    };
    assert.equal(data.stats.spanCount, 3);
    assert.equal(data.stats.edgeCount, 1);
    assert.equal(data.stats.layerCount, 2);
    assert.equal(data.overlapping.length, 3);
    assert.deepEqual(
      data.contained.map((s) => s.id),
      [2],
    );
  });

  it("5. quant: builds and summarizes cliodynamics, epidemic, and linguistic DAE models", async () => {
    const clioOut = path.join(tmpDir, "clio.json");
    const clioCode = await captureLogs(() =>
      runHumanitiesCommand(["quant", "cliodynamics", "--json", "--out", clioOut]),
    );
    assert.equal(clioCode.code, 0);
    assert.equal(fs.existsSync(clioOut), true);
    const clioData = JSON.parse(fs.readFileSync(clioOut, "utf-8")) as {
      model: string;
      summary: { name: string; variableCount: number; equationCount: number };
    };
    assert.equal(clioData.model, "cliodynamics");
    assert.equal(clioData.summary.variableCount, 7);
    assert.equal(clioData.summary.equationCount, 3);

    const epiRes = runHumanitiesAction("quant", "epidemic", { json: true });
    assert.equal(epiRes.exitCode, 0);
    const epiData = JSON.parse(epiRes.text) as { summary: { equationCount: number; variableCount: number } };
    assert.equal(epiData.summary.variableCount, 6);
    assert.equal(epiData.summary.equationCount, 3);

    const lingRes = runHumanitiesAction("quant", "linguistic", { json: true });
    assert.equal(lingRes.exitCode, 0);
    const lingData = JSON.parse(lingRes.text) as { summary: { equationCount: number; variableCount: number } };
    assert.equal(lingData.summary.variableCount, 3);
    assert.equal(lingData.summary.equationCount, 1);
  });

  it("exposes HumanitiesCommand metadata & default export", () => {
    assert.equal(HumanitiesCommand.command, "humanities <action> [target]");
    assert.equal(typeof HumanitiesCommand.builder, "function");
    assert.equal(typeof HumanitiesCommand.handler, "function");
  });
});
