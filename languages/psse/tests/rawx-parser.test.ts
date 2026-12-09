// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseRaw } from "../src/parser/raw-parser.js";
import { isRawxJson, parseRawx, writeRawx } from "../src/parser/rawx-parser.js";
import { solvePowerFlow } from "../src/solver/ac-powerflow.js";
import { BusType } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const V35_SAMPLE_PATH = path.resolve(__dirname, "../testsuite/psse_v35_sample.raw");
const IEEE14_PATH = path.resolve(__dirname, "../testsuite/ieee14.raw");
const IEEE30_PATH = path.resolve(__dirname, "../testsuite/ieee30.raw");

describe("PSS/E v35 .rawx JSON Codec", () => {
  describe("isRawxJson detection", () => {
    it("accepts valid .rawx JSON documents in fields/data and object-row formats", () => {
      assert.equal(
        isRawxJson(
          JSON.stringify({
            network: {
              caseid: { fields: ["ic", "sbase", "rev"], data: [[0, 100.0, 35]] },
              bus: { fields: ["ibus", "name", "baskv", "ide"], data: [[1, "BUS1", 138, 3]] },
            },
          }),
        ),
        true,
      );

      assert.equal(
        isRawxJson(
          `  \n  ${JSON.stringify({
            network: {
              BUS: [{ ibus: 101, name: "SLACK", baskv: 230, ide: 3 }],
            },
          })}  `,
        ),
        true,
      );
    });

    it("rejects .raw text, malformed JSON, and non-RAWX JSON objects", () => {
      assert.equal(isRawxJson(""), false);
      assert.equal(isRawxJson("   "), false);
      assert.equal(isRawxJson("0, 100.00, 35, 0, 1, 60.00 / PSS/E v35"), false);
      assert.equal(isRawxJson("{ invalid json"), false);
      assert.equal(isRawxJson("[]"), false);
      assert.equal(isRawxJson("123"), false);
      assert.equal(isRawxJson("{}"), false);
      assert.equal(isRawxJson(JSON.stringify({ buses: [{ i: 1 }] })), false);
      assert.equal(isRawxJson(JSON.stringify({ network: { ssid: "corp-wifi", vlan: 10 } })), false);
    });
  });

  describe("fields/data and object-row parsing", () => {
    it("parses table-array (fields/data) format with case-insensitive field lookup across all sections", () => {
      const rawx = {
        network: {
          caseid: {
            FIELDS: ["IC", "SBASE", "REV", "XFRRAT", "NXFRAT", "BASFRQ", "TITLE1", "TITLE2"],
            DATA: [[0, 100.0, 35, 0, 1, 60.0, "V35 RAWX CASE", "LINE 2"]],
          },
          bus: {
            fields: [
              "IBUS",
              "Name",
              "Baskv",
              "IDE",
              "AREA",
              "ZONE",
              "OWNER",
              "VM",
              "VA",
              "NVHI",
              "NVLO",
              "EVHI",
              "EVLO",
            ],
            data: [
              [101, "GEN_BUS     ", 138.0, 3, 1, 2, 3, 1.04, 0.0, 1.1, 0.9, 1.15, 0.85],
              [102, "LOAD_BUS    ", 138.0, 1, 1, 2, 3, 1.0, -1.5, 1.1, 0.9, 1.15, 0.85],
              [103, "TERT_BUS    ", 13.8, 1, 1, 2, 3, 1.0, -2.0, 1.1, 0.9, 1.15, 0.85],
            ],
          },
          load: {
            fields: [
              "IBUS",
              "LOADID",
              "STAT",
              "AREA",
              "ZONE",
              "PL",
              "QL",
              "IP",
              "IQ",
              "YP",
              "YQ",
              "OWNER",
              "SCALE",
              "INTRPT",
            ],
            data: [[102, "L1", 1, 1, 2, 45.0, 12.0, 0, 0, 0, 0, 3, 1, 0]],
          },
          fxshunt: {
            fields: ["IBUS", "SHNTID", "STAT", "GL", "BL"],
            data: [[102, "S1", 1, 0.5, 5.0]],
          },
          gen: {
            fields: [
              "IBUS",
              "MACHID",
              "PG",
              "QG",
              "QT",
              "QB",
              "VS",
              "IREG",
              "NREG",
              "MBASE",
              "ZR",
              "ZX",
              "RT",
              "XT",
              "GTAP",
              "STAT",
              "RMPCT",
              "PT",
              "PB",
              "O1",
              "F1",
            ],
            data: [
              [
                101,
                "G1",
                50.0,
                10.0,
                100.0,
                -50.0,
                1.04,
                0,
                0,
                120.0,
                0.0,
                0.25,
                0.0,
                0.0,
                1.0,
                1,
                100.0,
                120.0,
                0.0,
                3,
                1.0,
              ],
            ],
          },
          acline: {
            fields: [
              "IBUS",
              "JBUS",
              "CKT",
              "RPU",
              "XPU",
              "BPU",
              "RATE1",
              "RATE2",
              "RATE3",
              "GI",
              "BI",
              "GJ",
              "BJ",
              "STAT",
              "MET",
              "LEN",
              "O1",
              "F1",
            ],
            data: [[101, 102, "1 ", 0.01, 0.05, 0.02, 200, 220, 250, 0, 0, 0, 0, 1, 1, 12.5, 3, 1.0]],
          },
          transformer: {
            fields: [
              "IBUS",
              "JBUS",
              "KBUS",
              "CKT",
              "CW",
              "CZ",
              "CM",
              "MAG1",
              "MAG2",
              "NMETR",
              "NAME",
              "STAT",
              "R1_2",
              "X1_2",
              "SBASE1_2",
              "R2_3",
              "X2_3",
              "SBASE2_3",
              "R3_1",
              "X3_1",
              "SBASE3_1",
              "VMSTAR",
              "ANSTAR",
              "WINDV1",
              "NOMV1",
              "ANG1",
              "RATE1_1",
              "RATE1_2",
              "RATE1_3",
              "COD1",
              "CONT1",
              "RMA1",
              "RMI1",
              "VMA1",
              "VMI1",
              "NTP1",
              "TAB1",
              "CR1",
              "CX1",
              "CNXA1",
              "WINDV2",
              "NOMV2",
              "ANG2",
              "RATE2_1",
              "RATE2_2",
              "RATE2_3",
              "WINDV3",
              "NOMV3",
              "ANG3",
              "RATE3_1",
              "RATE3_2",
              "RATE3_3",
            ],
            data: [
              [
                101,
                102,
                103,
                "T1",
                1,
                1,
                1,
                0,
                0,
                2,
                "3W_XFMR",
                1,
                0.002,
                0.04,
                100,
                0.003,
                0.05,
                100,
                0.004,
                0.06,
                100,
                1.0,
                0.0,
                1.0,
                138.0,
                0.0,
                150,
                160,
                170,
                0,
                0,
                1.1,
                0.9,
                1.1,
                0.9,
                33,
                0,
                0,
                0,
                0,
                1.0,
                138.0,
                0.0,
                150,
                160,
                170,
                1.0,
                13.8,
                -30.0,
                50,
                55,
                60,
              ],
            ],
          },
          area: {
            fields: ["IAREA", "ISW", "PDES", "PTOL", "ARNAME"],
            data: [[1, 101, 0, 10, "AREA_ONE"]],
          },
          twotermdc: {
            fields: ["NAME", "MDC", "RDC", "SETVL", "VSCHD", "VCMOD", "RCOMP", "DELTI", "IPR", "IPI"],
            data: [["DC_LINE_1", 1, 2.5, 100.0, 500.0, 450.0, 0.0, 1.0, 101, 102]],
          },
          vscdc: {
            fields: ["NAME", "MDC", "RDC", "O1", "F1", "IBUS1", "IBUS2"],
            data: [["VSC_1", 1, 1.5, 1, 1.0, 101, 102]],
          },
          swshunt: {
            fields: [
              "IBUS",
              "SHNTID",
              "MODSW",
              "ADJM",
              "STAT",
              "VSWHI",
              "VSWLO",
              "SWREG",
              "RMPCT",
              "RMIDNT",
              "BINIT",
              "N1",
              "B1",
              "N2",
              "B2",
            ],
            data: [[102, "1", 1, 0, 1, 1.05, 0.95, 102, 100, "", 10.0, 2, 15.0, 1, -10.0]],
          },
          sysswd: {
            fields: ["IBUS", "JBUS", "CKT", "XPU", "RATE1", "RATE2", "RATE3", "STAT", "NSTAT", "MET", "STYPE", "NAME"],
            data: [[101, 102, "99", 0.0001, 500, 550, 600, 1, 1, 1, 2, "BKR_101_102"]],
          },
          sub: {
            fields: ["IS", "NAME", "LATI", "LONG", "SGR"],
            data: [[1, "SUB_ALPHA", 37.77, -122.41, 0]],
          },
          subnode: {
            fields: ["IS", "NI", "NAME", "IBUS", "STAT"],
            data: [
              [1, 1, "N1", 101, 1],
              [1, 2, "N2", 101, 1],
            ],
          },
          subswd: {
            fields: ["IS", "NI", "NJ", "ID", "XPU", "RATE1", "RATE2", "RATE3", "STAT", "TYPE", "NAME"],
            data: [[1, 1, 2, "1", 0.0001, 200, 220, 240, 1, 2, "SW_1_2"]],
          },
          subterm: {
            fields: ["IS", "EQTYPE", "IBUS", "JBUS", "KBUS", "ID", "NI"],
            data: [[1, "GEN", 101, 0, 0, "G1", 1]],
          },
        },
      };

      const parsed = parseRawx(JSON.stringify(rawx));
      assert.equal(parsed.header.rev, 35);
      assert.equal(parsed.header.sbase, 100);
      assert.equal(parsed.title1, "V35 RAWX CASE");
      assert.equal(parsed.title2, "LINE 2");
      assert.equal(parsed.buses.size, 3);
      assert.equal(parsed.buses.get(101)?.name, "GEN_BUS");
      assert.equal(parsed.buses.get(101)?.ide, BusType.Swing);
      assert.equal(parsed.buses.get(101)?.evhi, 1.15);
      assert.equal(parsed.loads[0]?.id, "L1");
      assert.equal(parsed.loads[0]?.intrct, 0);
      assert.equal(parsed.fixedShunts[0]?.bl, 5.0);
      assert.equal(parsed.generators[0]?.id, "G1");
      assert.equal(parsed.generators[0]?.mbase, 120.0);
      assert.equal(parsed.branches[0]?.r, 0.01);
      assert.equal(parsed.branches[0]?.rateA, 200);
      assert.equal(parsed.transformers[0]?.k, 103);
      assert.equal(parsed.transformers[0]?.ang3, -30.0);
      assert.equal(parsed.areas[0]?.arname, "AREA_ONE");
      assert.equal(parsed.twoTerminalDc[0]?.name, "DC_LINE_1");
      assert.equal(parsed.twoTerminalDc[0]?.ipr, 101);
      assert.equal(parsed.vscDc[0]?.name, "VSC_1");
      assert.equal(parsed.switchedShunts[0]?.n2, 1);
      assert.equal(parsed.switchedShunts[0]?.b2, -10.0);
      assert.equal(parsed.systemSwitchingDevices?.[0]?.name, "BKR_101_102");
      assert.equal(parsed.substations?.[0]?.nodes.length, 2);
      assert.equal(parsed.substations?.[0]?.switches[0]?.name, "SW_1_2");
      assert.equal(parsed.substations?.[0]?.terminals[0]?.eqType, "GEN");
    });

    it("parses array-of-objects format and single-object caseid", () => {
      const rawx = {
        network: {
          caseid: { ic: 0, sbase: 100, rev: 35, xfrrat: 0, nxfrat: 1, basfrq: 50, title1: "OBJ CASE", title2: "50HZ" },
          bus: [
            { ibus: 1, name: "SLACK", baskv: 230, ide: 3, vm: 1.02, va: 0 },
            { ibus: 2, name: "PQ", baskv: 230, ide: 1, vm: 1.0, va: 0 },
          ],
          load: [{ ibus: 2, loadid: "1", stat: 1, pl: 40, ql: 10 }],
          gen: [{ ibus: 1, machid: "1", pg: 40, qg: 10, vs: 1.02, stat: 1 }],
          acline: [{ ibus: 1, jbus: 2, ckt: "1", rpu: 0.01, xpu: 0.05, bpu: 0.02, stat: 1 }],
          sub: [
            {
              is: 10,
              name: "SUB10",
              lati: 1,
              long: 2,
              sgr: 0,
              nodes: [{ ni: 1, name: "N1", ibus: 1, stat: 1 }],
              switches: [{ ni: 1, nj: 2, id: "B1", stat: 1, type: 2, name: "BRK" }],
              terminals: [{ eqtype: "BUS", ibus: 1, id: "1", ni: 1 }],
            },
          ],
        },
      };

      const parsed = parseRawx(JSON.stringify(rawx));
      assert.equal(parsed.header.basfrq, 50);
      assert.equal(parsed.title1, "OBJ CASE");
      assert.equal(parsed.buses.size, 2);
      assert.equal(parsed.loads.length, 1);
      assert.equal(parsed.generators.length, 1);
      assert.equal(parsed.branches.length, 1);
      assert.equal(parsed.substations?.[0]?.name, "SUB10");
      assert.equal(parsed.substations?.[0]?.nodes[0]?.ni, 1);
      assert.equal(parsed.substations?.[0]?.switches[0]?.id, "B1");
      assert.equal(parsed.substations?.[0]?.terminals[0]?.eqType, "BUS");
    });
  });

  describe(".raw -> writeRawx -> parseRawx -> solvePowerFlow parity", () => {
    for (const [label, fixturePath] of [
      ["psse_v35_sample.raw", V35_SAMPLE_PATH],
      ["ieee14.raw", IEEE14_PATH],
      ["ieee30.raw", IEEE30_PATH],
    ] as const) {
      it(`preserves power flow convergence and bus voltage/angle solution on ${label}`, () => {
        const rawText = fs.readFileSync(fixturePath, "utf-8");
        const baseCase = parseRaw(rawText);
        const basePf = solvePowerFlow(baseCase);
        assert.equal(basePf.converged, true, `${label} baseline power flow must converge`);

        const rawxJson = writeRawx(baseCase);
        assert.equal(isRawxJson(rawxJson), true, `${label} writeRawx output must pass isRawxJson`);

        const roundTripped = parseRawx(rawxJson);
        assert.equal(roundTripped.buses.size, baseCase.buses.size);
        assert.equal(roundTripped.loads.length, baseCase.loads.length);
        assert.equal(roundTripped.fixedShunts.length, baseCase.fixedShunts.length);
        assert.equal(roundTripped.generators.length, baseCase.generators.length);
        assert.equal(roundTripped.branches.length, baseCase.branches.length);
        assert.equal(roundTripped.transformers.length, baseCase.transformers.length);

        const rtPf = solvePowerFlow(roundTripped);
        assert.equal(rtPf.converged, true, `${label} round-tripped RAWX power flow must converge`);
        assert.equal(rtPf.buses.length, basePf.buses.length);

        const rtByBus = new Map(rtPf.buses.map((b) => [b.busNumber, b]));
        for (const baseBus of basePf.buses) {
          const rtBus = rtByBus.get(baseBus.busNumber);
          assert.ok(rtBus, `Missing bus ${baseBus.busNumber} in round-tripped solution`);
          assert.ok(
            Math.abs(rtBus.vm - baseBus.vm) < 1e-6,
            `${label} bus ${baseBus.busNumber} Vm mismatch: ${rtBus.vm} vs ${baseBus.vm}`,
          );
          assert.ok(
            Math.abs(rtBus.va - baseBus.va) < 1e-5,
            `${label} bus ${baseBus.busNumber} Va mismatch: ${rtBus.va} vs ${baseBus.va}`,
          );
        }
      });
    }
  });

  describe("unmodeled & unknown section preservation and error handling", () => {
    it("losslessly preserves impcor, zone, owner, facts, indmach, and arbitrary unknown sections", () => {
      const input = {
        network: {
          caseid: { fields: ["ic", "sbase", "rev"], data: [[0, 100, 35]] },
          bus: { fields: ["ibus", "name", "baskv", "ide"], data: [[1, "B1", 138, 3]] },
          impcor: { fields: ["i", "t1", "f1", "t2", "f2"], data: [[1, 0.9, 1.02, 1.1, 0.98]] },
          zone: {
            fields: ["izone", "zoname"],
            data: [
              [1, "NORTH"],
              [2, "SOUTH"],
            ],
          },
          owner: { fields: ["iowner", "owname"], data: [[1, "UTIL_A"]] },
          facts: { fields: ["name", "i", "j", "mode"], data: [["STATCOM1", 1, 0, 1]] },
          indmach: { fields: ["ibus", "id", "stat", "mbase"], data: [[1, "M1", 1, 25.0]] },
          customExtension: {
            fields: ["key", "value"],
            data: [
              ["gridRegion", "WECC"],
              ["year", 2026],
            ],
          },
          metadataTag: { source: "vendor-export", revision: 4 },
        },
      };

      const parsed = parseRawx(JSON.stringify(input));
      assert.equal(parsed.rawSections?.get("impedanceCorrection")?.length, 1);
      assert.equal(parsed.rawSections?.get("zone")?.length, 2);
      assert.equal(parsed.rawSections?.get("owner")?.length, 1);
      assert.equal(parsed.rawSections?.get("facts")?.length, 1);
      assert.equal(parsed.rawSections?.get("inductionMachine")?.length, 1);
      assert.ok(parsed.rawSections?.has("customExtension"));
      assert.ok(parsed.rawSections?.has("metadataTag"));

      const reserialized = JSON.parse(writeRawx(parsed)) as { network: Record<string, unknown> };
      assert.deepEqual(reserialized.network["impcor"], input.network.impcor);
      assert.deepEqual(reserialized.network["zone"], input.network.zone);
      assert.deepEqual(reserialized.network["owner"], input.network.owner);
      assert.deepEqual(reserialized.network["facts"], input.network.facts);
      assert.deepEqual(reserialized.network["indmach"], input.network.indmach);
      assert.deepEqual(reserialized.network["customExtension"], input.network.customExtension);
      assert.deepEqual(reserialized.network["metadataTag"], input.network.metadataTag);

      const reparsed = parseRawx(JSON.stringify(reserialized));
      assert.equal(reparsed.rawSections?.get("zone")?.length, 2);
      assert.ok(reparsed.rawSections?.has("customExtension"));
    });

    it("throws descriptive errors on malformed JSON and invalid RAWX structures", () => {
      assert.throws(() => parseRawx(""), /empty/i);
      assert.throws(() => parseRawx("{ bad json"), /Invalid PSS\/E RAWX JSON/);
      assert.throws(() => parseRawx("[1, 2, 3]"), /expected root JSON object/);
      assert.throws(() => parseRawx(JSON.stringify({ foo: 1 })), /missing 'network' object/);
      assert.throws(
        () => parseRawx(JSON.stringify({ network: { bus: { fields: "not-array", data: [] } } })),
        /Invalid RAWX section 'bus'/,
      );
      assert.throws(
        () => parseRawx(JSON.stringify({ network: { acline: { fields: ["ibus"], data: ["not-a-row"] } } })),
        /Invalid RAWX section 'acline'/,
      );
    });
  });
});
