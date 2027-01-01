// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 1D verification: MENA/TR Money localization, Gregorian/Hijri date formatting,
// MessageCatalog, Tafqeet (AR/TR/EN), RFC 6238 TOTP/HOTP, and WebAuthn P-256 passkey verification.
import { Vector } from "@modelscript/std/coll/vector";
import { Currency, Money } from "@modelscript/std/core/money";
import { CborWriter } from "@modelscript/std/data/cbor";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import {
  Locale,
  MessageCatalog,
  MessageParam,
  NumberFormatter,
  PluralCategory,
  formatGregorianDate,
  formatHijriDate,
  formatMoney,
  tafqeetInteger,
  tafqeetMoney,
  toArabicIndicDigits,
} from "../src/i18n/index";
import {
  TotpAlgorithm,
  TotpConfig,
  buildOtpAuthUri,
  extractCoseP256PublicKey,
  generateTotp,
  p256PublicKeyFromPrivate,
  p256SignDeterministic,
  parseAuthenticatorData,
  sha256,
  verifyTotp,
  verifyWebAuthnP256Assertion,
} from "../src/crypto/index";

function s(lit: u8*): String {
  return String.fromCString(lit as usize);
}

export function test_format_money_arabic_digits_and_dates(): i32 {
  arenaInit(16);

  // Turkish locale uses '.' thousands and ',' decimal.
  let trLoc = Locale.parse(s("tr-TR" as u8*));
  let enLoc = Locale.parse(s("en-US" as u8*));
  let arLoc = Locale.parse(s("ar-SA" as u8*));

  let nfTr = new NumberFormatter(trLoc).withDecimals(2).withCurrency(s("₺" as u8*));
  if (assertTrue(nfTr.format(1234.56).equals(s("1.234,56 ₺" as u8*))) != 0) return 1;

  // Exact zero-float formatMoney tests.
  let mTry = Money.new(123456 as i64, Currency.TRY);
  if (assertTrue(formatMoney(mTry, trLoc, false).equals(s("1.234,56 ₺" as u8*))) != 0) return 2;

  let mSar = Money.new(123456 as i64, Currency.SAR);
  if (assertTrue(formatMoney(mSar, enLoc, false).equals(s("1,234.56 SAR" as u8*))) != 0) return 3;
  if (assertTrue(formatMoney(mSar, arLoc, true).equals(s("١,٢٣٤.٥٦ ر.س" as u8*))) != 0) return 4;

  // 3-decimal currency (JOD).
  let mJod = Money.new(1234567 as i64, Currency.JOD);
  if (assertTrue(formatMoney(mJod, enLoc, false).equals(s("1,234.567 JOD" as u8*))) != 0) return 5;
  if (assertTrue(formatMoney(mJod, arLoc, true).equals(s("١,٢٣٤.٥٦٧ د.أ" as u8*))) != 0) return 6;

  // Negative amounts & USD prefix.
  let mNegSar = Money.new(-5025 as i64, Currency.SAR);
  if (assertTrue(formatMoney(mNegSar, enLoc, false).equals(s("-50.25 SAR" as u8*))) != 0) return 7;
  let mUsd = Money.new(123456 as i64, Currency.USD);
  if (assertTrue(formatMoney(mUsd, enLoc, false).equals(s("$1,234.56" as u8*))) != 0) return 8;

  // Eastern Arabic-Indic digit conversion preserves non-digits.
  if (assertTrue(toArabicIndicDigits(s("2026-09-01" as u8*)).equals(s("٢٠٢٦-٠٩-٠١" as u8*))) != 0) return 9;

  // Gregorian and Hijri date formatting across EN / TR / AR.
  if (assertTrue(formatGregorianDate(2025, 3, 1, enLoc).equals(s("March 1, 2025" as u8*))) != 0) return 10;
  if (assertTrue(formatGregorianDate(2025, 3, 1, trLoc).equals(s("1 Mart 2025" as u8*))) != 0) return 11;
  if (assertTrue(formatGregorianDate(2025, 3, 1, arLoc).equals(s("1 مارس 2025" as u8*))) != 0) return 12;

  if (assertTrue(formatHijriDate(1446, 9, 1, enLoc).equals(s("Ramadan 1, 1446" as u8*))) != 0) return 13;
  if (assertTrue(formatHijriDate(1446, 9, 1, trLoc).equals(s("1 Ramazan 1446" as u8*))) != 0) return 14;
  if (assertTrue(formatHijriDate(1446, 9, 1, arLoc).equals(s("1 رمضان 1446 هـ" as u8*))) != 0) return 15;

  return 0;
}

export function test_message_catalog_fallback_interpolation_and_plurals(): i32 {
  arenaInit(16);

  let cat = new MessageCatalog();
  cat.set(s("en" as u8*), s("greeting" as u8*), s("Hello, {name}!" as u8*));
  cat.set(s("en" as u8*), s("only_en" as u8*), s("Fallback English" as u8*));
  cat.set(s("ar" as u8*), s("greeting" as u8*), s("مرحباً {name}" as u8*));
  cat.set(s("ar-SA" as u8*), s("greeting" as u8*), s("أهلاً {name} في السعودية" as u8*));

  let arSa = Locale.parse(s("ar-SA" as u8*));
  let arEg = Locale.parse(s("ar-EG" as u8*));
  let trTr = Locale.parse(s("tr-TR" as u8*));

  // Fallback chain: ar-SA -> ar -> en -> raw key.
  let params = new Vector<MessageParam>(4);
  params.push(MessageParam.new(s("name" as u8*), s("Omar" as u8*)));

  if (assertTrue(cat.format(arSa, s("greeting" as u8*), params).equals(s("أهلاً Omar في السعودية" as u8*))) != 0) return 1;
  if (assertTrue(cat.format(arEg, s("greeting" as u8*), params).equals(s("مرحباً Omar" as u8*))) != 0) return 2;
  if (assertTrue(cat.format(trTr, s("greeting" as u8*), params).equals(s("Hello, Omar!" as u8*))) != 0) return 3;
  if (assertTrue(cat.translate(arSa, s("only_en" as u8*)).equals(s("Fallback English" as u8*))) != 0) return 4;
  if (assertTrue(cat.translate(arSa, s("missing.key" as u8*)).equals(s("missing.key" as u8*))) != 0) return 5;

  // Arabic 6-category pluralization with {count} interpolation.
  cat.setPlural(s("ar" as u8*), s("inv" as u8*), PluralCategory.Zero, s("لا توجد فواتير" as u8*));
  cat.setPlural(s("ar" as u8*), s("inv" as u8*), PluralCategory.One, s("فاتورة واحدة" as u8*));
  cat.setPlural(s("ar" as u8*), s("inv" as u8*), PluralCategory.Two, s("فاتورتان" as u8*));
  cat.setPlural(s("ar" as u8*), s("inv" as u8*), PluralCategory.Few, s("{count} فواتير" as u8*));
  cat.setPlural(s("ar" as u8*), s("inv" as u8*), PluralCategory.Many, s("{count} فاتورة" as u8*));
  cat.setPlural(s("ar" as u8*), s("inv" as u8*), PluralCategory.Other, s("{count} فاتورة (أخرى)" as u8*));

  let empty = new Vector<MessageParam>(1);
  if (assertTrue(cat.formatPlural(arSa, s("inv" as u8*), 0 as i64, empty).equals(s("لا توجد فواتير" as u8*))) != 0) return 6;
  if (assertTrue(cat.formatPlural(arSa, s("inv" as u8*), 1 as i64, empty).equals(s("فاتورة واحدة" as u8*))) != 0) return 7;
  if (assertTrue(cat.formatPlural(arSa, s("inv" as u8*), 2 as i64, empty).equals(s("فاتورتان" as u8*))) != 0) return 8;
  if (assertTrue(cat.formatPlural(arSa, s("inv" as u8*), 5 as i64, empty).equals(s("5 فواتير" as u8*))) != 0) return 9;
  if (assertTrue(cat.formatPlural(arSa, s("inv" as u8*), 15 as i64, empty).equals(s("15 فاتورة" as u8*))) != 0) return 10;
  if (assertTrue(cat.formatPlural(arSa, s("inv" as u8*), 100 as i64, empty).equals(s("100 فاتورة (أخرى)" as u8*))) != 0) return 11;

  return 0;
}

export function test_tafqeet_integer_and_money(): i32 {
  arenaInit(16);

  // English integer tafqeet.
  if (assertTrue(tafqeetInteger(0 as i64, s("en" as u8*)).equals(s("zero" as u8*))) != 0) return 1;
  if (assertTrue(tafqeetInteger(1234 as i64, s("en" as u8*)).equals(s("one thousand two hundred thirty-four" as u8*))) != 0) return 2;
  if (assertTrue(tafqeetInteger(-42 as i64, s("en" as u8*)).equals(s("minus forty-two" as u8*))) != 0) return 3;

  // Turkish integer tafqeet (omits "bir" before "yüz" and "bin").
  if (assertTrue(tafqeetInteger(0 as i64, s("tr" as u8*)).equals(s("sıfır" as u8*))) != 0) return 4;
  if (assertTrue(tafqeetInteger(100 as i64, s("tr" as u8*)).equals(s("yüz" as u8*))) != 0) return 5;
  if (assertTrue(tafqeetInteger(1000 as i64, s("tr" as u8*)).equals(s("bin" as u8*))) != 0) return 6;
  if (assertTrue(tafqeetInteger(1234 as i64, s("tr" as u8*)).equals(s("bin iki yüz otuz dört" as u8*))) != 0) return 7;

  // Arabic integer tafqeet.
  if (assertTrue(tafqeetInteger(0 as i64, s("ar" as u8*)).equals(s("صفر" as u8*))) != 0) return 8;
  if (assertTrue(tafqeetInteger(1234 as i64, s("ar" as u8*)).equals(s("ألف ومئتان وأربعة وثلاثون" as u8*))) != 0) return 9;
  if (assertTrue(tafqeetInteger(2005 as i64, s("ar" as u8*)).equals(s("ألفان وخمسة" as u8*))) != 0) return 10;

  // Currency tafqeet in AR, TR, EN.
  let mSar = Money.new(123450 as i64, Currency.SAR);
  if (assertTrue(tafqeetMoney(mSar, s("ar" as u8*)).equals(
    s("فقط ألف ومئتان وأربعة وثلاثون ريالاً سعودياً وخمسون هللة لا غير" as u8*)
  )) != 0) return 11;
  if (assertTrue(tafqeetMoney(mSar, s("en" as u8*)).equals(
    s("one thousand two hundred thirty-four Saudi Riyals and fifty Halalas only" as u8*)
  )) != 0) return 12;

  let mTry = Money.new(123450 as i64, Currency.TRY);
  if (assertTrue(tafqeetMoney(mTry, s("tr" as u8*)).equals(
    s("yalnız bin iki yüz otuz dört Türk Lirası elli Kuruş" as u8*)
  )) != 0) return 13;

  // Whole-unit amount (no minor units suffix).
  let mWhole = Money.new(100 as i64, Currency.USD);
  if (assertTrue(tafqeetMoney(mWhole, s("en" as u8*)).equals(s("one US Dollar only" as u8*))) != 0) return 14;

  return 0;
}

export function test_totp_rfc6238_vectors_window_and_uri(): i32 {
  arenaInit(16);

  // RFC 6238 Appendix B SHA-1 test vector:
  // 20-byte ASCII seed "12345678901234567890" -> Base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ".
  let secretSha1 = s("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" as u8*);
  let cfgSha1 = TotpConfig.new(8, 30 as i64, TotpAlgorithm.Sha1);

  // RFC 6238 Appendix B SHA-256 test vector:
  // 32-byte ASCII seed "12345678901234567890123456789012" -> Base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====".
  let secretSha256 = s("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====" as u8*);
  let cfgSha256 = TotpConfig.new(8, 30 as i64, TotpAlgorithm.Sha256);

  try {
    let codeSha1 = generateTotp(secretSha1, 59 as i64, cfgSha1);
    if (assertTrue(codeSha1.equals(s("94287082" as u8*))) != 0) return 1;

    let codeSha256 = generateTotp(secretSha256, 59 as i64, cfgSha256);
    if (assertTrue(codeSha256.equals(s("46119246" as u8*))) != 0) return 2;

    // Additional RFC 6238 SHA-1 vector at t=1111111109 -> "07081804".
    let codeSha1Later = generateTotp(secretSha1, 1111111109 as i64, cfgSha1);
    if (assertTrue(codeSha1Later.equals(s("07081804" as u8*))) != 0) return 3;

    // verifyTotp exact step and ±1 window acceptance / out-of-window rejection.
    if (assertTrue(verifyTotp(secretSha1, s("94287082" as u8*), 59 as i64, 0, cfgSha1)) != 0) return 4;
    // At t=89 (step=2), code from t=59 (step=1) is within window ±1.
    if (assertTrue(verifyTotp(secretSha1, s("94287082" as u8*), 89 as i64, 1, cfgSha1)) != 0) return 5;
    // At t=120 (step=4), code from step=1 is outside window ±1.
    if (assertFalse(verifyTotp(secretSha1, s("94287082" as u8*), 120 as i64, 1, cfgSha1)) != 0) return 6;
    // Wrong code rejected.
    if (assertFalse(verifyTotp(secretSha1, s("94287083" as u8*), 59 as i64, 1, cfgSha1)) != 0) return 7;
  } catch (e) {
    return 8;
  }

  let cfg6 = TotpConfig.new(6, 30 as i64, TotpAlgorithm.Sha1);
  let uri = buildOtpAuthUri(s("ModelScript" as u8*), s("omar@example.com" as u8*), secretSha1, cfg6);
  let expectedUri = s("otpauth://totp/ModelScript:omar%40example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=ModelScript&algorithm=SHA1&digits=6&period=30" as u8*);
  if (assertTrue(uri.equals(expectedUri)) != 0) return 9;

  return 0;
}

export function test_webauthn_authdata_cose_and_p256_assertion(): i32 {
  arenaInit(32);

  // 1. Deterministic P-256 keypair.
  let priv32: u8* = 0 as u8*;
  let k32: u8* = 0 as u8*;
  let pub65: u8* = 0 as u8*;
  let sigR: u8* = 0 as u8*;
  let sigS: u8* = 0 as u8*;
  let rpHash: u8* = 0 as u8*;
  let clientHash: u8* = 0 as u8*;
  let verifyHash: u8* = 0 as u8*;
  unsafe {
    priv32 = alloc(32) as u8*;
    k32 = alloc(32) as u8*;
    pub65 = alloc(65) as u8*;
    sigR = alloc(32) as u8*;
    sigS = alloc(32) as u8*;
    rpHash = alloc(32) as u8*;
    clientHash = alloc(32) as u8*;
    verifyHash = alloc(32) as u8*;
    for (let i: isize = 0; i < 32; i += 1) {
      priv32[i] = (0x11 + (i as i32)) as u8;
      k32[i] = (0x33 + (i as i32)) as u8;
    }
  }
  if (assertTrue(p256PublicKeyFromPrivate(priv32, pub65)) != 0) return 1;

  // 2. Encode COSE EC2 P-256 key {1: 2, 3: -7, -1: 1, -2: x(32B), -3: y(32B)} and extract.
  let cw = new CborWriter();
  cw.writeMapHeader(5u64);
  cw.writeI64(1 as i64); cw.writeI64(2 as i64);
  cw.writeI64(3 as i64); cw.writeI64(-7 as i64);
  cw.writeI64(-1 as i64); cw.writeI64(1 as i64);
  unsafe {
    cw.writeI64(-2 as i64); cw.writeBytes(((pub65 as usize) + 1) as u8*, 32);
    cw.writeI64(-3 as i64); cw.writeBytes(((pub65 as usize) + 33) as u8*, 32);
  }
  let coseSlice = cw.toBytes();

  let extractedPub = new ByteBuffer(0);
  try {
    extractedPub = extractCoseP256PublicKey(coseSlice.data, coseSlice.len);
  } catch (e) {
    return 2;
  }
  if (assertEqual(extractedPub.len, 65 as isize) != 0) return 3;
  for (let i: isize = 0; i < 65; i += 1) {
    unsafe {
      if (extractedPub.data[i] != pub65[i]) return 4;
    }
  }

  // 3. Build authenticatorData (37 bytes): SHA256("example.com") || flags(0x05 = UP|UV) || signCount(42).
  let rpId = s("example.com" as u8*);
  sha256(rpId.data, rpId.len, rpHash);
  let authData = new ByteBuffer(37);
  authData.writeBytes(rpHash, 32);
  authData.writeByte(0x05); // UP=1, UV=1
  authData.writeByte(0x00);
  authData.writeByte(0x00);
  authData.writeByte(0x00);
  authData.writeByte(42);

  try {
    let parsed = parseAuthenticatorData(authData.data, authData.len);
    if (assertTrue(parsed.userPresent) != 0) return 5;
    if (assertTrue(parsed.userVerified) != 0) return 6;
    if (assertEqual(parsed.signCount as i32, 42) != 0) return 7;
  } catch (e) {
    return 8;
  }

  // 4. Build clientDataJSON, sign SHA256(authData || SHA256(clientDataJSON)), and verify.
  let challenge = s("dGVzdC1jaGFsbGVuZ2UtMTIzNA" as u8*);
  let origin = s("https://example.com" as u8*);
  let clientDataJson = s("{\"type\":\"webauthn.get\",\"challenge\":\"dGVzdC1jaGFsbGVuZ2UtMTIzNA\",\"origin\":\"https://example.com\"}" as u8*);

  sha256(clientDataJson.data, clientDataJson.len, clientHash);
  let signedPayload = new ByteBuffer(69);
  signedPayload.writeBytes(authData.data, authData.len);
  signedPayload.writeBytes(clientHash, 32);
  sha256(signedPayload.data, signedPayload.len, verifyHash);

  if (assertTrue(p256SignDeterministic(priv32, verifyHash, k32, sigR, sigS)) != 0) return 9;

  try {
    let ok = verifyWebAuthnP256Assertion(
      rpId,
      challenge,
      origin,
      clientDataJson,
      authData.data,
      authData.len,
      sigR,
      sigS,
      extractedPub.data,
    );
    if (assertTrue(ok) != 0) return 10;

    // Tampered challenge -> false.
    let badChallenge = verifyWebAuthnP256Assertion(
      rpId,
      s("WRONG-challenge" as u8*),
      origin,
      clientDataJson,
      authData.data,
      authData.len,
      sigR,
      sigS,
      extractedPub.data,
    );
    if (assertFalse(badChallenge) != 0) return 11;

    // Tampered origin -> false.
    let badOrigin = verifyWebAuthnP256Assertion(
      rpId,
      challenge,
      s("https://evil.example" as u8*),
      clientDataJson,
      authData.data,
      authData.len,
      sigR,
      sigS,
      extractedPub.data,
    );
    if (assertFalse(badOrigin) != 0) return 12;

    // Tampered RP-ID -> false.
    let badRp = verifyWebAuthnP256Assertion(
      s("evil.example" as u8*),
      challenge,
      origin,
      clientDataJson,
      authData.data,
      authData.len,
      sigR,
      sigS,
      extractedPub.data,
    );
    if (assertFalse(badRp) != 0) return 13;

    // Tampered signature byte -> false.
    unsafe {
      sigR[0] = sigR[0] ^ 0x01u8;
    }
    let badSig = verifyWebAuthnP256Assertion(
      rpId,
      challenge,
      origin,
      clientDataJson,
      authData.data,
      authData.len,
      sigR,
      sigS,
      extractedPub.data,
    );
    if (assertFalse(badSig) != 0) return 14;
  } catch (e) {
    return 15;
  }

  return 0;
}
