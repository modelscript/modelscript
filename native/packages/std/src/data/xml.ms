// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight XML DOM parser and serializer (`@modelscript/std/data/xml`).
// Supports elements, attributes, self-closing `<tag/>`, comments `<!--...-->`,
// `<![CDATA[...]]>`, XML declarations `<?...?>`, and entities (`&amp;`, `&lt;`, `&gt;`,
// `&quot;`, `&apos;`, `&#NNN;`, `&#xHHH;`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Arena } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { encodeUtf8Into } from "@modelscript/std/text/unicode";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

const MAX_XML_DEPTH: i32 = 128;

export enum XmlNodeKind {
  Element = 0,
  Text = 1,
  Comment = 2,
  CData = 3,
}

export struct XmlAttr {
  name: String;
  value: String;
}

function xmlErr(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

function isXmlWs(c: u8): bool {
  return c == 32u8 || c == 9u8 || c == 10u8 || c == 13u8;
}

function isXmlNameStart(c: u8): bool {
  return (c >= 65u8 && c <= 90u8) ||
    (c >= 97u8 && c <= 122u8) ||
    c == 95u8 ||
    c == 58u8 ||
    c >= 128u8;
}

function isXmlNameChar(c: u8): bool {
  return isXmlNameStart(c) ||
    (c >= 48u8 && c <= 57u8) ||
    c == 45u8 ||
    c == 46u8;
}

export class XmlNode {
  kind: XmlNodeKind;
  tag: String;
  text: String;
  attrs: Vector<XmlAttr>;
  children: Vector<XmlNode>;

  constructor(kind: XmlNodeKind) {
    this.kind = kind;
    this.tag = String.new(0, 0);
    this.text = String.new(0, 0);
    this.attrs = new<Arena> Vector<XmlAttr>(0);
    this.children = new<Arena> Vector<XmlNode>(0);
  }

  // All vectors are arena-backed; explicit no-op prevents Heap.deallocate on arena pointers.
  destructor(): void {}

  static element(tag: String): XmlNode {
    let n = new<Arena> XmlNode(XmlNodeKind.Element);
    n.tag = tag;
    return n;
  }

  static textNode(text: String): XmlNode {
    let n = new<Arena> XmlNode(XmlNodeKind.Text);
    n.text = text;
    return n;
  }

  static comment(text: String): XmlNode {
    let n = new<Arena> XmlNode(XmlNodeKind.Comment);
    n.text = text;
    return n;
  }

  static cdata(text: String): XmlNode {
    let n = new<Arena> XmlNode(XmlNodeKind.CData);
    n.text = text;
    return n;
  }

  addAttr(name: String, value: String): void {
    this.attrs.push(XmlAttr { name: name, value: value });
  }

  getAttr(name: String): String? {
    for (let i: isize = 0; i < this.attrs.len; i += 1) {
      let a = this.attrs.get(i);
      if (a.name.equals(name)) return a.value;
    }
    return null;
  }

  hasAttr(name: String): bool {
    return this.getAttr(name) != null;
  }

  addChild(child: XmlNode): void {
    this.children.push(child);
  }

  childElement(name: String): XmlNode? {
    for (let i: isize = 0; i < this.children.len; i += 1) {
      let c = this.children.get(i);
      if (c.kind == XmlNodeKind.Element && c.tag.equals(name)) return c;
    }
    return null;
  }

  childElements(name: String): Vector<XmlNode> {
    let out = new<Arena> Vector<XmlNode>(4);
    for (let i: isize = 0; i < this.children.len; i += 1) {
      let c = this.children.get(i);
      if (c.kind == XmlNodeKind.Element && c.tag.equals(name)) out.push(c);
    }
    return out;
  }

  private collectText(buf: ByteBuffer): void {
    if (this.kind == XmlNodeKind.Text || this.kind == XmlNodeKind.CData) {
      buf.writeView(this.text);
      return;
    }
    if (this.kind == XmlNodeKind.Element) {
      for (let i: isize = 0; i < this.children.len; i += 1) {
        this.children.get(i).collectText(buf);
      }
    }
  }

  textContent(): String {
    let buf = new<Arena> ByteBuffer(32);
    this.collectText(buf);
    return buf.toView();
  }
}

function decodeXmlEntity(ent: String, pos: isize, out: ByteBuffer): void throws Error {
  if (ent.equals(String.fromCString("amp" as usize))) { out.writeByte(38); return; }
  if (ent.equals(String.fromCString("lt" as usize))) { out.writeByte(60); return; }
  if (ent.equals(String.fromCString("gt" as usize))) { out.writeByte(62); return; }
  if (ent.equals(String.fromCString("quot" as usize))) { out.writeByte(34); return; }
  if (ent.equals(String.fromCString("apos" as usize))) { out.writeByte(39); return; }
  if (ent.len >= 2 && byteAt(ent.data, 0) == 35u8) {
    let cp: i32 = 0;
    let i: isize = 1;
    let isHex = false;
    if (byteAt(ent.data, 1) == 120u8 || byteAt(ent.data, 1) == 88u8) {
      isHex = true;
      i = 2;
    }
    if (i >= ent.len) throw xmlErr(pos, "xml: invalid numeric character reference" as u8*);
    while (i < ent.len) {
      let c = byteAt(ent.data, i) as i32;
      let d: i32 = -1;
      if (c >= 48 && c <= 57) d = c - 48;
      else if (isHex && c >= 65 && c <= 70) d = c - 55;
      else if (isHex && c >= 97 && c <= 102) d = c - 87;
      else throw xmlErr(pos, "xml: invalid digit in character reference" as u8*);
      if (isHex) cp = cp * 16 + d;
      else cp = cp * 10 + d;
      if (cp > 0x10FFFF) throw xmlErr(pos, "xml: numeric character reference out of range" as u8*);
      i += 1;
    }
    let tmp = new<Arena> ByteBuffer(4);
    let written = encodeUtf8Into(cp, tmp.data);
    if (written <= 0) throw xmlErr(pos, "xml: invalid unicode scalar in character reference" as u8*);
    out.writeBytes(tmp.data, written as isize);
    return;
  }
  throw xmlErr(pos, "xml: unknown XML entity" as u8*);
}

class XmlParser {
  data: u8*;
  len: isize;
  pos: isize;
  source: String;

  constructor(source: String) {
    this.source = source;
    this.data = source.data;
    this.len = source.len;
    this.pos = 0;
  }

  private skipWs(): void {
    while (this.pos < this.len && isXmlWs(byteAt(this.data, this.pos))) {
      this.pos += 1;
    }
  }

  private startsWithCstr(cstr: u8*): bool {
    let s = String.fromCString(cstr as usize);
    if (this.pos + s.len > this.len) return false;
    for (let i: isize = 0; i < s.len; i += 1) {
      if (byteAt(this.data, this.pos + i) != byteAt(s.data, i)) return false;
    }
    return true;
  }

  private parseName(): String throws Error {
    let start = this.pos;
    if (this.pos >= this.len || !isXmlNameStart(byteAt(this.data, this.pos))) {
      throw xmlErr(this.pos, "xml: expected name" as u8*);
    }
    this.pos += 1;
    while (this.pos < this.len && isXmlNameChar(byteAt(this.data, this.pos))) {
      this.pos += 1;
    }
    return this.source.slice(start, this.pos);
  }

  private parseComment(): XmlNode throws Error {
    this.pos += 4; // '<!--'
    let start = this.pos;
    while (this.pos + 2 < this.len) {
      if (byteAt(this.data, this.pos) == 45u8 && byteAt(this.data, this.pos + 1) == 45u8 && byteAt(this.data, this.pos + 2) == 62u8) {
        let body = this.source.slice(start, this.pos);
        this.pos += 3;
        return XmlNode.comment(body);
      }
      this.pos += 1;
    }
    throw xmlErr(start, "xml: unterminated comment" as u8*);
  }

  private parseCData(): XmlNode throws Error {
    this.pos += 9; // '<![CDATA['
    let start = this.pos;
    while (this.pos + 2 < this.len) {
      if (byteAt(this.data, this.pos) == 93u8 && byteAt(this.data, this.pos + 1) == 93u8 && byteAt(this.data, this.pos + 2) == 62u8) {
        let body = this.source.slice(start, this.pos);
        this.pos += 3;
        return XmlNode.cdata(body);
      }
      this.pos += 1;
    }
    throw xmlErr(start, "xml: unterminated CDATA section" as u8*);
  }

  private skipPrologPi(): void throws Error {
    this.pos += 2; // '<?'
    let start = this.pos;
    while (this.pos + 1 < this.len) {
      if (byteAt(this.data, this.pos) == 63u8 && byteAt(this.data, this.pos + 1) == 62u8) {
        this.pos += 2;
        return;
      }
      this.pos += 1;
    }
    throw xmlErr(start, "xml: unterminated processing instruction" as u8*);
  }

  private parseAttrValue(): String throws Error {
    if (this.pos >= this.len) throw xmlErr(this.pos, "xml: expected attribute value quote" as u8*);
    let q = byteAt(this.data, this.pos);
    if (q != 34u8 && q != 39u8) {
      throw xmlErr(this.pos, "xml: attribute value must be quoted" as u8*);
    }
    this.pos += 1;
    let buf = new<Arena> ByteBuffer(16);
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == q) {
        this.pos += 1;
        return buf.toView();
      }
      if (c == 38u8) {
        let entStart = this.pos + 1;
        let semi = entStart;
        while (semi < this.len && byteAt(this.data, semi) != 59u8 && byteAt(this.data, semi) != q) semi += 1;
        if (semi >= this.len || byteAt(this.data, semi) != 59u8) {
          throw xmlErr(this.pos, "xml: unterminated entity reference" as u8*);
        }
        let ent = this.source.slice(entStart, semi);
        decodeXmlEntity(ent, this.pos, buf);
        this.pos = semi + 1;
      } else {
        buf.writeByte(c as i32);
        this.pos += 1;
      }
    }
    throw xmlErr(this.pos, "xml: unterminated attribute value" as u8*);
  }

  private parseText(): XmlNode throws Error {
    let start = this.pos;
    let buf = new<Arena> ByteBuffer(16);
    let sawEntity = false;
    while (this.pos < this.len && byteAt(this.data, this.pos) != 60u8) {
      let c = byteAt(this.data, this.pos);
      if (c == 38u8) {
        if (!sawEntity) {
          sawEntity = true;
          if (this.pos > start) buf.writeView(this.source.slice(start, this.pos));
        }
        let entStart = this.pos + 1;
        let semi = entStart;
        while (semi < this.len && byteAt(this.data, semi) != 59u8 && byteAt(this.data, semi) != 60u8) semi += 1;
        if (semi >= this.len || byteAt(this.data, semi) != 59u8) {
          throw xmlErr(this.pos, "xml: unterminated entity reference" as u8*);
        }
        let ent = this.source.slice(entStart, semi);
        decodeXmlEntity(ent, this.pos, buf);
        this.pos = semi + 1;
      } else {
        if (sawEntity) buf.writeByte(c as i32);
        this.pos += 1;
      }
    }
    if (!sawEntity) {
      return XmlNode.textNode(this.source.slice(start, this.pos));
    }
    return XmlNode.textNode(buf.toView());
  }

  parseElement(depth: i32): XmlNode throws Error {
    if (depth > MAX_XML_DEPTH) throw xmlErr(this.pos, "xml: nesting depth exceeded" as u8*);
    if (this.pos >= this.len || byteAt(this.data, this.pos) != 60u8) {
      throw xmlErr(this.pos, "xml: expected '<'" as u8*);
    }
    this.pos += 1; // '<'
    let tagName = this.parseName();
    let elem = XmlNode.element(tagName);

    while (this.pos < this.len) {
      this.skipWs();
      if (this.pos >= this.len) throw xmlErr(this.pos, "xml: unterminated start tag" as u8*);
      if (byteAt(this.data, this.pos) == 47u8 && this.pos + 1 < this.len && byteAt(this.data, this.pos + 1) == 62u8) {
        this.pos += 2; // '/>'
        return elem;
      }
      if (byteAt(this.data, this.pos) == 62u8) {
        this.pos += 1; // '>'
        break;
      }
      let attrName = this.parseName();
      this.skipWs();
      if (this.pos >= this.len || byteAt(this.data, this.pos) != 61u8) {
        throw xmlErr(this.pos, "xml: expected '=' after attribute name" as u8*);
      }
      this.pos += 1; // '='
      this.skipWs();
      let attrVal = this.parseAttrValue();
      elem.addAttr(attrName, attrVal);
    }

    // Parse children until matching </tagName>
    while (this.pos < this.len) {
      if (byteAt(this.data, this.pos) == 60u8) {
        if (this.startsWithCstr("<!--" as u8*)) {
          elem.addChild(this.parseComment());
        } else if (this.startsWithCstr("<![CDATA[" as u8*)) {
          elem.addChild(this.parseCData());
        } else if (this.startsWithCstr("<?" as u8*)) {
          this.skipPrologPi();
        } else if (this.pos + 1 < this.len && byteAt(this.data, this.pos + 1) == 47u8) {
          this.pos += 2; // '</'
          let closeName = this.parseName();
          this.skipWs();
          if (this.pos >= this.len || byteAt(this.data, this.pos) != 62u8) {
            throw xmlErr(this.pos, "xml: expected '>' in closing tag" as u8*);
          }
          this.pos += 1;
          if (!closeName.equals(tagName)) {
            throw xmlErr(this.pos, "xml: mismatched closing tag" as u8*);
          }
          return elem;
        } else {
          elem.addChild(this.parseElement(depth + 1));
        }
      } else {
        elem.addChild(this.parseText());
      }
    }

    throw xmlErr(this.pos, "xml: unclosed element tag" as u8*);
  }

  parseRoot(): XmlNode throws Error {
    while (this.pos < this.len) {
      this.skipWs();
      if (this.pos >= this.len) break;
      if (this.startsWithCstr("<?" as u8*)) {
        this.skipPrologPi();
      } else if (this.startsWithCstr("<!--" as u8*)) {
        let _c = this.parseComment();
        let _u = _c;
      } else {
        break;
      }
    }
    if (this.pos >= this.len) {
      throw xmlErr(this.pos, "xml: empty document" as u8*);
    }
    let root = this.parseElement(0);
    while (this.pos < this.len) {
      this.skipWs();
      if (this.pos >= this.len) break;
      if (this.startsWithCstr("<!--" as u8*)) {
        let _c = this.parseComment();
        let _u = _c;
      } else {
        throw xmlErr(this.pos, "xml: unexpected trailing content after root element" as u8*);
      }
    }
    return root;
  }
}

export function parseXml(text: String): XmlNode throws Error {
  let parser = new<Arena> XmlParser(text);
  return parser.parseRoot();
}

function writeEscapedXml(buf: ByteBuffer, s: String, forAttr: bool): void {
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s.data, i);
    if (c == 38u8) buf.writeString("&amp;" as u8*);
    else if (c == 60u8) buf.writeString("&lt;" as u8*);
    else if (c == 62u8) buf.writeString("&gt;" as u8*);
    else if (forAttr && c == 34u8) buf.writeString("&quot;" as u8*);
    else buf.writeByte(c as i32);
  }
}

function writeXmlNode(buf: ByteBuffer, node: XmlNode): void {
  if (node.kind == XmlNodeKind.Text) {
    writeEscapedXml(buf, node.text, false);
    return;
  }
  if (node.kind == XmlNodeKind.Comment) {
    buf.writeString("<!--" as u8*);
    buf.writeView(node.text);
    buf.writeString("-->" as u8*);
    return;
  }
  if (node.kind == XmlNodeKind.CData) {
    buf.writeString("<![CDATA[" as u8*);
    buf.writeView(node.text);
    buf.writeString("]]>" as u8*);
    return;
  }
  // Element
  buf.writeByte(60);
  buf.writeView(node.tag);
  for (let i: isize = 0; i < node.attrs.len; i += 1) {
    let a = node.attrs.get(i);
    buf.writeByte(32);
    buf.writeView(a.name);
    buf.writeString("=\"" as u8*);
    writeEscapedXml(buf, a.value, true);
    buf.writeByte(34);
  }
  if (node.children.len == 0) {
    buf.writeString("/>" as u8*);
    return;
  }
  buf.writeByte(62);
  for (let i: isize = 0; i < node.children.len; i += 1) {
    writeXmlNode(buf, node.children.get(i));
  }
  buf.writeString("</" as u8*);
  buf.writeView(node.tag);
  buf.writeByte(62);
}

export function stringifyXml(node: XmlNode): String {
  let buf = new<Arena> ByteBuffer(64);
  writeXmlNode(buf, node);
  return buf.toView();
}
