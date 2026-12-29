// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 4 verification: XML C14N / XMLDSig, MENA/TR i18n pluralization & BiDi,
// and tabular civil Islamic (Hijri) calendar conversions.
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import {
  XmlNode,
  buildSignedInfoXml,
  canonicalizeXml,
  parseXml,
  xmlDigestSha256Base64,
} from "../src/data/index";
import {
  PluralCategory,
  isRtlLanguage,
  selectPluralCategory,
  wrapBidiIsolate,
} from "../src/i18n/index";
import {
  HijriDate,
  formatHijri,
  gregorianToHijri,
  hijriMonthNameAr,
  hijriMonthNameEn,
  hijriToGregorian,
} from "../src/time/index";

function s(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function byteAt(str: String, idx: isize): i32 {
  unsafe {
    return str.data[idx] as i32;
  }
}

export function test_xml_c14n_ordering_comments_and_escaping(): i32 {
  arenaInit(16);

  let root = XmlNode.element(s("root" as u8*));
  root.addAttr(s("z" as u8*), s("2" as u8*));
  root.addAttr(s("b:x" as u8*), s("3" as u8*));
  root.addAttr(s("xmlns:b" as u8*), s("urn:b" as u8*));
  root.addAttr(s("a" as u8*), s("1" as u8*));
  root.addAttr(s("xmlns" as u8*), s("urn:def" as u8*));
  root.addAttr(s("a:y" as u8*), s("4" as u8*));
  root.addAttr(s("xmlns:a" as u8*), s("urn:a" as u8*));

  let child = XmlNode.element(s("child" as u8*));
  // Redundant namespace declaration inherited from parent should be omitted in C14N.
  child.addAttr(s("xmlns" as u8*), s("urn:def" as u8*));
  root.addChild(child);

  root.addChild(XmlNode.comment(s("must be stripped" as u8*)));

  let t = XmlNode.element(s("t" as u8*));
  t.addChild(XmlNode.textNode(s("a&b<c>d\re" as u8*)));
  root.addChild(t);

  let canon = canonicalizeXml(root);
  let expected = s("<root xmlns=\"urn:def\" xmlns:a=\"urn:a\" xmlns:b=\"urn:b\" a=\"1\" z=\"2\" a:y=\"4\" b:x=\"3\"><child></child><t>a&amp;b&lt;c&gt;d&#xD;e</t></root>" as u8*);
  if (assertTrue(canon.equals(expected)) != 0) return 1;

  // Verify SHA-256 Base64 digest matches independently computed digest.
  let digest = xmlDigestSha256Base64(root);
  let expectedDigest = s("jZ23je5RXUKwEbUZ5i1fdxo5O1qvsMFxlwiRr/FnWCA=" as u8*);
  if (assertTrue(digest.equals(expectedDigest)) != 0) return 2;

  // Attribute value escaping: &, <, ", \t, \n, \r.
  let esc = XmlNode.element(s("el" as u8*));
  esc.addAttr(s("v" as u8*), s("a&b<c\"d\te\nf\rg" as u8*));
  let escCanon = canonicalizeXml(esc);
  let expectedEsc = s("<el v=\"a&amp;b&lt;c&quot;d&#x9;e&#xA;f&#xD;g\"></el>" as u8*);
  if (assertTrue(escCanon.equals(expectedEsc)) != 0) return 3;

  // Prefixed attributes sort by resolved namespace URI, not prefix spelling.
  let nsSort = XmlNode.element(s("n" as u8*));
  nsSort.addAttr(s("xmlns:p1" as u8*), s("http://z.example" as u8*));
  nsSort.addAttr(s("xmlns:p2" as u8*), s("http://a.example" as u8*));
  nsSort.addAttr(s("p1:k" as u8*), s("z" as u8*));
  nsSort.addAttr(s("p2:k" as u8*), s("a" as u8*));
  let nsSortCanon = canonicalizeXml(nsSort);
  let expectedNsSort = s("<n xmlns:p1=\"http://z.example\" xmlns:p2=\"http://a.example\" p2:k=\"a\" p1:k=\"z\"></n>" as u8*);
  if (assertTrue(nsSortCanon.equals(expectedNsSort)) != 0) return 4;

  // CDATA is emitted as escaped character data.
  let cd = XmlNode.element(s("d" as u8*));
  cd.addChild(XmlNode.cdata(s("<x>&\r" as u8*)));
  if (assertTrue(canonicalizeXml(cd).equals(s("<d>&lt;x&gt;&amp;&#xD;</d>" as u8*))) != 0) return 5;

  return 0;
}

export function test_xml_build_signed_info(): i32 {
  arenaInit(16);

  let sigAlg = s("http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256" as u8*);
  let digestB64 = s("jZ23je5RXUKwEbUZ5i1fdxo5O1qvsMFxlwiRr/FnWCA=" as u8*);
  let signedInfo = buildSignedInfoXml(s("" as u8*), digestB64, sigAlg);

  let expected = s("<ds:SignedInfo xmlns:ds=\"http://www.w3.org/2000/09/xmldsig#\"><ds:CanonicalizationMethod Algorithm=\"http://www.w3.org/2001/10/xml-exc-c14n#\"></ds:CanonicalizationMethod><ds:SignatureMethod Algorithm=\"http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256\"></ds:SignatureMethod><ds:Reference URI=\"\"><ds:Transforms><ds:Transform Algorithm=\"http://www.w3.org/2001/10/xml-exc-c14n#\"></ds:Transform></ds:Transforms><ds:DigestMethod Algorithm=\"http://www.w3.org/2001/04/xmlenc#sha256\"></ds:DigestMethod><ds:DigestValue>jZ23je5RXUKwEbUZ5i1fdxo5O1qvsMFxlwiRr/FnWCA=</ds:DigestValue></ds:Reference></ds:SignedInfo>" as u8*);
  if (assertTrue(signedInfo.equals(expected)) != 0) return 1;

  // Must parse cleanly and already be in canonical form (fixed point of C14N).
  try {
    let parsed = parseXml(signedInfo);
    let recanon = canonicalizeXml(parsed);
    if (assertTrue(recanon.equals(signedInfo)) != 0) return 2;
  } catch (e) {
    return 3;
  }

  return 0;
}

export function test_i18n_plurals_rtl_and_bidi(): i32 {
  arenaInit(16);

  // All 6 Arabic CLDR plural categories.
  if (assertEqual(selectPluralCategory(s("ar" as u8*), 0) as i32, PluralCategory.Zero as i32) != 0) return 1;
  if (assertEqual(selectPluralCategory(s("ar" as u8*), 1) as i32, PluralCategory.One as i32) != 0) return 2;
  if (assertEqual(selectPluralCategory(s("ar" as u8*), 2) as i32, PluralCategory.Two as i32) != 0) return 3;
  if (assertEqual(selectPluralCategory(s("ar" as u8*), 5) as i32, PluralCategory.Few as i32) != 0) return 4;
  if (assertEqual(selectPluralCategory(s("ar" as u8*), 11) as i32, PluralCategory.Many as i32) != 0) return 5;
  if (assertEqual(selectPluralCategory(s("ar" as u8*), 100) as i32, PluralCategory.Other as i32) != 0) return 6;
  if (assertEqual(selectPluralCategory(s("ar" as u8*), 103) as i32, PluralCategory.Few as i32) != 0) return 7;
  if (assertEqual(selectPluralCategory(s("ar" as u8*), 111) as i32, PluralCategory.Many as i32) != 0) return 8;
  if (assertEqual(selectPluralCategory(s("ar" as u8*), 200) as i32, PluralCategory.Other as i32) != 0) return 9;

  // Region subtag stripping and case insensitivity.
  if (assertEqual(selectPluralCategory(s("ar-SA" as u8*), 5) as i32, PluralCategory.Few as i32) != 0) return 10;
  if (assertEqual(selectPluralCategory(s("AR_JO" as u8*), 11) as i32, PluralCategory.Many as i32) != 0) return 11;

  // English and Turkish cardinal integer rules.
  if (assertEqual(selectPluralCategory(s("en" as u8*), 1) as i32, PluralCategory.One as i32) != 0) return 12;
  if (assertEqual(selectPluralCategory(s("en" as u8*), 0) as i32, PluralCategory.Other as i32) != 0) return 13;
  if (assertEqual(selectPluralCategory(s("en-US" as u8*), 2) as i32, PluralCategory.Other as i32) != 0) return 14;
  if (assertEqual(selectPluralCategory(s("tr" as u8*), 1) as i32, PluralCategory.One as i32) != 0) return 15;
  if (assertEqual(selectPluralCategory(s("tr-TR" as u8*), 0) as i32, PluralCategory.Other as i32) != 0) return 16;
  if (assertEqual(selectPluralCategory(s("tr" as u8*), 5) as i32, PluralCategory.Other as i32) != 0) return 17;

  // RTL detection.
  if (assertTrue(isRtlLanguage(s("ar" as u8*))) != 0) return 18;
  if (assertTrue(isRtlLanguage(s("ar-SA" as u8*))) != 0) return 19;
  if (assertTrue(isRtlLanguage(s("HE" as u8*))) != 0) return 20;
  if (assertTrue(isRtlLanguage(s("fa-IR" as u8*))) != 0) return 21;
  if (assertTrue(isRtlLanguage(s("ur_PK" as u8*))) != 0) return 22;
  if (assertFalse(isRtlLanguage(s("en" as u8*))) != 0) return 23;
  if (assertFalse(isRtlLanguage(s("tr" as u8*))) != 0) return 24;
  if (assertFalse(isRtlLanguage(s("fr-FR" as u8*))) != 0) return 25;
  if (assertFalse(isRtlLanguage(s("art" as u8*))) != 0) return 26;

  // BiDi isolate wrapping: RLI (U+2067: E2 81 A7) / LRI (U+2066: E2 81 A6) ... PDI (U+2069: E2 81 A9).
  let rtlWrapped = wrapBidiIsolate(s("SAR" as u8*), true);
  if (assertEqual(rtlWrapped.len, 9 as isize) != 0) return 27;
  if (assertEqual(byteAt(rtlWrapped, 0), 0xE2) != 0) return 28;
  if (assertEqual(byteAt(rtlWrapped, 1), 0x81) != 0) return 29;
  if (assertEqual(byteAt(rtlWrapped, 2), 0xA7) != 0) return 30;
  if (assertEqual(byteAt(rtlWrapped, 6), 0xE2) != 0) return 31;
  if (assertEqual(byteAt(rtlWrapped, 7), 0x81) != 0) return 32;
  if (assertEqual(byteAt(rtlWrapped, 8), 0xA9) != 0) return 33;

  let ltrWrapped = wrapBidiIsolate(s("INV" as u8*), false);
  if (assertEqual(ltrWrapped.len, 9 as isize) != 0) return 34;
  if (assertEqual(byteAt(ltrWrapped, 0), 0xE2) != 0) return 35;
  if (assertEqual(byteAt(ltrWrapped, 1), 0x81) != 0) return 36;
  if (assertEqual(byteAt(ltrWrapped, 2), 0xA6) != 0) return 37;
  if (assertEqual(byteAt(ltrWrapped, 6), 0xE2) != 0) return 38;
  if (assertEqual(byteAt(ltrWrapped, 7), 0x81) != 0) return 39;
  if (assertEqual(byteAt(ltrWrapped, 8), 0xA9) != 0) return 40;

  return 0;
}

function checkRoundTrip(gy: i32, gm: i32, gd: i32, hy: i32, hm: i32, hd: i32): bool {
  let h = gregorianToHijri(gy, gm, gd);
  if (h.year != hy || h.month != hm || h.day != hd) return false;
  let g = hijriToGregorian(hy, hm, hd);
  return g.year == gy && g.month == gm && g.day == gd;
}

export function test_hijri_calendar_conversions_and_formatting(): i32 {
  arenaInit(16);

  // Known tabular civil Islamic calendar anchors (exact bidirectional round-trip).
  if (assertTrue(checkRoundTrip(622, 7, 19, 1, 1, 1)) != 0) return 1;
  if (assertTrue(checkRoundTrip(1970, 1, 1, 1389, 10, 22)) != 0) return 2;
  if (assertTrue(checkRoundTrip(2000, 4, 6, 1421, 1, 1)) != 0) return 3;
  if (assertTrue(checkRoundTrip(2024, 7, 8, 1446, 1, 1)) != 0) return 4;
  if (assertTrue(checkRoundTrip(2025, 3, 1, 1446, 9, 1)) != 0) return 5;
  if (assertTrue(checkRoundTrip(2026, 12, 28, 1448, 7, 18)) != 0) return 6;

  // Sweep a 30-year Hijri cycle (1420..1450) checking every single day round-trips exactly.
  let y = 1420;
  while (y < 1450) {
    let leap = ((11 * y + 14) % 30) < 11;
    let m = 1;
    while (m <= 12) {
      let monthLen = 30 if (m % 2 == 1 || (m == 12 && leap)) else 29;
      let d = 1;
      while (d <= monthLen) {
        let g = hijriToGregorian(y, m, d);
        let back = gregorianToHijri(g.year, g.month, g.day);
        if (back.year != y || back.month != m || back.day != d) return 7;
        d += 1;
      }
      m += 1;
    }
    y += 1;
  }

  // Month names (EN & AR) and out-of-range guard.
  if (assertTrue(hijriMonthNameEn(1).equals(s("Muharram" as u8*))) != 0) return 8;
  if (assertTrue(hijriMonthNameEn(9).equals(s("Ramadan" as u8*))) != 0) return 9;
  if (assertTrue(hijriMonthNameEn(12).equals(s("Dhu al-Hijjah" as u8*))) != 0) return 10;
  if (assertEqual(hijriMonthNameEn(0).len, 0 as isize) != 0) return 11;
  if (assertEqual(hijriMonthNameEn(13).len, 0 as isize) != 0) return 12;

  if (assertTrue(hijriMonthNameAr(1).equals(s("محرم" as u8*))) != 0) return 13;
  if (assertTrue(hijriMonthNameAr(9).equals(s("رمضان" as u8*))) != 0) return 14;
  if (assertTrue(hijriMonthNameAr(12).equals(s("ذو الحجة" as u8*))) != 0) return 15;
  if (assertEqual(hijriMonthNameAr(0).len, 0 as isize) != 0) return 16;

  // Format YYYY-MM-DD including zero padding.
  let d1 = HijriDate { year: 1446, month: 9, day: 1 };
  if (assertTrue(formatHijri(d1).equals(s("1446-09-01" as u8*))) != 0) return 17;
  let d2 = HijriDate { year: 1, month: 1, day: 1 };
  if (assertTrue(formatHijri(d2).equals(s("0001-01-01" as u8*))) != 0) return 18;

  return 0;
}
