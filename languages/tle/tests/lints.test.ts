// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { TleErrorCode, lintTle } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/tle — Static Analysis & Lints", () => {
  it("produces zero diagnostics for both canonical NORAD TLE examples", () => {
    const iss = fs.readFileSync(path.join(EXAMPLES_DIR, "01-iss-zarya", "iss.tle"), "utf-8");
    const noaa = fs.readFileSync(path.join(EXAMPLES_DIR, "02-noaa19", "noaa19.3le"), "utf-8");

    const issDiags = lintTle(iss);
    assert.equal(
      issDiags.length,
      0,
      `Expected 0 diagnostics in iss.tle, got: ${issDiags.map((d) => `${d.id}: ${d.message}`).join("; ")}`,
    );

    const noaaDiags = lintTle(noaa);
    assert.equal(
      noaaDiags.length,
      0,
      `Expected 0 diagnostics in noaa19.3le, got: ${noaaDiags.map((d) => `${d.id}: ${d.message}`).join("; ")}`,
    );
  });

  it("detects syntax errors (TLE1001) and invalid 69-column lengths (TLE1002)", () => {
    const incomplete = "ISS (ZARYA)\n1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9009\n";
    const diags1 = lintTle(incomplete);
    assert.ok(diags1.some((d) => d.id === TleErrorCode.SYNTAX_ERROR.id));

    const shortLine =
      "1 25544U 98067A   24001.5\n2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537\n";
    const diags2 = lintTle(shortLine);
    assert.ok(diags2.some((d) => d.id === TleErrorCode.INVALID_LINE_LENGTH.id));
  });

  it("detects checksum mismatches (TLE3001), catalog mismatches (TLE2002), and duplicate entries (TLE2001)", () => {
    const badChecksum = [
      "ISS BAD CHECKSUM",
      "1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9005",
      "2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563532",
    ].join("\n");
    const diagsChecksum = lintTle(badChecksum);
    assert.equal(diagsChecksum.filter((d) => d.id === TleErrorCode.CHECKSUM_MISMATCH.id).length, 2);

    const catMismatch = [
      "1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9009",
      "2 33591  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537",
    ].join("\n");
    const diagsMismatch = lintTle(catMismatch);
    assert.ok(diagsMismatch.some((d) => d.id === TleErrorCode.CATALOG_NUMBER_MISMATCH.id));

    const duplicate = [
      "ISS COPY 1",
      "1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9009",
      "2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537",
      "ISS COPY 2",
      "1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9009",
      "2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537",
    ].join("\n");
    const diagsDup = lintTle(duplicate);
    assert.ok(diagsDup.some((d) => d.id === TleErrorCode.DUPLICATE_CATALOG_ENTRY.id));
  });

  it("detects out-of-range orbital elements (TLE3002) and regime/ephemeris warnings (TLE4001/TLE4002)", () => {
    const outOfRangeAndWarn = [
      "HIGH ECCENTRICITY TEST",
      "1 40001U 14001A   24001.50000000  .00000000  00000-0  00000-0 2  0005",
      "2 40001 195.0000 247.4627 3500000 130.5360 325.0288 02.00000000000010",
    ].join("\n");
    const diags = lintTle(outOfRangeAndWarn);
    assert.ok(diags.some((d) => d.id === TleErrorCode.ELEMENT_OUT_OF_RANGE.id));
    assert.ok(diags.some((d) => d.id === TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.id && d.severity === "warning"));
    assert.ok(diags.some((d) => d.id === TleErrorCode.LEGACY_EPHEMERIS_TYPE.id && d.severity === "warning"));
  });
});
