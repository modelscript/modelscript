// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 18 tests: regex flags/groups/lazy/Unicode properties, YAML & XML parsers, CLI subcommands & env fallback.
import { ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { assertNearF64 } from "@modelscript/std/test/assert";
import {
  Regex,
  RegexFlags,
  RegexMatch,
  compileRegex,
} from "@modelscript/std/regex";
import {
  XmlNode,
  XmlNodeKind,
  YamlKind,
  YamlValue,
  parseXml,
  parseYaml,
  stringifyXml,
} from "@modelscript/std/data";
import { CliParser, CliResult } from "@modelscript/std/cli";
import { getEnvironment } from "@modelscript/std/sys/env";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

export function test_regex_flags_and_inline(): i32 {
  let fNone = RegexFlags.none();
  if (fNone.ignoreCase || fNone.multiline || fNone.dotAll) return 1;
  let fAll = RegexFlags.of(true, true, true);
  if (!fAll.ignoreCase || !fAll.multiline || !fAll.dotAll) return 2;

  // Multiline via compileWithFlags
  let text = sv("alpha\nbeta\ngamma" as u8*);
  let rNoMl = Regex.compileWithFlags(sv("^beta$" as u8*), RegexFlags.none()) catch (e) { let _e = e; return 3; };
  if (rNoMl.isMatch(text)) return 4;

  let rMl = Regex.compileWithFlags(sv("^beta$" as u8*), RegexFlags.of(false, true, false)) catch (e) { let _e = e; return 5; };
  let mlMatch: RegexMatch? = rMl.findMatch(text);
  if (mlMatch == null || mlMatch.start != 6 || mlMatch.end != 10) return 6;

  // DotAll via compileWithFlags
  let rNoDs = Regex.compileWithFlags(sv("a.b" as u8*), RegexFlags.none()) catch (e) { let _e = e; return 7; };
  if (rNoDs.isMatch(sv("a\nb" as u8*))) return 8;

  let rDs = Regex.compileWithFlags(sv("a.b" as u8*), RegexFlags.of(false, false, true)) catch (e) { let _e = e; return 9; };
  if (!rDs.isFullMatch(sv("a\nb" as u8*))) return 10;

  // Inline (?m) and (?-m)
  let rInlineMl = compileRegex(sv("(?m)^beta$" as u8*)) catch (e) { let _e = e; return 11; };
  if (!rInlineMl.isMatch(text)) return 12;

  let rInlineOffMl = compileRegex(sv("(?m)(?-m)^beta$" as u8*)) catch (e) { let _e = e; return 13; };
  if (rInlineOffMl.isMatch(text)) return 14;

  // Inline (?s) and (?-s)
  let rInlineDs = compileRegex(sv("(?s)a.b(?-s)c.d" as u8*)) catch (e) { let _e = e; return 15; };
  if (!rInlineDs.isFullMatch(sv("a\nbcxd" as u8*))) return 16;
  if (rInlineDs.isFullMatch(sv("a\nbc\nd" as u8*))) return 17;

  // Scoped (?s:...) and combined (?im)
  let rScoped = compileRegex(sv("(?s:a.b).c" as u8*)) catch (e) { let _e = e; return 18; };
  if (!rScoped.isFullMatch(sv("a\nbxc" as u8*))) return 19;
  if (rScoped.isFullMatch(sv("a\nb\nc" as u8*))) return 20;

  let rCombined = compileRegex(sv("(?im)^BETA$" as u8*)) catch (e) { let _e = e; return 21; };
  if (!rCombined.isMatch(text)) return 22;

  // Non-capturing (?:...)
  let rNc = compileRegex(sv("(?:ab)+(\\d+)" as u8*)) catch (e) { let _e = e; return 23; };
  let ncMatch = rNc.findMatch(sv("abab42" as u8*));
  if (ncMatch == null) return 24;
  if (ncMatch.groupCount != 1) return 25;
  if (!ncMatch.groupText(sv("abab42" as u8*), 1).equals(sv("42" as u8*))) return 26;

  // Invalid inline modifier throws
  let failed = false;
  try {
    let _bad = compileRegex(sv("(?z)abc" as u8*));
    let _u = _bad;
  } catch (e) {
    failed = e.kind == ErrorKind.InvalidInput && e.hasMessage();
  }
  if (!failed) return 27;

  return 0;
}

export function test_regex_capture_groups(): i32 {
  let src = sv("date=2026-12-21 ok" as u8*);
  let rDate = compileRegex(sv("(\\d{4})-(\\d{2})-(\\d{2})" as u8*)) catch (e) { let _e = e; return 1; };
  let m = rDate.findMatch(src);
  if (m == null) return 2;
  if (m.groupCount != 3) return 3;
  if (!m.groupText(src, 0).equals(sv("2026-12-21" as u8*))) return 4;
  if (!m.groupText(src, 1).equals(sv("2026" as u8*))) return 5;
  if (!m.groupText(src, 2).equals(sv("12" as u8*))) return 6;
  if (!m.groupText(src, 3).equals(sv("21" as u8*))) return 7;
  if (m.groupStart(1) != 5 || m.groupEnd(1) != 9) return 8;
  if (m.groupStart(4) != -1 || m.groupEnd(-1) != -1) return 9;
  if (!m.groupText(src, 4).equals(sv("" as u8*))) return 10;

  // Nested groups
  let nSrc = sv("ab" as u8*);
  let rNest = compileRegex(sv("((a)(b))" as u8*)) catch (e) { let _e = e; return 11; };
  let nm = rNest.findMatch(nSrc);
  if (nm == null || nm.groupCount != 3) return 12;
  if (!nm.groupText(nSrc, 1).equals(sv("ab" as u8*))) return 13;
  if (!nm.groupText(nSrc, 2).equals(sv("a" as u8*))) return 14;
  if (!nm.groupText(nSrc, 3).equals(sv("b" as u8*))) return 15;

  // Optional unmatched branch
  let oSrc = sv("b" as u8*);
  let rAlt = compileRegex(sv("(a)|(b)" as u8*)) catch (e) { let _e = e; return 16; };
  let om = rAlt.findMatch(oSrc);
  if (om == null || om.groupCount != 2) return 17;
  if (om.groupStart(1) != -1 || om.groupEnd(1) != -1) return 18;
  if (!om.groupText(oSrc, 1).equals(sv("" as u8*))) return 19;
  if (!om.groupText(oSrc, 2).equals(sv("b" as u8*))) return 20;

  // findAll with groups
  let kvSrc = sv("k1=10 k2=20 k3=30" as u8*);
  let rKv = compileRegex(sv("(\\w+)=(\\d+)" as u8*)) catch (e) { let _e = e; return 21; };
  let all = rKv.findAll(kvSrc);
  if (all.len != 3) return 22;
  if (!all.get(0).groupText(kvSrc, 1).equals(sv("k1" as u8*))) return 23;
  if (!all.get(0).groupText(kvSrc, 2).equals(sv("10" as u8*))) return 24;
  if (!all.get(2).groupText(kvSrc, 1).equals(sv("k3" as u8*))) return 25;
  if (!all.get(2).groupText(kvSrc, 2).equals(sv("30" as u8*))) return 26;

  return 0;
}

export function test_regex_lazy_quantifiers(): i32 {
  // *? vs *
  let s1 = sv("axbyb" as u8*);
  let rGreedyStar = compileRegex(sv("a.*b" as u8*)) catch (e) { let _e = e; return 1; };
  let rLazyStar = compileRegex(sv("a.*?b" as u8*)) catch (e) { let _e = e; return 2; };
  let mg1 = rGreedyStar.findMatch(s1);
  let ml1 = rLazyStar.findMatch(s1);
  if (mg1 == null || mg1.start != 0 || mg1.end != 5) return 3;
  if (ml1 == null || ml1.start != 0 || ml1.end != 3) return 4;

  // a*? matches empty at pos 0
  let rEmptyLazy = compileRegex(sv("a*?" as u8*)) catch (e) { let _e = e; return 5; };
  let me = rEmptyLazy.findMatch(sv("aaa" as u8*));
  if (me == null || me.start != 0 || me.end != 0) return 6;

  // +? vs +
  let tags = sv("<a><b>" as u8*);
  let rGreedyPlus = compileRegex(sv("<.+>" as u8*)) catch (e) { let _e = e; return 7; };
  let rLazyPlus = compileRegex(sv("<.+?>" as u8*)) catch (e) { let _e = e; return 8; };
  let tg = rGreedyPlus.findMatch(tags);
  let tl = rLazyPlus.findMatch(tags);
  if (tg == null || tg.end != 6) return 9;
  if (tl == null || tl.end != 3) return 10;
  let allTags = rLazyPlus.findAll(tags);
  if (allTags.len != 2) return 11;

  // ?? vs ?
  let rGreedyOpt = compileRegex(sv("a?" as u8*)) catch (e) { let _e = e; return 12; };
  let rLazyOpt = compileRegex(sv("a??" as u8*)) catch (e) { let _e = e; return 13; };
  let og = rGreedyOpt.findMatch(sv("a" as u8*));
  let ol = rLazyOpt.findMatch(sv("a" as u8*));
  if (og == null || og.end != 1) return 14;
  if (ol == null || ol.end != 0) return 15;

  // Lazy + capture groups
  let sAaa = sv("aaa" as u8*);
  let rCgGreedy = compileRegex(sv("(a*)(a+)" as u8*)) catch (e) { let _e = e; return 16; };
  let rCgLazy = compileRegex(sv("(a*?)(a+)" as u8*)) catch (e) { let _e = e; return 17; };
  let cg = rCgGreedy.findMatch(sAaa);
  let cl = rCgLazy.findMatch(sAaa);
  if (cg == null || !cg.groupText(sAaa, 1).equals(sv("aa" as u8*)) || !cg.groupText(sAaa, 2).equals(sv("a" as u8*))) return 18;
  if (cl == null || !cl.groupText(sAaa, 1).equals(sv("" as u8*)) || !cl.groupText(sAaa, 2).equals(sv("aaa" as u8*))) return 19;

  // Lazy braced quantifier {1,3}?
  let rBraceLazy = compileRegex(sv("a{1,3}?" as u8*)) catch (e) { let _e = e; return 20; };
  let bl = rBraceLazy.findMatch(sAaa);
  if (bl == null || bl.start != 0 || bl.end != 1) return 21;

  return 0;
}

export function test_regex_unicode_properties(): i32 {
  // \p{L} covers ASCII, Latin-1, Greek, CJK
  let rL = compileRegex(sv("^\\p{L}+$" as u8*)) catch (e) { let _e = e; return 1; };
  if (!rL.isFullMatch(sv("hello" as u8*))) return 2;
  if (!rL.isFullMatch(sv("café" as u8*))) return 3;
  if (!rL.isFullMatch(sv("αβγ" as u8*))) return 4;
  if (!rL.isFullMatch(sv("中文" as u8*))) return 5;
  if (rL.isFullMatch(sv("abc123" as u8*))) return 6;
  if (rL.isFullMatch(sv("a b" as u8*))) return 7;

  // \p{N} covers ASCII and Arabic-Indic digits
  let rN = compileRegex(sv("^\\p{N}+$" as u8*)) catch (e) { let _e = e; return 8; };
  if (!rN.isFullMatch(sv("12345" as u8*))) return 9;
  if (!rN.isFullMatch(sv("٠١٢" as u8*))) return 10;
  if (rN.isFullMatch(sv("12a" as u8*))) return 11;

  // \p{Z} covers ASCII space, tab, and UTF-8 NBSP (U+00A0 = 0xC2 0xA0)
  let nbspBuf = new ByteBuffer(4);
  nbspBuf.writeByte(0xC2);
  nbspBuf.writeByte(0xA0);
  let nbsp = nbspBuf.toView();

  let rZ = compileRegex(sv("^\\p{Z}+$" as u8*)) catch (e) { let _e = e; return 12; };
  if (!rZ.isFullMatch(sv(" \t" as u8*))) return 13;
  if (!rZ.isFullMatch(nbsp)) return 14;
  if (rZ.isFullMatch(sv("a" as u8*))) return 15;

  // Negated \P{L}, \P{N}, \P{Z}
  let rNL = compileRegex(sv("^\\P{L}+$" as u8*)) catch (e) { let _e = e; return 16; };
  if (!rNL.isFullMatch(sv("123 !" as u8*))) return 17;
  if (rNL.isFullMatch(sv("café" as u8*))) return 18;

  let rNN = compileRegex(sv("^\\P{N}+$" as u8*)) catch (e) { let _e = e; return 19; };
  if (!rNN.isFullMatch(sv("café " as u8*))) return 20;
  if (rNN.isFullMatch(sv("٠١" as u8*))) return 21;

  let aNbspBBuf = new ByteBuffer(8);
  aNbspBBuf.writeByte(97);
  aNbspBBuf.writeByte(0xC2);
  aNbspBBuf.writeByte(0xA0);
  aNbspBBuf.writeByte(98);
  let rNZ = compileRegex(sv("^\\P{Z}+$" as u8*)) catch (e) { let _e = e; return 22; };
  if (!rNZ.isFullMatch(sv("café123" as u8*))) return 23;
  if (rNZ.isFullMatch(aNbspBBuf.toView())) return 24;

  // Combined Unicode + capture groups
  let uBuf = new ByteBuffer(24);
  uBuf.writeView(sv("café" as u8*));
  uBuf.writeByte(0xC2);
  uBuf.writeByte(0xA0);
  uBuf.writeView(sv("١٢" as u8*));
  let uText = uBuf.toView();
  let rComb = compileRegex(sv("(\\p{L}+)\\p{Z}+(\\p{N}+)" as u8*)) catch (e) { let _e = e; return 25; };
  let um = rComb.findMatch(uText);
  if (um == null) return 26;
  if (!um.groupText(uText, 1).equals(sv("café" as u8*))) return 27;
  if (!um.groupText(uText, 2).equals(sv("١٢" as u8*))) return 28;

  // Invalid \p syntax errors
  let bad = new Vector<String>(4);
  bad.push(sv("\\p" as u8*));
  bad.push(sv("\\p{X}" as u8*));
  bad.push(sv("\\p{L" as u8*));
  for (let i: isize = 0; i < bad.len; i += 1) {
    let failed = false;
    try {
      let _r = compileRegex(bad.get(i));
      let _u = _r;
    } catch (e) {
      failed = e.kind == ErrorKind.InvalidInput && e.hasMessage();
    }
    if (!failed) return 30 + (i as i32);
  }

  return 0;
}

export function test_yaml_parser(): i32 {
  let empty = parseYaml(sv("# only comment\n\n" as u8*)) catch (e) { let _e = e; return 1; };
  if (empty.kind != YamlKind.Null || !empty.isNull()) return 2;

  let src = sv("---\n# application config\nname: ModelScript # inline comment\nversion: 18\noffset: -7\nratio: 3.14\nsci: 1.5e-2\nenabled: true\ndebug: false\nnothing: null\ntilde: ~\ndouble_q: \"hello\\n#world\"\nsingle_q: 'it''s #fine'\nurl: http://example.com#frag\nserver:\n  host: 127.0.0.1\n  port: 8080\n  tls:\n    strict: True\ntags: [alpha, \"beta\", 42]\nflow_map: {k: v, n: 9}\nitems:\n  - one\n  - two\n  - three\nusers:\n  - name: Alice\n    age: 30\n  - name: Bob\n    age: 25\n...\n" as u8*);
  let doc: YamlValue = parseYaml(src) catch (e) { let _e = e; return 3; };
  if (doc.kind != YamlKind.Map) return 4;

  let name = doc.getStr(sv("name" as u8*));
  if (name == null || !name.equals(sv("ModelScript" as u8*))) return 5;
  let ver = doc.getInt(sv("version" as u8*));
  if (ver == null || ver != (18 as i64)) return 6;
  let off = doc.getInt(sv("offset" as u8*));
  if (off == null || off != (-7 as i64)) return 7;
  let ratio = doc.getFloat(sv("ratio" as u8*));
  if (ratio == null || assertNearF64(ratio, 3.14, 1e-9) != 0) return 8;
  let sci = doc.getFloat(sv("sci" as u8*));
  if (sci == null || assertNearF64(sci, 0.015, 1e-9) != 0) return 9;
  let en = doc.getBool(sv("enabled" as u8*));
  if (en == null || !en) return 10;
  let dbg = doc.getBool(sv("debug" as u8*));
  if (dbg == null || dbg) return 11;
  let n1 = doc.get(sv("nothing" as u8*));
  if (n1 == null || !n1.isNull()) return 12;
  let n2 = doc.get(sv("tilde" as u8*));
  if (n2 == null || !n2.isNull()) return 13;

  let dq = doc.getStr(sv("double_q" as u8*));
  unsafe { if (dq == null || dq.len != 12 || dq.data[5] != 10u8 || dq.data[6] != 35u8) return 14; }
  let sq = doc.getStr(sv("single_q" as u8*));
  if (sq == null || !sq.equals(sv("it's #fine" as u8*))) return 15;
  let url = doc.getStr(sv("url" as u8*));
  if (url == null || !url.equals(sv("http://example.com#frag" as u8*))) return 16;

  // Nested mapping
  let server = doc.get(sv("server" as u8*));
  if (server == null || !server.isMap()) return 17;
  let host = server.getStr(sv("host" as u8*));
  if (host == null || !host.equals(sv("127.0.0.1" as u8*))) return 18;
  let port = server.getInt(sv("port" as u8*));
  if (port == null || port != (8080 as i64)) return 19;
  let tls = server.get(sv("tls" as u8*));
  if (tls == null || !tls.isMap()) return 20;
  let strict = tls.getBool(sv("strict" as u8*));
  if (strict == null || !strict) return 21;

  // Flow sequence and mapping
  let tags = doc.get(sv("tags" as u8*));
  if (tags == null || !tags.isSeq() || tags.len() != 3) return 22;
  let t2 = tags.at(2);
  if (t2 == null || !t2.isInt() || t2.intVal != (42 as i64)) return 23;
  let fm = doc.get(sv("flow_map" as u8*));
  if (fm == null || !fm.isMap() || fm.getInt(sv("n" as u8*)) != (9 as i64)) return 24;

  // Block sequence of scalars
  let items = doc.get(sv("items" as u8*));
  if (items == null || !items.isSeq() || items.len() != 3) return 25;
  let it1 = items.at(1);
  if (it1 == null || !it1.isStr() || !it1.strVal.equals(sv("two" as u8*))) return 26;

  // Block sequence of mappings
  let users = doc.get(sv("users" as u8*));
  if (users == null || !users.isSeq() || users.len() != 2) return 27;
  let u0 = users.at(0);
  if (u0 == null || !u0.isMap()) return 28;
  let u0Name = u0.getStr(sv("name" as u8*));
  if (u0Name == null || !u0Name.equals(sv("Alice" as u8*))) return 29;
  let u1 = users.at(1);
  if (u1 == null || u1.getInt(sv("age" as u8*)) != (25 as i64)) return 30;

  // Error cases
  let bad = new Vector<String>(5);
  bad.push(sv("a:\n\tb: 1\n" as u8*));
  bad.push(sv("a: \"unterminated\n" as u8*));
  bad.push(sv("a: 'unterminated\n" as u8*));
  bad.push(sv("a: 1\n  b: 2\n" as u8*));
  bad.push(sv("a: 1\nnotamap\n" as u8*));
  for (let i: isize = 0; i < bad.len; i += 1) {
    let failed = false;
    try {
      let _d = parseYaml(bad.get(i));
      let _u = _d;
    } catch (e) {
      failed = e.kind == ErrorKind.InvalidInput && e.hasMessage();
    }
    if (!failed) return 40 + (i as i32);
  }

  return 0;
}

export function test_xml_parser_and_stringify(): i32 {
  let src = sv("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!-- top comment -->\n<root id=\"42\" label='a &amp; b &quot;q&quot; &apos;s&apos;'><!-- inside --><item name=\"first\">hello &lt;world&gt; &#65;&#x42;</item><empty flag=\"yes\"/><raw><![CDATA[x < y & z > w]]></raw></root>" as u8*);
  let root: XmlNode = parseXml(src) catch (e) { let _e = e; return 1; };
  if (root.kind != XmlNodeKind.Element) return 2;
  if (!root.tag.equals(sv("root" as u8*))) return 3;

  let id = root.getAttr(sv("id" as u8*));
  if (id == null || !id.equals(sv("42" as u8*))) return 4;
  let label = root.getAttr(sv("label" as u8*));
  if (label == null || !label.equals(sv("a & b \"q\" 's'" as u8*))) return 5;
  if (!root.hasAttr(sv("id" as u8*)) || root.hasAttr(sv("missing" as u8*))) return 6;

  // Comment child
  if (root.children.len != 4) return 7;
  let c0 = root.children.get(0);
  if (c0.kind != XmlNodeKind.Comment || !c0.text.equals(sv(" inside " as u8*))) return 8;

  // Element child with decoded entities and numeric refs
  let item = root.childElement(sv("item" as u8*));
  if (item == null) return 9;
  if (!item.textContent().equals(sv("hello <world> AB" as u8*))) return 10;

  // Self-closing element
  let empty = root.childElement(sv("empty" as u8*));
  if (empty == null || empty.children.len != 0) return 11;
  let flag = empty.getAttr(sv("flag" as u8*));
  if (flag == null || !flag.equals(sv("yes" as u8*))) return 12;

  // CDATA preserved verbatim
  let raw = root.childElement(sv("raw" as u8*));
  if (raw == null || raw.children.len != 1) return 13;
  let cd = raw.children.get(0);
  if (cd.kind != XmlNodeKind.CData || !cd.text.equals(sv("x < y & z > w" as u8*))) return 14;

  // Round-trip stringifyXml -> parseXml
  let out = stringifyXml(root);
  if (!out.contains(sv("<empty flag=\"yes\"/>" as u8*))) return 15;
  if (!out.contains(sv("<![CDATA[x < y & z > w]]>" as u8*))) return 16;
  if (!out.contains(sv("<!-- inside -->" as u8*))) return 17;
  let reparsed = parseXml(out) catch (e) { let _e = e; return 18; };
  let rItem = reparsed.childElement(sv("item" as u8*));
  if (rItem == null || !rItem.textContent().equals(sv("hello <world> AB" as u8*))) return 19;
  let rLabel = reparsed.getAttr(sv("label" as u8*));
  if (rLabel == null || !rLabel.equals(sv("a & b \"q\" 's'" as u8*))) return 20;

  // Error cases
  let bad = new Vector<String>(6);
  bad.push(sv("" as u8*));
  bad.push(sv("<a></b>" as u8*));
  bad.push(sv("<a>unclosed" as u8*));
  bad.push(sv("<!-- unclosed" as u8*));
  bad.push(sv("<a><![CDATA[oops</a>" as u8*));
  bad.push(sv("<a>&bogus;</a>" as u8*));
  for (let i: isize = 0; i < bad.len; i += 1) {
    let failed = false;
    try {
      let _n = parseXml(bad.get(i));
      let _u = _n;
    } catch (e) {
      failed = e.kind == ErrorKind.InvalidInput && e.hasMessage();
    }
    if (!failed) return 30 + (i as i32);
  }

  return 0;
}

export function test_cli_wave18_subcommands_and_env(): i32 {
  let parser = new CliParser();
  parser.addSubcommandWithHelp(sv("build" as u8*), sv("Compile the project" as u8*));
  parser.addSubcommand(sv("test" as u8*));
  parser.setSubcommandHelp(sv("test" as u8*), sv("Run test suite" as u8*));
  parser.addStringWithEnv(
    sv("path-val" as u8*),
    sv("P" as u8*),
    sv("PATH" as u8*),
    sv("fallback-path" as u8*),
    sv("Search path" as u8*)
  );
  parser.addStringWithEnv(
    sv("missing-env" as u8*),
    sv("" as u8*),
    sv("MSX_WAVE18_DEFINITELY_UNSET_VAR_999" as u8*),
    sv("default-val" as u8*),
    sv("Unset env fallback" as u8*)
  );

  let help = parser.formatHelp(sv("msx" as u8*));
  if (!help.contains(sv("Compile the project" as u8*))) return 1;
  if (!help.contains(sv("Run test suite" as u8*))) return 2;
  if (!help.contains(sv("[env: PATH]" as u8*))) return 3;

  // Subcommand recognized + env fallback active when flag omitted
  let args1 = new Vector<String>(2);
  args1.push(sv("build" as u8*));
  let res1: CliResult = parser.parse(args1) catch (e) { let _e = e; return 4; };
  let sub1 = res1.getSubcommand();
  if (sub1 == null || !sub1.equals(sv("build" as u8*))) return 5;
  if (!res1.hasSubcommand()) return 6;
  if (!res1.getStr(sv("missing-env" as u8*)).equals(sv("default-val" as u8*))) return 7;

  let realPath = getEnvironment(sv("PATH" as u8*));
  if (realPath != null && realPath.len > 0) {
    if (!res1.getStr(sv("path-val" as u8*)).equals(realPath)) return 8;
  } else {
    if (!res1.getStr(sv("path-val" as u8*)).equals(sv("fallback-path" as u8*))) return 9;
  }

  // CLI flag overrides env var
  let args2 = new Vector<String>(4);
  args2.push(sv("--path-val=override" as u8*));
  args2.push(sv("other" as u8*));
  let res2 = parser.parse(args2) catch (e) { let _e = e; return 10; };
  if (res2.getSubcommand() != null || res2.hasSubcommand()) return 11;
  if (!res2.getStr(sv("path-val" as u8*)).equals(sv("override" as u8*))) return 12;
  if (res2.positionals.len != 1) return 13;

  return 0;
}
