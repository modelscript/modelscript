// SPDX-License-Identifier: AGPL-3.0-or-later
// Locale-aware number and currency formatter (`@modelscript/std/i18n/format`).
import { floor, isInf, isNaN } from "@modelscript/std/core/math";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { Locale } from "./locale";

function cstr(ptr: u8*): String {
  return String.fromCString(ptr as usize);
}

function writeGroupedU64(buf: ByteBuffer, value: u64, thousandsSep: String): void {
  let tmp = new ByteBuffer(24);
  tmp.writeDecimalU64(value);
  let n = tmp.len;
  for (let i: isize = 0; i < n; i += 1) {
    let remaining = n - i;
    if (i > 0 && remaining % 3 == 0 && thousandsSep.len > 0) {
      buf.writeView(thousandsSep);
    }
    unsafe {
      buf.writeByte(tmp.data[i] as i32);
    }
  }
}

function writePaddedU64(buf: ByteBuffer, value: u64, width: i32): void {
  let tmp = new ByteBuffer(24);
  tmp.writeDecimalU64(value);
  let pad = (width as isize) - tmp.len;
  for (let i: isize = 0; i < pad; i += 1) {
    buf.writeByte(48);
  }
  buf.writeView(tmp.toView());
}

function usesCommaDecimal(lang: String): bool {
  return lang.equals(cstr("de" as u8*)) ||
    lang.equals(cstr("fr" as u8*)) ||
    lang.equals(cstr("es" as u8*)) ||
    lang.equals(cstr("it" as u8*)) ||
    lang.equals(cstr("nl" as u8*)) ||
    lang.equals(cstr("pt" as u8*)) ||
    lang.equals(cstr("pl" as u8*)) ||
    lang.equals(cstr("ru" as u8*)) ||
    lang.equals(cstr("sv" as u8*));
}

export class NumberFormatter {
  locale: Locale;
  decimals: i32;
  currency: String;
  thousandsSep: String;
  decimalSep: String;
  currencyPrefix: bool;

  constructor(locale: Locale) {
    this.locale = locale;
    this.decimals = 2;
    this.currency = String.new(0, 0);
    if (locale.language.equals(cstr("de" as u8*)) && locale.region.equals(cstr("CH" as u8*))) {
      this.thousandsSep = cstr("'" as u8*);
      this.decimalSep = cstr("." as u8*);
      this.currencyPrefix = true;
    } else if (locale.language.equals(cstr("fr" as u8*))) {
      this.thousandsSep = cstr(" " as u8*);
      this.decimalSep = cstr("," as u8*);
      this.currencyPrefix = false;
    } else if (usesCommaDecimal(locale.language)) {
      this.thousandsSep = cstr("." as u8*);
      this.decimalSep = cstr("," as u8*);
      this.currencyPrefix = false;
    } else {
      this.thousandsSep = cstr("," as u8*);
      this.decimalSep = cstr("." as u8*);
      this.currencyPrefix = true;
    }
  }

  withDecimals(n: i32): NumberFormatter {
    let d = n;
    if (d < 0) d = 0;
    if (d > 12) d = 12;
    this.decimals = d;
    return this;
  }

  withCurrency(symbol: String): NumberFormatter {
    this.currency = symbol;
    return this;
  }

  private writePrefix(buf: ByteBuffer, neg: bool): void {
    if (neg) buf.writeByte(45);
    if (this.currency.len > 0 && this.currencyPrefix) {
      buf.writeView(this.currency);
    }
  }

  private writeSuffix(buf: ByteBuffer): void {
    if (this.currency.len > 0 && !this.currencyPrefix) {
      buf.writeByte(32);
      buf.writeView(this.currency);
    }
  }

  formatInt(value: i64): String {
    let buf = new ByteBuffer(40);
    let neg = value < (0 as i64);
    let mag: u64 = ((0u64) - (value as u64)) if neg else (value as u64);
    this.writePrefix(buf, neg);
    writeGroupedU64(buf, mag, this.thousandsSep);
    this.writeSuffix(buf);
    return buf.toView();
  }

  format(value: f64): String {
    if (isNaN(value)) return cstr("NaN" as u8*);
    if (isInf(value)) {
      return cstr("-Inf" as u8*) if value < 0.0 else cstr("Inf" as u8*);
    }

    let neg = value < 0.0;
    let absVal = -value if neg else value;

    // Fallback for magnitudes exceeding u64 range.
    if (absVal >= 18446744073709551616.0) {
      let fb = new ByteBuffer(48);
      this.writePrefix(fb, neg);
      fb.writeDecimalF64(absVal, this.decimals);
      this.writeSuffix(fb);
      return fb.toView();
    }

    let scaleU: u64 = 1u64;
    let scaleF = 1.0;
    for (let i: i32 = 0; i < this.decimals; i += 1) {
      scaleU = scaleU * 10u64;
      scaleF = scaleF * 10.0;
    }

    let intPartF = floor(absVal);
    let fracPartF = (absVal - intPartF) * scaleF + 0.5;
    let fracU = floor(fracPartF) as u64;
    if (fracU >= scaleU) {
      fracU = fracU - scaleU;
      intPartF = intPartF + 1.0;
    }
    let intU = intPartF as u64;

    let buf = new ByteBuffer(48);
    this.writePrefix(buf, neg);
    writeGroupedU64(buf, intU, this.thousandsSep);
    if (this.decimals > 0) {
      buf.writeView(this.decimalSep);
      writePaddedU64(buf, fracU, this.decimals);
    }
    this.writeSuffix(buf);
    return buf.toView();
  }
}
