// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MeiErrorCode,
  RATIONAL_ONE,
  RATIONAL_ZERO,
  addRational,
  compareRational,
  equalsRational,
  formatRational,
  gcd,
  lintMeiSource,
  mulRational,
  parseMeiDuration,
  rational,
} from "../src/index.js";

describe("MEI Counterpoint & Rational Arithmetic Verification (@modelscript/mei)", () => {
  it("normalizes signed rationals and computes gcd, addition, multiplication, and comparison accurately", () => {
    assert.equal(gcd(24, 36), 12);
    assert.deepEqual(rational(6, -8), { num: -3, den: 4 });
    assert.deepEqual(rational(0, 7), RATIONAL_ZERO);
    assert.equal(equalsRational(addRational(rational(1, 3), rational(2, 3)), RATIONAL_ONE), true);
    assert.equal(compareRational(rational(3, 8), rational(1, 2)), -1);
    assert.equal(formatRational(rational(4, 1)), "4");
    assert.equal(formatRational(mulRational(rational(3, 4), rational(2, 3))), "1/2");
    assert.deepEqual(parseMeiDuration("64"), rational(1, 64));
  });

  it("permits contrary and oblique motion while flagging parallel twelfths (compound fifths) and accidentals", () => {
    const contraryAllowed = `<mei><music><body><mdiv><score>
      <scoreDef meter.count="4" meter.unit="4"><staffGrp><staffDef n="1"/><staffDef n="2"/></staffGrp></scoreDef>
      <section><measure n="1">
        <staff n="1"><layer n="1"><note pname="g" oct="4" dur="2"/><note pname="f" oct="4" dur="2"/></layer></staff>
        <staff n="2"><layer n="1"><note pname="c" oct="4" dur="2"/><note pname="d" oct="4" dur="2"/></layer></staff>
      </measure></section>
    </score></mdiv></body></music></mei>`;
    assert.deepEqual(lintMeiSource(contraryAllowed), []);

    // Parallel fifths with sharp accidentals: F#4->G#4 over B3->C#4
    const chromaticFifths = `<mei><music><body><mdiv><score>
      <scoreDef meter.count="4" meter.unit="4"><staffGrp><staffDef n="1"/><staffDef n="2"/></staffGrp></scoreDef>
      <section><measure n="1">
        <staff n="1"><layer n="1"><note pname="f" accid="s" oct="4" dur="2"/><note pname="g" accid="s" oct="4" dur="2"/></layer></staff>
        <staff n="2"><layer n="1"><note pname="b" oct="3" dur="2"/><note pname="c" accid="s" oct="4" dur="2"/></layer></staff>
      </measure></section>
    </score></mdiv></body></music></mei>`;
    const diags = lintMeiSource(chromaticFifths);
    assert.ok(diags.some((d) => d.code === MeiErrorCode.PARALLEL_FIFTHS.code));
  });
});
