// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseIdl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/idl — Parser", () => {
  it("parses 01-blackbody-planck/planck.pro procedure, scientific constants, and comments", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-blackbody-planck/planck.pro"), "utf-8");
    const prog = parseIdl(src, "planck.pro");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.title, "IDL Planck Blackbody Curve");
    assert.equal(prog.comments.length, 1);
    assert.equal(prog.routineOrder.length, 1);

    const planck = prog.routines.get("planck_spectrum");
    assert.ok(planck);
    assert.equal(planck.kind, "pro");
    assert.equal(planck.closed, true);
    assert.deepEqual(planck.params, ["temp", "lambda_um", "rad"]);
    assert.equal(planck.body.length, 5);

    const hVar = prog.variables.get("h");
    assert.ok(hVar);
    assert.equal(hVar.numericValue, 6.626e-34);
    assert.ok(prog.variables.has("rad"));
  });

  it("parses 02-ndvi-grid/ndvi.idl function and RETURN statement", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-ndvi-grid/ndvi.idl"), "utf-8");
    const prog = parseIdl(src, "ndvi.idl");

    assert.equal(prog.parseDiagnostics.length, 0);
    const fn = prog.routines.get("compute_ndvi");
    assert.ok(fn);
    assert.equal(fn.kind, "function");
    assert.equal(fn.closed, true);
    assert.deepEqual(fn.params, ["red", "nir"]);
    assert.equal(fn.body.length, 3);
    assert.equal(fn.body[2]?.kind, "return");
    assert.ok(prog.variables.has("denom"));
    assert.ok(prog.variables.has("ndvi"));
  });

  it("parses COMMON, FOR/ENDFOR, IF/ENDIF, WHILE/ENDWHILE, arrays, PLOT, and unclosed blocks", () => {
    const src = [
      "; Astronomy grid driver",
      "PRO sky_scan, n_pts",
      "  COMMON astro_cfg, zero_pt",
      "  wave = FINDGEN(64)",
      "  flux = FLTARR(64, 4)",
      "  acc = DBLARR(8)",
      "  FOR i = 0, n_pts - 1 DO BEGIN",
      "    IF wave[i] GT zero_pt THEN BEGIN",
      "      flux[i, 0] = wave[i] * 1.5",
      "    ENDIF ELSE BEGIN",
      "      flux[i, 0] = 0.0",
      "    ENDELSE",
      "  ENDFOR",
      "  WHILE acc[0] LT 10.0 DO BEGIN",
      "    acc[0] = acc[0] + 1.0",
      "  ENDWHILE",
      "  PLOT, wave, acc, /YLOG, XTITLE='Wavelength'",
      "END",
      "PRO unclosed_proc, x",
      "  y = x + 1",
    ].join("\n");

    const prog = parseIdl(src, "sky_scan.pro");
    assert.equal(prog.commons.length, 1);
    assert.equal(prog.commons[0]?.blockName, "astro_cfg");
    assert.deepEqual(prog.commons[0]?.variables, ["zero_pt"]);

    const waveArr = prog.arrays.get("wave");
    assert.ok(waveArr);
    assert.equal(waveArr.constructorName, "FINDGEN");
    assert.deepEqual(waveArr.dims, [64]);

    const fluxArr = prog.arrays.get("flux");
    assert.ok(fluxArr);
    assert.equal(fluxArr.constructorName, "FLTARR");
    assert.deepEqual(fluxArr.dims, [64, 4]);

    const accArr = prog.arrays.get("acc");
    assert.ok(accArr);
    assert.equal(accArr.constructorName, "DBLARR");
    assert.equal(accArr.elementType, "double");

    assert.ok(prog.parseDiagnostics.some((d) => d.code === "IDL1002"));
  });
});
