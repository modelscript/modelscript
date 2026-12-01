// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildStoredZip,
  crc32,
  dotFloat64,
  escapeXml,
  fnv1a32,
  invertDenseMatrix,
  invertSquareMatrix2D,
  readZipEntries,
  readZipTextEntry,
  unescapeXml,
} from "../src/index.js";

describe("@modelscript/runtime shared utils", () => {
  it("inverts dense Float64Array and 2D matrices and detects singular matrices", () => {
    const A = new Float64Array([4, 7, 2, 6]);
    const invA = invertDenseMatrix(A, 2);
    assert.ok(invA !== null);
    assert.ok(Math.abs(invA[0]! - 0.6) < 1e-12);
    assert.ok(Math.abs(invA[1]! - -0.7) < 1e-12);
    assert.ok(Math.abs(invA[2]! - -0.2) < 1e-12);
    assert.ok(Math.abs(invA[3]! - 0.4) < 1e-12);

    const singular = new Float64Array([1, 2, 2, 4]);
    assert.equal(invertDenseMatrix(singular, 2), null);
    assert.equal(invertDenseMatrix(new Float64Array([1, 2]), 2), null);
    assert.deepEqual(invertDenseMatrix(new Float64Array(0), 0), new Float64Array(0));

    const M = [
      [1, 2, 3],
      [0, 1, 4],
      [5, 6, 0],
    ];
    const invM = invertSquareMatrix2D(M);
    assert.ok(invM !== null);
    assert.ok(Math.abs(invM[0]![0]! - -24) < 1e-10);
    assert.ok(Math.abs(invM[0]![1]! - 18) < 1e-10);
    assert.ok(Math.abs(invM[0]![2]! - 5) < 1e-10);
    assert.equal(
      invertSquareMatrix2D([
        [1, 2],
        [2, 4],
      ]),
      null,
    );
    assert.equal(invertSquareMatrix2D([[1, 2], [3]]), null);
  });

  it("computes dotFloat64 accurately", () => {
    const a = new Float64Array([1.5, -2.0, 3.0]);
    const b = new Float64Array([4.0, 5.0, -1.0]);
    assert.equal(dotFloat64(a, b), -7.0);
  });

  it("escapes and unescapes XML entities round-trip", () => {
    const raw = `<tag attr="a&b" single='c'>1 < 2 & 3 > 1</tag>`;
    const escaped = escapeXml(raw);
    assert.equal(
      escaped,
      "&lt;tag attr=&quot;a&amp;b&quot; single=&apos;c&apos;&gt;1 &lt; 2 &amp; 3 &gt; 1&lt;/tag&gt;",
    );
    assert.equal(unescapeXml(escaped), raw);
  });

  it("computes deterministic fnv1a32 for strings and Uint8Array", () => {
    assert.equal(fnv1a32(""), 0x811c9dc5);
    assert.equal(fnv1a32("hello"), fnv1a32(new TextEncoder().encode("hello")));
    assert.notEqual(fnv1a32("hello"), fnv1a32("world"));
  });

  it("computes standard CRC-32 and builds readable stored ZIP archives", () => {
    const checkBytes = new TextEncoder().encode("123456789");
    assert.equal(crc32(checkBytes), 0xcbf43926);

    const enc = new TextEncoder();
    const zip = buildStoredZip([
      { name: "hello.txt", data: enc.encode("Hello, ZIP!") },
      { name: "dir/sub.txt", data: enc.encode("Nested entry") },
    ]);
    const entries = readZipEntries(zip);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]!.name, "hello.txt");
    assert.equal(entries[0]!.compressionMethod, 0);
    assert.equal(readZipTextEntry(zip, "hello.txt"), "Hello, ZIP!");
    assert.equal(readZipTextEntry(zip, "dir/sub.txt"), "Nested entry");
  });
});
