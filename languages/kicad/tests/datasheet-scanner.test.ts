// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { extractTextPagesFromPdf, scanDatasheetPdf } from "../src/datasheet-scanner.js";

function escapePdfLiteral(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/**
 * Builds a minimal valid PDF 1.4 document in memory with `/FlateDecode` compressed
 * content streams and `BT ... ET` (`Tj` and `TJ`) text blocks across pages.
 */
function buildCompressedPdf(pagesOps: string[]): Buffer {
  const objects: Array<{ id: number; body: Buffer }> = [];

  // 1: Catalog, 2: Pages
  const pageCount = pagesOps.length;
  const pageObjIds: number[] = [];
  for (let p = 0; p < pageCount; p++) {
    pageObjIds.push(3 + p * 2);
  }

  objects.push({
    id: 1,
    body: Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
  });
  objects.push({
    id: 2,
    body: Buffer.from(
      `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>`,
      "latin1",
    ),
  });

  for (let p = 0; p < pageCount; p++) {
    const pageId = 3 + p * 2;
    const contentId = pageId + 1;
    const compressed = deflateSync(Buffer.from(pagesOps[p]!, "utf8"));

    objects.push({
      id: pageId,
      body: Buffer.from(`<< /Type /Page /Parent 2 0 R /Contents ${contentId} 0 R >>`, "latin1"),
    });

    const header = Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, "latin1");
    const footer = Buffer.from("\nendstream", "latin1");
    objects.push({
      id: contentId,
      body: Buffer.concat([header, compressed, footer]),
    });
  }

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets: number[] = [0];
  let cursor = chunks[0]!.length;

  for (const obj of objects) {
    offsets.push(cursor);
    const prefix = Buffer.from(`${obj.id} 0 obj\n`, "latin1");
    const suffix = Buffer.from("\nendobj\n", "latin1");
    chunks.push(prefix, obj.body, suffix);
    cursor += prefix.length + obj.body.length + suffix.length;
  }

  const xrefOffset = cursor;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]!).padStart(10, "0")} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefLines.join("") + trailer, "latin1"));

  return Buffer.concat(chunks);
}

describe("@modelscript/kicad — PDF Datasheet Scanner", () => {
  it("extracts paginated text from a /FlateDecode compressed PDF with BT/ET Tj and TJ blocks", () => {
    const page1Stream = [
      "BT",
      "/F1 12 Tf",
      "72 720 Td",
      `(${escapePdfLiteral("MPN: STM32G431CBU6 (LQFP-32)")}) Tj`,
      "T*",
      `[(Operating Supply: ) -150 (${escapePdfLiteral("3.3V")})] TJ`,
      "T*",
      `(${escapePdfLiteral("Absolute Maximum Ratings: VDD max 3.6V, Tj: -40 to 125 C, Iout max 150 mA")}) Tj`,
      "T*",
      `(${escapePdfLiteral("1 | VDD | Power | 3.3V")}) Tj`,
      "T*",
      `(${escapePdfLiteral("Pin 2: GND")}) Tj`,
      "T*",
      `(${escapePdfLiteral("3  SDA  I/O  Open-drain")}) Tj`,
      "T*",
      `(${escapePdfLiteral("4  SCL  I/O  Open-drain")}) Tj`,
      "T*",
      `(${escapePdfLiteral("NRST (Reset)")}) Tj`,
      "ET",
    ].join("\n");

    const page2Stream = [
      "BT",
      "/F1 12 Tf",
      "72 720 Td",
      `(${escapePdfLiteral("Power-up sequencing: VDD must ramp up monotonically within 10ms.")}) Tj`,
      "T*",
      `(${escapePdfLiteral("6 | XTAL_IN | Clock | Crystal oscillator input")}) Tj`,
      "ET",
    ].join("\n");

    const pdfBuf = buildCompressedPdf([page1Stream, page2Stream]);
    const pages = extractTextPagesFromPdf(pdfBuf);

    assert.equal(pages.length, 2);
    assert.equal(pages[0]!.page, 1);
    assert.equal(pages[1]!.page, 2);
    assert.ok(pages[0]!.text.includes("STM32G431CBU6 (LQFP-32)"));
    assert.ok(pages[0]!.text.includes("Operating Supply: 3.3V"));
    assert.ok(pages[1]!.text.includes("Power-up sequencing:"));

    const scanned = scanDatasheetPdf({ pdfBase64: pdfBuf.toString("base64") });
    assert.equal(scanned.sourceFormat, "pdf");
    assert.equal(scanned.pageCount, 2);
    assert.equal(scanned.mpn, "STM32G431CBU6");
    assert.equal(scanned.packageName, "LQFP-32");
    assert.equal(scanned.supplyVoltageV, 3.3);

    // Pins & citations
    const vddPin = scanned.pins.find((p) => p.name === "VDD");
    assert.ok(vddPin);
    assert.equal(vddPin.pinNumber, "1");
    assert.equal(vddPin.role, "power");
    assert.equal(vddPin.voltageMaxV, 3.3);
    assert.equal(vddPin.citation.page, 1);

    const gndPin = scanned.pins.find((p) => p.name === "GND");
    assert.ok(gndPin);
    assert.equal(gndPin.pinNumber, "2");
    assert.equal(gndPin.role, "ground");

    const sdaPin = scanned.pins.find((p) => p.name === "SDA");
    assert.ok(sdaPin);
    assert.equal(sdaPin.pinNumber, "3");
    assert.equal(sdaPin.role, "io");
    assert.equal(sdaPin.notes, "I/O  Open-drain");

    const nrstPin = scanned.pins.find((p) => p.name === "NRST");
    assert.ok(nrstPin);
    assert.equal(nrstPin.role, "reset");

    const xtalPin = scanned.pins.find((p) => p.name === "XTAL_IN");
    assert.ok(xtalPin);
    assert.equal(xtalPin.role, "clock");
    assert.equal(xtalPin.citation.page, 2);

    // Abs-max ratings
    const vddRating = scanned.absMaxRatings.find((r) => r.parameter === "VDD");
    assert.ok(vddRating);
    assert.equal(vddRating.max, 3.6);
    assert.equal(vddRating.unit, "V");
    assert.equal(vddRating.citation.page, 1);

    const tjRating = scanned.absMaxRatings.find((r) => r.parameter === "Tj");
    assert.ok(tjRating);
    assert.equal(tjRating.min, -40);
    assert.equal(tjRating.max, 125);
    assert.equal(tjRating.unit, "C");

    const ioutRating = scanned.absMaxRatings.find((r) => r.parameter === "Iout");
    assert.ok(ioutRating);
    assert.equal(ioutRating.max, 150);
    assert.equal(ioutRating.unit, "mA");

    // Power sequencing note on page 2
    assert.ok(scanned.powerSequencingNotes.some((n) => n.citation.page === 2 && /ramp up/i.test(n.note)));

    // Recommended passives: decoupling + bulk + reset pull-up + crystal caps + I2C 4.7k pull-ups
    assert.ok(scanned.recommendedPassives.some((p) => p.refPrefix === "C" && p.value === "100nF"));
    assert.ok(scanned.recommendedPassives.some((p) => p.refPrefix === "C" && p.value === "10uF"));
    assert.ok(scanned.recommendedPassives.some((p) => p.refPrefix === "R" && p.value === "10k"));
    assert.ok(scanned.recommendedPassives.some((p) => p.refPrefix === "C" && p.value === "22pF"));
    const i2cPullups = scanned.recommendedPassives.filter(
      (p) => p.refPrefix === "R" && p.value === "4.7k" && p.footprint === "0603",
    );
    assert.equal(i2cPullups.length, 2);

    // Collected citations
    assert.ok(scanned.citations.length >= 6);
  });

  it("handles plain UTF-8 text split by form-feed and handles PDF stream fallbacks gracefully", () => {
    const plainPages = extractTextPagesFromPdf(Buffer.from("Page One\fPage Two", "utf8"));
    assert.deepEqual(plainPages, [
      { page: 1, text: "Page One" },
      { page: 2, text: "Page Two" },
    ]);

    const textResult = scanDatasheetPdf({
      datasheetText: [
        "BME280 Environmental Sensor",
        "Package: LGA-8",
        "Supply Voltage: 3.3V",
        "| VDD | -0.3 | 4.25 | V |",
        "1 | VDD | Power | 3.3V",
        "\fPage 2 Notes",
        "Add 100nF decoupling capacitor close to VDD.",
      ].join("\n"),
    });
    assert.equal(textResult.sourceFormat, "text");
    assert.equal(textResult.pageCount, 2);
    assert.equal(textResult.mpn, "BME280");
    const vddMax = textResult.absMaxRatings.find((r) => r.parameter === "VDD");
    assert.ok(vddMax);
    assert.equal(vddMax.min, -0.3);
    assert.equal(vddMax.max, 4.25);
    assert.equal(vddMax.unit, "V");
    assert.ok(textResult.powerSequencingNotes.some((n) => n.citation.page === 2));

    // Corrupt /FlateDecode stream + no BT/ET blocks -> falls back to printable ASCII without throwing
    const malformedPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\nNotActuallyZlib\nMPN: LM358DR\nendstream\nendobj\n%%EOF",
      "latin1",
    );
    const fallbackPages = extractTextPagesFromPdf(malformedPdf);
    assert.ok(fallbackPages.length >= 1);
    assert.ok(fallbackPages[0]!.text.includes("LM358DR"));
  });
});
