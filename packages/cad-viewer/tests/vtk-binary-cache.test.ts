// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as THREE from "three";
import {
  appendBoundedVtkFrame,
  extractVtkScalarSnapshot,
  MAX_CAE_TIMESTEP_BYTES,
  MAX_CAE_TIMESTEP_FRAMES,
} from "../src/cad-viewer-helpers";
import { runLocalCfdStudy, runLocalFeaStudy } from "../src/cae-local-runner";
import {
  computeVtkFieldDiff,
  computeVtkFieldSummary,
  parseVtkBufferCached,
  parseVtkXmlGeometry,
  sampleVtkCutLine,
} from "../src/VtkRenderer";

function buildRawAppendedPolyData(opts: {
  coords: Float32Array;
  velocity: Float32Array;
  pressure: Float32Array;
  conn: Int32Array;
  offsets: Int32Array;
}): Uint8Array {
  const blocks = [
    { data: opts.velocity, offset: 0 },
    { data: opts.pressure, offset: 4 + opts.velocity.byteLength },
    { data: opts.coords, offset: 8 + opts.velocity.byteLength + opts.pressure.byteLength },
    {
      data: opts.conn,
      offset: 12 + opts.velocity.byteLength + opts.pressure.byteLength + opts.coords.byteLength,
    },
    {
      data: opts.offsets,
      offset: 16 + opts.velocity.byteLength + opts.pressure.byteLength + opts.coords.byteLength + opts.conn.byteLength,
    },
  ];
  const totalDataBytes = blocks[4]!.offset + 4 + opts.offsets.byteLength;
  const numPts = Math.floor(opts.coords.length / 3);
  const numPolys = opts.offsets.length;

  const prefix = [
    `<?xml version="1.0"?>`,
    `<VTKFile type="PolyData" version="0.1" byte_order="LittleEndian" header_type="UInt32">`,
    `  <PolyData>`,
    `    <Piece NumberOfPoints="${numPts}" NumberOfVerts="0" NumberOfLines="0" NumberOfStrips="0" NumberOfPolys="${numPolys}">`,
    `      <PointData Scalars="Velocity">`,
    `        <DataArray type="Float32" Name="Velocity" NumberOfComponents="3" format="appended" offset="${blocks[0]!.offset}"/>`,
    `        <DataArray type="Float32" Name="Pressure" NumberOfComponents="1" format="appended" offset="${blocks[1]!.offset}"/>`,
    `      </PointData>`,
    `      <Points>`,
    `        <DataArray type="Float32" NumberOfComponents="3" format="appended" offset="${blocks[2]!.offset}"/>`,
    `      </Points>`,
    `      <Polys>`,
    `        <DataArray type="Int32" Name="connectivity" format="appended" offset="${blocks[3]!.offset}"/>`,
    `        <DataArray type="Int32" Name="offsets" format="appended" offset="${blocks[4]!.offset}"/>`,
    `      </Polys>`,
    `    </Piece>`,
    `  </PolyData>`,
    `  <AppendedData encoding="raw">`,
  ].join("\n");

  const enc = new TextEncoder();
  const prefixBytes = enc.encode(prefix);
  const padSpaces = (4 - ((prefixBytes.length + 1) % 4)) % 4;
  const dataStart = prefixBytes.length + padSpaces + 1;
  const footerBytes = enc.encode(`\n  </AppendedData>\n</VTKFile>`);

  const out = new Uint8Array(dataStart + totalDataBytes + footerBytes.length);
  out.set(prefixBytes, 0);
  for (let i = 0; i < padSpaces; i++) out[prefixBytes.length + i] = 0x20;
  out[dataStart - 1] = 0x5f;

  const dv = new DataView(out.buffer);
  for (const blk of blocks) {
    const pos = dataStart + blk.offset;
    dv.setUint32(pos, blk.data.byteLength, true);
    out.set(new Uint8Array(blk.data.buffer, blk.data.byteOffset, blk.data.byteLength), pos + 4);
  }
  out.set(footerBytes, dataStart + totalDataBytes);
  return out;
}

describe("@modelscript/cad-viewer VTK binary AppendedData & bounded cache", () => {
  it("round-trips binary AppendedData VTK XML through all consumers with float parity vs ASCII and WeakMap caching", () => {
    const coords = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
    const velocity = new Float32Array([3, 4, 0, 6, 8, 0, 0, 5, 12, 1, 2, 2]);
    const pressure = new Float32Array([101325.5, 101400.25, 101280.75, 101350]);
    const conn = new Int32Array([0, 1, 2, 0, 2, 3]);
    const offsets = new Int32Array([3, 6]);

    const binaryBuf = buildRawAppendedPolyData({ coords, velocity, pressure, conn, offsets });
    const asciiXml = `<?xml version="1.0"?>
<VTKFile type="PolyData" version="0.1" byte_order="LittleEndian">
  <PolyData>
    <Piece NumberOfPoints="4" NumberOfVerts="0" NumberOfLines="0" NumberOfStrips="0" NumberOfPolys="2">
      <PointData Scalars="Velocity">
        <DataArray type="Float32" Name="Velocity" NumberOfComponents="3" format="ascii">${Array.from(velocity).join(" ")}</DataArray>
        <DataArray type="Float32" Name="Pressure" NumberOfComponents="1" format="ascii">${Array.from(pressure).join(" ")}</DataArray>
      </PointData>
      <Points>
        <DataArray type="Float32" NumberOfComponents="3" format="ascii">${Array.from(coords).join(" ")}</DataArray>
      </Points>
      <Polys>
        <DataArray type="Int32" Name="connectivity" format="ascii">${Array.from(conn).join(" ")}</DataArray>
        <DataArray type="Int32" Name="offsets" format="ascii">${Array.from(offsets).join(" ")}</DataArray>
      </Polys>
    </Piece>
  </PolyData>
</VTKFile>`;
    const asciiBuf = new TextEncoder().encode(asciiXml);

    // WeakMap cache returns identical parsed descriptor on repeated calls
    const cached1 = parseVtkBufferCached(binaryBuf);
    const cached2 = parseVtkBufferCached(binaryBuf);
    assert.strictEqual(cached1, cached2);
    assert.equal(cached1.isValidVtk, true);

    // Unaligned Uint8Array subarray (byteOffset % 4 === 1) decodes identically
    const padded = new Uint8Array(binaryBuf.length + 3);
    padded.set(binaryBuf, 1);
    const unalignedBuf = padded.subarray(1, 1 + binaryBuf.length);
    assert.equal(unalignedBuf.byteOffset % 4, 1);

    for (const candidateBuf of [binaryBuf, unalignedBuf]) {
      const binGeom = parseVtkXmlGeometry(candidateBuf, "Pressure");
      const ascGeom = parseVtkXmlGeometry(asciiBuf, "Pressure");
      assert.ok(binGeom && ascGeom);
      assert.equal(binGeom.scalarName, "Pressure");
      assert.deepEqual(binGeom.minExtremum, ascGeom.minExtremum);
      assert.deepEqual(binGeom.maxExtremum, ascGeom.maxExtremum);

      const binPos = (binGeom.geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
      const ascPos = (ascGeom.geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
      assert.equal(binPos.length, ascPos.length);
      for (let i = 0; i < binPos.length; i++) {
        assert.ok(Math.abs(binPos[i]! - ascPos[i]!) < 1e-6);
      }

      const binSummary = computeVtkFieldSummary(candidateBuf, "Pressure");
      const ascSummary = computeVtkFieldSummary(asciiBuf, "Pressure");
      assert.ok(binSummary && ascSummary);
      assert.ok(Math.abs(binSummary.surfaceIntegral - ascSummary.surfaceIntegral) < 1e-4);
      assert.ok(Math.abs(binSummary.areaWeightedMean - ascSummary.areaWeightedMean) < 1e-4);
      assert.equal(binSummary.triangleCount, ascSummary.triangleCount);

      const binCut = sampleVtkCutLine(candidateBuf, "Velocity", "x", 4);
      const ascCut = sampleVtkCutLine(asciiBuf, "Velocity", "x", 4);
      assert.equal(binCut.length, ascCut.length);
      for (let i = 0; i < binCut.length; i++) {
        assert.ok(Math.abs(binCut[i]!.s - ascCut[i]!.s) < 1e-6);
        assert.ok(Math.abs(binCut[i]!.value - ascCut[i]!.value) < 1e-5);
      }

      const binSnapVel = extractVtkScalarSnapshot(candidateBuf, "Velocity Magnitude");
      const ascSnapVel = extractVtkScalarSnapshot(asciiBuf, "Velocity Magnitude");
      assert.ok(binSnapVel && ascSnapVel);
      assert.deepEqual(Array.from(binSnapVel), Array.from(ascSnapVel));

      const binSnapPres = extractVtkScalarSnapshot(candidateBuf, "Pressure");
      const ascSnapPres = extractVtkScalarSnapshot(asciiBuf, "Pressure");
      assert.ok(binSnapPres && ascSnapPres);
      assert.deepEqual(Array.from(binSnapPres), Array.from(ascSnapPres));

      const diff = computeVtkFieldDiff(candidateBuf, asciiBuf, "Pressure");
      assert.equal(diff.topologyMatches, true);
      assert.equal(diff.validCount, 4);
      assert.ok(Math.abs(diff.l2Diff) < 1e-6);
    }
  });

  it("runLocalCfdStudy and runLocalFeaStudy emit binary AppendedData VTK consumable by VtkRenderer", async () => {
    const cfdRes = await runLocalCfdStudy("SOLVER= RANS\nMACH_NUMBER= 0.1\n", "cfd-bin", "CFD Bin", undefined, {
      steps: 4,
      allowSyntheticCylinder: true,
    });
    const headerSlice = new TextDecoder().decode(cfdRes.vtkBuffer.subarray(0, 2048));
    assert.ok(headerSlice.includes('format="appended"'));
    assert.ok(headerSlice.includes('<AppendedData encoding="raw">'));

    const parsedCfd = parseVtkXmlGeometry(cfdRes.vtkBuffer, "Velocity Magnitude");
    assert.ok(parsedCfd?.hasScalarField);
    const snap = extractVtkScalarSnapshot(cfdRes.vtkBuffer, "Velocity Magnitude");
    assert.ok(snap && snap.length > 0);
    const summary = computeVtkFieldSummary(cfdRes.vtkBuffer, "Pressure");
    assert.ok(summary && summary.triangleCount > 0);

    const feaRes = await runLocalFeaStudy(
      `*NODE
1, 0, 0, 0
2, 1, 0, 0
3, 0, 1, 0
4, 0, 0, 1
*ELEMENT, TYPE=C3D4
1, 1, 2, 3, 4
*MATERIAL, NAME=Al6061
*ELASTIC
68900e6, 0.33
*BOUNDARY
1, 1, 3, 0.0
2, 1, 3, 0.0
3, 1, 3, 0.0
*CLOAD
4, 3, -1000.0`,
      "fea-bin",
      "FEA Bin",
    );
    const feaHeader = new TextDecoder().decode(feaRes.vtkBuffer.subarray(0, 2048));
    assert.ok(feaHeader.includes('format="appended"'));
    assert.ok(feaHeader.includes('<AppendedData encoding="raw">'));
    const parsedFea = parseVtkXmlGeometry(feaRes.vtkBuffer, "Von Mises Stress");
    assert.ok(parsedFea?.hasScalarField);
  });

  it("appendBoundedVtkFrame enforces frame count and byte budget caps while always keeping the newest frame", () => {
    let frames: Uint8Array[] = [];
    for (let i = 0; i < MAX_CAE_TIMESTEP_FRAMES + 3; i++) {
      const f = new Uint8Array([i]);
      frames = appendBoundedVtkFrame(frames, f);
    }
    assert.equal(frames.length, MAX_CAE_TIMESTEP_FRAMES);
    assert.deepEqual(
      frames.map((f) => f[0]),
      [3, 4, 5, 6, 7, 8, 9, 10],
    );

    // Byte budget cap: 4 frames of 20 MiB -> keeps 3 frames (60 MiB <= 64 MiB)
    const twentyMb = 20 * 1024 * 1024;
    let heavyFrames: Uint8Array[] = [];
    for (let i = 0; i < 4; i++) {
      const f = new Uint8Array(twentyMb);
      f[0] = i + 1;
      heavyFrames = appendBoundedVtkFrame(heavyFrames, f);
    }
    assert.equal(heavyFrames.length, 3);
    assert.deepEqual(
      heavyFrames.map((f) => f[0]),
      [2, 3, 4],
    );
    assert.ok(heavyFrames.reduce((acc, f) => acc + f.byteLength, 0) <= MAX_CAE_TIMESTEP_BYTES);

    // Single frame exceeding 64 MiB is still retained as the sole newest frame
    const oversize = new Uint8Array(MAX_CAE_TIMESTEP_BYTES + 1024);
    oversize[0] = 99;
    const afterOversize = appendBoundedVtkFrame(heavyFrames, oversize);
    assert.equal(afterOversize.length, 1);
    assert.equal(afterOversize[0]![0], 99);
  });
});
