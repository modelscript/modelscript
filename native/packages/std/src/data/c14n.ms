// SPDX-License-Identifier: AGPL-3.0-or-later
// W3C Exclusive XML Canonicalization (exc-c14n 1.0) and XMLDSig SignedInfo helpers
// (`@modelscript/std/data/c14n`) for UBL 2.1 / ZATCA Phase 2 / JoFotara / Peppol e-invoicing.
import { alloc } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { SHA256_DIGEST_SIZE, sha256View } from "@modelscript/std/crypto/sha256";
import { base64Encode } from "@modelscript/std/encoding/base64";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { XmlAttr, XmlNode, XmlNodeKind } from "./xml";

const EXC_C14N_URI: u8* = "http://www.w3.org/2001/10/xml-exc-c14n#" as u8*;
const XMLDSIG_NS_URI: u8* = "http://www.w3.org/2000/09/xmldsig#" as u8*;
const XMLENC_SHA256_URI: u8* = "http://www.w3.org/2001/04/xmlenc#sha256" as u8*;

function byteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function compareLex(a: String, b: String): i32 {
  let minLen = a.len if a.len < b.len else b.len;
  for (let i: isize = 0; i < minLen; i += 1) {
    let ba = byteAt(a, i) as i32;
    let bb = byteAt(b, i) as i32;
    if (ba < bb) return -1;
    if (ba > bb) return 1;
  }
  if (a.len < b.len) return -1;
  if (a.len > b.len) return 1;
  return 0;
}

function isNamespaceAttr(name: String): bool {
  if (name.len == 5) {
    return byteAt(name, 0) == 120u8 &&
      byteAt(name, 1) == 109u8 &&
      byteAt(name, 2) == 108u8 &&
      byteAt(name, 3) == 110u8 &&
      byteAt(name, 4) == 115u8;
  }
  if (name.len > 6) {
    return byteAt(name, 0) == 120u8 &&
      byteAt(name, 1) == 109u8 &&
      byteAt(name, 2) == 108u8 &&
      byteAt(name, 3) == 110u8 &&
      byteAt(name, 4) == 115u8 &&
      byteAt(name, 5) == 58u8;
  }
  return false;
}

function nsPrefixOfAttr(name: String): String {
  if (name.len == 5) return String.new(0, 0);
  return name.slice(6, name.len);
}

function findColon(name: String): isize {
  for (let i: isize = 0; i < name.len; i += 1) {
    if (byteAt(name, i) == 58u8) return i;
  }
  return -1;
}

function lookupNamespace(prefixes: Vector<String>, uris: Vector<String>, prefix: String): String {
  let i = prefixes.len - 1;
  while (i >= 0) {
    if (prefixes.get(i).equals(prefix)) {
      return uris.get(i);
    }
    i -= 1;
  }
  return String.new(0, 0);
}

function hasNamespaceBinding(prefixes: Vector<String>, uris: Vector<String>, prefix: String): bool {
  let i = prefixes.len - 1;
  while (i >= 0) {
    if (prefixes.get(i).equals(prefix)) {
      return true;
    }
    i -= 1;
  }
  return false;
}

function writeC14nText(buf: ByteBuffer, s: String): void {
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s, i);
    if (c == 38u8) buf.writeString("&amp;" as u8*);
    else if (c == 60u8) buf.writeString("&lt;" as u8*);
    else if (c == 62u8) buf.writeString("&gt;" as u8*);
    else if (c == 13u8) buf.writeString("&#xD;" as u8*);
    else buf.writeByte(c as i32);
  }
}

function writeC14nAttrValue(buf: ByteBuffer, s: String): void {
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s, i);
    if (c == 38u8) buf.writeString("&amp;" as u8*);
    else if (c == 60u8) buf.writeString("&lt;" as u8*);
    else if (c == 34u8) buf.writeString("&quot;" as u8*);
    else if (c == 9u8) buf.writeString("&#x9;" as u8*);
    else if (c == 10u8) buf.writeString("&#xA;" as u8*);
    else if (c == 13u8) buf.writeString("&#xD;" as u8*);
    else buf.writeByte(c as i32);
  }
}

// Compares two regular (non-namespace) attributes per W3C C14N 1.0:
// unprefixed attributes sort before prefixed attributes; prefixed attributes
// sort by (resolved namespace URI, localName), falling back to raw prefix when unbound.
function compareRegularAttr(
  a: XmlAttr,
  b: XmlAttr,
  prefixes: Vector<String>,
  uris: Vector<String>,
): i32 {
  let aColon = findColon(a.name);
  let bColon = findColon(b.name);
  let aPrefixed = aColon >= 0;
  let bPrefixed = bColon >= 0;

  if (!aPrefixed && !bPrefixed) {
    return compareLex(a.name, b.name);
  }
  if (!aPrefixed && bPrefixed) return -1;
  if (aPrefixed && !bPrefixed) return 1;

  let aPrefix = a.name.slice(0, aColon);
  let bPrefix = b.name.slice(0, bColon);
  let aNs = lookupNamespace(prefixes, uris, aPrefix) if hasNamespaceBinding(prefixes, uris, aPrefix) else aPrefix;
  let bNs = lookupNamespace(prefixes, uris, bPrefix) if hasNamespaceBinding(prefixes, uris, bPrefix) else bPrefix;

  let nsCmp = compareLex(aNs, bNs);
  if (nsCmp != 0) return nsCmp;

  let aLocal = a.name.slice(aColon + 1, a.name.len);
  let bLocal = b.name.slice(bColon + 1, b.name.len);
  let localCmp = compareLex(aLocal, bLocal);
  if (localCmp != 0) return localCmp;
  return compareLex(a.name, b.name);
}

function writeCanonicalNode(
  buf: ByteBuffer,
  node: XmlNode,
  nsPrefixes: Vector<String>,
  nsUris: Vector<String>,
): void {
  if (node.kind == XmlNodeKind.Comment) {
    return;
  }
  if (node.kind == XmlNodeKind.Text || node.kind == XmlNodeKind.CData) {
    writeC14nText(buf, node.text);
    return;
  }

  // Element
  let nsAttrs = new Vector<XmlAttr>(4);
  let regAttrs = new Vector<XmlAttr>(node.attrs.len);
  for (let i: isize = 0; i < node.attrs.len; i += 1) {
    let attr = node.attrs.get(i);
    if (isNamespaceAttr(attr.name)) {
      nsAttrs.push(attr);
    } else {
      regAttrs.push(attr);
    }
  }

  // Insertion sort namespace declarations lexicographically ("xmlns" before "xmlns:a", etc.).
  for (let i: isize = 1; i < nsAttrs.len; i += 1) {
    let key = nsAttrs.get(i);
    let j = i - 1;
    while (j >= 0 && compareLex(nsAttrs.get(j).name, key.name) > 0) {
      nsAttrs.set(j + 1, nsAttrs.get(j));
      j -= 1;
    }
    nsAttrs.set(j + 1, key);
  }

  let savedNsLen = nsPrefixes.len;

  buf.writeByte(60); // '<'
  buf.writeView(node.tag);

  // Emit non-redundant namespace declarations and extend the active scope stack.
  for (let i: isize = 0; i < nsAttrs.len; i += 1) {
    let attr = nsAttrs.get(i);
    let prefix = nsPrefixOfAttr(attr.name);
    let alreadyBound = hasNamespaceBinding(nsPrefixes, nsUris, prefix);
    let sameUri = alreadyBound && lookupNamespace(nsPrefixes, nsUris, prefix).equals(attr.value);
    if (!sameUri) {
      buf.writeByte(32); // ' '
      buf.writeView(attr.name);
      buf.writeString("=\"" as u8*);
      writeC14nAttrValue(buf, attr.value);
      buf.writeByte(34); // '"'
      nsPrefixes.push(prefix);
      nsUris.push(attr.value);
    }
  }

  // Insertion sort regular attributes by (namespace, localName) per W3C C14N 1.0.
  for (let i: isize = 1; i < regAttrs.len; i += 1) {
    let key = regAttrs.get(i);
    let j = i - 1;
    while (j >= 0 && compareRegularAttr(regAttrs.get(j), key, nsPrefixes, nsUris) > 0) {
      regAttrs.set(j + 1, regAttrs.get(j));
      j -= 1;
    }
    regAttrs.set(j + 1, key);
  }

  for (let i: isize = 0; i < regAttrs.len; i += 1) {
    let attr = regAttrs.get(i);
    buf.writeByte(32); // ' '
    buf.writeView(attr.name);
    buf.writeString("=\"" as u8*);
    writeC14nAttrValue(buf, attr.value);
    buf.writeByte(34); // '"'
  }

  buf.writeByte(62); // '>'

  for (let i: isize = 0; i < node.children.len; i += 1) {
    writeCanonicalNode(buf, node.children.get(i), nsPrefixes, nsUris);
  }

  // Always emit explicit closing tag (never self-closing `<tag/>`).
  buf.writeString("</" as u8*);
  buf.writeView(node.tag);
  buf.writeByte(62); // '>'

  nsPrefixes.len = savedNsLen;
  nsUris.len = savedNsLen;
}

// Serializes an `XmlNode` subtree in W3C Exclusive XML Canonicalization 1.0 form:
// - Namespace attributes (`xmlns`, `xmlns:*`) emitted first, sorted lexicographically
// - Regular attributes sorted by `(namespaceUri, localName)` (unprefixed first)
// - Explicit `<tag></tag>` closing tags (never `<tag/>`)
// - C14N text/attribute escaping and comment stripping
export function canonicalizeXml(node: XmlNode): String {
  let buf = new ByteBuffer(128);
  let nsPrefixes = new Vector<String>(8);
  let nsUris = new Vector<String>(8);
  writeCanonicalNode(buf, node, nsPrefixes, nsUris);
  return buf.toView();
}

// Computes Base64(SHA-256(canonicalizeXml(node))) for XMLDSig `<ds:DigestValue>`.
export function xmlDigestSha256Base64(node: XmlNode): String {
  let canon = canonicalizeXml(node);
  let digest: u8* = 0 as u8*;
  unsafe {
    digest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  }
  sha256View(canon, digest);
  return base64Encode(digest, SHA256_DIGEST_SIZE);
}

// Builds a canonical XMLDSig `<ds:SignedInfo>` fragment compatible with UBL 2.1,
// ZATCA Phase 2, JoFotara, and Peppol e-invoicing signatures.
export function buildSignedInfoXml(
  referenceUri: String,
  digestB64: String,
  sigAlgUri: String,
): String {
  let buf = new ByteBuffer(512);
  buf.writeString("<ds:SignedInfo xmlns:ds=\"" as u8*);
  buf.writeString(XMLDSIG_NS_URI);
  buf.writeString("\"><ds:CanonicalizationMethod Algorithm=\"" as u8*);
  buf.writeString(EXC_C14N_URI);
  buf.writeString("\"></ds:CanonicalizationMethod><ds:SignatureMethod Algorithm=\"" as u8*);
  writeC14nAttrValue(buf, sigAlgUri);
  buf.writeString("\"></ds:SignatureMethod><ds:Reference URI=\"" as u8*);
  writeC14nAttrValue(buf, referenceUri);
  buf.writeString("\"><ds:Transforms><ds:Transform Algorithm=\"" as u8*);
  buf.writeString(EXC_C14N_URI);
  buf.writeString("\"></ds:Transform></ds:Transforms><ds:DigestMethod Algorithm=\"" as u8*);
  buf.writeString(XMLENC_SHA256_URI);
  buf.writeString("\"></ds:DigestMethod><ds:DigestValue>" as u8*);
  writeC14nText(buf, digestB64);
  buf.writeString("</ds:DigestValue></ds:Reference></ds:SignedInfo>" as u8*);
  return buf.toView();
}
