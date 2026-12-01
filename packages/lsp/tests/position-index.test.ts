// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { TextDocument } from "vscode-languageserver-textdocument";
import { computeLineStarts, offsetToPosition, PositionIndex, positionToOffset } from "../src/bridge/position-index.js";

describe("position-index canonical UTF-16 helpers", () => {
  test("computeLineStarts handles LF, CRLF, standalone CR, and empty strings", () => {
    assert.deepStrictEqual(computeLineStarts(""), [0]);
    assert.deepStrictEqual(computeLineStarts("abc"), [0]);
    assert.deepStrictEqual(computeLineStarts("a\nb\nc"), [0, 2, 4]);
    assert.deepStrictEqual(computeLineStarts("a\r\nb\r\nc"), [0, 3, 6]);
    assert.deepStrictEqual(computeLineStarts("a\rb\rc"), [0, 2, 4]);
    assert.deepStrictEqual(computeLineStarts("a\r\nb\nc\rd\n"), [0, 3, 5, 7, 9]);
  });

  test("offsetToPosition and positionToOffset match TextDocument for LF, CRLF, CR, and UTF-16", () => {
    const samples = [
      "",
      "single line",
      "line 0\nline 1\nline 2\n",
      "ab\r\ncd\r\nef",
      "ab\rcd\ref",
      "🚀 = 1;\r\nReal π = 3.14;\r\n",
      "a\r\r\nb",
    ];

    for (const text of samples) {
      const doc = TextDocument.create("file:///test.txt", "text", 1, text);
      const starts = computeLineStarts(text);
      const posIndex = new PositionIndex(text);

      for (let off = -2; off <= text.length + 2; off++) {
        const expected = doc.positionAt(off);
        assert.deepStrictEqual(offsetToPosition(text, off, starts), expected);
        assert.deepStrictEqual(posIndex.charOffsetToPosition(off), expected);
      }

      for (let line = -1; line <= starts.length + 1; line++) {
        for (const ch of [-1, 0, 1, 2, 5, 50]) {
          const expectedOff = doc.offsetAt({ line, character: ch });
          assert.strictEqual(positionToOffset(text, { line, character: ch }, starts), expectedOff);
          assert.strictEqual(positionToOffset(text, line, ch, starts), expectedOff);
          assert.strictEqual(posIndex.positionToCharOffset(line, ch), expectedOff);
        }
      }
    }
  });

  test("offsetToPosition clamps NaN and mid-CRLF offsets safely", () => {
    const crlf = "ab\r\ncd";
    // Offset 3 points at '\n' right after '\r' -> clamps before '\r'
    assert.deepStrictEqual(offsetToPosition(crlf, 3), { line: 0, character: 2 });
    assert.deepStrictEqual(offsetToPosition(crlf, Number.NaN), { line: 0, character: 0 });
    assert.deepStrictEqual(offsetToPosition(crlf, -10), { line: 0, character: 0 });
    assert.deepStrictEqual(offsetToPosition(crlf, 999), { line: 1, character: 2 });
  });
});
