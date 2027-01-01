// SPDX-License-Identifier: AGPL-3.0-or-later
// UBL 2.1 / UBL-TR 1.2 XML builder, canonical SHA-256 invoice hashing, and pure-ModelScript
// ZATCA Phase 2 XAdES-BES P-256 ECDSA signer (`@modelscript/std/data/ubl-xades`).
// Zero external/FFI dependencies — runs on C23, WASM, and elf-x64.
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { hmacSha256 } from "@modelscript/std/crypto/hmac";
import { encodeEcdsaDerSig, p256SignDeterministic } from "@modelscript/std/crypto/p256";
import { SHA256_DIGEST_SIZE, sha256View } from "@modelscript/std/crypto/sha256";
import { base64Encode } from "@modelscript/std/encoding/base64";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { buildSignedInfoXml, canonicalizeXml } from "./c14n";
import { parseXml } from "./xml";
import { encodeZatcaPhase2QrBase64 } from "./zatca-qr";

export struct UblParty {
  name: String;
  vatId: String;
  street: String;
  city: String;
  postalCode: String;
  countryCode: String;
}

export struct UblLineItem {
  id: String;
  description: String;
  quantity: String;
  unitPrice: String;
  lineTotal: String;
  taxPercent: String;
  taxAmount: String;
}

export struct UblInvoice {
  invoiceId: String;
  uuid: String;
  issueDate: String;
  issueTime: String;
  currencyCode: String;
  profile: String;
  previousInvoiceHash: String;
  supplier: UblParty;
  customer: UblParty;
  lines: Vector<UblLineItem>;
  taxExclusiveAmount: String;
  taxInclusiveAmount: String;
  taxTotalAmount: String;
  payableAmount: String;
}

export struct SignedUblResult {
  xml: String;
  invoiceHashBase64: String;
  signatureBase64: String;
  qrBase64: String;
  signedPropertiesXml: String;
}

function ublErr(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString(msg as usize));
}

function byteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function writeXmlEscaped(buf: ByteBuffer, s: String): void {
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s, i);
    if (c == 38u8) buf.writeString("&amp;" as u8*);
    else if (c == 60u8) buf.writeString("&lt;" as u8*);
    else if (c == 62u8) buf.writeString("&gt;" as u8*);
    else if (c == 34u8) buf.writeString("&quot;" as u8*);
    else if (c == 39u8) buf.writeString("&apos;" as u8*);
    else buf.writeByte(c as i32);
  }
}

function writeParty(buf: ByteBuffer, outerTag: u8*, party: UblParty): void {
  buf.writeByte(60);
  buf.writeString(outerTag);
  buf.writeString("><cac:Party><cac:PostalAddress><cbc:StreetName>" as u8*);
  writeXmlEscaped(buf, party.street);
  buf.writeString("</cbc:StreetName><cbc:CityName>" as u8*);
  writeXmlEscaped(buf, party.city);
  buf.writeString("</cbc:CityName><cbc:PostalZone>" as u8*);
  writeXmlEscaped(buf, party.postalCode);
  buf.writeString("</cbc:PostalZone><cac:Country><cbc:IdentificationCode>" as u8*);
  writeXmlEscaped(buf, party.countryCode);
  buf.writeString("</cbc:IdentificationCode></cac:Country></cac:PostalAddress><cac:PartyTaxScheme><cbc:CompanyID>" as u8*);
  writeXmlEscaped(buf, party.vatId);
  buf.writeString("</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme><cac:PartyLegalEntity><cbc:RegistrationName>" as u8*);
  writeXmlEscaped(buf, party.name);
  buf.writeString("</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></" as u8*);
  buf.writeString(outerTag);
  buf.writeByte(62);
}

// Builds deterministic, XML-escaped UBL 2.1 / UBL-TR 1.2 Invoice XML including `PIH` reference.
export function buildUblInvoiceXml(inv: UblInvoice): String {
  let buf = new ByteBuffer(2048);
  buf.writeString(
    "<Invoice xmlns=\"urn:oasis:names:specification:ubl:schema:xsd:Invoice-2\" xmlns:cac=\"urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2\" xmlns:cbc=\"urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2\" xmlns:ext=\"urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2\">" as u8*
  );
  buf.writeString("<cbc:ProfileID>" as u8*);
  writeXmlEscaped(buf, inv.profile);
  buf.writeString("</cbc:ProfileID><cbc:ID>" as u8*);
  writeXmlEscaped(buf, inv.invoiceId);
  buf.writeString("</cbc:ID><cbc:UUID>" as u8*);
  writeXmlEscaped(buf, inv.uuid);
  buf.writeString("</cbc:UUID><cbc:IssueDate>" as u8*);
  writeXmlEscaped(buf, inv.issueDate);
  buf.writeString("</cbc:IssueDate><cbc:IssueTime>" as u8*);
  writeXmlEscaped(buf, inv.issueTime);
  buf.writeString("</cbc:IssueTime><cbc:InvoiceTypeCode name=\"0100000\">388</cbc:InvoiceTypeCode><cbc:DocumentCurrencyCode>" as u8*);
  writeXmlEscaped(buf, inv.currencyCode);
  buf.writeString("</cbc:DocumentCurrencyCode><cac:AdditionalDocumentReference><cbc:ID>PIH</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode=\"text/plain\">" as u8*);
  writeXmlEscaped(buf, inv.previousInvoiceHash);
  buf.writeString("</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference>" as u8*);

  writeParty(buf, "cac:AccountingSupplierParty" as u8*, inv.supplier);
  writeParty(buf, "cac:AccountingCustomerParty" as u8*, inv.customer);

  buf.writeString("<cac:TaxTotal><cbc:TaxAmount currencyID=\"" as u8*);
  writeXmlEscaped(buf, inv.currencyCode);
  buf.writeString("\">" as u8*);
  writeXmlEscaped(buf, inv.taxTotalAmount);
  buf.writeString("</cbc:TaxAmount></cac:TaxTotal><cac:LegalMonetaryTotal><cbc:LineExtensionAmount currencyID=\"" as u8*);
  writeXmlEscaped(buf, inv.currencyCode);
  buf.writeString("\">" as u8*);
  writeXmlEscaped(buf, inv.taxExclusiveAmount);
  buf.writeString("</cbc:LineExtensionAmount><cbc:TaxExclusiveAmount currencyID=\"" as u8*);
  writeXmlEscaped(buf, inv.currencyCode);
  buf.writeString("\">" as u8*);
  writeXmlEscaped(buf, inv.taxExclusiveAmount);
  buf.writeString("</cbc:TaxExclusiveAmount><cbc:TaxInclusiveAmount currencyID=\"" as u8*);
  writeXmlEscaped(buf, inv.currencyCode);
  buf.writeString("\">" as u8*);
  writeXmlEscaped(buf, inv.taxInclusiveAmount);
  buf.writeString("</cbc:TaxInclusiveAmount><cbc:PayableAmount currencyID=\"" as u8*);
  writeXmlEscaped(buf, inv.currencyCode);
  buf.writeString("\">" as u8*);
  writeXmlEscaped(buf, inv.payableAmount);
  buf.writeString("</cbc:PayableAmount></cac:LegalMonetaryTotal>" as u8*);

  for (let i: isize = 0; i < inv.lines.len; i += 1) {
    let line = inv.lines.get(i);
    buf.writeString("<cac:InvoiceLine><cbc:ID>" as u8*);
    writeXmlEscaped(buf, line.id);
    buf.writeString("</cbc:ID><cbc:InvoicedQuantity unitCode=\"PCE\">" as u8*);
    writeXmlEscaped(buf, line.quantity);
    buf.writeString("</cbc:InvoicedQuantity><cbc:LineExtensionAmount currencyID=\"" as u8*);
    writeXmlEscaped(buf, inv.currencyCode);
    buf.writeString("\">" as u8*);
    writeXmlEscaped(buf, line.lineTotal);
    buf.writeString("</cbc:LineExtensionAmount><cac:TaxTotal><cbc:TaxAmount currencyID=\"" as u8*);
    writeXmlEscaped(buf, inv.currencyCode);
    buf.writeString("\">" as u8*);
    writeXmlEscaped(buf, line.taxAmount);
    buf.writeString("</cbc:TaxAmount><cbc:RoundingAmount currencyID=\"" as u8*);
    writeXmlEscaped(buf, inv.currencyCode);
    buf.writeString("\">" as u8*);
    writeXmlEscaped(buf, line.lineTotal);
    buf.writeString("</cbc:RoundingAmount></cac:TaxTotal><cac:Item><cbc:Name>" as u8*);
    writeXmlEscaped(buf, line.description);
    buf.writeString("</cbc:Name><cac:ClassifiedTaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>" as u8*);
    writeXmlEscaped(buf, line.taxPercent);
    buf.writeString("</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:ClassifiedTaxCategory></cac:Item><cac:Price><cbc:PriceAmount currencyID=\"" as u8*);
    writeXmlEscaped(buf, inv.currencyCode);
    buf.writeString("\">" as u8*);
    writeXmlEscaped(buf, line.unitPrice);
    buf.writeString("</cbc:PriceAmount></cac:Price></cac:InvoiceLine>" as u8*);
  }

  buf.writeString("</Invoice>" as u8*);
  return buf.toView();
}

function sha256OfCanonicalXml(xml: String, out32: u8*): void {
  let canon = xml;
  try {
    let root = parseXml(xml);
    canon = canonicalizeXml(root);
  } catch (_e) {
    canon = xml;
  }
  sha256View(canon, out32);
}

// Canonicalizes `xml` via W3C Exclusive C14N 1.0, hashes with SHA-256, and returns Base64.
export function computeUblInvoiceHashBase64(xml: String): String {
  let digest: u8* = 0 as u8*;
  unsafe {
    digest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  }
  sha256OfCanonicalXml(xml, digest);
  return base64Encode(digest, SHA256_DIGEST_SIZE);
}

function formatSigningTimestamp(issueDate: String, issueTime: String): String {
  let buf = new ByteBuffer(issueDate.len + issueTime.len + 2);
  buf.writeView(issueDate);
  buf.writeByte(84); // 'T'
  buf.writeView(issueTime);
  if (issueTime.len > 0 && byteAt(issueTime, issueTime.len - 1) != 90u8) {
    buf.writeByte(90); // 'Z'
  }
  return buf.toView();
}

function buildSignedPropertiesXml(signingTime: String, certDigestBase64: String): String {
  let buf = new ByteBuffer(512);
  buf.writeString(
    "<xades:SignedProperties xmlns:xades=\"http://uri.etsi.org/01903/v1.3.2#\" xmlns:ds=\"http://www.w3.org/2000/09/xmldsig#\" Id=\"xadesSignedProperties\"><xades:SignedSignatureProperties><xades:SigningTime>" as u8*
  );
  writeXmlEscaped(buf, signingTime);
  buf.writeString(
    "</xades:SigningTime><xades:SigningCertificate><xades:Cert><xades:CertDigest><ds:DigestMethod Algorithm=\"http://www.w3.org/2001/04/xmlenc#sha256\"></ds:DigestMethod><ds:DigestValue>" as u8*
  );
  writeXmlEscaped(buf, certDigestBase64);
  buf.writeString(
    "</ds:DigestValue></xades:CertDigest></xades:Cert></xades:SigningCertificate></xades:SignedSignatureProperties></xades:SignedProperties>" as u8*
  );
  return buf.toView();
}

// Pure-ModelScript ZATCA Phase 2 UBL 2.1 / XAdES-BES signer using NIST P-256 ECDSA.
// Signs the canonical SHA-256 invoice digest and embeds `<ext:UBLExtensions>` plus the
// Phase 2 BER TLV `<cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID>...`.
export function signZatcaUblInvoice(
  inv: UblInvoice,
  privKey32: u8*,
  pubKey65: u8*,
  certBase64: String
): SignedUblResult throws Error {
  if ((privKey32 as usize) == 0 || (pubKey65 as usize) == 0) {
    throw ublErr("ubl: null signing key pointer" as u8*);
  }

  let unsignedXml = buildUblInvoiceXml(inv);

  let invoiceHash32: u8* = 0 as u8*;
  let certDigest32: u8* = 0 as u8*;
  let k32: u8* = 0 as u8*;
  let r32: u8* = 0 as u8*;
  let s32: u8* = 0 as u8*;
  let nonceMsg: u8* = 0 as u8*;
  unsafe {
    invoiceHash32 = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    certDigest32 = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    k32 = alloc(32) as u8*;
    r32 = alloc(32) as u8*;
    s32 = alloc(32) as u8*;
    nonceMsg = alloc(33) as u8*;
  }

  sha256OfCanonicalXml(unsignedXml, invoiceHash32);
  let invoiceHashBase64 = base64Encode(invoiceHash32, SHA256_DIGEST_SIZE);

  sha256View(certBase64, certDigest32);
  let certDigestBase64 = base64Encode(certDigest32, SHA256_DIGEST_SIZE);

  let timestamp = formatSigningTimestamp(inv.issueDate, inv.issueTime);
  let signedPropsXml = buildSignedPropertiesXml(timestamp, certDigestBase64);

  let signedInfoXml = buildSignedInfoXml(
    String.fromCString("" as usize),
    invoiceHashBase64,
    String.fromCString("http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256" as usize)
  );

  // Deterministic nonce derived via HMAC-SHA256(privKey32, invoiceHash32 || counter).
  copyBytes(nonceMsg as usize, invoiceHash32 as usize, 32);
  let signed = false;
  for (let attempt: i32 = 0; attempt < 16; attempt += 1) {
    unsafe {
      nonceMsg[32] = attempt as u8;
    }
    hmacSha256(privKey32, 32, nonceMsg, 33, k32);
    if (p256SignDeterministic(privKey32, invoiceHash32, k32, r32, s32)) {
      signed = true;
      break;
    }
  }
  if (!signed) {
    throw ublErr("ubl: P-256 ECDSA signing failed (invalid private key)" as u8*);
  }

  let derSig = encodeEcdsaDerSig(r32, s32);
  let signatureBase64 = base64Encode(derSig.data, derSig.len);

  let pubKeyStr = String.fromBytes(pubKey65, 65);
  let qrBase64 = encodeZatcaPhase2QrBase64(
    inv.supplier.name,
    inv.supplier.vatId,
    timestamp,
    inv.taxInclusiveAmount,
    inv.taxTotalAmount,
    invoiceHashBase64,
    signatureBase64,
    pubKeyStr
  );

  let extBuf = new ByteBuffer(signedInfoXml.len + signedPropsXml.len + signatureBase64.len + certBase64.len + 512);
  extBuf.writeString(
    "<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI><ext:ExtensionContent><sig:UBLDocumentSignatures xmlns:sig=\"urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2\" xmlns:sac=\"urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2\" xmlns:sbc=\"urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2\"><sac:SignatureInformation><cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID><ds:Signature xmlns:ds=\"http://www.w3.org/2000/09/xmldsig#\" Id=\"signature\">" as u8*
  );
  extBuf.writeView(signedInfoXml);
  extBuf.writeString("<ds:SignatureValue>" as u8*);
  writeXmlEscaped(extBuf, signatureBase64);
  extBuf.writeString("</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>" as u8*);
  writeXmlEscaped(extBuf, certBase64);
  extBuf.writeString("</ds:X509Certificate></ds:X509Data></ds:KeyInfo><ds:Object><xades:QualifyingProperties xmlns:xades=\"http://uri.etsi.org/01903/v1.3.2#\" Target=\"signature\">" as u8*);
  extBuf.writeView(signedPropsXml);
  extBuf.writeString("</xades:QualifyingProperties></ds:Object></ds:Signature></sac:SignatureInformation></sig:UBLDocumentSignatures></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>" as u8*);
  let extXml = extBuf.toView();

  let qrRefBuf = new ByteBuffer(qrBase64.len + 256);
  qrRefBuf.writeString("<cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode=\"text/plain\">" as u8*);
  writeXmlEscaped(qrRefBuf, qrBase64);
  qrRefBuf.writeString("</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference>" as u8*);
  let qrRefXml = qrRefBuf.toView();

  let openEnd = unsignedXml.indexOf(62u8); // '>'
  let supplierMarker = String.fromCString("<cac:AccountingSupplierParty>" as usize);
  let supplierPos = unsignedXml.find(supplierMarker);

  let out = new ByteBuffer(unsignedXml.len + extXml.len + qrRefXml.len + 16);
  if (openEnd >= 0 && supplierPos > openEnd) {
    out.writeView(unsignedXml.slice(0, openEnd + 1));
    out.writeView(extXml);
    out.writeView(unsignedXml.slice(openEnd + 1, supplierPos));
    out.writeView(qrRefXml);
    out.writeView(unsignedXml.slice(supplierPos, unsignedXml.len));
  } else {
    out.writeView(unsignedXml);
  }

  return SignedUblResult {
    xml: out.toView(),
    invoiceHashBase64: invoiceHashBase64,
    signatureBase64: signatureBase64,
    qrBase64: qrBase64,
    signedPropertiesXml: signedPropsXml,
  };
}
