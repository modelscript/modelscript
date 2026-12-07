// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractIsoSurfaceMesh, extractSmoothIsoSurfaceMesh } from "../src/mesh/index.js";
import {
  compressNiftiGzip,
  decompressNiftiGzip,
  isGzipBuffer,
  parseNifti,
  serializeNifti1Binary,
  serializeNifti2Binary,
} from "../src/parser/index.js";
import type { NiftiDocument } from "../src/types.js";

function makeSphereDocument(nx: number, ny: number, nz: number, radiusMm: number): NiftiDocument {
  const voxels: number[] = [];
  const cx = (nx - 1) / 2;
  const cy = (ny - 1) / 2;
  const cz = (nz - 1) / 2;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const d = Math.hypot(i - cx, j - cy, k - cz);
        voxels.push(d <= radiusMm ? 1 : 0);
      }
    }
  }
  return {
    format: "nifti2",
    title: "HeartSphereTest",
    header: {
      sizeofHdr: 540,
      magic: "n+2",
      datatypeCode: 16,
      datatypeName: "FLOAT32",
      bitpix: 32,
      dim: [3, nx, ny, nz, 1, 1, 1, 1],
      pixdim: [1, 1, 1, 1, 1, 1, 1, 1],
      voxOffset: 544,
      sclSlope: 1,
      sclInter: 0,
      qformCode: 1,
      sformCode: 1,
      quaternB: 0,
      quaternC: 0,
      quaternD: 0,
      qoffsetX: -cx,
      qoffsetY: -cy,
      qoffsetZ: -cz,
      srowX: [1, 0, 0, -cx],
      srowY: [0, 1, 0, -cy],
      srowZ: [0, 0, 1, -cz],
      description: "HeartSphereTest",
      intentCode: 1002,
      isSegmentation: true,
    },
    voxels,
    hasExplicitVoxelPayload: true,
    labels: [
      {
        id: 1,
        name: "Heart",
        range: { startOffset: 0, endOffset: 1, startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
      },
    ],
    rois: [],
    range: { startOffset: 0, endOffset: 1, startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
  };
}

describe("NIfTI-1/2 Binary, .nii.gz Gzip, and Smooth Isosurface Meshing", () => {
  it("round-trips gzipped .nii.gz NIfTI-1 binary volumes transparently via parseNifti", () => {
    const doc = makeSphereDocument(8, 8, 8, 2.5);
    doc.format = "nifti1";
    doc.header.sizeofHdr = 348;
    doc.header.magic = "n+1";
    doc.header.voxOffset = 352;

    const raw = serializeNifti1Binary(doc);
    const gz = compressNiftiGzip(raw);
    assert.equal(isGzipBuffer(raw), false);
    assert.equal(isGzipBuffer(gz), true);
    assert.deepEqual(decompressNiftiGzip(gz), raw);

    const parsed = parseNifti(gz, "file:///heart.nii.gz");
    assert.equal(parsed.format, "nifti1");
    assert.equal(parsed.header.sizeofHdr, 348);
    assert.deepEqual(parsed.header.dim.slice(0, 4), [3, 8, 8, 8]);
    assert.equal(parsed.voxels.length, doc.voxels.length);
    for (let i = 0; i < doc.voxels.length; i++) {
      assert.equal(parsed.voxels[i], doc.voxels[i]);
    }
  });

  it("round-trips 540-byte NIfTI-2 binary headers and .nii.gz payloads with float64 sform precision", () => {
    const doc = makeSphereDocument(9, 10, 11, 3.0);
    doc.header.srowX = [0.9876543210123, 0.0, 0.0, -4.123456789];
    doc.header.srowY = [0.0, 1.1234567890123, 0.0, -5.0];
    doc.header.srowZ = [0.0, 0.0, 1.5, -7.5];

    const raw2 = serializeNifti2Binary(doc);
    assert.ok(raw2.byteLength >= 544 + doc.voxels.length * 4);
    const parsedRaw = parseNifti(raw2, "file:///heart_nifti2.nii");
    assert.equal(parsedRaw.format, "nifti2");
    assert.equal(parsedRaw.header.sizeofHdr, 540);
    assert.deepEqual(parsedRaw.header.dim.slice(0, 4), [3, 9, 10, 11]);
    assert.ok(Math.abs(parsedRaw.header.srowX[0] - 0.9876543210123) < 1e-12);
    assert.ok(Math.abs(parsedRaw.header.srowY[1] - 1.1234567890123) < 1e-12);
    assert.equal(parsedRaw.voxels.length, doc.voxels.length);

    const gz2 = serializeNifti2Binary(doc, { gzip: true });
    assert.equal(isGzipBuffer(gz2), true);
    const parsedGz2 = parseNifti(gz2, "file:///heart_nifti2.nii.gz");
    assert.equal(parsedGz2.format, "nifti2");
    assert.equal(parsedGz2.header.sizeofHdr, 540);
    assert.equal(parsedGz2.voxels.length, doc.voxels.length);
  });

  it("extracts Taubin-smoothed RAS isosurface mesh with reduced staircase surface area and preserved volume", () => {
    const radiusMm = 5.5;
    const doc = makeSphereDocument(17, 17, 17, radiusMm);

    const blocky = extractIsoSurfaceMesh(doc, { isoValue: 0.5 });
    const smooth = extractSmoothIsoSurfaceMesh(doc, {
      isoValue: 0.5,
      smoothingIterations: 4,
      smoothingLambda: 0.45,
      smoothingMu: -0.48,
    });

    assert.equal(smooth.triangles.length, blocky.triangles.length);
    assert.equal(smooth.verticesRAS.length, blocky.verticesRAS.length);
    assert.ok(
      smooth.surfaceAreaMm2 < blocky.surfaceAreaMm2,
      `Expected smoothed surface area (${smooth.surfaceAreaMm2}) < blocky (${blocky.surfaceAreaMm2})`,
    );

    const analyticalSphereVol = (4 / 3) * Math.PI * radiusMm ** 3;
    const relErr = Math.abs(smooth.tetrahedralVolumeMm3 - analyticalSphereVol) / analyticalSphereVol;
    assert.ok(relErr < 0.15, `Expected Taubin-smoothed volume close to sphere (${relErr.toFixed(3)})`);
  });
});
