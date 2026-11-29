// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { formatPscadDocument } from "../src/index.js";

describe("PSCAD XML Formatter & Panel Synthetic Fallback Opt-In", () => {
  it("formatPscadDocument formats PSCAD XML with 2-space indent while preserving PI, attributes, comments, and CDATA", () => {
    const raw = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Header comment --><project name="TestCase" version="5.0"><definitions><Definition classid="StationDefn" name="Main" expr="a > b / c"><paramlist><param name="V" value="230.0"/></paramlist><script><Segment name="Fortran"><![CDATA[
      REAL X
      IF (X .GT. 1.0) X = 0.0
]]></Segment></script></Definition></definitions></project>
`;

    const formatted = formatPscadDocument(raw);
    assert.ok(formatted.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
    assert.ok(formatted.includes('<!-- Header comment -->\n<project name="TestCase" version="5.0">\n'));
    assert.ok(
      formatted.includes('  <definitions>\n    <Definition classid="StationDefn" name="Main" expr="a > b / c">\n'),
    );
    assert.ok(formatted.includes('      <paramlist>\n        <param name="V" value="230.0" />\n      </paramlist>\n'));
    assert.ok(
      formatted.includes(
        '        <Segment name="Fortran"><![CDATA[\n      REAL X\n      IF (X .GT. 1.0) X = 0.0\n]]></Segment>\n',
      ),
      "CDATA payload must be preserved byte-for-byte",
    );
    assert.ok(formatted.endsWith("</project>\n"));

    // Idempotency
    assert.strictEqual(formatPscadDocument(formatted), formatted);
  });

  it("PscadPanel defaults allowSyntheticFallback to false and provides toolbar toggle", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const panelSrc = fs.readFileSync(path.resolve(here, "../src/ui/PscadPanel.tsx"), "utf-8");
    assert.ok(panelSrc.includes("useState(false)"), "Expected allowSyntheticFallback state to default to false");
    assert.ok(!panelSrc.includes("allowSyntheticFallback: true"), "Must not hardcode allowSyntheticFallback: true");
    assert.ok(panelSrc.includes("Synthetic Fallback: Off"));
    assert.ok(panelSrc.includes("Synthetic Fallback: On"));
  });
});
