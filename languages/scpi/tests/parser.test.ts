// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseScpi } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/scpi — Cleanroom Parser", () => {
  it("parses 01-dmm-sweep/sweep.scpi with comments, IEEE-488.2 commands, setpoints, and measurements", () => {
    const sweepPath = path.join(EXAMPLES_DIR, "01-dmm-sweep", "sweep.scpi");
    const source = fs.readFileSync(sweepPath, "utf8");
    const prog = parseScpi(source, sweepPath);

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.comments.length, 1);
    assert.equal(prog.commands.length, 8);
    assert.equal(prog.commands[0]?.canonicalHeader, "*RST");
    assert.equal(prog.commands[1]?.canonicalHeader, "*CLS");
    assert.equal(prog.commands[6]?.canonicalHeader, ":MEASURE:VOLTAGE:DC?");
    assert.equal(prog.commands[7]?.canonicalHeader, "*OPC?");

    const voltSp = prog.setpoints.find((s) => s.parameterName === "source_voltage");
    assert.ok(voltSp);
    assert.equal(voltSp.value, 5.0);

    const currLimSp = prog.setpoints.find((s) => s.parameterName === "source_current_limit");
    assert.ok(currLimSp);
    assert.equal(currLimSp.value, 0.5);

    const confRange = prog.setpoints.find((s) => s.parameterName === "configure_voltage_dc_range");
    const confRes = prog.setpoints.find((s) => s.parameterName === "configure_voltage_dc_resolution");
    assert.ok(confRange && confRes);
    assert.equal(confRange.value, 10);
    assert.equal(confRes.value, 0.001);

    assert.ok(prog.measurements.some((m) => m.header === ":MEASURE:VOLTAGE:DC?"));
  });

  it("parses 02-scope-capture/scope.gpib with timebase, channel, trigger, and digitize", () => {
    const scopePath = path.join(EXAMPLES_DIR, "02-scope-capture", "scope.gpib");
    const source = fs.readFileSync(scopePath, "utf8");
    const prog = parseScpi(source, scopePath);

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.commands.length, 5);
    assert.equal(prog.commands[0]?.canonicalHeader, "*IDN?");

    const tb = prog.setpoints.find((s) => s.parameterName === "timebase_scale");
    const ch1 = prog.setpoints.find((s) => s.parameterName === "channel1_scale");
    const trig = prog.setpoints.find((s) => s.parameterName === "trigger_edge_level");
    assert.equal(tb?.value, 0.001);
    assert.equal(ch1?.value, 2.0);
    assert.equal(ch1?.channel, 1);
    assert.equal(trig?.value, 1.25);

    const dig = prog.measurements.find((m) => m.header === ":DIGITIZE");
    assert.ok(dig);
    assert.equal(dig.channel, 1);
  });

  it("supports semicolon command chaining including relative subsystem paths", () => {
    const chained = "*RST; *CLS\n:SOURce:VOLTage 3.3; CURRent:LIMit 0.25\n";
    const prog = parseScpi(chained, "chained.scpi");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.commands.length, 4);
    assert.equal(prog.commands[1]?.chained, true);
    assert.equal(prog.commands[3]?.chained, true);
    assert.equal(prog.commands[3]?.canonicalHeader, ":SOURCE:CURRENT:LIMIT");
    assert.equal(prog.setpoints.find((s) => s.parameterName === "source_current_limit")?.value, 0.25);
  });

  it("reports parse diagnostics on unclosed string literals", () => {
    const prog = parseScpi(':SYSTem:ERRor "unterminated\n', "bad.scpi");
    assert.equal(prog.parseDiagnostics.length, 1);
    assert.equal(prog.parseDiagnostics[0]?.code, "SCPI1002");
  });
});
