// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { indexIfcDocument, lintIfcContent } from "../src/index.js";
import { exportIfcToZip, importIfcZipToSpf } from "../src/interop/ifczip.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.resolve(__dirname, "../examples");
const simpleBuildingIfc = fs.readFileSync(path.join(examplesDir, "simple-building.ifc"), "utf8");
const noncompliantClashIfc = fs.readFileSync(path.join(examplesDir, "noncompliant-clash.ifc"), "utf8");

function computeTestCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Builds a raw STORE (compression method 0) PKZIP archive for testing method-0 & multi-entry paths. */
function buildStoredZip(entries: Array<{ name: string; content: Uint8Array }>): Uint8Array {
  const encoder = new TextEncoder();
  const localChunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const crc = computeTestCrc32(entry.content);
    const size = entry.content.length;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true); // STORE (method 0)
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true); // STORE (method 0)
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    localChunks.push(local, entry.content);
    cdChunks.push(cd);
    offset += local.length + size;
  }

  const cdSize = cdChunks.reduce((acc, c) => acc + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.length);
  let pos = 0;
  for (const c of localChunks) {
    out.set(c, pos);
    pos += c.length;
  }
  for (const c of cdChunks) {
    out.set(c, pos);
    pos += c.length;
  }
  out.set(eocd, pos);
  return out;
}

describe("IFCZIP (.ifczip) Archive Round-Trip", () => {
  it("round-trips simple-building.ifc via DEFLATE (method 8) with valid PKZIP structure and lint parity", () => {
    const zipBytes = exportIfcToZip(simpleBuildingIfc);
    assert.ok(zipBytes instanceof Uint8Array);
    assert.ok(zipBytes.byteLength > 22);
    assert.ok(zipBytes.byteLength < Buffer.byteLength(simpleBuildingIfc, "utf8"));

    // Verify PK\x03\x04 local header and compression method 8 (DEFLATE)
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    assert.equal(view.getUint32(0, true), 0x04034b50);
    assert.equal(view.getUint16(8, true), 8);

    const imported = importIfcZipToSpf(zipBytes);
    assert.equal(imported.fileName, "model.ifc");
    assert.equal(imported.spfText, simpleBuildingIfc);

    const index = indexIfcDocument(imported.spfText);
    const errors = lintIfcContent(imported.spfText, index).filter((d) => d.severity === "error");
    assert.equal(errors.length, 0);
    assert.ok(index.entities.length > 50);
  });

  it("round-trips a secondary IFC test fixture with UTF-8 content and custom filename sanitization", () => {
    const fixtureWithUtf8 = noncompliantClashIfc.replace("Simple", "Büro-Building");
    const zipBytes = exportIfcToZip(fixtureWithUtf8, "C:\\projects\\models\\custom-tower.ifc");
    const imported = importIfcZipToSpf(zipBytes);
    assert.equal(imported.fileName, "custom-tower.ifc");
    assert.equal(imported.spfText, fixtureWithUtf8);

    // Fallback sanitization for invalid/traversal names
    const fallbackZip = exportIfcToZip(simpleBuildingIfc, "../../");
    const fallbackImported = importIfcZipToSpf(fallbackZip);
    assert.equal(fallbackImported.fileName, "model.ifc");
  });

  it("imports stored (method 0) ZIP entries and prefers .ifc/.ifcspf over non-IFC files", () => {
    const encoder = new TextEncoder();
    const minimalSpf = [
      "ISO-10303-21;",
      "HEADER;",
      "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
      "FILE_NAME('stored.ifc','2026-12-06T00:00:00',('Author'),('Org'),'Pre','Orig','Auth');",
      "FILE_SCHEMA(('IFC4'));",
      "ENDSEC;",
      "DATA;",
      "#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',$,'StoredProj',$,$,$,$,$,$);",
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n");

    const storedZip = buildStoredZip([
      { name: "models/", content: new Uint8Array(0) },
      { name: "README.txt", content: encoder.encode("This is a readme, not SPF.") },
      { name: "models/building.ifcspf", content: encoder.encode(minimalSpf) },
    ]);

    const imported = importIfcZipToSpf(storedZip);
    assert.equal(imported.fileName, "models/building.ifcspf");
    assert.equal(imported.spfText, minimalSpf);
  });

  it("rejects empty, truncated, corrupted, and non-SPF ZIP archives with clear errors", () => {
    assert.throws(() => importIfcZipToSpf(new Uint8Array(0)), /empty|shorter/i);
    assert.throws(() => importIfcZipToSpf(new TextEncoder().encode("not a zip archive at all")), /missing ZIP/i);

    // Corrupt a compressed payload byte to trigger inflate or CRC-32 failure
    const validZip = exportIfcToZip(simpleBuildingIfc, "corrupt.ifc");
    const tampered = new Uint8Array(validZip);
    tampered[45] = (tampered[45]! ^ 0xff) & 0xff;
    assert.throws(() => importIfcZipToSpf(tampered), /CRC-32|decompress|Invalid IFCZIP/i);

    // Corrupt CRC-32 field in central directory on a stored entry
    const storedValid = buildStoredZip([
      { name: "test.ifc", content: new TextEncoder().encode("ISO-10303-21;\nEND-ISO-10303-21;") },
    ]);
    const badCrcZip = new Uint8Array(storedValid);
    const view = new DataView(badCrcZip.buffer);
    // Flip a bit in the last 50 bytes (within CD CRC or payload)
    const eocdOffset = badCrcZip.byteLength - 22;
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    view.setUint32(cdOffset + 16, view.getUint32(cdOffset + 16, true) ^ 0xdeadbeef, true);
    assert.throws(() => importIfcZipToSpf(badCrcZip), /CRC-32/i);

    // Empty entry content rejection
    const emptyEntryZip = exportIfcToZip("   ", "empty.ifc");
    assert.throws(() => importIfcZipToSpf(emptyEntryZip), /no SPF content/i);

    // Non-SPF text rejection
    const nonSpfZip = exportIfcToZip("just some random plain text", "notes.txt");
    assert.throws(() => importIfcZipToSpf(nonSpfZip), /valid IFC STEP-21 SPF/i);
  });
});
