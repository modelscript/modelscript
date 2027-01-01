// SPDX-License-Identifier: AGPL-3.0-or-later
// Locale-aware number and currency formatter (`@modelscript/std/i18n/format`).
import { floor, isInf, isNaN } from "@modelscript/std/core/math";
import { Currency, Money, currencyCode, currencyMinorUnits } from "@modelscript/std/core/money";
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
    lang.equals(cstr("sv" as u8*)) ||
    lang.equals(cstr("tr" as u8*));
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

function pow10U64(exp: i32): u64 {
  let r: u64 = 1u64;
  for (let i: i32 = 0; i < exp; i += 1) {
    r = r * 10u64;
  }
  return r;
}

// Converts ASCII digits `'0'..'9'` into Eastern Arabic-Indic digits `٠١٢٣٤٥٦٧٨٩`
// (UTF-8 bytes `0xD9 0xA0..0xA9`), preserving all other bytes unchanged.
export function toArabicIndicDigits(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  let buf = new ByteBuffer(s.len * 2);
  for (let i: isize = 0; i < s.len; i += 1) {
    let b: i32 = 0;
    unsafe {
      b = s.data[i] as i32;
    }
    if (b >= 48 && b <= 57) {
      buf.writeByte(0xD9);
      buf.writeByte(0xA0 + (b - 48));
    } else {
      buf.writeByte(b);
    }
  }
  return buf.toView();
}

function localizedCurrencyLabel(c: Currency, isAr: bool): String {
  switch (c) {
    Currency.TRY => { return cstr("₺" as u8*); }
    Currency.USD => { return cstr("$" as u8*); }
    Currency.EUR => { return cstr("€" as u8*); }
    Currency.SAR => { return cstr("ر.س" as u8*) if isAr else cstr("SAR" as u8*); }
    Currency.AED => { return cstr("د.إ" as u8*) if isAr else cstr("AED" as u8*); }
    Currency.JOD => { return cstr("د.أ" as u8*) if isAr else cstr("JOD" as u8*); }
    Currency.SYP => { return cstr("ل.س" as u8*) if isAr else cstr("SYP" as u8*); }
  }
  return currencyCode(c);
}

// Zero-float exact `i64` minor-unit localized currency formatter.
export function formatMoney(m: Money, locale: Locale, useArabicDigits: bool = false): String {
  let decimals = currencyMinorUnits(m.currency);
  let scale = pow10U64(decimals);
  let neg = m.minorUnits < (0 as i64);
  let mag: u64 = ((0u64) - (m.minorUnits as u64)) if neg else (m.minorUnits as u64);
  let majorPart = mag / scale;
  let minorPart = mag % scale;

  let isAr = locale.language.equals(cstr("ar" as u8*));
  let thousandsSep = cstr("," as u8*);
  let decimalSep = cstr("." as u8*);
  let localePrefersPrefix = true;

  if (locale.language.equals(cstr("de" as u8*)) && locale.region.equals(cstr("CH" as u8*))) {
    thousandsSep = cstr("'" as u8*);
    decimalSep = cstr("." as u8*);
    localePrefersPrefix = true;
  } else if (locale.language.equals(cstr("fr" as u8*))) {
    thousandsSep = cstr(" " as u8*);
    decimalSep = cstr("," as u8*);
    localePrefersPrefix = false;
  } else if (usesCommaDecimal(locale.language)) {
    thousandsSep = cstr("." as u8*);
    decimalSep = cstr("," as u8*);
    localePrefersPrefix = false;
  } else if (isAr) {
    thousandsSep = cstr("," as u8*);
    decimalSep = cstr("." as u8*);
    localePrefersPrefix = false;
  }

  let symbol = localizedCurrencyLabel(m.currency, isAr);
  let isPrefixCurrency = (m.currency == Currency.USD || m.currency == Currency.EUR) && localePrefersPrefix;

  let buf = new ByteBuffer(48);
  if (neg) buf.writeByte(45); // '-'
  if (isPrefixCurrency) {
    buf.writeView(symbol);
  }
  writeGroupedU64(buf, majorPart, thousandsSep);
  if (decimals > 0) {
    buf.writeView(decimalSep);
    writePaddedU64(buf, minorPart, decimals);
  }
  if (!isPrefixCurrency) {
    buf.writeByte(32); // ' '
    buf.writeView(symbol);
  }

  let formatted = buf.toView();
  if (useArabicDigits) {
    return toArabicIndicDigits(formatted);
  }
  return formatted;
}

function gregorianMonthNameEn(month: i32): String {
  switch (month) {
    case 1: return cstr("January" as u8*);
    case 2: return cstr("February" as u8*);
    case 3: return cstr("March" as u8*);
    case 4: return cstr("April" as u8*);
    case 5: return cstr("May" as u8*);
    case 6: return cstr("June" as u8*);
    case 7: return cstr("July" as u8*);
    case 8: return cstr("August" as u8*);
    case 9: return cstr("September" as u8*);
    case 10: return cstr("October" as u8*);
    case 11: return cstr("November" as u8*);
    case 12: return cstr("December" as u8*);
    default: return String.new(0, 0);
  }
}

function gregorianMonthNameTr(month: i32): String {
  switch (month) {
    case 1: return cstr("Ocak" as u8*);
    case 2: return cstr("Şubat" as u8*);
    case 3: return cstr("Mart" as u8*);
    case 4: return cstr("Nisan" as u8*);
    case 5: return cstr("Mayıs" as u8*);
    case 6: return cstr("Haziran" as u8*);
    case 7: return cstr("Temmuz" as u8*);
    case 8: return cstr("Ağustos" as u8*);
    case 9: return cstr("Eylül" as u8*);
    case 10: return cstr("Ekim" as u8*);
    case 11: return cstr("Kasım" as u8*);
    case 12: return cstr("Aralık" as u8*);
    default: return String.new(0, 0);
  }
}

function gregorianMonthNameAr(month: i32): String {
  switch (month) {
    case 1: return cstr("يناير" as u8*);
    case 2: return cstr("فبراير" as u8*);
    case 3: return cstr("مارس" as u8*);
    case 4: return cstr("أبريل" as u8*);
    case 5: return cstr("مايو" as u8*);
    case 6: return cstr("يونيو" as u8*);
    case 7: return cstr("يوليو" as u8*);
    case 8: return cstr("أغسطس" as u8*);
    case 9: return cstr("سبتمبر" as u8*);
    case 10: return cstr("أكتوبر" as u8*);
    case 11: return cstr("نوفمبر" as u8*);
    case 12: return cstr("ديسمبر" as u8*);
    default: return String.new(0, 0);
  }
}

function hijriMonthEn(month: i32): String {
  switch (month) {
    case 1: return cstr("Muharram" as u8*);
    case 2: return cstr("Safar" as u8*);
    case 3: return cstr("Rabi' al-Awwal" as u8*);
    case 4: return cstr("Rabi' al-Thani" as u8*);
    case 5: return cstr("Jumada al-Ula" as u8*);
    case 6: return cstr("Jumada al-Thani" as u8*);
    case 7: return cstr("Rajab" as u8*);
    case 8: return cstr("Sha'ban" as u8*);
    case 9: return cstr("Ramadan" as u8*);
    case 10: return cstr("Shawwal" as u8*);
    case 11: return cstr("Dhu al-Qi'dah" as u8*);
    case 12: return cstr("Dhu al-Hijjah" as u8*);
    default: return String.new(0, 0);
  }
}

function hijriMonthTr(month: i32): String {
  switch (month) {
    case 1: return cstr("Muharrem" as u8*);
    case 2: return cstr("Safer" as u8*);
    case 3: return cstr("Rebiülevvel" as u8*);
    case 4: return cstr("Rebiülahir" as u8*);
    case 5: return cstr("Cemaziyelevvel" as u8*);
    case 6: return cstr("Cemaziyelahir" as u8*);
    case 7: return cstr("Recep" as u8*);
    case 8: return cstr("Şaban" as u8*);
    case 9: return cstr("Ramazan" as u8*);
    case 10: return cstr("Şevval" as u8*);
    case 11: return cstr("Zilkade" as u8*);
    case 12: return cstr("Zilhicce" as u8*);
    default: return String.new(0, 0);
  }
}

function hijriMonthAr(month: i32): String {
  switch (month) {
    case 1: return cstr("محرم" as u8*);
    case 2: return cstr("صفر" as u8*);
    case 3: return cstr("ربيع الأول" as u8*);
    case 4: return cstr("ربيع الثاني" as u8*);
    case 5: return cstr("جمادى الأولى" as u8*);
    case 6: return cstr("جمادى الآخرة" as u8*);
    case 7: return cstr("رجب" as u8*);
    case 8: return cstr("شعبان" as u8*);
    case 9: return cstr("رمضان" as u8*);
    case 10: return cstr("شوال" as u8*);
    case 11: return cstr("ذو القعدة" as u8*);
    case 12: return cstr("ذو الحجة" as u8*);
    default: return String.new(0, 0);
  }
}

export function formatGregorianDate(year: i32, month: i32, day: i32, locale: Locale): String {
  let buf = new ByteBuffer(40);
  if (locale.language.equals(cstr("ar" as u8*))) {
    buf.writeDecimalI32(day);
    buf.writeByte(32);
    buf.writeView(gregorianMonthNameAr(month));
    buf.writeByte(32);
    buf.writeDecimalI32(year);
    return buf.toView();
  }
  if (locale.language.equals(cstr("tr" as u8*))) {
    buf.writeDecimalI32(day);
    buf.writeByte(32);
    buf.writeView(gregorianMonthNameTr(month));
    buf.writeByte(32);
    buf.writeDecimalI32(year);
    return buf.toView();
  }
  buf.writeView(gregorianMonthNameEn(month));
  buf.writeByte(32);
  buf.writeDecimalI32(day);
  buf.writeView(cstr(", " as u8*));
  buf.writeDecimalI32(year);
  return buf.toView();
}

export function formatHijriDate(year: i32, month: i32, day: i32, locale: Locale): String {
  let buf = new ByteBuffer(48);
  if (locale.language.equals(cstr("ar" as u8*))) {
    buf.writeDecimalI32(day);
    buf.writeByte(32);
    buf.writeView(hijriMonthAr(month));
    buf.writeByte(32);
    buf.writeDecimalI32(year);
    buf.writeView(cstr(" هـ" as u8*));
    return buf.toView();
  }
  if (locale.language.equals(cstr("tr" as u8*))) {
    buf.writeDecimalI32(day);
    buf.writeByte(32);
    buf.writeView(hijriMonthTr(month));
    buf.writeByte(32);
    buf.writeDecimalI32(year);
    return buf.toView();
  }
  buf.writeView(hijriMonthEn(month));
  buf.writeByte(32);
  buf.writeDecimalI32(day);
  buf.writeView(cstr(", " as u8*));
  buf.writeDecimalI32(year);
  return buf.toView();
}
