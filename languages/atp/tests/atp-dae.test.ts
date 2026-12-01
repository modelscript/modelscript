// SPDX-License-Identifier: AGPL-3.0-or-later

import { Causality, DAEBuilder, printArenaDAE, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { lowerAtpToDae } from "../src/dae/atp-to-dae.js";
import { parseAtp } from "../src/parser/atp-parser.js";
import type { AtpCase } from "../src/types.js";

function countUnknowns(dae: DAEBuilder): number {
  return dae
    .variables()
    .filter(
      (v) =>
        (v.variability === Variability.Continuous || v.variability === Variability.Discrete) &&
        v.causality !== Causality.Input,
    ).length;
}

describe("ATP Domain Lowering to Linear-Memory DAE Arena", () => {
  const atpCase: AtpCase = {
    title: "DAE_Lowering_500kV",
    control: {
      deltaTSec: 1.0e-5,
      tMaxSec: 0.05,
    },
    branches: [
      {
        node1: "BUS1",
        node2: "BUS2",
        rOhms: 5.0,
        lMh: 20.0,
        cUf: 0.5,
      },
      {
        node1: "BUS2",
        node2: "GND",
        rOhms: 50.0,
        lMh: 0.0,
        cUf: 10.0,
      },
    ],
    switches: [],
    sources: [
      {
        node: "BUS1",
        typeCode: 14,
        amplitude: 500000.0,
        frequencyHz: 60.0,
        phaseDeg: 0.0,
      },
    ],
    outputNodes: ["BUS1", "BUS2"],
  };

  it("lowers ATP case to a square DAE without parameter equations", () => {
    const dae = lowerAtpToDae(atpCase);
    assert.ok(dae instanceof DAEBuilder);

    const unknowns = countUnknowns(dae);
    // Unknowns: v_BUS1, v_BUS2, i_source_1, i_branch_1, v_cap_branch_1, i_branch_2, v_cap_branch_2 = 7
    assert.equal(unknowns, 7, `Expected 7 unknowns, got ${unknowns}`);
    assert.equal(
      dae.eqCount,
      unknowns,
      `Expected square DAE (${unknowns}x${unknowns}), got ${unknowns}x${dae.eqCount}`,
    );

    // Parameters retain Variability.Parameter and have no equations emitted for them
    const dtVar = dae.variables().find((v) => v.name === "delta_t");
    const tmaxVar = dae.variables().find((v) => v.name === "t_max");
    assert.equal(dtVar?.variability, Variability.Parameter);
    assert.equal(tmaxVar?.variability, Variability.Parameter);

    const printed = printArenaDAE(dae);
    assert.ok(!printed.includes("delta_t ="), `Unexpected equation for parameter delta_t:\n${printed}`);
    assert.ok(!printed.includes("t_max ="), `Unexpected equation for parameter t_max:\n${printed}`);
    assert.ok(printed.includes("der(i_branch_1)"), `Expected inductive derivative in RLC KVL:\n${printed}`);
    assert.ok(printed.includes("der(v_cap_branch_1)"), `Expected capacitive derivative in RLC branch:\n${printed}`);
    assert.ok(printed.includes("der(v_cap_branch_2)"), `Expected capacitive derivative in RC branch:\n${printed}`);
    assert.ok(printed.includes("cos("), `Expected AC cosinusoidal source waveform:\n${printed}`);
  });

  it("emits Ohm's law and KCL balance equations for resistive divider", () => {
    const dividerCase: AtpCase = {
      title: "Resistive_Divider",
      control: { deltaTSec: 1e-5, tMaxSec: 0.01 },
      branches: [
        { node1: "SRC", node2: "LOAD", rOhms: 10.0, lMh: 0.0, cUf: 0.0 },
        { node1: "LOAD", node2: "GND", rOhms: 40.0, lMh: 0.0, cUf: 0.0 },
      ],
      switches: [],
      sources: [{ node: "SRC", typeCode: 1, amplitude: 100.0, frequencyHz: 0.0, phaseDeg: 0.0 }],
      outputNodes: ["SRC", "LOAD"],
    };

    const dae = lowerAtpToDae(dividerCase);
    const unknowns = countUnknowns(dae);
    // v_SRC, v_LOAD, i_source_1, i_branch_1, i_branch_2 = 5
    assert.equal(unknowns, 5);
    assert.equal(dae.eqCount, 5);

    const printed = printArenaDAE(dae);
    assert.ok(printed.includes("v_SRC = 100.0"), `Expected DC source equation:\n${printed}`);
    assert.ok(printed.includes("v_SRC - v_LOAD = 10.0 * i_branch_1"), `Expected Ohm's law for R1:\n${printed}`);
    assert.ok(printed.includes("v_LOAD = 40.0 * i_branch_2"), `Expected Ohm's law for R2 to GND:\n${printed}`);
    assert.ok(printed.includes("(-i_source_1) + i_branch_1 = 0.0"), `Expected KCL at SRC:\n${printed}`);
    assert.ok(printed.includes("(-i_branch_1) + i_branch_2 = 0.0"), `Expected KCL at LOAD:\n${printed}`);
  });

  it("emits physically valid RL and pure capacitive branch equations in a square DAE", () => {
    const rlAndCCase: AtpCase = {
      title: "RL_And_C",
      control: { deltaTSec: 1e-5, tMaxSec: 0.01 },
      branches: [
        { node1: "SRC", node2: "MID", rOhms: 2.5, lMh: 10.0, cUf: 0.0 },
        { node1: "MID", node2: "GND", rOhms: 0.0, lMh: 0.0, cUf: 4.0 },
      ],
      switches: [],
      sources: [{ node: "SRC", typeCode: 14, amplitude: 1000.0, frequencyHz: 60.0, phaseDeg: 0.0 }],
      outputNodes: ["SRC", "MID"],
    };

    const dae = lowerAtpToDae(rlAndCCase);
    const unknowns = countUnknowns(dae);
    // v_SRC, v_MID, i_source_1, i_branch_1, i_branch_2 = 5 (pure RL and pure C need no extra cap state)
    assert.equal(unknowns, 5);
    assert.equal(dae.eqCount, 5);

    const printed = printArenaDAE(dae);
    assert.ok(
      printed.includes("2.5 * i_branch_1 + 0.01 * der(i_branch_1) = v_SRC - v_MID"),
      `Expected RL KVL equation:\n${printed}`,
    );
    assert.ok(printed.includes("der(v_MID) = i_branch_2"), `Expected pure capacitive equation:\n${printed}`);
  });

  it("produces square DAE with KCL for series RLC surge transient and switch networks", () => {
    const rlcSurgeText = `BEGIN NEW DATA CASE
C Series RLC Surge Transient Benchmark
  1.0E-5  0.01
/BRANCH
SRC     LOAD    10.0000 5.0000   2.0000
BLANK RECORD
/SWITCH
BLANK RECORD
/SOURCE
14 SRC     1000.00     60.00    0.00
BLANK RECORD
/OUTPUT
SRC LOAD
BLANK RECORD
`;
    const rlcDae = lowerAtpToDae(parseAtp(rlcSurgeText));
    const rlcUnknowns = countUnknowns(rlcDae);
    assert.equal(rlcUnknowns, 5);
    assert.equal(rlcDae.eqCount, rlcUnknowns);
    const rlcPrinted = printArenaDAE(rlcDae);
    assert.ok(rlcPrinted.includes("-i_branch_1 = 0.0"), `Expected KCL constraining LOAD bus:\n${rlcPrinted}`);

    // Network with switch
    const swCase: AtpCase = {
      title: "Switch_Network",
      control: { deltaTSec: 1e-5, tMaxSec: 0.02 },
      branches: [{ node1: "BUS1", node2: "BUS2", rOhms: 1.0, lMh: 10.0, cUf: 0.0 }],
      switches: [{ node1: "BUS2", node2: "LOAD", tCloseSec: 0.005, tOpenSec: 0.015 }],
      sources: [{ node: "BUS1", typeCode: 14, amplitude: 1000.0, frequencyHz: 60.0, phaseDeg: 0.0 }],
      outputNodes: ["BUS1", "BUS2", "LOAD"],
    };
    const swDae = lowerAtpToDae(swCase);
    const swUnknowns = countUnknowns(swDae);
    // v_BUS1, v_BUS2, v_LOAD, i_source_1, i_branch_1, i_switch_1 = 6
    assert.equal(swUnknowns, 6);
    assert.equal(swDae.eqCount, swUnknowns);
  });

  it("lowers all example ATP decks to square DAEs", () => {
    const candidateFromSrc = path.resolve(import.meta.dirname, "../examples");
    const examplesDir = fs.existsSync(candidateFromSrc)
      ? candidateFromSrc
      : path.resolve(import.meta.dirname, "../../examples");
    const atpFiles: string[] = [];
    for (const entry of fs.readdirSync(examplesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(examplesDir, entry.name);
      for (const f of fs.readdirSync(dirPath)) {
        if (f.endsWith(".atp")) atpFiles.push(path.join(dirPath, f));
      }
    }
    assert.ok(atpFiles.length >= 5);
    for (const file of atpFiles) {
      const atpCase = parseAtp(fs.readFileSync(file, "utf8"));
      const dae = lowerAtpToDae(atpCase);
      const unknowns = countUnknowns(dae);
      assert.ok(unknowns > 0, `Expected >0 unknowns in ${file}`);
      assert.equal(dae.eqCount, unknowns, `Expected square DAE in ${file}: ${unknowns} vs ${dae.eqCount}`);
    }
  });
});
