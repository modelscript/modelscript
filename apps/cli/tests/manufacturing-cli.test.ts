// SPDX-License-Identifier: AGPL-3.0-or-later

import { REFERENCE_MATERIALS, REFERENCE_TOOLS, REFERENCE_UMPS } from "@modelscript/manufacturing";
import { MANIFEST_FILENAME, PACKAGES_DIR, stringifyModelScriptYaml } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { searchRegistryPackages } from "../src/commands/search.js";
import { validateInstalledManufacturingBindings } from "../src/util/manufacturing-compat.js";

function writePkgManifest(dir: string, manifest: Parameters<typeof stringifyModelScriptYaml>[0]): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, MANIFEST_FILENAME), stringifyModelScriptYaml(manifest), "utf-8");
}

describe("CLI manufacturing compatibility & search", () => {
  it("validates installed UMP + material + tool packages under .modelscript/packages", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-mfg-cli-"));
    try {
      const rootUmp = structuredClone(REFERENCE_UMPS.cnc3AxisMilling);
      rootUmp.dependencies = {
        [REFERENCE_MATERIALS.ti6Al4V.name]: "^0.1.0",
        [REFERENCE_TOOLS.haasVf2Carbide10mm.name]: "^0.1.0",
      };
      writePkgManifest(tmpDir, rootUmp);
      writePkgManifest(path.join(tmpDir, PACKAGES_DIR, REFERENCE_MATERIALS.ti6Al4V.name), REFERENCE_MATERIALS.ti6Al4V);
      writePkgManifest(
        path.join(tmpDir, PACKAGES_DIR, REFERENCE_TOOLS.haasVf2Carbide10mm.name),
        REFERENCE_TOOLS.haasVf2Carbide10mm,
      );

      const okRes = validateInstalledManufacturingBindings(tmpDir);
      assert.equal(okRes.checked, true);
      assert.equal(okRes.report?.valid, true);
      assert.deepEqual(okRes.boundMaterials, [REFERENCE_MATERIALS.ti6Al4V.name]);
      assert.deepEqual(okRes.boundTools, [REFERENCE_TOOLS.haasVf2Carbide10mm.name]);

      // Replace tool with under-spec spindle RPM -> detects MFG_ENVELOPE_VIOLATION
      const weakTool = structuredClone(REFERENCE_TOOLS.haasVf2Carbide10mm);
      weakTool.manufacturing!.envelope!.maxSpindleRpm = 2500;
      writePkgManifest(path.join(tmpDir, PACKAGES_DIR, weakTool.name), weakTool);

      const badRes = validateInstalledManufacturingBindings(tmpDir);
      assert.equal(badRes.checked, true);
      assert.equal(badRes.report?.valid, false);
      assert.ok(badRes.report?.diagnostics.some((d) => d.code === "MFG_ENVELOPE_VIOLATION"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("forwards manufacturing capability filter query params in searchRegistryPackages", async () => {
    let seenUrl = "";
    const server = http.createServer((req, res) => {
      seenUrl = req.url ?? "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          packages: [
            {
              name: "@mfg-process/cnc-3axis-milling",
              latestVersion: "0.1.0",
              versions: ["0.1.0"],
              description: "3-axis milling",
              domains: ["manufacturing", "ump"],
              manufacturing: {
                kind: "ump",
                targets: ["gcode", "qif"],
                certified: true,
              },
            },
          ],
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const apiUrl = `http://127.0.0.1:${addr.port}`;

      const res = await searchRegistryPackages("milling", {
        apiUrl,
        token: "",
        kind: "ump",
        taxonomy: "DIN8580:3.2",
        trait: "MaterialRemoval.Milling",
        material: "ti-6al-4v",
        maxToleranceMm: 0.02,
        target: "gcode",
        qualified: true,
      });

      assert.equal(res.results.length, 1);
      assert.equal(res.results[0]?.manufacturing?.kind, "ump");
      assert.equal(res.results[0]?.manufacturing?.certified, true);

      const parsed = new URL(seenUrl, "http://127.0.0.1");
      assert.equal(parsed.pathname, "/api/v1/packages");
      assert.equal(parsed.searchParams.get("q"), "milling");
      assert.equal(parsed.searchParams.get("mfgKind"), "ump");
      assert.equal(parsed.searchParams.get("taxonomy"), "DIN8580:3.2");
      assert.equal(parsed.searchParams.get("trait"), "MaterialRemoval.Milling");
      assert.equal(parsed.searchParams.get("material"), "ti-6al-4v");
      assert.equal(parsed.searchParams.get("maxToleranceMm"), "0.02");
      assert.equal(parsed.searchParams.get("target"), "gcode");
      assert.equal(parsed.searchParams.get("qualified"), "true");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
