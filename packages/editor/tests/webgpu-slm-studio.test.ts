// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import {
  LOCAL_MODELS_STORAGE_KEY,
  listLocalGgufModels,
  listLocalModelIndexSync,
  nextLocalModelVersion,
  registerLocalGgufModel,
  removeLocalGgufModel,
} from "../src/internal/local-ai-runtime.js";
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

  it("versions registered local GGUF models and syncs index to localStorage", async () => {
    const store = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
        key: (i: number) => Array.from(store.keys())[i] ?? null,
        get length() {
          return store.size;
        },
      },
    });

    try {
      assert.equal(nextLocalModelVersion("modelica-nano"), "v1");
      const v1 = nextLocalModelVersion("modelica-nano");
      await registerLocalGgufModel({
        modelId: `local-gguf/modelica-nano@${v1}:q4_0`,
        modelName: "modelica-nano (q4_0)",
        ggufBytes: new Uint8Array([0x47, 0x47, 0x55, 0x46]),
        quantFormat: "q4_0",
        createdAtIso: "2026-12-01T05:00:00.000Z",
        version: v1,
        baseName: "modelica-nano",
        stage: "sft",
        dialect: "modelica",
      });

      assert.equal(nextLocalModelVersion("modelica-nano"), "v2");
      const v2 = nextLocalModelVersion("modelica-nano");
      await registerLocalGgufModel({
        modelId: `local-gguf/modelica-nano@${v2}:q4_0`,
        modelName: "modelica-nano (q4_0)",
        ggufBytes: new Uint8Array([0x47, 0x47, 0x55, 0x46, 1, 2]),
        quantFormat: "q4_0",
        createdAtIso: "2026-12-01T05:01:00.000Z",
        version: v2,
        baseName: "modelica-nano",
        stage: "rlvr",
        dialect: "modelica",
        meanReward: 0.92,
      });

      const index = listLocalModelIndexSync();
      assert.equal(index.length, 2);
      assert.equal(index[0]?.version, "v2");
      assert.equal(index[0]?.stage, "rlvr");
      assert.equal(index[0]?.meanReward, 0.92);
      assert.ok(store.get(LOCAL_MODELS_STORAGE_KEY)?.includes("modelica-nano@v2:q4_0"));

      const all = await listLocalGgufModels();
      assert.equal(all.length, 2);

      await removeLocalGgufModel(`local-gguf/modelica-nano@${v1}:q4_0`);
      await removeLocalGgufModel(`local-gguf/modelica-nano@${v2}:q4_0`);
      assert.equal(listLocalModelIndexSync().length, 0);
    } finally {
      if (prevStorage === undefined) {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
      }
    }
  });
});
