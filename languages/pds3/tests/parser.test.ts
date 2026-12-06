// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parsePds3 } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/pds3 — Cleanroom ODL Parser", () => {
  it("parses 01-viking-image/viking.lbl into attributes, OBJECT block, and units", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-viking-image", "viking.lbl"), "utf-8");
    const doc = parsePds3(src, "viking.lbl");

    assert.equal(doc.parseDiagnostics.length, 0);
    assert.equal(doc.pdsVersionId, "PDS3");
    assert.equal(doc.hasEnd, true);
    assert.equal(doc.blocks.length, 1);

    const imageBlock = doc.blocks[0];
    assert.ok(imageBlock);
    assert.equal(imageBlock.kind, "object");
    assert.equal(imageBlock.name, "IMAGE");
    assert.equal(imageBlock.endName, "IMAGE");
    assert.equal(imageBlock.closed, true);
    assert.equal(imageBlock.attributes.length, 3);

    const slantAttr = doc.attributes.find((a) => a.key === "SLANT_DISTANCE");
    assert.ok(slantAttr);
    assert.equal(slantAttr.value.kind, "number");
    assert.equal(slantAttr.value.value, 1850.5);
    assert.equal(slantAttr.unit, "KM");

    const linesAttr = imageBlock.attributes.find((a) => a.key === "LINES");
    assert.ok(linesAttr);
    assert.equal(linesAttr.path, "IMAGE.LINES");
    assert.equal(linesAttr.value.kind, "number");
    assert.equal(linesAttr.value.value, 1056);
    assert.equal(linesAttr.value.isInteger, true);
  });

  it("parses 02-mgs-mola/mola.odl with GROUP = CALIBRATION and units", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-mgs-mola", "mola.odl"), "utf-8");
    const doc = parsePds3(src, "mola.odl");

    assert.equal(doc.parseDiagnostics.length, 0);
    assert.equal(doc.pdsVersionId, "PDS3");
    assert.equal(doc.hasEnd, true);
    assert.equal(doc.blocks.length, 1);

    const calGroup = doc.blocks[0];
    assert.ok(calGroup);
    assert.equal(calGroup.kind, "group");
    assert.equal(calGroup.name, "CALIBRATION");
    assert.equal(calGroup.closed, true);

    const wavelength = calGroup.attributes.find((a) => a.key === "LASER_WAVELENGTH");
    assert.ok(wavelength);
    assert.equal(wavelength.path, "CALIBRATION.LASER_WAVELENGTH");
    assert.equal(wavelength.value.kind, "number");
    assert.equal(wavelength.value.value, 1064.0);
    assert.equal(wavelength.unit, "NM");
  });

  it("handles /* ... */ comments, ^POINTER attributes, sequences, sets, and nested blocks", () => {
    const src = `/* Viking attached label */
PDS_VERSION_ID = PDS3
^IMAGE = ("VIKING.IMG", 16#10#)
START_TIME = 1976-07-20T12:00:00Z
FILTER_BANDS = {RED, GREEN, BLUE}
OBJECT = TABLE
  OBJECT = COLUMN
    NAME = "ELEVATION"
    BYTES = 4
  END_OBJECT = COLUMN
END_OBJECT = TABLE
END
BINARY_PAYLOAD_IGNORED_AFTER_END
`;
    const doc = parsePds3(src, "nested.lbl");
    assert.equal(doc.parseDiagnostics.length, 0);
    assert.equal(doc.comments.length, 1);
    assert.equal(doc.hasEnd, true);

    const ptr = doc.attributes.find((a) => a.isPointer && a.key === "IMAGE");
    assert.ok(ptr);
    assert.equal(ptr.value.kind, "sequence");
    assert.equal(ptr.value.delimiter, "(");
    assert.equal(ptr.value.items.length, 2);
    const secondItem = ptr.value.items[1];
    assert.ok(secondItem && secondItem.kind === "number");
    assert.equal(secondItem.value, 16);

    const tableBlock = doc.blocks.find((b) => b.name === "TABLE");
    assert.ok(tableBlock);
    assert.equal(tableBlock.children.length, 1);
    const colBlock = tableBlock.children[0];
    assert.ok(colBlock);
    assert.equal(colBlock.path, "TABLE.COLUMN");
    const colBytes = colBlock.attributes.find((a) => a.key === "BYTES");
    assert.ok(colBytes);
    assert.equal(colBytes.path, "TABLE.COLUMN.BYTES");
  });
});
