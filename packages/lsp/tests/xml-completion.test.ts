// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildReqIfDiagramData, getReqifDocumentSymbols } from "@modelscript/reqif";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getGenericXmlCompletions, isXmlCompletionTarget } from "../src/providers/xml-completion.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadLandingReqifExample(): string {
  const jsonPath = path.resolve(
    __dirname,
    "../../../apps/docs/docs/.vitepress/theme/data/language-examples.generated.json",
  );
  const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as
    Array<{ slug: string; code: string }> | { reqif?: { code: string } };
  const entry = Array.isArray(raw) ? raw.find((e) => e.slug === "reqif") : raw.reqif;
  assert.ok(entry?.code, "Landing page ReqIF example should exist");
  return entry.code;
}

describe("Generic XML LSP completion and ReqIF diagram/symbols", () => {
  it("builds non-blank X6 diagram data and document symbols for BrakeByWireSafety.reqif", () => {
    const code = loadLandingReqifExample();
    const diagram = buildReqIfDiagramData(code);
    assert.equal(diagram.nodes.length, 3);
    assert.deepEqual(
      diagram.nodes.map((n) => n["id"]),
      ["REQ-SYS-001", "REQ-SW-002", "REQ-HW-003"],
    );
    assert.equal(diagram.edges.length, 2);

    const symbols = getReqifDocumentSymbols(code);
    assert.equal(symbols.length, 3);
    assert.ok(symbols[0]?.name.includes("REQ-SYS-001"));
  });

  it("handles malformed XML gracefully in buildReqIfDiagramData", () => {
    const broken = '<REQ-IF><SPEC-OBJECTS><SPEC-OBJECT IDENTIFIER="R1"';
    const diagram = buildReqIfDiagramData(broken);
    assert.ok(Array.isArray(diagram.nodes));
    assert.ok(Array.isArray(diagram.edges));
  });

  it("completes opening tags after `<` and `<SPEC-` inside <SPEC-OBJECTS> without prefix duplication", () => {
    const code = loadLandingReqifExample();
    const insertMarker = "</SPEC-OBJECTS>";
    const idx = code.indexOf(insertMarker);
    assert.ok(idx > 0);

    const withOpenLt = `${code.slice(0, idx)}<${code.slice(idx)}`;
    const itemsAfterLt = getGenericXmlCompletions(withOpenLt, idx + 1, { id: "reqif", name: "ReqIF" } as never);
    assert.ok(itemsAfterLt.length > 0);
    assert.equal(itemsAfterLt[0]?.label, "SPEC-OBJECT");
    assert.equal(itemsAfterLt[0]?.textEdit?.range.start.character, itemsAfterLt[0]?.textEdit?.range.end.character);

    const prefix = "SPEC-";
    const withPrefix = `${code.slice(0, idx)}<${prefix}${code.slice(idx)}`;
    const itemsWithPrefix = getGenericXmlCompletions(withPrefix, idx + 1 + prefix.length, {
      id: "reqif",
      name: "ReqIF",
    } as never);
    const specObj = itemsWithPrefix.find((i) => i.label === "SPEC-OBJECT");
    assert.ok(specObj, "Expected SPEC-OBJECT suggestion");
    assert.ok(specObj.textEdit, "Expected explicit textEdit covering hyphenated prefix");
    const editLen = specObj.textEdit.range.end.character - specObj.textEdit.range.start.character;
    assert.equal(editLen, prefix.length);
    assert.ok(specObj.textEdit.newText.startsWith("SPEC-OBJECT"));
  });

  it("completes closing tags after `</` prioritizing the innermost open tag", () => {
    const code = loadLandingReqifExample();
    const idx = code.indexOf("</SPEC-OBJECTS>");
    const withClose = `${code.slice(0, idx)}</${code.slice(idx)}`;
    const items = getGenericXmlCompletions(withClose, idx + 2, { id: "reqif", name: "ReqIF" } as never);
    assert.ok(items.length > 0);
    assert.equal(items[0]?.label, "</SPEC-OBJECTS>");
    assert.equal(items[0]?.insertText, "SPEC-OBJECTS>");
  });

  it("completes attributes and attribute values on XML tags", () => {
    const code = loadLandingReqifExample();
    const marker = `<SPEC-OBJECT IDENTIFIER="REQ-SYS-001" `;
    const idx = code.indexOf(marker);
    assert.ok(idx > 0);
    const cursor = idx + marker.length;
    const attrItems = getGenericXmlCompletions(code, cursor, { id: "reqif", name: "ReqIF" } as never);
    assert.ok(attrItems.some((a) => a.label === "DESC"));
    assert.ok(!attrItems.some((a) => a.label === "IDENTIFIER"), "Already-present attribute should be excluded");

    const valSnippet = `${code.slice(0, idx)}<SPEC-OBJECT IDENTIFIER=""${code.slice(idx + marker.length)}`;
    const valItems = getGenericXmlCompletions(valSnippet, idx + '<SPEC-OBJECT IDENTIFIER="'.length, {
      id: "reqif",
      name: "ReqIF",
    } as never);
    assert.ok(valItems.some((v) => v.label === "REQ-SW-002"));
  });

  it("learns tags and attributes dynamically for generic non-ReqIF XML documents", () => {
    const urdf = `<robot name="arm">\n  <link name="base_link">\n    <inertial>\n      <mass value="1.0"/>\n    </inertial>\n  </link>\n  <link name="link1">\n    <\n  </link>\n</robot>`;
    const cursor = urdf.indexOf("    <\n") + "    <".length;
    assert.equal(isXmlCompletionTarget("file:///arm.urdf", urdf), true);
    const items = getGenericXmlCompletions(urdf, cursor);
    assert.ok(items.some((i) => i.label === "inertial"));
    const inertial = items.find((i) => i.label === "inertial");
    assert.equal(inertial?.insertText, "inertial$1>$0</inertial>");
  });
});
