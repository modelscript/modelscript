// SPDX-License-Identifier: AGPL-3.0-or-later

import { strToU8, zipSync } from "fflate";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BrowserFileSystem,
  MAX_LAZY_MATERIALIZED_BYTES,
  MAX_LAZY_MATERIALIZED_FILES,
} from "../src/vfs/browser-file-system.js";

describe("BrowserFileSystem lazy ZIP archive mounting", () => {
  it("indexes Central Directory without eager decompression and inflates files on demand", () => {
    const zipBytes = zipSync({
      "Modelica 4.1.0/package.mo": strToU8("package Modelica end Modelica;"),
      "Modelica 4.1.0/Electrical/Analog/Basic/RotationalEMF.mo": [
        strToU8("model RotationalEMF parameter Real k = 1; end RotationalEMF;"),
        { level: 6 },
      ],
      "Modelica 4.1.0/Resources/Images/large.bin": [new Uint8Array(4096).fill(42), { level: 0 }],
    });

    const fs = new BrowserFileSystem();
    const { fileCount, entryNames } = fs.mountZipArchive("/lib", zipBytes);

    assert.equal(fileCount, 3);
    assert.ok(entryNames.includes("Modelica 4.1.0/package.mo"));
    assert.ok(entryNames.includes("Modelica 4.1.0/Electrical/Analog/Basic/RotationalEMF.mo"));

    // exists(), readdir(), stat() work without decompressing
    assert.equal(fs.exists("/lib/Modelica 4.1.0/Electrical/Analog/Basic/RotationalEMF.mo"), true);
    assert.equal(fs.exists("/lib/Modelica 4.1.0/Electrical/Analog"), true);
    const stat = fs.stat("/lib/Modelica 4.1.0/Resources/Images/large.bin");
    assert.ok(stat);
    assert.equal(stat.isFile(), true);
    assert.equal(stat.size, 4096);

    const basicEntries = fs.readdir("/lib/Modelica 4.1.0/Electrical/Analog/Basic");
    assert.equal(basicEntries.length, 1);
    assert.equal(basicEntries[0]!.name, "RotationalEMF.mo");
    assert.equal(basicEntries[0]!.isFile(), true);

    // On-demand inflate + decode works for deflated and stored entries
    const emfSource = fs.read("/lib/Modelica 4.1.0/Electrical/Analog/Basic/RotationalEMF.mo");
    assert.equal(emfSource, "model RotationalEMF parameter Real k = 1; end RotationalEMF;");

    const bin = fs.readBinary("/lib/Modelica 4.1.0/Resources/Images/large.bin");
    assert.equal(bin.length, 4096);
    assert.equal(bin[0], 42);
    assert.equal(bin[4095], 42);
  });

  it("bounds #lazyMaterialized by file count (128) and transparently re-inflates evicted entries from #lazyFiles", () => {
    const entries: Record<string, Uint8Array> = {};
    const totalFiles = MAX_LAZY_MATERIALIZED_FILES + 10;
    for (let i = 0; i < totalFiles; i++) {
      entries[`pkg/f${i}.mo`] = strToU8(`model M${i} end M${i};`);
    }
    const zipBytes = zipSync(entries);
    const fs = new BrowserFileSystem();
    fs.mountZipArchive("/lib", zipBytes);

    // Explicit addFile/write files are never evicted
    fs.write("/workspace/User.mo", "model User end User;");

    for (let i = 0; i < totalFiles; i++) {
      const content = fs.read(`/lib/pkg/f${i}.mo`);
      assert.equal(content, `model M${i} end M${i};`);
    }

    const stats = fs.lazyMaterializedStats;
    assert.equal(stats.count, MAX_LAZY_MATERIALIZED_FILES);
    assert.equal(stats.lazyCount, totalFiles);

    // Evicted earliest entry f0 can still be read/re-inflated transparently
    assert.equal(fs.exists("/lib/pkg/f0.mo"), true);
    assert.equal(fs.read("/lib/pkg/f0.mo"), "model M0 end M0;");
    assert.equal(fs.lazyMaterializedStats.count, MAX_LAZY_MATERIALIZED_FILES);
    assert.equal(fs.read("/workspace/User.mo"), "model User end User;");

    // Explicit write / delete removes from lazy & materialized caches
    fs.write("/lib/pkg/f0.mo", "model Overridden end Overridden;");
    assert.equal(fs.read("/lib/pkg/f0.mo"), "model Overridden end Overridden;");
    assert.equal(fs.lazyMaterializedStats.lazyCount, totalFiles - 1);
    assert.equal(fs.delete("/lib/pkg/f1.mo"), true);
    assert.equal(fs.exists("/lib/pkg/f1.mo"), false);
    assert.equal(fs.read("/lib/pkg/f1.mo"), "");
  });

  it("bounds #lazyMaterialized by total byte size (16 MB) and re-inflates evicted large entries", () => {
    const chunkSize = 5 * 1024 * 1024; // 5 MB each; 4 files = 20 MB > 16 MB
    const zipBytes = zipSync({
      "big0.bin": [new Uint8Array(chunkSize).fill(1), { level: 6 }],
      "big1.bin": [new Uint8Array(chunkSize).fill(2), { level: 6 }],
      "big2.bin": [new Uint8Array(chunkSize).fill(3), { level: 6 }],
      "big3.bin": [new Uint8Array(chunkSize).fill(4), { level: 6 }],
    });
    const fs = new BrowserFileSystem();
    fs.mountZipArchive("/big", zipBytes);

    for (let i = 0; i < 4; i++) {
      const data = fs.readBinary(`/big/big${i}.bin`);
      assert.equal(data.length, chunkSize);
      assert.equal(data[0], i + 1);
    }

    const stats = fs.lazyMaterializedStats;
    assert.ok(stats.bytes <= MAX_LAZY_MATERIALIZED_BYTES);
    assert.equal(stats.count, 3);
    assert.equal(stats.lazyCount, 4);

    // Re-inflate evicted big0.bin
    const reloaded = fs.readBinary("/big/big0.bin");
    assert.equal(reloaded.length, chunkSize);
    assert.equal(reloaded[0], 1);
    assert.ok(fs.lazyMaterializedStats.bytes <= MAX_LAZY_MATERIALIZED_BYTES);
  });
});
