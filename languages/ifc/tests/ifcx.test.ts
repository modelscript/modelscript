// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { indexIfcDocument } from "../src/indexing.js";
import { bindDigitalTwinTelemetry, exportIfcToIfcx, importIfcxToIfc4Spf } from "../src/interop/ifcx.js";
import { lintIfcContent } from "../src/lints/ifc-linter.js";
import { compileIfcDocument } from "../src/tessellator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIMPLE_IFC_PATH = path.resolve(__dirname, "../examples/simple-building.ifc");

describe("IFC5 IFCX JSON & Digital Twin Telemetry Bridge", () => {
  it("exports IFC4 to IFCX JSON, binds live telemetry, and round-trips back to lint-clean IFC4 SPF", async () => {
    const spf = fs.readFileSync(SIMPLE_IFC_PATH, "utf-8");
    const index = indexIfcDocument(spf);
    const meshes = compileIfcDocument(index, { includeSpaces: true });

    const ifcx = exportIfcToIfcx(index, meshes);
    assert.equal(ifcx.header.ifcxVersion, "ifcx_alpha_2025");
    assert.ok(ifcx.data.length >= 10);

    const wallNode = ifcx.data.find(
      (n) => (n.attributes?.["bsi::ifc::class"] as { code?: string } | undefined)?.code === "IfcWall",
    );
    assert.ok(wallNode, "Expected an IfcWall ECS node in IFCX output");
    assert.ok(wallNode.attributes?.["bsi::ifc::prop"], "Expected Psets on wall IFCX node");
    assert.ok(wallNode.attributes?.["usd::geom::mesh"], "Expected USD mesh payload on wall IFCX node");

    const bound = bindDigitalTwinTelemetry(ifcx, [
      {
        target: wallNode.path,
        channel: "surfaceTemperatureC",
        value: 22.4,
        unit: "degC",
        source: "bms-sensor-01",
      },
    ]);
    const updatedWall = bound.data.find((n) => n.path === wallNode.path)!;
    const twinAttr = updatedWall.attributes?.["ms::twin::telemetry"] as Record<string, { value: number }>;
    assert.equal(twinAttr["surfaceTemperatureC"]!.value, 22.4);

    const roundTripSpf = importIfcxToIfc4Spf(JSON.stringify(bound));
    const diags = await lintIfcContent(roundTripSpf);
    const syntaxAndSchemaErrors = diags.filter((d) => d.severity === "error");
    assert.deepEqual(syntaxAndSchemaErrors, []);

    const rtIndex = indexIfcDocument(roundTripSpf);
    assert.ok(rtIndex.entitiesByGuid.has(wallNode.path), "Expected original GlobalId preserved after IFCX round-trip");
  });
});
