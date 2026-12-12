// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arenaToEpanetNetwork,
  formatEpanetRpt,
  parseDbfBuffer,
  parseInfoWorksCsvTables,
  parseInpToArena,
  parseMsxDeck,
  parseWaterGemsWtgXml,
  readEpanetOutBinary,
  solveExtendedPeriod,
  solveMsxWaterQuality,
  solveNetworkWaterHammerMoc,
  writeEpanetOutBinary,
} from "../src/index.js";

describe("EPANET Remaining Gaps Suite (MSX, .out, 4Q Network MOC, .wtg/.dbf/CSV)", () => {
  it("parses .msx text decks via TableArena and solves coupled kinetics", () => {
    const msxText = `
[SPECIES]
BULK CL2 MG 1.0
BULK TTHM UG 10.0

[COEFFICIENTS]
CONSTANT kb 0.0001
CONSTANT y 5.0

[PIPES]
RATE CL2 -kb * CL2
RATE TTHM y * kb * CL2

[SOURCES]
CONCEN R1 CL2 2.0
CONCEN R1 TTHM 10.0
`;
    const spec = parseMsxDeck(msxText);
    assert.strictEqual(spec.species.length, 2);
    assert.strictEqual(spec.coefficients["kb"], 0.0001);

    const net = arenaToEpanetNetwork(
      parseInpToArena(
        `[RESERVOIRS]\nR1 90\n[JUNCTIONS]\nJ1 20 15\n[PIPES]\nP1 R1 J1 400 250 130 0 OPEN\n[TIMES]\nDURATION 3:00`,
      ),
    );
    const res = solveMsxWaterQuality(net, spec, { durationHours: 3, timeStepMinutes: 30 });
    const cl2 = res.nodeSeries.get("J1")!["CL2"]!;
    const tthm = res.nodeSeries.get("J1")!["TTHM"]!;
    assert(cl2[cl2.length - 1]! < 2.0);
    assert(tthm[tthm.length - 1]! > 10.0);
  });

  it("writes and reads EPANET 2.2 binary .out and .rpt files", () => {
    const net = arenaToEpanetNetwork(
      parseInpToArena(
        `[RESERVOIRS]\nR1 90\n[JUNCTIONS]\nJ1 20 15\n[PIPES]\nP1 R1 J1 400 250 130 0 OPEN\n[TIMES]\nDURATION 4:00`,
      ),
    );
    const eps = solveExtendedPeriod(net);
    const bin = writeEpanetOutBinary(net, eps);
    const decoded = readEpanetOutBinary(bin);
    assert.strictEqual(decoded.numNodes, 2);
    assert.strictEqual(decoded.numLinks, 1);
    assert.strictEqual(decoded.numPeriods, eps.steps.length);
    assert(Math.abs(decoded.linkFlows[0]![0]! - 15.0) < 0.1);

    const rpt = formatEpanetRpt(net, eps);
    assert(rpt.includes("E P A N E T"));
    assert(rpt.includes("Hydraulic Status:"));
    assert(rpt.includes("Balanced after"));
    assert(rpt.includes("Hydraulic Flow Balance (L/s)"));
  });

  it("simulates 4-quadrant Suter pump trip coastdown in multi-pipe network MOC", () => {
    const net = arenaToEpanetNetwork(
      parseInpToArena(
        `[RESERVOIRS]\nR1 80\n[JUNCTIONS]\nJ1 10 10\nJ2 10 15\n[PIPES]\nP1 R1 J1 300 250 130 0 OPEN\nP2 J1 J2 300 200 130 0 OPEN`,
      ),
    );
    const moc = solveNetworkWaterHammerMoc(net, {
      simulationDurationSeconds: 1.0,
      closureDurationSeconds: 0.2,
      pumpTrip: {
        linkId: "P1",
        config: {
          momentOfInertiaKgM2: 2.5,
          ratedSpeedRpm: 1450,
          ratedFlowM3s: 0.05,
          ratedHeadM: 40.0,
        },
      },
    });
    assert(moc.pumpSpeedRpmSeries && moc.pumpSpeedRpmSeries.length > 5);
    assert(moc.pumpSpeedRpmSeries[moc.pumpSpeedRpmSeries.length - 1]! < 1450);
  });

  it("parses WaterGEMS .wtg XML manifests via @modelscript/dsl XML parser", () => {
    const xml = `<WaterGemsProject FlowUnits="GPM">
      <Title>City West Zone</Title>
      <Database FileName="city_west.wtg.sqlite" />
    </WaterGemsProject>`;
    const meta = parseWaterGemsWtgXml(xml);
    assert.strictEqual(meta.title, "City West Zone");
    assert.strictEqual(meta.sqliteFilename, "city_west.wtg.sqlite");
    assert.strictEqual(meta.flowUnits, "GPM");
  });

  it("parses dBASE III/IV .dbf binary tables for InfoWater Pro", () => {
    // Construct a minimal valid 1-record DBF with 2 fields: ID (C, 6) and ELEV (N, 6)
    const headerBytes = 32 + 32 * 2 + 1;
    const recordBytes = 1 + 6 + 6;
    const buf = new Uint8Array(headerBytes + recordBytes + 1);
    const dv = new DataView(buf.buffer);
    buf[0] = 0x03;
    dv.setUint32(4, 1, true); // 1 record
    dv.setUint16(8, headerBytes, true);
    dv.setUint16(10, recordBytes, true);

    const writeStr = (off: number, s: string) => {
      for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i);
    };
    writeStr(32, "ID");
    buf[32 + 11] = 67; // 'C'
    buf[32 + 16] = 6;
    writeStr(64, "ELEV");
    buf[64 + 11] = 78; // 'N'
    buf[64 + 16] = 6;
    buf[96] = 0x0d; // end of field descriptors

    buf[headerBytes] = 0x20; // active record
    writeStr(headerBytes + 1, "J101  ");
    writeStr(headerBytes + 7, " 42.50");
    buf[headerBytes + recordBytes] = 0x1a;

    const rows = parseDbfBuffer(buf);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0]!["ID"], "J101");
    assert.strictEqual(rows[0]!["ELEV"], 42.5);
  });

  it("imports InfoWorks WS Pro CSV snapshots via TableArena.fromCsv", () => {
    const net = parseInfoWorksCsvTables({
      reservoirsCsv: `id,head\nR1,100.0\n`,
      nodesCsv: `id,elevation,demand,x,y\nJ1,20.0,12.0,100,200\n`,
      pipesCsv: `id,node1,node2,length,diameter,roughness\nP1,R1,J1,500,250,130\n`,
    });
    assert.strictEqual(net.reservoirs.length, 1);
    assert.strictEqual(net.junctions.length, 1);
    assert.strictEqual(net.pipes.length, 1);
    assert.strictEqual(net.junctions[0]?.demand, 12.0);
  });
});
