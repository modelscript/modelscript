// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeWaveformParityMetrics,
  createDefaultParityCases,
  loadExternalReferenceParityCases,
  runPscadParitySuite,
} from "../src/benchmarking/pscad-parity-suite.js";
import {
  emtResultToComtrade,
  writeComtrade,
  writeComtradeBinary,
  writeComtradeCff,
} from "../src/comtrade/comtrade-writer.js";
import { extractEmtNetlist } from "../src/netlist/emt-netlist.js";
import { parsePscx } from "../src/parser/pscx-parser.js";
import { readPscadPsout } from "../src/psout/psout-reader.js";
import { writePscadPsout } from "../src/psout/psout-writer.js";
import { EmtSolver } from "../src/solver/emt-solver.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe("Automated PSCAD/EMTDC .psout & COMTRADE Numerical Parity Suite", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("1. Passes all default canonical PSCAD/EMTDC analytical, round-trip, and Cigre.psout parity cases", () => {
    const cigrePath = path.join(__dirname, "fixtures/Cigre.psout");
    assert.ok(fs.existsSync(cigrePath), "Expected tests/fixtures/Cigre.psout fixture to exist");

    const report = runPscadParitySuite({ cigrePsoutPath: cigrePath });

    for (const c of report.cases) {
      const summary = c.channels
        .map(
          (ch) =>
            `${ch.channelName}: nrmse=${ch.nrmsePct.toFixed(4)}%, tic=${ch.theilTic.toFixed(5)}, maxAbs=${ch.maxAbsError.toExponential(2)}, peakRel=${ch.peakRelErrorPct.toFixed(4)}%`,
        )
        .join(" | ");
      console.log(`  [${c.passed ? "PASS" : "FAIL"}] ${c.caseId} (${c.durationMs.toFixed(1)} ms) -> ${summary}`);
      assert.ok(
        c.passed,
        `Parity case '${c.caseId}' failed: ${
          c.error ??
          c.channels
            .filter((x) => !x.passed)
            .map((x) => `${x.channelName}(${x.failureReason})`)
            .join(", ")
        }`,
      );
    }

    assert.strictEqual(report.allPassed, true, "All default canonical parity cases must pass");
    assert.ok(
      report.totalCases >= 9,
      `Expected >= 9 canonical parity cases (including Cigre.psout), got ${report.totalCases}`,
    );
    assert.strictEqual(report.passedCases, report.totalCases);
    assert.strictEqual(report.failedCases, 0);
    assert.strictEqual(report.passedChannels, report.totalChannels);
  });

  it("2. Verifies < 1e-6 round-trip error for .psout, COMTRADE FLOAT32, and Cigre.psout fixture decoding", () => {
    const cigrePath = path.join(__dirname, "fixtures/Cigre.psout");
    const cases = createDefaultParityCases({ cigrePsoutPath: cigrePath });
    const roundTripCases = cases.filter(
      (c) => c.id === "psout-roundtrip" || c.id === "comtrade-roundtrip" || c.id === "cigre-psout-fixture",
    );
    assert.strictEqual(roundTripCases.length, 3);

    const rtReport = runPscadParitySuite({ cases: roundTripCases });
    assert.strictEqual(rtReport.allPassed, true);

    const psoutRes = rtReport.cases.find((c) => c.caseId === "psout-roundtrip")!;
    for (const ch of psoutRes.channels) {
      assert.ok(ch.maxAbsError < 1e-6, `${ch.channelName} .psout maxAbsError ${ch.maxAbsError} must be < 1e-6`);
      assert.ok(ch.nrmsePct < 1e-6, `${ch.channelName} .psout nrmsePct ${ch.nrmsePct} must be < 1e-6`);
    }

    const comtradeRes = rtReport.cases.find((c) => c.caseId === "comtrade-roundtrip")!;
    for (const ch of comtradeRes.channels) {
      if (ch.channelName.endsWith("_FLOAT32")) {
        assert.ok(ch.maxAbsError < 1e-6, `${ch.channelName} FLOAT32 maxAbsError ${ch.maxAbsError} must be < 1e-6`);
        assert.ok(ch.theilTic < 1e-6, `${ch.channelName} FLOAT32 theilTic ${ch.theilTic} must be < 1e-6`);
      }
    }

    const cigreRes = rtReport.cases.find((c) => c.caseId === "cigre-psout-fixture")!;
    assert.ok(cigreRes.channels.length >= 2, "Cigre.psout fixture must decode Time + >= 1 trace");
    for (const ch of cigreRes.channels) {
      assert.ok(
        ch.maxAbsError < 1e-6,
        `Cigre.psout ${ch.channelName} round-trip error ${ch.maxAbsError} must be < 1e-6`,
      );
    }

    // Also verify Cigre.psout raw header directly
    const cigreDoc = readPscadPsout(fs.readFileSync(cigrePath));
    assert.strictEqual(cigreDoc.header.version, 1);
    assert.strictEqual(cigreDoc.header.pageCount, 552);
  });

  it("3. Supports externalRefDir and PSCAD_PARITY_REF_DIR plug-in hook for .pscx + .psout / COMTRADE pairs", () => {
    const tmpDir = fs.mkdtempSync(path.join(__dirname, ".tmp-parity-ext-"));
    tempDirs.push(tmpDir);

    const pscxXml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="ExtParityBench" version="5.0.0" type="normal">
  <param name="time_step" value="50.0"/>
  <param name="time_duration" value="0.03"/>
  <param name="f_base" value="60.0"/>
  <definitions>
    <definition name="Main" type="module">
      <schematic>
        <User classid="UserCmp" name="master:source_3" id="SRC1" x="100" y="100">
          <paramlist>
            <param name="V" value="13.8 [kV]" />
            <param name="f" value="60.0 [Hz]" />
            <param name="R" value="0.5 [ohm]" />
            <param name="L" value="0.005 [H]" />
          </paramlist>
          <port name="N" pos="0,0" kind="electrical" dim="3" />
        </User>
        <Bus name="BusA" id="BusA" x="160" y="100" length="60" vbase="13.8"/>
        <User classid="UserCmp" name="master:fixed_load" id="LD1" x="260" y="100">
          <paramlist>
            <param name="PO" value="10.0 [MW]" />
            <param name="QO" value="2.0 [MVAR]" />
            <param name="VBO" value="13.8 [kV]" />
            <param name="FR" value="60.0 [Hz]" />
          </paramlist>
          <port name="N" pos="0,0" kind="electrical" dim="3" />
        </User>
        <Wire><vertex x="100" y="100"/><vertex x="160" y="100"/></Wire>
        <Wire><vertex x="220" y="100"/><vertex x="260" y="100"/></Wire>
      </schematic>
    </definition>
  </definitions>
</project>`;

    const pscxPath = path.join(tmpDir, "ExtCase.pscx");
    fs.writeFileSync(pscxPath, pscxXml, "utf8");

    const project = parsePscx(pscxXml);
    const netlist = extractEmtNetlist(project);
    const refSim = new EmtSolver(netlist, {
      timeStepSec: 50e-6,
      durationSec: 0.03,
      nominalFrequencyHz: 60.0,
    }).solve();

    // Write paired .psout, .cff, and .cfg + .dat files
    const psoutBytes = writePscadPsout(refSim, { projectName: "ExtCase", valueType: "real64" });
    fs.writeFileSync(path.join(tmpDir, "ExtCase.psout"), psoutBytes);

    const comtradeRec = emtResultToComtrade(refSim, "ExtCase", "EXT01", 60.0);
    fs.writeFileSync(path.join(tmpDir, "ExtCase.cff"), writeComtradeCff(comtradeRec), "utf8");

    const binComtrade = writeComtradeBinary(comtradeRec, "FLOAT32");
    fs.writeFileSync(path.join(tmpDir, "ExtCase.cfg"), binComtrade.cfg, "utf8");
    fs.writeFileSync(path.join(tmpDir, "ExtCase.dat"), binComtrade.dat);

    // Also test ASCII .cfg + .dat in a nested subdirectory
    const subDir = path.join(tmpDir, "ascii_sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "AsciiCase.pscx"), pscxXml, "utf8");
    const asciiComtrade = writeComtrade(comtradeRec);
    fs.writeFileSync(path.join(subDir, "AsciiCase.cfg"), asciiComtrade.cfg, "utf8");
    fs.writeFileSync(path.join(subDir, "AsciiCase.dat"), asciiComtrade.dat, "utf8");

    const loaded = loadExternalReferenceParityCases(tmpDir);
    assert.strictEqual(
      loaded.length,
      4,
      "Should auto-discover .psout, .cff, binary .cfg+.dat, and nested ASCII .cfg+.dat",
    );

    const extReport = runPscadParitySuite({ cases: [], externalRefDir: tmpDir });
    assert.strictEqual(extReport.externalRefCasesLoaded, 4);
    assert.strictEqual(
      extReport.allPassed,
      true,
      `External ref cases failed: ${JSON.stringify(
        extReport.cases.filter((c) => !c.passed),
        null,
        2,
      )}`,
    );

    // Verify PSCAD_PARITY_REF_DIR environment variable hook
    const prevEnv = process.env["PSCAD_PARITY_REF_DIR"];
    try {
      process.env["PSCAD_PARITY_REF_DIR"] = subDir;
      const envReport = runPscadParitySuite({ cases: [] });
      assert.strictEqual(envReport.externalRefCasesLoaded, 1);
      assert.strictEqual(envReport.allPassed, true);
    } finally {
      if (prevEnv === undefined) {
        delete process.env["PSCAD_PARITY_REF_DIR"];
      } else {
        process.env["PSCAD_PARITY_REF_DIR"] = prevEnv;
      }
    }
  });

  it("4. Flags degraded waveforms and non-finite samples in computeWaveformParityMetrics", () => {
    const ref = new Float64Array([0, 1, 0, -1, 0]);
    const distorted = new Float64Array([0, 0.5, 0, -0.5, 0]);
    const failRes = computeWaveformParityMetrics(distorted, ref, {
      channelName: "Distorted",
      nrmseMaxPct: 1.0,
      ticMax: 0.01,
    });
    assert.strictEqual(failRes.passed, false);
    assert.ok(failRes.nrmsePct > 10.0);
    assert.ok(failRes.theilTic > 0.1);
    assert.ok(failRes.peakRelErrorPct > 40.0);
    assert.ok(failRes.failureReason && failRes.failureReason.length > 0);

    const nanRes = computeWaveformParityMetrics(new Float64Array([0, Number.NaN, 0]), new Float64Array([0, 1, 0]), {
      channelName: "NaNCheck",
    });
    assert.strictEqual(nanRes.passed, false);
    assert.match(nanRes.failureReason ?? "", /Non-finite/);
  });
});
