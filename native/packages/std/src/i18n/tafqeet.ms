// SPDX-License-Identifier: AGPL-3.0-or-later
// Number-to-words (`Tafqeet`) and currency amount-in-words for Arabic, Turkish, and English
// (`@modelscript/std/i18n/tafqeet`). Zero floating-point arithmetic.
import { Currency, Money, currencyCode, currencyMinorUnits } from "@modelscript/std/core/money";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function cstr(ptr: u8*): String {
  return String.fromCString(ptr as usize);
}

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function primaryLangLower(lang: String): String {
  let trimmed = lang.trim();
  let end: isize = 0;
  while (end < trimmed.len) {
    let b = strByteAt(trimmed, end);
    if (b == 45u8 || b == 95u8) break;
    end += 1;
  }
  let buf = new ByteBuffer(end);
  for (let i: isize = 0; i < end; i += 1) {
    let c = strByteAt(trimmed, i) as i32;
    buf.writeByte((c + 32) if (c >= 65 && c <= 90) else c);
  }
  return buf.toView();
}

function appendSpaceIfNeeded(buf: ByteBuffer): void {
  if (buf.len > 0) buf.writeByte(32);
}

function appendArConj(buf: ByteBuffer): void {
  if (buf.len > 0) {
    buf.writeByte(32);
    buf.writeView(cstr("و" as u8*));
  }
}

function pow10U64(exp: i32): u64 {
  let r: u64 = 1u64;
  for (let i: i32 = 0; i < exp; i += 1) {
    r = r * 10u64;
  }
  return r;
}

// ---------- English ----------

function enUnder20(n: i32): String {
  switch (n) {
    case 0: return cstr("zero" as u8*);
    case 1: return cstr("one" as u8*);
    case 2: return cstr("two" as u8*);
    case 3: return cstr("three" as u8*);
    case 4: return cstr("four" as u8*);
    case 5: return cstr("five" as u8*);
    case 6: return cstr("six" as u8*);
    case 7: return cstr("seven" as u8*);
    case 8: return cstr("eight" as u8*);
    case 9: return cstr("nine" as u8*);
    case 10: return cstr("ten" as u8*);
    case 11: return cstr("eleven" as u8*);
    case 12: return cstr("twelve" as u8*);
    case 13: return cstr("thirteen" as u8*);
    case 14: return cstr("fourteen" as u8*);
    case 15: return cstr("fifteen" as u8*);
    case 16: return cstr("sixteen" as u8*);
    case 17: return cstr("seventeen" as u8*);
    case 18: return cstr("eighteen" as u8*);
    case 19: return cstr("nineteen" as u8*);
    default: return String.new(0, 0);
  }
}

function enTens(t: i32): String {
  switch (t) {
    case 2: return cstr("twenty" as u8*);
    case 3: return cstr("thirty" as u8*);
    case 4: return cstr("forty" as u8*);
    case 5: return cstr("fifty" as u8*);
    case 6: return cstr("sixty" as u8*);
    case 7: return cstr("seventy" as u8*);
    case 8: return cstr("eighty" as u8*);
    case 9: return cstr("ninety" as u8*);
    default: return String.new(0, 0);
  }
}

function writeEnUnder1000(buf: ByteBuffer, n: i32): void {
  let h = n / 100;
  let rem = n % 100;
  if (h > 0) {
    appendSpaceIfNeeded(buf);
    buf.writeView(enUnder20(h));
    buf.writeView(cstr(" hundred" as u8*));
  }
  if (rem > 0) {
    appendSpaceIfNeeded(buf);
    if (rem < 20) {
      buf.writeView(enUnder20(rem));
    } else {
      let t = rem / 10;
      let o = rem % 10;
      buf.writeView(enTens(t));
      if (o > 0) {
        buf.writeByte(45); // '-'
        buf.writeView(enUnder20(o));
      }
    }
  }
}

function writeEnU64(buf: ByteBuffer, mag: u64): void {
  if (mag == 0u64) {
    buf.writeView(cstr("zero" as u8*));
    return;
  }
  let trillions = (mag / 1000000000000u64) as i32;
  let billions = ((mag / 1000000000u64) % 1000u64) as i32;
  let millions = ((mag / 1000000u64) % 1000u64) as i32;
  let thousands = ((mag / 1000u64) % 1000u64) as i32;
  let ones = (mag % 1000u64) as i32;

  if (trillions > 0) {
    writeEnUnder1000(buf, trillions);
    buf.writeView(cstr(" trillion" as u8*));
  }
  if (billions > 0) {
    writeEnUnder1000(buf, billions);
    buf.writeView(cstr(" billion" as u8*));
  }
  if (millions > 0) {
    writeEnUnder1000(buf, millions);
    buf.writeView(cstr(" million" as u8*));
  }
  if (thousands > 0) {
    writeEnUnder1000(buf, thousands);
    buf.writeView(cstr(" thousand" as u8*));
  }
  if (ones > 0) {
    writeEnUnder1000(buf, ones);
  }
}

// ---------- Turkish ----------

function trOnes(n: i32): String {
  switch (n) {
    case 1: return cstr("bir" as u8*);
    case 2: return cstr("iki" as u8*);
    case 3: return cstr("üç" as u8*);
    case 4: return cstr("dört" as u8*);
    case 5: return cstr("beş" as u8*);
    case 6: return cstr("altı" as u8*);
    case 7: return cstr("yedi" as u8*);
    case 8: return cstr("sekiz" as u8*);
    case 9: return cstr("dokuz" as u8*);
    default: return String.new(0, 0);
  }
}

function trTens(t: i32): String {
  switch (t) {
    case 1: return cstr("on" as u8*);
    case 2: return cstr("yirmi" as u8*);
    case 3: return cstr("otuz" as u8*);
    case 4: return cstr("kırk" as u8*);
    case 5: return cstr("elli" as u8*);
    case 6: return cstr("altmış" as u8*);
    case 7: return cstr("yetmiş" as u8*);
    case 8: return cstr("seksen" as u8*);
    case 9: return cstr("doksan" as u8*);
    default: return String.new(0, 0);
  }
}

function writeTrUnder1000(buf: ByteBuffer, n: i32): void {
  let h = n / 100;
  let rem = n % 100;
  let t = rem / 10;
  let o = rem % 10;
  if (h > 0) {
    appendSpaceIfNeeded(buf);
    if (h == 1) {
      buf.writeView(cstr("yüz" as u8*));
    } else {
      buf.writeView(trOnes(h));
      buf.writeView(cstr(" yüz" as u8*));
    }
  }
  if (t > 0) {
    appendSpaceIfNeeded(buf);
    buf.writeView(trTens(t));
  }
  if (o > 0) {
    appendSpaceIfNeeded(buf);
    buf.writeView(trOnes(o));
  }
}

function writeTrU64(buf: ByteBuffer, mag: u64): void {
  if (mag == 0u64) {
    buf.writeView(cstr("sıfır" as u8*));
    return;
  }
  let trillions = (mag / 1000000000000u64) as i32;
  let billions = ((mag / 1000000000u64) % 1000u64) as i32;
  let millions = ((mag / 1000000u64) % 1000u64) as i32;
  let thousands = ((mag / 1000u64) % 1000u64) as i32;
  let ones = (mag % 1000u64) as i32;

  if (trillions > 0) {
    writeTrUnder1000(buf, trillions);
    buf.writeView(cstr(" trilyon" as u8*));
  }
  if (billions > 0) {
    writeTrUnder1000(buf, billions);
    buf.writeView(cstr(" milyar" as u8*));
  }
  if (millions > 0) {
    writeTrUnder1000(buf, millions);
    buf.writeView(cstr(" milyon" as u8*));
  }
  if (thousands > 0) {
    if (thousands == 1) {
      appendSpaceIfNeeded(buf);
      buf.writeView(cstr("bin" as u8*));
    } else {
      writeTrUnder1000(buf, thousands);
      buf.writeView(cstr(" bin" as u8*));
    }
  }
  if (ones > 0) {
    writeTrUnder1000(buf, ones);
  }
}

// ---------- Arabic ----------

function arOnes(n: i32): String {
  switch (n) {
    case 1: return cstr("واحد" as u8*);
    case 2: return cstr("اثنان" as u8*);
    case 3: return cstr("ثلاثة" as u8*);
    case 4: return cstr("أربعة" as u8*);
    case 5: return cstr("خمسة" as u8*);
    case 6: return cstr("ستة" as u8*);
    case 7: return cstr("سبعة" as u8*);
    case 8: return cstr("ثمانية" as u8*);
    case 9: return cstr("تسعة" as u8*);
    default: return String.new(0, 0);
  }
}

function arTeens(n: i32): String {
  switch (n) {
    case 10: return cstr("عشرة" as u8*);
    case 11: return cstr("أحد عشر" as u8*);
    case 12: return cstr("اثنا عشر" as u8*);
    case 13: return cstr("ثلاثة عشر" as u8*);
    case 14: return cstr("أربعة عشر" as u8*);
    case 15: return cstr("خمسة عشر" as u8*);
    case 16: return cstr("ستة عشر" as u8*);
    case 17: return cstr("سبعة عشر" as u8*);
    case 18: return cstr("ثمانية عشر" as u8*);
    case 19: return cstr("تسعة عشر" as u8*);
    default: return String.new(0, 0);
  }
}

function arTens(t: i32): String {
  switch (t) {
    case 2: return cstr("عشرون" as u8*);
    case 3: return cstr("ثلاثون" as u8*);
    case 4: return cstr("أربعون" as u8*);
    case 5: return cstr("خمسون" as u8*);
    case 6: return cstr("ستون" as u8*);
    case 7: return cstr("سبعون" as u8*);
    case 8: return cstr("ثمانون" as u8*);
    case 9: return cstr("تسعون" as u8*);
    default: return String.new(0, 0);
  }
}

function arHundreds(h: i32): String {
  switch (h) {
    case 1: return cstr("مئة" as u8*);
    case 2: return cstr("مئتان" as u8*);
    case 3: return cstr("ثلاثمئة" as u8*);
    case 4: return cstr("أربعمئة" as u8*);
    case 5: return cstr("خمسمئة" as u8*);
    case 6: return cstr("ستمئة" as u8*);
    case 7: return cstr("سبعمئة" as u8*);
    case 8: return cstr("ثمانمئة" as u8*);
    case 9: return cstr("تسعمئة" as u8*);
    default: return String.new(0, 0);
  }
}

function writeArUnder1000(buf: ByteBuffer, n: i32): void {
  let h = n / 100;
  let rem = n % 100;
  if (h > 0) {
    appendArConj(buf);
    buf.writeView(arHundreds(h));
  }
  if (rem > 0) {
    if (rem < 10) {
      appendArConj(buf);
      buf.writeView(arOnes(rem));
    } else if (rem < 20) {
      appendArConj(buf);
      buf.writeView(arTeens(rem));
    } else {
      let t = rem / 10;
      let o = rem % 10;
      if (o > 0) {
        appendArConj(buf);
        buf.writeView(arOnes(o));
      }
      appendArConj(buf);
      buf.writeView(arTens(t));
    }
  }
}

function writeArScaleGroup(
  buf: ByteBuffer,
  val: i32,
  singular: u8*,
  dual: u8*,
  plural: u8*,
  accusative: u8*,
): void {
  if (val <= 0) return;
  if (val == 1) {
    appendArConj(buf);
    buf.writeView(cstr(singular));
  } else if (val == 2) {
    appendArConj(buf);
    buf.writeView(cstr(dual));
  } else if (val >= 3 && val <= 10) {
    writeArUnder1000(buf, val);
    buf.writeByte(32);
    buf.writeView(cstr(plural));
  } else {
    writeArUnder1000(buf, val);
    buf.writeByte(32);
    buf.writeView(cstr(accusative));
  }
}

function writeArU64(buf: ByteBuffer, mag: u64): void {
  if (mag == 0u64) {
    buf.writeView(cstr("صفر" as u8*));
    return;
  }
  let trillions = (mag / 1000000000000u64) as i32;
  let billions = ((mag / 1000000000u64) % 1000u64) as i32;
  let millions = ((mag / 1000000u64) % 1000u64) as i32;
  let thousands = ((mag / 1000u64) % 1000u64) as i32;
  let ones = (mag % 1000u64) as i32;

  writeArScaleGroup(buf, trillions, "تريليون" as u8*, "تريليونان" as u8*, "تريليونات" as u8*, "تريليون" as u8*);
  writeArScaleGroup(buf, billions, "مليار" as u8*, "ملياران" as u8*, "مليارات" as u8*, "مليار" as u8*);
  writeArScaleGroup(buf, millions, "مليون" as u8*, "مليونان" as u8*, "ملايين" as u8*, "مليون" as u8*);
  writeArScaleGroup(buf, thousands, "ألف" as u8*, "ألفان" as u8*, "آلاف" as u8*, "ألف" as u8*);
  if (ones > 0) {
    writeArUnder1000(buf, ones);
  }
}

// Converts an integer (`i64`, including negative numbers and up to trillions) into words
// in English (`"en"`), Turkish (`"tr"`), or Arabic (`"ar"`).
export function tafqeetInteger(n: i64, lang: String): String {
  let primary = primaryLangLower(lang);
  let neg = n < (0 as i64);
  let mag: u64 = ((0u64) - (n as u64)) if neg else (n as u64);
  let buf = new ByteBuffer(64);

  let magBuf = new ByteBuffer(64);
  if (primary.equals(cstr("ar" as u8*))) {
    if (neg) buf.writeView(cstr("سالب " as u8*));
    writeArU64(magBuf, mag);
    buf.writeView(magBuf.toView());
    return buf.toView();
  }
  if (primary.equals(cstr("tr" as u8*))) {
    if (neg) buf.writeView(cstr("eksi " as u8*));
    writeTrU64(magBuf, mag);
    buf.writeView(magBuf.toView());
    return buf.toView();
  }
  if (neg) buf.writeView(cstr("minus " as u8*));
  writeEnU64(magBuf, mag);
  buf.writeView(magBuf.toView());
  return buf.toView();
}

// ---------- Currency unit names for `tafqeetMoney` ----------

function enMajorUnit(c: Currency, singular: bool): String {
  switch (c) {
    Currency.SAR => { return cstr("Saudi Riyal" as u8*) if singular else cstr("Saudi Riyals" as u8*); }
    Currency.AED => { return cstr("UAE Dirham" as u8*) if singular else cstr("UAE Dirhams" as u8*); }
    Currency.JOD => { return cstr("Jordanian Dinar" as u8*) if singular else cstr("Jordanian Dinars" as u8*); }
    Currency.TRY => { return cstr("Turkish Lira" as u8*) if singular else cstr("Turkish Liras" as u8*); }
    Currency.USD => { return cstr("US Dollar" as u8*) if singular else cstr("US Dollars" as u8*); }
    Currency.EUR => { return cstr("Euro" as u8*) if singular else cstr("Euros" as u8*); }
    Currency.SYP => { return cstr("Syrian Pound" as u8*) if singular else cstr("Syrian Pounds" as u8*); }
  }
  return currencyCode(c);
}

function enMinorUnit(c: Currency, singular: bool): String {
  switch (c) {
    Currency.SAR => { return cstr("Halala" as u8*) if singular else cstr("Halalas" as u8*); }
    Currency.AED => { return cstr("Fils" as u8*); }
    Currency.JOD => { return cstr("Fils" as u8*); }
    Currency.TRY => { return cstr("Kurus" as u8*); }
    Currency.USD => { return cstr("Cent" as u8*) if singular else cstr("Cents" as u8*); }
    Currency.EUR => { return cstr("Cent" as u8*) if singular else cstr("Cents" as u8*); }
    Currency.SYP => { return cstr("Piastre" as u8*) if singular else cstr("Piastres" as u8*); }
  }
  return cstr("cents" as u8*);
}

function trMajorUnit(c: Currency): String {
  switch (c) {
    Currency.TRY => { return cstr("Türk Lirası" as u8*); }
    Currency.SAR => { return cstr("Suudi Riyali" as u8*); }
    Currency.AED => { return cstr("BAE Dirhemi" as u8*); }
    Currency.JOD => { return cstr("Ürdün Dinarı" as u8*); }
    Currency.USD => { return cstr("Amerikan Doları" as u8*); }
    Currency.EUR => { return cstr("Euro" as u8*); }
    Currency.SYP => { return cstr("Suriye Lirası" as u8*); }
  }
  return currencyCode(c);
}

function trMinorUnit(c: Currency): String {
  switch (c) {
    Currency.TRY => { return cstr("Kuruş" as u8*); }
    Currency.SAR => { return cstr("Helala" as u8*); }
    Currency.AED => { return cstr("Fils" as u8*); }
    Currency.JOD => { return cstr("Fils" as u8*); }
    Currency.USD => { return cstr("Sent" as u8*); }
    Currency.EUR => { return cstr("Sent" as u8*); }
    Currency.SYP => { return cstr("Kuruş" as u8*); }
  }
  return cstr("Kuruş" as u8*);
}

function arUnitForm(n: u64, singular: u8*, dual: u8*, plural: u8*, accusative: u8*): String {
  let mod100 = (n % 100u64) as i32;
  if (n == 1u64) return cstr(singular);
  if (n == 2u64) return cstr(dual);
  if (mod100 >= 3 && mod100 <= 10) return cstr(plural);
  if (mod100 >= 11 && mod100 <= 99) return cstr(accusative);
  return cstr(singular);
}

function arMajorUnit(c: Currency, n: u64): String {
  switch (c) {
    Currency.SAR => {
      return arUnitForm(n, "ريال سعودي" as u8*, "ريالان سعوديان" as u8*, "ريالات سعودية" as u8*, "ريالاً سعودياً" as u8*);
    }
    Currency.AED => {
      return arUnitForm(n, "درهم إماراتي" as u8*, "درهمان إماراتيان" as u8*, "دراهم إماراتية" as u8*, "درهماً إماراتياً" as u8*);
    }
    Currency.JOD => {
      return arUnitForm(n, "دينار أردني" as u8*, "ديناران أردنيان" as u8*, "دنانير أردنية" as u8*, "ديناراً أردنياً" as u8*);
    }
    Currency.TRY => {
      return arUnitForm(n, "ليرة تركية" as u8*, "ليرتان تركيتان" as u8*, "ليرات تركية" as u8*, "ليرة تركية" as u8*);
    }
    Currency.USD => {
      return arUnitForm(n, "دولار أمريكي" as u8*, "دولاران أمريكيان" as u8*, "دولارات أمريكية" as u8*, "دولاراً أمريكياً" as u8*);
    }
    Currency.EUR => {
      return arUnitForm(n, "يورو" as u8*, "يورو" as u8*, "يورو" as u8*, "يورو" as u8*);
    }
    Currency.SYP => {
      return arUnitForm(n, "ليرة سورية" as u8*, "ليرتان سوريتان" as u8*, "ليرات سورية" as u8*, "ليرة سورية" as u8*);
    }
  }
  return currencyCode(c);
}

function arMinorUnit(c: Currency, n: u64): String {
  switch (c) {
    Currency.SAR => {
      return arUnitForm(n, "هللة" as u8*, "هللتان" as u8*, "هللات" as u8*, "هللة" as u8*);
    }
    Currency.AED => {
      return arUnitForm(n, "فلس" as u8*, "فلسان" as u8*, "فلوس" as u8*, "فلساً" as u8*);
    }
    Currency.JOD => {
      return arUnitForm(n, "فلس" as u8*, "فلسان" as u8*, "فلوس" as u8*, "فلساً" as u8*);
    }
    Currency.TRY => {
      return arUnitForm(n, "قرش" as u8*, "قرشان" as u8*, "قروش" as u8*, "قرشاً" as u8*);
    }
    Currency.USD => {
      return arUnitForm(n, "سنت" as u8*, "سنتان" as u8*, "سنتات" as u8*, "سنتاً" as u8*);
    }
    Currency.EUR => {
      return arUnitForm(n, "سنت" as u8*, "سنتان" as u8*, "سنتات" as u8*, "سنتاً" as u8*);
    }
    Currency.SYP => {
      return arUnitForm(n, "قرش" as u8*, "قرشان" as u8*, "قروش" as u8*, "قرشاً" as u8*);
    }
  }
  return cstr("سنت" as u8*);
}

// Exact integer/minor-unit currency amount-in-words (`Tafqeet`) for Arabic, Turkish, and English.
export function tafqeetMoney(m: Money, lang: String): String {
  let primary = primaryLangLower(lang);
  let decimals = currencyMinorUnits(m.currency);
  let scale = pow10U64(decimals);
  let neg = m.minorUnits < (0 as i64);
  let mag: u64 = ((0u64) - (m.minorUnits as u64)) if neg else (m.minorUnits as u64);
  let majorPart = mag / scale;
  let minorPart = mag % scale;

  let buf = new ByteBuffer(128);

  if (primary.equals(cstr("ar" as u8*))) {
    buf.writeView(cstr("فقط " as u8*));
    if (neg) buf.writeView(cstr("سالب " as u8*));
    let majBuf = new ByteBuffer(64);
    writeArU64(majBuf, majorPart);
    buf.writeView(majBuf.toView());
    buf.writeByte(32);
    buf.writeView(arMajorUnit(m.currency, majorPart));
    if (decimals > 0 && minorPart > 0u64) {
      buf.writeView(cstr(" و" as u8*));
      let minBuf = new ByteBuffer(64);
      writeArU64(minBuf, minorPart);
      buf.writeView(minBuf.toView());
      buf.writeByte(32);
      buf.writeView(arMinorUnit(m.currency, minorPart));
    }
    buf.writeView(cstr(" لا غير" as u8*));
    return buf.toView();
  }

  if (primary.equals(cstr("tr" as u8*))) {
    buf.writeView(cstr("yalnız " as u8*));
    if (neg) buf.writeView(cstr("eksi " as u8*));
    let majBuf = new ByteBuffer(64);
    writeTrU64(majBuf, majorPart);
    buf.writeView(majBuf.toView());
    buf.writeByte(32);
    buf.writeView(trMajorUnit(m.currency));
    if (decimals > 0 && minorPart > 0u64) {
      buf.writeByte(32);
      let minBuf = new ByteBuffer(64);
      writeTrU64(minBuf, minorPart);
      buf.writeView(minBuf.toView());
      buf.writeByte(32);
      buf.writeView(trMinorUnit(m.currency));
    }
    return buf.toView();
  }

  // English default
  if (neg) buf.writeView(cstr("minus " as u8*));
  let majBuf = new ByteBuffer(64);
  writeEnU64(majBuf, majorPart);
  buf.writeView(majBuf.toView());
  buf.writeByte(32);
  buf.writeView(enMajorUnit(m.currency, majorPart == 1u64));
  if (decimals > 0 && minorPart > 0u64) {
    buf.writeView(cstr(" and " as u8*));
    let minBuf = new ByteBuffer(64);
    writeEnU64(minBuf, minorPart);
    buf.writeView(minBuf.toView());
    buf.writeByte(32);
    buf.writeView(enMinorUnit(m.currency, minorPart == 1u64));
  }
  buf.writeView(cstr(" only" as u8*));
  return buf.toView();
}
