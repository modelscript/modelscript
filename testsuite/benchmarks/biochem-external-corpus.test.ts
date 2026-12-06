// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  computeTrajectoryMetrics,
  parseSbmlReferenceCsv,
  renderBiochemBenchmarkHtml,
  runBiochemCorpusBenchmark,
  type BiochemBenchmarkReport,
} from "../../scripts/benchmarks/biochem-corpus-runner.js";

describe("Workstream 4: External Bio/Chem Ground-Truth Corpus Runner", () => {
  it("parses SBML Semantic Test Suite reference CSVs including CRLF, scientific notation, and comments", () => {
    const csv = [
      "# SBML reference trajectory",
      "time, S1, S2",
      "0, 1.5, 0.0\r",
      "0.5, 9.097959895689501e-1, 5.902040104310499e-1\r",
      "1.0, 0.5518191617571635, 0.9481808382428365",
    ].join("\n");

    const parsed = parseSbmlReferenceCsv(csv);
    assert.equal(parsed.timeHeader, "time");
    assert.deepEqual(parsed.variables, ["S1", "S2"]);
    assert.deepEqual(parsed.times, [0, 0.5, 1.0]);
    assert.equal(parsed.series["S1"]!.length, 3);
    assert.equal(parsed.series["S2"]!.length, 3);
    assert.ok(Math.abs(parsed.series["S1"]![1]! - 0.9097959895689501) < 1e-12);
    assert.ok(Math.abs(parsed.series["S2"]![2]! - 0.9481808382428365) < 1e-12);

    assert.throws(() => parseSbmlReferenceCsv("time,S1\n"), /at least one data row/i);
    assert.throws(() => parseSbmlReferenceCsv("time,S1\n0,1,2\n"), /expected 2/i);
  });

  it("computes RMSE and peak-normalized max relative error across vectors, matrices, and maps", () => {
    // 1D exact match
    const exact = computeTrajectoryMetrics([1, 2, 3], [1, 2, 3]);
    assert.equal(exact.rmse, 0);
    assert.equal(exact.normalizedMaxRelError, 0);
    assert.equal(exact.maxRelError, 0);
    assert.equal(exact.sampleCount, 3);

    // 2D matrix with a zero reference sample where peak-normalization avoids division-by-zero blowup
    const simMat = [
      [0.001, 2.0],
      [1.0, 2.002],
    ];
    const refMat = [
      [0.0, 2.0],
      [1.0, 2.0],
    ];
    const matMetrics = computeTrajectoryMetrics(simMat, refMat);
    const expectedRmse = Math.sqrt((0.001 ** 2 + 0.002 ** 2) / 4);
    assert.ok(Math.abs(matMetrics.rmse - expectedRmse) < 1e-12);
    // Col 0 peak = 1.0 => 0.001 / 1.0 = 0.001; Col 1 peak = 2.0 => 0.002 / 2.0 = 0.001
    assert.ok(Math.abs(matMetrics.normalizedMaxRelError - 0.001) < 1e-12);
    assert.ok(matMetrics.maxRelError > 1e5);

    // Variable map shape
    const mapMetrics = computeTrajectoryMetrics({ S1: [1.0, 0.5], S2: [0.0, 0.5] }, { S1: [1.0, 0.5], S2: [0.0, 0.5] });
    assert.equal(mapMetrics.rmse, 0);
    assert.equal(mapMetrics.sampleCount, 4);
  });

  it("executes all built-in corpus suites (sbml, cantera, coolprop, dwsim) with 100% pass rate", async () => {
    const report = await runBiochemCorpusBenchmark({ suite: "all", tolerance: 1e-3 });

    assert.equal(report.suite, "all");
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.skipped, 0);
    assert.equal(report.summary.passRate, 1.0);
    assert.ok(report.summary.total >= 15);
    assert.equal(report.suites.sbml.total, 5);
    assert.equal(report.suites.sbml.failed, 0);
    assert.ok(report.suites.cantera.total >= 3 && report.suites.cantera.failed === 0);
    assert.ok(report.suites.coolprop.total >= 4 && report.suites.coolprop.failed === 0);
    assert.ok(report.suites.dwsim.total >= 4 && report.suites.dwsim.failed === 0);

    for (const c of report.cases) {
      assert.equal(c.passed, true, `Case ${c.id} failed: ${c.details}`);
      assert.equal(c.source, "built-in");
      assert.ok(c.rmse <= c.tolerance, `${c.id} rmse=${c.rmse} > tol=${c.tolerance}`);
      assert.ok(
        c.normalizedMaxRelError <= c.tolerance,
        `${c.id} normMaxRel=${c.normalizedMaxRelError} > tol=${c.tolerance}`,
      );
    }

    // Also test single-suite filtering
    const sbmlOnly = await runBiochemCorpusBenchmark({ suite: "sbml" });
    assert.equal(sbmlOnly.summary.total, 5);
    assert.ok(sbmlOnly.cases.every((c) => c.suite === "sbml"));
  });

  it("loads synthetic official SBML Semantic Test Suite cases/semantic/NNNNN/ directory and scores trajectories", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-biochem-corpus-"));
    try {
      // Case 00001: S1 -> S2 (k1 = 0.5, S1(0) = 2.0, S2(0) = 0.0)
      const case1Dir = path.join(tmpDir, "cases", "semantic", "00001");
      fs.mkdirSync(case1Dir, { recursive: true });
      fs.writeFileSync(
        path.join(case1Dir, "00001-sbml-l3v2.xml"),
        `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level3/version2/core" level="3" version="2">
  <model id="case00001">
    <listOfCompartments><compartment id="c" size="1.0" constant="true"/></listOfCompartments>
    <listOfSpecies>
      <species id="S1" compartment="c" initialConcentration="2.0" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/>
      <species id="S2" compartment="c" initialConcentration="0.0" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/>
    </listOfSpecies>
    <listOfParameters><parameter id="k1" value="0.5" constant="true"/></listOfParameters>
    <listOfReactions>
      <reaction id="r1" reversible="false">
        <listOfReactants><speciesReference species="S1" stoichiometry="1" constant="true"/></listOfReactants>
        <listOfProducts><speciesReference species="S2" stoichiometry="1" constant="true"/></listOfProducts>
        <kineticLaw>
          <math xmlns="http://www.w3.org/1998/Math/MathML">
            <apply><times/><ci>c</ci><ci>k1</ci><ci>S1</ci></apply>
          </math>
        </kineticLaw>
      </reaction>
    </listOfReactions>
  </model>
</sbml>
`,
        "utf8",
      );

      const csv1Rows = ["time,S1,S2"];
      for (let i = 0; i <= 40; i++) {
        const t = i * 0.1;
        const s1 = 2.0 * Math.exp(-0.5 * t);
        const s2 = 2.0 - s1;
        csv1Rows.push(`${t.toFixed(1)},${s1.toPrecision(12)},${s2.toPrecision(12)}`);
      }
      fs.writeFileSync(path.join(case1Dir, "00001-results.csv"), csv1Rows.join("\n") + "\n", "utf8");
      fs.writeFileSync(
        path.join(case1Dir, "00001-settings.txt"),
        "start: 0\nduration: 4\nsteps: 40\nvariables: S1, S2\nabsolute: 1e-7\nrelative: 1e-4\n",
        "utf8",
      );

      // Case 00002: Reversible A <-> B (kf = 0.6, kr = 0.2, A(0) = 1.0, B(0) = 0.0)
      const case2Dir = path.join(tmpDir, "cases", "semantic", "00002");
      fs.mkdirSync(case2Dir, { recursive: true });
      fs.writeFileSync(
        path.join(case2Dir, "00002-sbml-l2v4.xml"),
        `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level2/version4" level="2" version="4">
  <model id="case00002">
    <listOfCompartments><compartment id="c" size="1.0" constant="true"/></listOfCompartments>
    <listOfSpecies>
      <species id="A" compartment="c" initialConcentration="1.0" constant="false"/>
      <species id="B" compartment="c" initialConcentration="0.0" constant="false"/>
    </listOfSpecies>
    <listOfParameters>
      <parameter id="kf" value="0.6" constant="true"/>
      <parameter id="kr" value="0.2" constant="true"/>
    </listOfParameters>
    <listOfReactions>
      <reaction id="r1" reversible="true">
        <listOfReactants><speciesReference species="A" stoichiometry="1"/></listOfReactants>
        <listOfProducts><speciesReference species="B" stoichiometry="1"/></listOfProducts>
        <kineticLaw><formula>kf * A - kr * B</formula></kineticLaw>
      </reaction>
    </listOfReactions>
  </model>
</sbml>
`,
        "utf8",
      );
      const csv2Rows = ["time,A,B"];
      for (let i = 0; i <= 50; i++) {
        const t = i * 0.1;
        const aEq = 0.25;
        const a = aEq + (1.0 - aEq) * Math.exp(-0.8 * t);
        const b = 1.0 - a;
        csv2Rows.push(`${t.toFixed(1)},${a.toPrecision(12)},${b.toPrecision(12)}`);
      }
      fs.writeFileSync(path.join(case2Dir, "00002-results.csv"), csv2Rows.join("\n") + "\n", "utf8");

      const report = await runBiochemCorpusBenchmark({
        suite: "sbml",
        corpusDir: tmpDir,
        tolerance: 1e-4,
      });

      assert.equal(report.corpusDir, tmpDir);
      assert.equal(report.summary.total, 2);
      assert.equal(report.summary.passed, 2);
      assert.equal(report.summary.failed, 0);
      assert.equal(report.cases[0]!.id, "sbml-00001");
      assert.equal(report.cases[0]!.source, "corpus-dir");
      assert.ok(report.cases[0]!.rmse < 1e-6);
      assert.equal(report.cases[1]!.id, "sbml-00002");
      assert.equal(report.cases[1]!.source, "corpus-dir");
      assert.ok(report.cases[1]!.rmse < 1e-6);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes JSON and self-contained dark-mode HTML reports and escapes HTML payloads strictly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-biochem-reports-"));
    try {
      const jsonPath = path.join(tmpDir, "nested", "biochem-report.json");
      const htmlPath = path.join(tmpDir, "nested", "biochem-report.html");

      const report = await runBiochemCorpusBenchmark({
        suite: "all",
        liveExternal: true,
        reportJson: jsonPath,
        reportHtml: htmlPath,
      });

      assert.equal(report.summary.failed, 0);
      assert.ok(report.externalProbes.length >= 2);
      for (const probe of report.externalProbes) {
        if (!probe.available) {
          assert.equal(probe.status, "skipped (not installed)");
        }
      }

      assert.ok(fs.existsSync(jsonPath), "Expected JSON report file to be created");
      assert.ok(fs.existsSync(htmlPath), "Expected HTML report file to be created");

      const parsedJson = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as BiochemBenchmarkReport;
      assert.equal(parsedJson.summary.total, report.summary.total);
      assert.equal(parsedJson.summary.passed, report.summary.passed);
      assert.equal(parsedJson.cases.length, report.cases.length);

      const html = fs.readFileSync(htmlPath, "utf8");
      assert.ok(html.startsWith("<!DOCTYPE html>"));
      assert.ok(html.includes('<html lang="en">') && html.includes("</html>"));
      assert.ok(!/https?:\/\//i.test(html), "HTML report must be self-contained with zero external URLs");
      assert.ok(html.includes("Total Cases"));
      assert.ok(html.includes("sbml-00001"));
      assert.ok(html.includes("dwsim-vlle-unifac-uniquac"));

      // Strict HTML escaping verification
      const xss = `<script>alert("x"&'1'\`2\`)</script>`;
      const synthetic: BiochemBenchmarkReport = {
        ...report,
        corpusDir: xss,
        cases: [
          {
            ...report.cases[0]!,
            id: `case_${xss}`,
            name: `name_${xss}`,
            details: `det_${xss}`,
          },
        ],
      };
      const escaped = renderBiochemBenchmarkHtml(synthetic);
      assert.ok(!escaped.includes("<script>"));
      assert.ok(escaped.includes("&lt;script&gt;alert(&quot;x&quot;&amp;&#39;1&#39;&#96;2&#96;)&lt;/script&gt;"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
