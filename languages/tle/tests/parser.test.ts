// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { computeTleChecksum, parseImpliedDecimalExponent, parseTle } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/tle — Cleanroom NORAD TLE Parser", () => {
  it("parses 01-iss-zarya/iss.tle with valid checksums and Keplerian elements", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-iss-zarya", "iss.tle"), "utf-8");
    const program = parseTle(source, "iss.tle");

    assert.equal(program.parseDiagnostics.length, 0, "Expected zero parse diagnostics");
    assert.equal(program.records.length, 1);

    const iss = program.records[0];
    assert.ok(iss);
    assert.equal(iss.name, "ISS (ZARYA)");
    assert.equal(iss.hasNameLine, true);
    assert.equal(iss.catalogNumber, 25544);
    assert.equal(iss.line1.classification, "U");
    assert.equal(iss.line1.intlDesignator, "98067A");
    assert.equal(iss.line1.epochFullYear, 2024);
    assert.equal(iss.line1.epochDay, 1.5);
    assert.ok(Math.abs(iss.line1.bstar - 0.0001027) < 1e-10);
    assert.equal(iss.line1.checksumValid, true);
    assert.equal(iss.line2.checksumValid, true);

    assert.ok(Math.abs(iss.line2.inclination - 51.6416) < 1e-6);
    assert.ok(Math.abs(iss.line2.raan - 247.4627) < 1e-6);
    assert.ok(Math.abs(iss.line2.eccentricity - 0.0006703) < 1e-9);
    assert.ok(Math.abs(iss.line2.argPerigee - 130.536) < 1e-6);
    assert.ok(Math.abs(iss.line2.meanAnomaly - 325.0288) < 1e-6);
    assert.ok(Math.abs(iss.line2.meanMotion - 15.72125391) < 1e-9);
    assert.equal(iss.line2.revolutionNumber, 56353);
    assert.ok(iss.derived.semiMajorAxisKm > 6600 && iss.derived.semiMajorAxisKm < 6900);
    assert.ok(iss.derived.orbitalPeriodSec > 5300 && iss.derived.orbitalPeriodSec < 5700);
  });

  it("parses 02-noaa19/noaa19.3le sun-synchronous polar orbit elements", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-noaa19", "noaa19.3le"), "utf-8");
    const program = parseTle(source, "noaa19.3le");

    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.records.length, 1);

    const noaa = program.records[0];
    assert.ok(noaa);
    assert.equal(noaa.name, "NOAA 19");
    assert.equal(noaa.catalogNumber, 33591);
    assert.equal(noaa.line1.checksumValid, true);
    assert.equal(noaa.line2.checksumValid, true);
    assert.ok(Math.abs(noaa.line2.inclination - 99.185) < 1e-6);
    assert.ok(Math.abs(noaa.line2.eccentricity - 0.00142) < 1e-9);
    assert.ok(Math.abs(noaa.line2.meanMotion - 14.1245) < 1e-9);
  });

  it("parses 2-line TLE blocks without Line 0 and handles comments", () => {
    const twoLine = [
      "# Pure 2-line NORAD TLE",
      "1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9009",
      "2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537",
    ].join("\n");

    const program = parseTle(twoLine, "raw.tle");
    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.comments.length, 1);
    assert.equal(program.records.length, 1);
    assert.equal(program.records[0]?.hasNameLine, false);
    assert.equal(program.records[0]?.name, "NORAD 25544");
    assert.equal(computeTleChecksum("1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9009"), 9);
    assert.ok(Math.abs((parseImpliedDecimalExponent("-11606-4") ?? 0) - -0.11606e-4) < 1e-12);
  });
});
