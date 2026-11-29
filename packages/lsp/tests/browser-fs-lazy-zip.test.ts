// SPDX-License-Identifier: AGPL-3.0-or-later

import { strToU8, zipSync } from "fflate";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BrowserFileSystem } from "../src/vfs/browser-file-system.js";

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
});
