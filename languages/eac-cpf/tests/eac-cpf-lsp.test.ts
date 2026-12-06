// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getEacCpfCompletions, getEacCpfDocumentSymbols, getEacCpfHover, validateEacCpf } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");
const LOVELACE_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-person-lovelace.eac"), "utf-8");

describe("@modelscript/eac-cpf — LSP Services", () => {
  it("validates EAC-CPF documents via validateEacCpf", () => {
    const clean = validateEacCpf(LOVELACE_SOURCE, "01-person-lovelace.eac");
    assert.equal(clean.length, 0);

    const bad = validateEacCpf(
      `<eac-cpf><cpfDescription><identity><entityType>robot</entityType></identity></cpfDescription></eac-cpf>`,
      "bad.eac",
    );
    assert.ok(bad.some((d) => d.code === "EAC3001"));
    assert.ok(bad.some((d) => d.code === "EAC4001"));
  });

  it("extracts hierarchical document symbols via getEacCpfDocumentSymbols", () => {
    const symbols = getEacCpfDocumentSymbols(LOVELACE_SOURCE, "01-person-lovelace.eac");
    assert.equal(symbols.length, 1);
    const root = symbols[0];
    assert.ok(root);
    assert.equal(root.name, "<eac-cpf>");

    const childNames = (root.children ?? []).map((c) => c.name);
    assert.ok(childNames.includes("<control>"));
    assert.ok(childNames.includes("<cpfDescription>"));

    const cpfDesc = root.children?.find((c) => c.name === "<cpfDescription>");
    const identity = cpfDesc?.children?.find((c) => c.name === "<identity>");
    assert.ok(identity?.detail?.includes("person"));
    assert.ok(identity?.detail?.includes("Lovelace"));
  });

  it("provides markdown hover documentation via getEacCpfHover", () => {
    const lines = LOVELACE_SOURCE.split(/\r?\n/);
    const etLine = lines.findIndex((l) => l.includes("<entityType>"));
    assert.ok(etLine >= 0);

    const tagCol = lines[etLine]!.indexOf("entityType") + 2;
    const elHover = getEacCpfHover(LOVELACE_SOURCE, { line: etLine, character: tagCol });
    assert.ok(elHover);
    assert.ok(elHover.contents.value.includes("<entityType>"));

    const valCol = lines[etLine]!.indexOf("person") + 1;
    const valHover = getEacCpfHover(LOVELACE_SOURCE, { line: etLine, character: valCol });
    assert.ok(valHover);
    assert.ok(valHover.contents.value.includes("person"));
  });

  it("provides EAC-CPF element and <entityType> value completions via getEacCpfCompletions", () => {
    const tagItems = getEacCpfCompletions("<eac-cpf><cpf", { line: 0, character: 13 });
    assert.ok(tagItems.some((i) => i.label === "cpfDescription"));

    const etItems = getEacCpfCompletions("<entityType>corp", { line: 0, character: 16 });
    assert.ok(etItems.some((i) => i.label === "corporateBody"));
    assert.ok(!etItems.some((i) => i.label === "person"));
  });
});
