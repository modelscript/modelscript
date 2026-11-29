// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCroissantDataset,
  CROISSANT_SPEC_URL,
  parseCroissantDataset,
  type DataPackageResourceDescriptor,
} from "../src/index.js";

describe("MLCommons Croissant 1.0 Adapter", () => {
  it("round-trips Frictionless resources and BTX split roles through Croissant 1.0 JSON-LD", () => {
    const resources: DataPackageResourceDescriptor[] = [
      {
        name: "cfd_pretrain",
        path: "data/cfd_pretrain.parquet",
        format: "parquet",
        bytes: 4096,
        hash: "sha256:abcdef0123456789",
        schema: {
          fields: [
            { name: "source", type: "string", description: "Verified CFD solver source" },
            { name: "mach_number", type: "number", unit: "1" },
          ],
        },
      },
      {
        name: "cfd_router_anchors",
        path: "data/router_calib.jsonl",
        format: "jsonl",
      },
      {
        name: "cfd_dpo_pairs",
        path: "data/dpo.jsonl",
        format: "jsonl",
      },
    ];

    const croissant = buildCroissantDataset({
      name: "@modelscript/cfd-compressible",
      version: "1.2.0",
      license: "AGPL-3.0-or-later",
      resources,
      splitRolesByResourceName: {
        cfd_pretrain: "pretrain",
        cfd_router_anchors: "router-calib",
        cfd_dpo_pairs: "alignment-dpo",
      },
    });

    assert.equal(croissant["@type"], "sc:Dataset");
    assert.equal(croissant.conformsTo, CROISSANT_SPEC_URL);
    assert.equal(croissant.distribution.length, 3);
    assert.equal(croissant.recordSet.length, 3);

    const parsed = parseCroissantDataset(croissant);
    assert.equal(parsed.name, "@modelscript/cfd-compressible");
    assert.equal(parsed.version, "1.2.0");
    assert.equal(parsed.resources.length, 3);
    assert.equal(parsed.resources[0]!.schema?.fields[1]!.unit, "1");
    assert.equal(parsed.btxSplits.pretrain?.path, "data/cfd_pretrain.parquet");
    assert.equal(parsed.btxSplits["router-calib"]?.path, "data/router_calib.jsonl");
    assert.equal(parsed.btxSplits["alignment-dpo"]?.path, "data/dpo.jsonl");
  });
});
