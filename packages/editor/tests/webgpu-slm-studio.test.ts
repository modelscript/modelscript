// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  computeSha256Hex,
  formatPackageCorpusBlock,
  parseHubRlvrEnvsPayload,
  parseRegistryPackagesPayload,
  uint8ArrayToBase64,
} from "../src/workbench/panels/WebGpuSlmStudioSection.js";

describe("WebGpuSlmStudioSection Stream 2 helpers", () => {
  it("computes SHA-256 hex digest matching Node crypto for GGUF bytes", async () => {
    const sample = new Uint8Array([0x47, 0x47, 0x55, 0x46, 1, 2, 3, 4, 255]);
    const expected = crypto.createHash("sha256").update(sample).digest("hex");
    const result = await computeSha256Hex(sample);
    assert.equal(result.isSha256, true);
    assert.equal(result.hex, expected);
  });

  it("encodes Uint8Array chunks to base64 accurately", () => {
    const sample = new Uint8Array([71, 71, 85, 70, 0, 128, 255]);
    assert.equal(uint8ArrayToBase64(sample), Buffer.from(sample).toString("base64"));
  });

  it("parses GET /api/v1/packages payload up to 15 items and formats corpus blocks", () => {
    const rawPackages = Array.from({ length: 20 }, (_, i) => ({
      name: `@msx/pkg-${i + 1}`,
      latestVersion: `1.0.${i}`,
      language: "modelica",
      description: `Package ${i + 1} description`,
      domains: ["electrical"],
    }));

    const parsed = parseRegistryPackagesPayload({ packages: rawPackages });
    assert.equal(parsed.length, 15);
    assert.equal(parsed[0]?.name, "@msx/pkg-1");
    assert.equal(parsed[0]?.latestVersion, "1.0.0");

    const block = formatPackageCorpusBlock(parsed[0]!, "modelica");
    assert.ok(block.includes("// Package: @msx/pkg-1@1.0.0 (modelica)"));
    assert.ok(block.includes("// Package 1 description"));
  });

  it("parses GET /api/v1/rlvr/envs payload up to 15 Hub RLVR environments", () => {
    const envs = parseHubRlvrEnvsPayload({
      environments: [
        {
          envId: "modelscript/dc-dc-buck-controller",
          version: "1.2.0",
          name: "DC-DC Buck Controller",
          modality: "control",
          languages: ["modelica"],
          description: "Regulate 48V->12V buck output under load steps.",
        },
        {
          envId: "modelscript/cad-bracket-clearance",
          version: "1.0.1",
          name: "Bracket Clearance",
          modality: "cad",
          languages: ["scad"],
        },
      ],
    });
    assert.equal(envs.length, 2);
    assert.equal(envs[0]?.envId, "modelscript/dc-dc-buck-controller");
    assert.equal(envs[0]?.version, "1.2.0");
    assert.equal(envs[1]?.modality, "cad");
  });
});
