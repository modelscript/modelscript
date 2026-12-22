// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 17 tests: refactored json/, regex/, data/{ini,toml}, and cli/ barrels and APIs.
import { ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import { assertNearF64 } from "@modelscript/std/test/assert";
import {
  Json,
  JsonPath,
  JsonQueryKind,
  JsonReader,
  JsonTokenKind,
  JsonValue,
  MAX_PATH_DEPTH,
  jsonQueryString,
  parseJson,
  stringifyJson,
  unescapeJsonString,
} from "@modelscript/std/json";
import { Regex, RegexMatch, compileRegex } from "@modelscript/std/regex";
import {
  IniDocument,
  TomlDocument,
  TomlKind,
  TomlValue,
  parseIni,
  parseToml,
} from "@modelscript/std/data";
import { CliParser, CliResult, FlagKind } from "@modelscript/std/cli";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

export function test_json_barrel_and_wrappers(): i32 {
  if (MAX_PATH_DEPTH != 32) return 1;

  let doc = sv("{\"name\":\"Alice\",\"active\":true,\"score\":98.5,\"count\":42,\"items\":[{\"tag\":\"alpha\",\"price\":10.25},{\"tag\":\"beta\",\"price\":5.75}]}" as u8*);

  // Json.parse / Json.stringify wrappers
  let parsed = Json.parse(doc) catch (e) { let _e = e; return 2; };
  switch (parsed) {
    JsonValue.Object(obj) => {
      if (obj.len != 5) return 3;
    }
    _ => { return 4; }
  }
  let rt = Json.stringify(parsed);
  let reparsed = parseJson(rt) catch (e) { let _e = e; return 5; };
  if (stringifyJson(reparsed).len <= 0) return 6;

  // Stream re-exports through @modelscript/std/json barrel
  let reader = new JsonReader(sv("{\"k\":\"a\\nb\"}" as u8*));
  let t0 = reader.nextToken() catch (e) { let _e = e; return 7; };
  if (t0.kind != JsonTokenKind.ObjectStart) return 8;
  let t1 = reader.nextToken() catch (e) { let _e = e; return 9; };
  if (t1.kind != JsonTokenKind.Key || !t1.text.equals(sv("k" as u8*))) return 10;
  let t2 = reader.nextToken() catch (e) { let _e = e; return 11; };
  if (t2.kind != JsonTokenKind.String) return 12;
  let decoded = unescapeJsonString(t2.text) catch (e) { let _e = e; return 13; };
  unsafe { if (decoded.len != 3 || decoded.data[1] != 10u8) return 14; }

  // JsonPath static wrapper methods + free function re-export
  let qv = JsonPath.queryFirst(doc, sv("$.active" as u8*)) catch (e) { let _e = e; return 15; };
  if (qv.kind != JsonQueryKind.Bool || !qv.boolVal) return 16;

  let name = JsonPath.queryString(doc, sv("$.name" as u8*)) catch (e) { let _e = e; return 17; };
  if (name == null || !name.equals(sv("Alice" as u8*))) return 18;

  let name2 = jsonQueryString(doc, sv("$.name" as u8*)) catch (e) { let _e = e; return 19; };
  if (name2 == null || !name2.equals(sv("Alice" as u8*))) return 20;

  let score = JsonPath.queryF64(doc, sv("$.score" as u8*)) catch (e) { let _e = e; return 21; };
  if (score == null || assertNearF64(score, 98.5, 1e-9) != 0) return 22;

  let count = JsonPath.queryI64(doc, sv("$.count" as u8*)) catch (e) { let _e = e; return 23; };
  if (count == null || count != (42 as i64)) return 24;

  let active = JsonPath.queryBool(doc, sv("$.active" as u8*)) catch (e) { let _e = e; return 25; };
  if (active == null || !active) return 26;

  let itemCnt = JsonPath.queryCount(doc, sv("$.items[*]" as u8*)) catch (e) { let _e = e; return 27; };
  if (itemCnt != 2) return 28;

  let sum = JsonPath.querySumF64(doc, sv("$.items[*].price" as u8*)) catch (e) { let _e = e; return 29; };
  if (assertNearF64(sum, 16.0, 1e-9) != 0) return 30;

  let tags = JsonPath.queryStrings(doc, sv("$.items[*].tag" as u8*)) catch (e) { let _e = e; return 31; };
  if (tags.len != 2) return 32;
  if (!tags.get(0).equals(sv("alpha" as u8*)) || !tags.get(1).equals(sv("beta" as u8*))) return 33;

  return 0;
}

export function test_regex_quantifiers_boundaries_and_icase(): i32 {
  // Exact {m}
  let rExact = compileRegex(sv("^\\d{4}-\\d{2}-\\d{2}$" as u8*)) catch (e) { let _e = e; return 1; };
  if (!rExact.isFullMatch(sv("2026-12-21" as u8*))) return 2;
  if (rExact.isFullMatch(sv("26-12-21" as u8*))) return 3;
  if (rExact.isFullMatch(sv("2026-12-211" as u8*))) return 4;

  // Bounded {m,n}
  let rRange = compileRegex(sv("^(ab){2,3}$" as u8*)) catch (e) { let _e = e; return 5; };
  if (rRange.isFullMatch(sv("ab" as u8*))) return 6;
  if (!rRange.isFullMatch(sv("abab" as u8*))) return 7;
  if (!rRange.isFullMatch(sv("ababab" as u8*))) return 8;
  if (rRange.isFullMatch(sv("abababab" as u8*))) return 9;

  // Zero-min bounded {0,2} and {0}
  let rZero = compileRegex(sv("^xa{0,2}y$" as u8*)) catch (e) { let _e = e; return 10; };
  if (!rZero.isFullMatch(sv("xy" as u8*))) return 11;
  if (!rZero.isFullMatch(sv("xay" as u8*))) return 12;
  if (!rZero.isFullMatch(sv("xaay" as u8*))) return 13;
  if (rZero.isFullMatch(sv("xaaay" as u8*))) return 14;

  let rZeroExact = compileRegex(sv("^xa{0}y$" as u8*)) catch (e) { let _e = e; return 15; };
  if (!rZeroExact.isFullMatch(sv("xy" as u8*))) return 16;
  if (rZeroExact.isFullMatch(sv("xay" as u8*))) return 17;

  // Unbounded {m,}
  let rMin0 = compileRegex(sv("^a{0,}$" as u8*)) catch (e) { let _e = e; return 18; };
  if (!rMin0.isFullMatch(sv("" as u8*)) || !rMin0.isFullMatch(sv("aaa" as u8*))) return 19;

  let rMin2 = compileRegex(sv("^a{2,}$" as u8*)) catch (e) { let _e = e; return 20; };
  if (rMin2.isFullMatch(sv("a" as u8*))) return 21;
  if (!rMin2.isFullMatch(sv("aa" as u8*))) return 22;
  if (!rMin2.isFullMatch(sv("aaaaa" as u8*))) return 23;

  // Word boundaries \b and \B
  let rWord = compileRegex(sv("\\bcat\\b" as u8*)) catch (e) { let _e = e; return 24; };
  if (!rWord.isMatch(sv("the cat sat" as u8*))) return 25;
  if (!rWord.isMatch(sv("cat" as u8*))) return 26;
  if (rWord.isMatch(sv("concatenate" as u8*))) return 27;
  if (rWord.isMatch(sv("cats" as u8*))) return 28;
  if (rWord.isMatch(sv("scatter" as u8*))) return 29;
  if (rWord.find(sv("bob,cat!" as u8*)) != 4) return 30;

  let rNonWb = compileRegex(sv("\\Bcat\\B" as u8*)) catch (e) { let _e = e; return 31; };
  if (!rNonWb.isMatch(sv("scatter" as u8*))) return 32;
  if (rNonWb.isMatch(sv("cat" as u8*))) return 33;
  if (rNonWb.isMatch(sv("cats" as u8*))) return 34;

  // \b must NOT match empty string, \B MUST match empty string
  let rEmptyWb = compileRegex(sv("^\\b$" as u8*)) catch (e) { let _e = e; return 35; };
  if (rEmptyWb.isMatch(sv("" as u8*))) return 36;
  let rEmptyNwb = compileRegex(sv("^\\B$" as u8*)) catch (e) { let _e = e; return 37; };
  if (!rEmptyNwb.isMatch(sv("" as u8*))) return 38;

  // Case-insensitive via Regex.compileIgnoreCase
  let rCi = Regex.compileIgnoreCase(sv("hello\\s+[a-f]{2,4}" as u8*)) catch (e) { let _e = e; return 39; };
  if (!rCi.isFullMatch(sv("HeLLo AbCd" as u8*))) return 40;
  if (!rCi.isFullMatch(sv("hello ff" as u8*))) return 41;
  if (rCi.isFullMatch(sv("hello gg" as u8*))) return 42;

  // Negated char class under ignoreCase must exclude both cases
  let rNegCi = Regex.compileIgnoreCase(sv("^[^a]$" as u8*)) catch (e) { let _e = e; return 43; };
  if (rNegCi.isFullMatch(sv("a" as u8*)) || rNegCi.isFullMatch(sv("A" as u8*))) return 44;
  if (!rNegCi.isFullMatch(sv("b" as u8*))) return 45;

  // Inline (?i), (?-i), and (?i:...)
  let rInline = compileRegex(sv("(?i)foo(?-i)bar" as u8*)) catch (e) { let _e = e; return 46; };
  if (!rInline.isFullMatch(sv("FoObar" as u8*))) return 47;
  if (rInline.isFullMatch(sv("foobar" as u8*)) == false) return 48;
  if (rInline.isFullMatch(sv("FooBAR" as u8*))) return 49;

  let rScoped = compileRegex(sv("(?i:abc)def" as u8*)) catch (e) { let _e = e; return 50; };
  if (!rScoped.isFullMatch(sv("AbCdef" as u8*))) return 51;
  if (rScoped.isFullMatch(sv("abcdef" as u8*)) == false) return 52;
  if (rScoped.isFullMatch(sv("AbCDEF" as u8*))) return 53;

  // replace / replaceAll / split with new features
  let rRep = compileRegex(sv("(?i)\\bfoo\\b" as u8*)) catch (e) { let _e = e; return 54; };
  let replaced1 = rRep.replace(sv("FOO foobar Foo" as u8*), sv("baz" as u8*));
  if (!replaced1.equals(sv("baz foobar Foo" as u8*))) return 55;
  let replacedAll = rRep.replaceAll(sv("FOO foobar Foo" as u8*), sv("baz" as u8*));
  if (!replacedAll.equals(sv("baz foobar baz" as u8*))) return 56;

  let rSplit = compileRegex(sv("[,;]\\s{1,2}" as u8*)) catch (e) { let _e = e; return 57; };
  let parts = rSplit.split(sv("a, b;  c, d" as u8*));
  if (parts.len != 4) return 58;
  if (!parts.get(0).equals(sv("a" as u8*)) || !parts.get(3).equals(sv("d" as u8*))) return 59;

  let fm: RegexMatch? = rWord.findMatch(sv("a cat b" as u8*));
  if (fm == null || fm.start != 2 || fm.end != 5) return 60;

  // Invalid braced quantifier errors
  let bad = new Vector<String>(6);
  bad.push(sv("{2,3}" as u8*));
  bad.push(sv("a{3,2}" as u8*));
  bad.push(sv("a{}" as u8*));
  bad.push(sv("a{2" as u8*));
  bad.push(sv("a{2}{3}" as u8*));
  for (let i: isize = 0; i < bad.len; i += 1) {
    let failed = false;
    try {
      let _r = compileRegex(bad.get(i));
      let _u = _r;
    } catch (e) {
      failed = e.kind == ErrorKind.InvalidInput && e.hasMessage();
    }
    if (!failed) return 70 + (i as i32);
  }

  return 0;
}

export function test_ini_document(): i32 {
  let d0 = new IniDocument();
  d0.set(sv("s" as u8*), sv("k" as u8*), sv("v" as u8*));
  if (!d0.has(sv("s" as u8*), sv("k" as u8*))) return 190;
  let v0 = d0.get(sv("s" as u8*), sv("k" as u8*));
  if (v0 == null || !v0.equals(sv("v" as u8*))) return 191;

  let d1 = parseIni(sv("k = v\n" as u8*)) catch (e) { let _e = e; return 192; };
  if (d1.sections().len != 1) return 193;
  let d1s0 = d1.sections().get(0);
  if (d1s0.len != 0) return 350 + (d1s0.len as i32);
  let dk1 = d1.sectionKeys(d1s0);
  if (dk1.len != 1) return 300 + (dk1.len as i32);
  let kstr = dk1.get(0);
  if (kstr.len != 1) return 310 + (kstr.len as i32);
  unsafe { if ((kstr.data[0] as i32) != 107) return 320 + (kstr.data[0] as i32); }
  if (!d1.has(sv("" as u8*), kstr)) return 399;
  if (!d1.has(sv("" as u8*), sv("k" as u8*))) return 194;
  let d2 = parseIni(sv("[server]\nhost = 127.0.0.1\n" as u8*)) catch (e) { let _e = e; return 195; };
  if (d2.sections().len != 1) return 196;
  if (!d2.sections().get(0).equals(sv("server" as u8*))) return 197;
  if (!d2.has(sv("server" as u8*), sv("host" as u8*))) return 198;

  let src = sv("# top comment\n; semi\nrootKey = rootVal # inline\n[server]\nhost = \"127.0.0.1\" ; quoted\nport = 8080\ngreeting = \"hello\\n#world\"\nliteral = 'a;b#c'\ncolor = #ff00aa\n[db]\nname = app\n" as u8*);
  let doc: IniDocument = parseIni(src) catch (e) { let _e = e; return 1; };

  let secs = doc.sections();
  if (secs.len != 3) return 210 + (secs.len as i32);
  if (!secs.get(0).equals(sv("" as u8*))) return 215;
  if (!secs.get(1).equals(sv("server" as u8*))) return 216;
  if (!secs.get(2).equals(sv("db" as u8*))) return 217;
  if (!doc.has(sv("server" as u8*), sv("host" as u8*))) return 225;
  if (!doc.has(sv("" as u8*), sv("rootKey" as u8*))) return 220;
  let k0 = doc.sectionKeys(sv("" as u8*));
  if (k0.len != 1) return 230 + (k0.len as i32);
  if (!k0.get(0).equals(sv("rootKey" as u8*))) return 240 + (k0.get(0).len as i32);
  let rk = doc.get(sv("" as u8*), sv("rootKey" as u8*));
  if (rk == null) return 201;
  if (!rk.equals(sv("rootVal" as u8*))) return 200 + (rk.len as i32);

  let host = doc.get(sv("server" as u8*), sv("host" as u8*));
  if (host == null || !host.equals(sv("127.0.0.1" as u8*))) return 3;

  let port = doc.get(sv("server" as u8*), sv("port" as u8*));
  if (port == null || !port.equals(sv("8080" as u8*))) return 4;

  let greeting = doc.get(sv("server" as u8*), sv("greeting" as u8*));
  unsafe {
    if (greeting == null || greeting.len != 12 || greeting.data[5] != 10u8 || greeting.data[6] != 35u8) return 5;
  }

  let lit = doc.get(sv("server" as u8*), sv("literal" as u8*));
  if (lit == null || !lit.equals(sv("a;b#c" as u8*))) return 6;

  let color = doc.get(sv("server" as u8*), sv("color" as u8*));
  if (color == null || !color.equals(sv("#ff00aa" as u8*))) return 7;

  if (!doc.has(sv("db" as u8*), sv("name" as u8*))) return 8;
  if (doc.has(sv("db" as u8*), sv("missing" as u8*))) return 9;
  if (doc.get(sv("nope" as u8*), sv("k" as u8*)) != null) return 10;

  let sk = doc.sectionKeys(sv("server" as u8*));
  if (sk.len != 5) return 11;
  if (!sk.get(0).equals(sv("host" as u8*))) return 12;
  if (!sk.get(4).equals(sv("color" as u8*))) return 13;

  doc.set(sv("server" as u8*), sv("tls" as u8*), sv("true" as u8*));
  let tls = doc.get(sv("server" as u8*), sv("tls" as u8*));
  if (tls == null || !tls.equals(sv("true" as u8*))) return 14;
  if (doc.sectionKeys(sv("server" as u8*)).len != 6) return 15;

  // Error cases
  let bad = new Vector<String>(6);
  bad.push(sv("[unclosed\n" as u8*));
  bad.push(sv("[]\n" as u8*));
  bad.push(sv("no_equals_here\n" as u8*));
  bad.push(sv("= value\n" as u8*));
  bad.push(sv("k = \"unterminated\n" as u8*));
  bad.push(sv("k = 'unterminated\n" as u8*));
  for (let i: isize = 0; i < bad.len; i += 1) {
    let failed = false;
    try {
      let _d = parseIni(bad.get(i));
      let _u = _d;
    } catch (e) {
      failed = e.kind == ErrorKind.InvalidInput && e.hasMessage();
    }
    if (!failed) return 20 + (i as i32);
  }

  return 0;
}

export function test_toml_document(): i32 {
  let t0 = new TomlDocument();
  t0.set(sv("s" as u8*), sv("k" as u8*), TomlValue.fromInt(7 as i64));
  let tv0 = t0.getInt(sv("s" as u8*), sv("k" as u8*));
  if (tv0 == null || tv0 != (7 as i64)) return 90;
  let td1 = parseToml(sv("a = 1\n" as u8*)) catch (e) { let _e = e; return 91; };
  let ta1 = td1.getInt(sv("" as u8*), sv("a" as u8*));
  if (ta1 == null || ta1 != (1 as i64)) return 92;

  let td2 = parseToml(sv("a = \"hi\"\nb = 3.5\nc = true\n" as u8*)) catch (e) { let _e = e; return 93; };
  if (td2.getStr(sv("" as u8*), sv("a" as u8*)) == null) return 94;
  if (td2.getFloat(sv("" as u8*), sv("b" as u8*)) == null) return 95;
  td2.set(sv("" as u8*), sv("z" as u8*), TomlValue.fromBool(true));
  if (td2.getBool(sv("" as u8*), sv("z" as u8*)) == null) return 959;
  let c2 = td2.get(sv("" as u8*), sv("c" as u8*));
  if (c2 == null) return 960;
  if (c2.kind != TomlKind.Bool) return 961;
  if (!c2.boolVal) return 969;
  if (td2.getBool(sv("" as u8*), sv("c" as u8*)) == null) return 96;

  let td3 = parseToml(sv("nums = [1, 2, 3,]\n" as u8*)) catch (e) { let _e = e; return 97; };
  let v3 = td3.get(sv("" as u8*), sv("nums" as u8*));
  if (v3 == null) return 982;
  if (v3.kind != TomlKind.Array) return 983;
  if (v3.arrVal.len != 3) return 1000 + (v3.arrVal.len as i32);
  let a3 = td3.getArray(sv("" as u8*), sv("nums" as u8*));
  if (a3 == null) return 980;
  if (a3.len != 3) return 2000 + (a3.len as i32);

  let td4 = parseToml(sv("[server]\nhost = \"localhost\"\n[server.tls]\nstrict = true\n" as u8*)) catch (e) { let _e = e; return 99; };
  if (td4.getStr(sv("server" as u8*), sv("host" as u8*)) == null) return 100;
  let tbls4 = td4.tables();
  if (tbls4.len != 2) return 500 + (tbls4.len as i32);
  let t1name = tbls4.get(1);
  if (!t1name.equals(sv("server.tls" as u8*))) {
    unsafe { return 600 + (t1name.data[8] as i32); }
  }
  if (!td4.has(sv("server.tls" as u8*), sv("strict" as u8*))) return 550;
  if (td4.getBool(sv("server.tls" as u8*), sv("strict" as u8*)) == null) return 101;

  let src = sv("# config\ntitle = \"ModelScript\" # name\npath = 'C:\\new\\dir'\nversion = 1_024\nneg = -42\nratio = 3.1415\nsci = 1.5e-2\nenabled = true\ndisabled = false\nnums = [1, 2, 3,]\n\n[server]\nhost = \"localhost\"\nports = [80, 443]\n\n[server.tls]\nstrict = true\nmatrix = [\n  [1, 2], # row 0\n  [3, 4]\n]\n" as u8*);
  let doc: TomlDocument = parseToml(src) catch (e) { let _e = e; return 1; };
  if (!doc.has(sv("server" as u8*), sv("host" as u8*))) return 99;
  let tks = doc.tableKeys(sv("" as u8*));
  if (tks.len != 9) return 100 + (tks.len as i32);
  let title = doc.getStr(sv("" as u8*), sv("title" as u8*));
  if (title == null || !title.equals(sv("ModelScript" as u8*))) return 2;

  let path = doc.getStr(sv("" as u8*), sv("path" as u8*));
  if (path == null || !path.equals(sv("C:\\new\\dir" as u8*))) return 3;

  let ver = doc.getInt(sv("" as u8*), sv("version" as u8*));
  if (ver == null || ver != (1024 as i64)) return 4;

  let neg = doc.getInt(sv("" as u8*), sv("neg" as u8*));
  if (neg == null || neg != (-42 as i64)) return 5;

  let ratio = doc.getFloat(sv("" as u8*), sv("ratio" as u8*));
  if (ratio == null || assertNearF64(ratio, 3.1415, 1e-9) != 0) return 6;

  let sci = doc.getFloat(sv("" as u8*), sv("sci" as u8*));
  if (sci == null || assertNearF64(sci, 0.015, 1e-9) != 0) return 7;

  let en = doc.getBool(sv("" as u8*), sv("enabled" as u8*));
  if (en == null || !en) return 8;
  let dis = doc.getBool(sv("" as u8*), sv("disabled" as u8*));
  if (dis == null || dis) return 9;

  let nums = doc.getArray(sv("" as u8*), sv("nums" as u8*));
  if (nums == null || nums.len != 3) return 10;
  if (nums.get(0).kind != TomlKind.Int || nums.get(2).intVal != (3 as i64)) return 11;

  let host = doc.getStr(sv("server" as u8*), sv("host" as u8*));
  if (host == null || !host.equals(sv("localhost" as u8*))) return 12;

  let ports = doc.getArray(sv("server" as u8*), sv("ports" as u8*));
  if (ports == null || ports.len != 2 || ports.get(1).intVal != (443 as i64)) return 13;

  let strict = doc.getBool(sv("server.tls" as u8*), sv("strict" as u8*));
  if (strict == null || !strict) return 14;

  let matrix = doc.getArray(sv("server.tls" as u8*), sv("matrix" as u8*));
  if (matrix == null || matrix.len != 2) return 15;
  let row1: TomlValue = matrix.get(1);
  if (row1.kind != TomlKind.Array || row1.arrVal.len != 2) return 16;
  if (row1.arrVal.get(1).intVal != (4 as i64)) return 17;

  // Type mismatch helpers return null
  if (doc.getInt(sv("" as u8*), sv("title" as u8*)) != null) return 18;
  if (doc.getFloat(sv("" as u8*), sv("version" as u8*)) != null) return 19;
  if (doc.getStr(sv("" as u8*), sv("enabled" as u8*)) != null) return 20;
  if (doc.tableKeys(sv("server" as u8*)).len != 2) return 21;

  // Error cases
  let bad = new Vector<String>(6);
  bad.push(sv("a = 1\na = 2\n" as u8*));
  bad.push(sv("a = \"unterminated\n" as u8*));
  bad.push(sv("[unclosed\n" as u8*));
  bad.push(sv("a = [1, 2\n" as u8*));
  bad.push(sv("a = 1 extra\n" as u8*));
  bad.push(sv("a = 1__2\n" as u8*));
  for (let i: isize = 0; i < bad.len; i += 1) {
    let failed = false;
    try {
      let _d = parseToml(bad.get(i));
      let _u = _d;
    } catch (e) {
      failed = e.kind == ErrorKind.InvalidInput && e.hasMessage();
    }
    if (!failed) return 30 + (i as i32);
  }

  return 0;
}

export function test_cli_wave17_features(): i32 {
  if ((FlagKind.Float as i32) != 3) return 1;

  let parser = new CliParser();
  parser.addBool(sv("verbose" as u8*), sv("v" as u8*));
  parser.setDescription(sv("verbose" as u8*), sv("Enable verbose logging" as u8*));
  parser.addInt(sv("port" as u8*), sv("p" as u8*), 8080 as i64);
  parser.setDescription(sv("port" as u8*), sv("Server port" as u8*));
  parser.addFloat(sv("rate" as u8*), sv("r" as u8*), 0.5);
  parser.setDescription(sv("rate" as u8*), sv("Sampling rate" as u8*));
  parser.addStr(sv("host" as u8*), sv("" as u8*), sv("localhost" as u8*));
  parser.addSubcommand(sv("run" as u8*));

  let help = parser.formatHelp(sv("msx" as u8*));
  if (!help.contains(sv("Usage: msx" as u8*))) return 2;
  if (!help.contains(sv("Subcommands:" as u8*))) return 3;
  if (!help.contains(sv("run" as u8*))) return 4;
  if (!help.contains(sv("-v, --verbose" as u8*))) return 5;
  if (!help.contains(sv("--port <int> (default: 8080)" as u8*))) return 6;
  if (!help.contains(sv("--rate <float>" as u8*))) return 7;
  if (!help.contains(sv("Enable verbose logging" as u8*))) return 8;

  let args = new Vector<String>(8);
  args.push(sv("run" as u8*));
  args.push(sv("-r" as u8*));
  args.push(sv("2.75" as u8*));
  args.push(sv("--port=9000" as u8*));

  let res: CliResult = parser.parse(args) catch (e) { let _e = e; return 9; };
  let port = res.getInt(sv("port" as u8*));
  if (port == null || port != (9000 as i64)) return 10;
  let rate = res.getFloat(sv("rate" as u8*));
  if (rate == null || assertNearF64(rate, 2.75, 1e-9) != 0) return 11;
  if (res.getInt(sv("unregistered" as u8*)) != null) return 12;
  if (res.getFloat(sv("unregistered" as u8*)) != null) return 13;

  // Defaults + inline short float flag -r=1.25
  let args2 = new Vector<String>(4);
  args2.push(sv("-r=1.25" as u8*));
  let res2 = parser.parse(args2) catch (e) { let _e = e; return 14; };
  let rate2 = res2.getFloat(sv("rate" as u8*));
  if (rate2 == null || assertNearF64(rate2, 1.25, 1e-9) != 0) return 15;
  let port2 = res2.getInt(sv("port" as u8*));
  if (port2 == null || port2 != (8080 as i64)) return 16;

  // Invalid float must throw
  let badFloat = false;
  let aBad = new Vector<String>(2);
  aBad.push(sv("--rate=notanumber" as u8*));
  parser.parse(aBad) catch (e) {
    if (e.kind == (ErrorKind.InvalidInput as i32)) badFloat = true;
  };
  if (!badFloat) return 17;

  return 0;
}
