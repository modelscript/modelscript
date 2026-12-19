// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildNativeContractHover,
  buildNativeContractInlayHints,
  buildPinContractCodeActions,
  clearNativeContractCache,
  getNativeContractCodeActions,
  getNativeContractHover,
  getNativeContractInlayHints,
  parseContractsJson,
  type NativeContractSummary,
} from "../src/providers/nativeContractSupport.js";

test("buildNativeContractInlayHints formats inferred contracts and deduplicates explicit ones", () => {
  const text = [
    "function divNonNeg(a: i32, b: i32): i32 {",
    "  return a / b;",
    "}",
    "function alreadyPinned(a: i32, b: i32): i32 {",
    "  require b != 0;",
    "  return a / b;",
    "}",
    "function bump(): void {",
    "  gCount += 1;",
    "}",
  ].join("\n");

  const summaries: NativeContractSummary[] = [
    {
      name: "divNonNeg",
      file: "demo.ms",
      line: 1,
      kind: "function",
      requires: [],
      ensures: [],
      modifies: [],
      inferredRequires: ["b != 0"],
      inferredEnsures: ["result >= 0"],
      pureFrame: true,
    },
    {
      name: "alreadyPinned",
      file: "demo.ms",
      line: 4,
      kind: "function",
      requires: ["b != 0"],
      ensures: [],
      modifies: [],
      inferredRequires: ["b != 0"],
      inferredEnsures: [],
      pureFrame: true,
    },
    {
      name: "bump",
      file: "demo.ms",
      line: 8,
      kind: "function",
      requires: [],
      ensures: [],
      modifies: ["gCount"],
      inferredRequires: [],
      inferredEnsures: [],
      pureFrame: false,
    },
  ];

  const hints = buildNativeContractInlayHints(text, summaries);
  assert.equal(hints.length, 2);
  assert.equal(hints[0].position.line, 0);
  assert.equal(hints[0].label, "  // inferred: require b != 0; ensure result >= 0; pure");
  assert.equal(hints[1].position.line, 7);
  assert.equal(hints[1].label, "  // inferred: modifies(gCount)");

  // Range filtering
  const ranged = buildNativeContractInlayHints(text, summaries, {
    start: { line: 0, character: 0 },
    end: { line: 2, character: 0 },
  });
  assert.equal(ranged.length, 1);
  assert.equal(ranged[0].position.line, 0);
});

test("buildPinContractCodeActions emits single-line and block require/ensure edits", () => {
  const uri = "file:///tmp/demo.ms";
  const text = ["  function f(a: i32, b: i32, c: i32): i32 {", "    return a / b / c;", "  }"].join("\n");

  const summaries: NativeContractSummary[] = [
    {
      name: "f",
      file: "/tmp/demo.ms",
      line: 1,
      kind: "function",
      requires: [],
      ensures: [],
      modifies: [],
      inferredRequires: ["b != 0", "c != 0"],
      inferredEnsures: ["result >= 0"],
      pureFrame: true,
    },
  ];

  const actions = buildPinContractCodeActions(uri, text, summaries);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].title, "Pin inferred contract for 'f'");
  const edits = actions[0].edit?.changes?.[uri];
  assert.ok(edits && edits.length === 1);
  assert.deepEqual(edits[0].range.start, { line: 1, character: 0 });
  assert.equal(edits[0].newText, "    require {\n      b != 0;\n      c != 0;\n    }\n    ensure result >= 0;\n");
});

test("parseContractsJson handles invalid input safely", () => {
  assert.deepEqual(parseContractsJson(""), []);
  assert.deepEqual(parseContractsJson("not json"), []);
  assert.deepEqual(parseContractsJson("{}"), []);
});

test("live msc check --emit-contracts-json yields hints and pin action for ThermalPlant", async () => {
  clearNativeContractCache();
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const samplePath = path.resolve(
    thisDir,
    "../../../native/testsuite/modelscript/contracts/symbolic-equation-constraint.test.ms",
  );
  assert.ok(fs.existsSync(samplePath), `missing sample file: ${samplePath}`);
  const text = fs.readFileSync(samplePath, "utf8");
  const uri = pathToFileURL(samplePath).href;

  const hints = await getNativeContractInlayHints(uri, 1, text);
  const thermalHint = hints.find((h) => String(h.label).includes("require m != 0"));
  assert.ok(thermalHint, `expected ThermalPlant inferred hint, got: ${JSON.stringify(hints)}`);

  const actions = await getNativeContractCodeActions(uri, 1, text);
  const thermalAction = actions.find((a) => a.title === "Pin inferred contract for 'ThermalPlant'");
  assert.ok(thermalAction, `expected Pin action for ThermalPlant, got: ${JSON.stringify(actions)}`);

  const hover = await getNativeContractHover(uri, 1, text, 999, "ThermalPlant");
  assert.ok(hover && typeof hover.contents === "object" && "value" in hover.contents);
  assert.ok(hover.contents.value.includes("require m != 0;"));
});

test("buildNativeContractHover renders explicit contracts, inferred contracts, and modifies frame", () => {
  const summaries: NativeContractSummary[] = [
    {
      name: "updateState",
      file: "demo.ms",
      line: 3,
      kind: "function",
      requires: ["n > 0"],
      ensures: [],
      modifies: ["gTotal"],
      inferredRequires: ["n > 0", "d != 0"],
      inferredEnsures: ["result >= 0"],
      pureFrame: false,
    },
  ];
  const h = buildNativeContractHover(summaries, 2);
  assert.ok(h && typeof h.contents === "object" && "value" in h.contents);
  assert.ok(h.contents.value.includes("require n > 0;"));
  assert.ok(h.contents.value.includes("require d != 0;"));
  assert.ok(h.contents.value.includes("ensure result >= 0;"));
  assert.ok(h.contents.value.includes("modifies(gTotal)"));
  assert.equal(buildNativeContractHover(summaries, 10, "unknown"), null);
});
