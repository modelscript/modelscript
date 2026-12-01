// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert";
import test from "node:test";
import {
  createSorDocument,
  getOpticalSorDocument,
  opticalLanguage,
  parseSor,
  setOpticalSorDocument,
  writeSor,
  type SorDocument,
  type SorKeyEvent,
} from "../src/index.js";

test("Telcordia/Bellcore .sor binary codec and metrics", async (t) => {
  const numPoints = 500;
  const powerDb = new Float64Array(numPoints);
  const distanceMeters = new Float64Array(numPoints);

  // Simulate a 10 km fiber span with 0.20 dB/km slope, a 0.1 dB splice at 5 km, and end at 10 km
  const totalLengthMeters = 10000;
  const stepMeters = totalLengthMeters / numPoints;
  for (let i = 0; i < numPoints; i++) {
    const d = i * stepMeters;
    distanceMeters[i] = d;
    let attenuation = (d / 1000) * 0.2; // 0.20 dB/km
    if (d >= 5000) attenuation += 0.1; // splice loss
    powerDb[i] = 30.0 - attenuation; // 30 dB reference backscatter
  }

  const events: SorKeyEvent[] = [
    {
      eventNumber: 1,
      distanceMeters: 0,
      slopeDbPerKm: 0.2,
      eventLossDb: 0.25,
      reflectanceDb: -42.5,
      eventCode: "1999",
      eventType: "reflective",
      leadInLossDb: 0.25,
      comments: "Launch connector",
    },
    {
      eventNumber: 2,
      distanceMeters: 5000,
      slopeDbPerKm: 0.195,
      eventLossDb: 0.08,
      reflectanceDb: Number.NEGATIVE_INFINITY,
      eventCode: "0999",
      eventType: "non-reflective",
      leadInLossDb: 1.33,
      comments: "Fusion splice enclosure #4",
    },
    {
      eventNumber: 3,
      distanceMeters: 10000,
      slopeDbPerKm: 0.2,
      eventLossDb: 2.1,
      reflectanceDb: -28.0,
      eventCode: "2999",
      eventType: "end-of-fiber",
      leadInLossDb: 2.45,
      comments: "End of fiber / Remote terminal ODF",
    },
  ];

  const mockDoc: SorDocument = createSorDocument(
    "2.0",
    [],
    {
      cableId: "CABLE-METRO-EAST-01",
      fiberId: "STRAND-12",
      fiberType: "G.652.D",
      nominalWavelengthNm: 1550,
      originLocation: "CentralOffice_Alpha",
      terminateLocation: "CellSite_Bravo",
      cableCode: "OSP-48F",
      currentCondition: "BC",
      operator: "FieldTech_99",
      comments: "Pre-commissioning baseline",
    },
    {
      supplierName: "ModelScript Optical",
      otdrName: "MSX-OTDR-1000",
      otdrSerialNumber: "SN-2026-9988",
      moduleName: "SM-1550-HD",
      moduleSerialNumber: "MOD-4411",
      softwareVersion: "v1.4.0",
    },
    {
      dateTime: new Date("2026-11-09T00:00:00Z"),
      distanceUnits: "km",
      actualWavelengthNm: 1550.0,
      acquisitionOffset: 0,
      pulseWidthNs: 100,
      sampleSpacingNs: 200.0,
      numPoints,
      refractiveIndex: 1.4682,
      backscatterCoefficientDb: -79.0,
      numAverages: 5000,
      rangeKm: 20.0,
      frontPanelLossDb: 0.15,
    },
    {
      numPoints,
      scalingFactor: 1000,
      powerDb,
      distanceMeters,
    },
    events,
    4242,
  );

  await t.test("serializes and parses Telcordia .sor binary", () => {
    const binaryData = writeSor(mockDoc);
    assert.ok(binaryData.byteLength > 500, "Serialized binary should have non-trivial size");

    const parsed = parseSor(binaryData);
    assert.equal(parsed.version, "2.0");
    assert.equal(parsed.genParams.cableId, "CABLE-METRO-EAST-01");
    assert.equal(parsed.genParams.fiberId, "STRAND-12");
    assert.equal(parsed.genParams.nominalWavelengthNm, 1550);
    assert.equal(parsed.supParams.supplierName, "ModelScript Optical");
    assert.equal(parsed.fxdParams.refractiveIndex, 1.4682);
    assert.equal(parsed.dataPoints.numPoints, numPoints);

    // Verify key events
    assert.equal(parsed.keyEvents.length, 3);
    assert.equal(parsed.keyEvents[0].eventType, "reflective");
    assert.equal(parsed.keyEvents[0].comments, "Launch connector");
    assert.equal(parsed.keyEvents[1].eventType, "non-reflective");
    assert.equal(parsed.keyEvents[2].eventType, "end-of-fiber");
  });

  await t.test("computes attenuation, LSA slope, and span metrics accurately", () => {
    const binaryData = writeSor(mockDoc);
    const parsed = parseSor(binaryData);

    const twoPtLoss = parsed.computeTwoPointLoss(1000, 4000);
    // Over 3 km, at 0.20 dB/km, expected loss is ~0.60 dB
    assert.ok(Math.abs(twoPtLoss - 0.6) < 0.05, `Expected ~0.60 dB two-point loss, got ${twoPtLoss}`);

    const lsaSlope = parsed.computeLsaSlope(500, 4500);
    // Expected slope is ~0.20 dB/km
    assert.ok(Math.abs(lsaSlope - 0.2) < 0.02, `Expected ~0.20 dB/km LSA slope, got ${lsaSlope}`);

    const fiberLength = parsed.fiberLengthMeters();
    assert.ok(Math.abs(fiberLength - 10000) < 100, `Expected ~10000m length, got ${fiberLength}`);
  });

  await t.test("UnifiedWorkspace indexes .sor files and exposes symbols", () => {
    const binaryData = writeSor(mockDoc);
    const ws = new UnifiedWorkspace(opticalLanguage);
    const uri = "file:///workspace/metro_span.sor";

    setOpticalSorDocument(ws, uri, binaryData);
    assert.equal(ws.fileCount, 1);
    assert.ok(ws.hasDocument(uri));

    const sorDoc = getOpticalSorDocument(ws, uri);
    assert.ok(sorDoc);
    assert.equal(sorDoc.genParams.cableId, "CABLE-METRO-EAST-01");

    const syms = ws.findSymbolsByName("STRAND-12");
    assert.ok(syms.length > 0, "Should index fiberId as symbol");
  });

  await t.test("serializes and parses Rev 1.0 .sor binary", () => {
    const rev1Doc = createSorDocument(
      "1.0",
      [],
      mockDoc.genParams,
      mockDoc.supParams,
      mockDoc.fxdParams,
      mockDoc.dataPoints,
      mockDoc.keyEvents,
      mockDoc.checksum,
    );
    const parsed = parseSor(writeSor(rev1Doc));
    assert.equal(parsed.version, "1.0");
    assert.equal(parsed.dataPoints.numPoints, numPoints);
    assert.equal(parsed.keyEvents.length, 3);
  });

  await t.test("parses spec-compliant SR-4731 Rev 2.0 .sor where numBlocks includes Map", () => {
    // Construct a spec-compliant SR-4731 Rev 2.0 binary where Map.numBlocks = dataBlocks + 1
    // and each block uses rev=200 layout (uint16 fiberType, 1e-5 ns spacing, DataPts tracePts, int32 reflectance).
    const writeCStr = (chunks: number[], s: string) => {
      for (let i = 0; i < s.length; i++) chunks.push(s.charCodeAt(i) & 0xff);
      chunks.push(0);
    };
    const writeFixed = (chunks: number[], s: string, len: number) => {
      for (let i = 0; i < len; i++) chunks.push(i < s.length ? s.charCodeAt(i) & 0xff : 0);
    };
    const writeU16 = (chunks: number[], v: number) => {
      const b = new ArrayBuffer(2);
      new DataView(b).setUint16(0, v, true);
      chunks.push(...new Uint8Array(b));
    };
    const writeI16 = (chunks: number[], v: number) => {
      const b = new ArrayBuffer(2);
      new DataView(b).setInt16(0, v, true);
      chunks.push(...new Uint8Array(b));
    };
    const writeU32 = (chunks: number[], v: number) => {
      const b = new ArrayBuffer(4);
      new DataView(b).setUint32(0, v, true);
      chunks.push(...new Uint8Array(b));
    };
    const writeI32 = (chunks: number[], v: number) => {
      const b = new ArrayBuffer(4);
      new DataView(b).setInt32(0, v, true);
      chunks.push(...new Uint8Array(b));
    };

    const gen: number[] = [];
    writeCStr(gen, "GenParams");
    writeFixed(gen, "EN", 2);
    writeCStr(gen, "CABLE-REV2");
    writeCStr(gen, "FIBER-REV2");
    writeU16(gen, 652); // G.652
    writeI16(gen, 1310);
    writeCStr(gen, "Origin");
    writeCStr(gen, "Dest");
    writeCStr(gen, "CC");
    writeFixed(gen, "BC", 2);
    writeI32(gen, 0);
    writeI32(gen, 0);
    writeCStr(gen, "Tech");
    writeCStr(gen, "Rev2 test");

    const sup: number[] = [];
    writeCStr(sup, "SupParams");
    writeCStr(sup, "Optix");
    writeCStr(sup, "OTDR-2");
    writeCStr(sup, "SN2");
    writeCStr(sup, "M1310");
    writeCStr(sup, "MSN2");
    writeCStr(sup, "v2.0");

    const ptsCount = 100;
    const fxd: number[] = [];
    writeCStr(fxd, "FxdParams");
    writeU32(fxd, 1700000000);
    writeFixed(fxd, "km", 2);
    writeU16(fxd, 13100); // 1310.0 nm
    writeI32(fxd, 0);
    writeI32(fxd, 0);
    writeI16(fxd, 1); // numPulses
    writeU16(fxd, 1000); // 1000 ns
    writeI32(fxd, 2500000); // 25.0 ns/pt in Rev 2.0 (1e-5 ns units)
    writeU32(fxd, ptsCount);
    writeI32(fxd, 146800); // n = 1.46800
    writeI16(fxd, 800); // -80.0 dB
    writeU32(fxd, 1000);
    writeU16(fxd, 15);
    writeU32(fxd, 500000); // 50 us
    writeI32(fxd, 0);

    const dataPts: number[] = [];
    writeCStr(dataPts, "DataPts");
    writeI32(dataPts, ptsCount);
    writeI16(dataPts, 1);
    writeI32(dataPts, ptsCount); // Rev 2.0 per-trace count
    writeU16(dataPts, 1000);
    for (let i = 0; i < ptsCount; i++) writeU16(dataPts, 20000 + i * 10);

    const keyEv: number[] = [];
    writeCStr(keyEv, "KeyEvents");
    writeI16(keyEv, 2);
    // Event 1: launch
    writeI16(keyEv, 1);
    writeU32(keyEv, 0);
    writeI16(keyEv, 340);
    writeI16(keyEv, 0);
    writeI32(keyEv, -44000); // -44.0 dB
    writeFixed(keyEv, "0F9999", 6);
    writeFixed(keyEv, "LS", 2);
    for (let m = 0; m < 5; m++) writeI32(keyEv, 0);
    writeCStr(keyEv, "");
    // Event 2: end-of-fiber at 50,000 * 100ps = 5 us (~510.5 m)
    writeI16(keyEv, 2);
    writeU32(keyEv, 250000); // 25 us (~2552.7 m)
    writeI16(keyEv, 350);
    writeI16(keyEv, 1500);
    writeI32(keyEv, -38000);
    writeFixed(keyEv, "1E9999", 6);
    writeFixed(keyEv, "LS", 2);
    for (let m = 0; m < 5; m++) writeI32(keyEv, 0);
    writeCStr(keyEv, "");

    const cksum: number[] = [];
    writeCStr(cksum, "Cksum");
    writeU16(cksum, 0x1234);

    const bodyBlocks = [
      { name: "GenParams", rev: 200, bytes: gen },
      { name: "SupParams", rev: 200, bytes: sup },
      { name: "FxdParams", rev: 200, bytes: fxd },
      { name: "DataPts", rev: 200, bytes: dataPts },
      { name: "KeyEvents", rev: 200, bytes: keyEv },
      { name: "Cksum", rev: 200, bytes: cksum },
    ];

    const mapHeader: number[] = [];
    writeCStr(mapHeader, "Map");
    writeU16(mapHeader, 200);
    const mapSizePos = mapHeader.length;
    writeI32(mapHeader, 0); // placeholder
    writeI16(mapHeader, bodyBlocks.length + 1); // SR-4731 Rev 2.0 includes Map block itself!
    for (const b of bodyBlocks) {
      writeCStr(mapHeader, b.name);
      writeU16(mapHeader, b.rev);
      writeI32(mapHeader, b.bytes.length);
    }
    const mapView = new DataView(new Uint8Array(mapHeader).buffer);
    mapView.setInt32(mapSizePos, mapHeader.length, true);
    const mapBytes = Array.from(new Uint8Array(mapView.buffer));

    const fullBytes = new Uint8Array([...mapBytes, ...bodyBlocks.flatMap((b) => b.bytes)]);
    const parsed = parseSor(fullBytes);

    assert.equal(parsed.version, "2.0");
    assert.equal(parsed.blocks.length, bodyBlocks.length + 1);
    assert.equal(parsed.genParams.cableId, "CABLE-REV2");
    assert.equal(parsed.genParams.fiberType, "G.652");
    assert.equal(parsed.genParams.nominalWavelengthNm, 1310);
    assert.equal(parsed.fxdParams.actualWavelengthNm, 1310);
    assert.ok(Math.abs(parsed.fxdParams.sampleSpacingNs - 25.0) < 1e-6);
    assert.equal(parsed.fxdParams.backscatterCoefficientDb, -80.0);
    assert.equal(parsed.dataPoints.numPoints, ptsCount);
    assert.equal(parsed.keyEvents.length, 2);
    assert.equal(parsed.keyEvents[0]?.eventType, "reflective");
    assert.equal(parsed.keyEvents[1]?.eventType, "end-of-fiber");
    assert.ok(parsed.fiberLengthMeters() > 2500);
    assert.equal(parsed.checksum, 0x1234);
  });
});
