// SPDX-License-Identifier: AGPL-3.0-or-later
// OASIS SARIF 2.1.0, Common Test Report Format (CTRF 0.0.1), and JUnit XML reporters.
// Ported from packages/compiler/std/data/reporters.ms onto native ByteBuffer & Vector.
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export enum DiagSeverity {
  Error = 0,
  Warning = 1,
  Note = 2,
  None = 3,
}

export enum TestOutcome {
  Passed = 0,
  Failed = 1,
  Pending = 2,
  Skipped = 3,
}

function diagSeverityName(sev: i32): String {
  switch (sev) {
    case DiagSeverity.Error: return "error";
    case DiagSeverity.Warning: return "warning";
    case DiagSeverity.Note: return "note";
    case DiagSeverity.None: return "none";
    default: return "error";
  }
}

function testOutcomeName(out: i32): String {
  switch (out) {
    case TestOutcome.Passed: return "passed";
    case TestOutcome.Failed: return "failed";
    case TestOutcome.Pending: return "pending";
    case TestOutcome.Skipped: return "skipped";
    default: return "failed";
  }
}

function hexLowerByte(n: i32): u8 {
  let d = n & 15;
  return (48 + d if d < 10 else 87 + d) as u8;
}

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function writeJsonStr(b: ByteBuffer, s: String): void {
  b.writeByte('"' as u8);
  if (s.isValid() && s.len > 0) {
    let n = s.len;
    for (let i: isize = 0; i < n; i += 1) {
      let c = strByteAt(s, i) as i32;
      if (c == 34) { b.writeByte(92); b.writeByte(34); }
      else if (c == 92) { b.writeByte(92); b.writeByte(92); }
      else if (c == 8) { b.writeByte(92); b.writeByte(98); }
      else if (c == 12) { b.writeByte(92); b.writeByte(102); }
      else if (c == 10) { b.writeByte(92); b.writeByte(110); }
      else if (c == 13) { b.writeByte(92); b.writeByte(114); }
      else if (c == 9) { b.writeByte(92); b.writeByte(116); }
      else if (c < 32) {
        b.writeString("\\u00" as u8*);
        b.writeByte(hexLowerByte(c >> 4));
        b.writeByte(hexLowerByte(c));
      } else {
        b.writeByte(c as u8);
      }
    }
  }
  b.writeByte('"' as u8);
}

function writeXmlEscaped(b: ByteBuffer, s: String): void {
  if (!s.isValid() || s.len <= 0) return;
  let n = s.len;
  for (let i: isize = 0; i < n; i += 1) {
    let c = strByteAt(s, i) as i32;
    if (c == '&') b.writeString("&amp;" as u8*);
    else if (c == '<') b.writeString("&lt;" as u8*);
    else if (c == '>') b.writeString("&gt;" as u8*);
    else if (c == '"') b.writeString("&quot;" as u8*);
    else if (c == '\'') b.writeString("&apos;" as u8*);
    else b.writeByte(c as u8);
  }
}

export class SarifRule {
  id: String;
  name: String;
  description: String;
  level: i32;

  constructor(id: String, name: String, description: String, level: i32) {
    this.id = id;
    this.name = name;
    this.description = description;
    this.level = level;
  }
}

export class SarifResult {
  ruleId: String;
  severity: i32;
  message: String;
  uri: String;
  startLine: i32;
  startCol: i32;
  endLine: i32;
  endCol: i32;

  constructor(
    ruleId: String,
    severity: i32,
    message: String,
    uri: String,
    startLine: i32,
    startCol: i32,
    endLine: i32,
    endCol: i32
  ) {
    this.ruleId = ruleId;
    this.severity = severity;
    this.message = message;
    this.uri = uri;
    this.startLine = startLine;
    this.startCol = startCol;
    this.endLine = endLine;
    this.endCol = endCol;
  }
}

export class SarifReporter {
  toolName: String;
  toolVersion: String;
  ruleList: Vector<SarifRule>;
  results: Vector<SarifResult>;

  constructor(toolName: String, toolVersion: String) {
    this.toolName = toolName;
    this.toolVersion = toolVersion;
    this.ruleList = new Vector<SarifRule>(8);
    this.results = new Vector<SarifResult>(16);
  }

  addRule(id: String, name: String, description: String, level: i32): void {
    let rlist: Vector<SarifRule> = this.ruleList;
    rlist.push(new SarifRule(id, name, description, level));
  }

  addResult(
    ruleId: String,
    severity: i32,
    message: String,
    uri: String,
    startLine: i32,
    startCol: i32,
    endLine: i32,
    endCol: i32
  ): void {
    let results: Vector<SarifResult> = this.results;
    results.push(new SarifResult(ruleId, severity, message, uri, startLine, startCol, endLine, endCol));
  }

  resultCount(): i32 {
    let results: Vector<SarifResult> = this.results;
    return results.len as i32;
  }

  emitJson(out: ByteBuffer): void {
    let rlist: Vector<SarifRule> = this.ruleList;
    let results: Vector<SarifResult> = this.results;
    out.writeString("{\"$schema\":\"https://json.schemastore.org/sarif-2.1.0.json\",\"version\":\"2.1.0\",\"runs\":[{\"tool\":{\"driver\":{\"name\":" as u8*);
    writeJsonStr(out, this.toolName);
    out.writeString(",\"version\":" as u8*);
    writeJsonStr(out, this.toolVersion);
    out.writeString(",\"rules\":[" as u8*);
    for (let i: isize = 0; i < rlist.len; i += 1) {
      let rl = rlist.getUnchecked(i);
      if (i > 0) out.writeByte(',' as u8);
      out.writeString("{\"id\":" as u8*);
      writeJsonStr(out, rl.id);
      out.writeString(",\"name\":" as u8*);
      writeJsonStr(out, rl.name);
      out.writeString(",\"shortDescription\":{\"text\":" as u8*);
      writeJsonStr(out, rl.description);
      out.writeString("},\"defaultConfiguration\":{\"level\":" as u8*);
      writeJsonStr(out, diagSeverityName(rl.level));
      out.writeString("}}" as u8*);
    }
    out.writeString("]}},\"results\":[" as u8*);
    for (let i: isize = 0; i < results.len; i += 1) {
      let r = results.getUnchecked(i);
      if (i > 0) out.writeByte(',' as u8);
      out.writeString("{\"ruleId\":" as u8*);
      writeJsonStr(out, r.ruleId);
      out.writeString(",\"level\":" as u8*);
      writeJsonStr(out, diagSeverityName(r.severity));
      out.writeString(",\"message\":{\"text\":" as u8*);
      writeJsonStr(out, r.message);
      out.writeString("},\"locations\":[{\"physicalLocation\":{\"artifactLocation\":{\"uri\":" as u8*);
      writeJsonStr(out, r.uri);
      out.writeString("},\"region\":{\"startLine\":" as u8*);
      out.writeDecimalI32(r.startLine if r.startLine > 0 else 1);
      out.writeString(",\"startColumn\":" as u8*);
      out.writeDecimalI32(r.startCol if r.startCol > 0 else 1);
      if (r.endLine > 0 && r.endCol > 0) {
        out.writeString(",\"endLine\":" as u8*);
        out.writeDecimalI32(r.endLine);
        out.writeString(",\"endColumn\":" as u8*);
        out.writeDecimalI32(r.endCol);
      }
      out.writeString("}}}]}" as u8*);
    }
    out.writeString("]}]}" as u8*);
  }
}

export class CtrfTestCase {
  name: String;
  outcome: i32;
  durationMs: i32;
  message: String;

  constructor(name: String, outcome: i32, durationMs: i32, message: String) {
    this.name = name;
    this.outcome = outcome;
    this.durationMs = durationMs;
    this.message = message;
  }
}

export class CtrfReporter {
  toolName: String;
  toolVersion: String;
  startMs: i32;
  stopMs: i32;
  tests: Vector<CtrfTestCase>;

  constructor(toolName: String, toolVersion: String) {
    this.toolName = toolName;
    this.toolVersion = toolVersion;
    this.startMs = 0;
    this.stopMs = 0;
    this.tests = new Vector<CtrfTestCase>(16);
  }

  addTest(name: String, outcome: i32, durationMs: i32, message: String): void {
    let tests: Vector<CtrfTestCase> = this.tests;
    tests.push(new CtrfTestCase(name, outcome, durationMs, message));
  }

  testCount(): i32 {
    let tests: Vector<CtrfTestCase> = this.tests;
    return tests.len as i32;
  }

  emitCtrfJson(out: ByteBuffer): void {
    let tests: Vector<CtrfTestCase> = this.tests;
    let passed = 0;
    let failed = 0;
    let pending = 0;
    let skipped = 0;
    for (let i: isize = 0; i < tests.len; i += 1) {
      let o = tests.getUnchecked(i).outcome;
      if (o == TestOutcome.Passed) passed += 1;
      else if (o == TestOutcome.Failed) failed += 1;
      else if (o == TestOutcome.Pending) pending += 1;
      else skipped += 1;
    }
    out.writeString("{\"results\":{\"tool\":{\"name\":" as u8*);
    writeJsonStr(out, this.toolName);
    out.writeString(",\"version\":" as u8*);
    writeJsonStr(out, this.toolVersion);
    out.writeString("},\"summary\":{\"tests\":" as u8*);
    out.writeDecimalI32(tests.len as i32);
    out.writeString(",\"passed\":" as u8*);
    out.writeDecimalI32(passed);
    out.writeString(",\"failed\":" as u8*);
    out.writeDecimalI32(failed);
    out.writeString(",\"pending\":" as u8*);
    out.writeDecimalI32(pending);
    out.writeString(",\"skipped\":" as u8*);
    out.writeDecimalI32(skipped);
    out.writeString(",\"start\":" as u8*);
    out.writeDecimalI32(this.startMs);
    out.writeString(",\"stop\":" as u8*);
    out.writeDecimalI32(this.stopMs);
    out.writeString("},\"tests\":[" as u8*);
    for (let i: isize = 0; i < tests.len; i += 1) {
      let tc = tests.getUnchecked(i);
      if (i > 0) out.writeByte(',' as u8);
      out.writeString("{\"name\":" as u8*);
      writeJsonStr(out, tc.name);
      out.writeString(",\"status\":" as u8*);
      writeJsonStr(out, testOutcomeName(tc.outcome));
      out.writeString(",\"duration\":" as u8*);
      out.writeDecimalI32(tc.durationMs);
      if (tc.message.isValid() && tc.message.len > 0) {
        out.writeString(",\"message\":" as u8*);
        writeJsonStr(out, tc.message);
      }
      out.writeByte('}' as u8);
    }
    out.writeString("]}}" as u8*);
  }

  emitJUnitXml(out: ByteBuffer, suiteName: String): void {
    let tests: Vector<CtrfTestCase> = this.tests;
    let failures = 0;
    let skipped = 0;
    for (let i: isize = 0; i < tests.len; i += 1) {
      let o = tests.getUnchecked(i).outcome;
      if (o == TestOutcome.Failed) failures += 1;
      else if (o == TestOutcome.Skipped || o == TestOutcome.Pending) skipped += 1;
    }
    out.writeString("<?xml version=\"1.0\" encoding=\"UTF-8\"?><testsuite name=\"" as u8*);
    writeXmlEscaped(out, suiteName);
    out.writeString("\" tests=\"" as u8*);
    out.writeDecimalI32(tests.len as i32);
    out.writeString("\" failures=\"" as u8*);
    out.writeDecimalI32(failures);
    out.writeString("\" skipped=\"" as u8*);
    out.writeDecimalI32(skipped);
    out.writeString("\">" as u8*);
    for (let i: isize = 0; i < tests.len; i += 1) {
      let tc = tests.getUnchecked(i);
      out.writeString("<testcase name=\"" as u8*);
      writeXmlEscaped(out, tc.name);
      out.writeString("\" time=\"" as u8*);
      out.writeDecimalI32(tc.durationMs / 1000);
      out.writeString("\">" as u8*);
      if (tc.outcome == TestOutcome.Failed) {
        out.writeString("<failure message=\"" as u8*);
        writeXmlEscaped(out, tc.message);
        out.writeString("\"/>" as u8*);
      } else if (tc.outcome == TestOutcome.Skipped || tc.outcome == TestOutcome.Pending) {
        out.writeString("<skipped/>" as u8*);
      }
      out.writeString("</testcase>" as u8*);
    }
    out.writeString("</testsuite>" as u8*);
  }
}
