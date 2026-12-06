// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createKiCadBridgeServer, type KiCadBridgeServerHandle } from "../src/bridge-server.js";
import type { BoardSynthesisResult } from "../src/hardware-synthesizer.js";
import type { AutoplaceBoardResult } from "../src/layout/autoplace-board.js";
import type { AutorouteBoardResult } from "../src/layout/autoroute-board.js";
import type { AppliedKiCadDiff, KiCadDiffCard, KiCadLocalChecksResult } from "../src/local-sync.js";

const BEFORE_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 20 15 0)
    (property "Reference" "R1")
    (property "Value" "10k")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (footprint "Capacitor_SMD:C_0603_1608Metric"
    (layer "F.Cu")
    (at 28 15 0)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (gr_rect (start 0 0) (end 50 35) (layer "Edge.Cuts") (width 0.1))
)`;

const AFTER_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (net 3 "SIG_OUT")
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 24 18 90)
    (property "Reference" "R1")
    (property "Value" "10k")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 3 "SIG_OUT"))
  )
  (footprint "Capacitor_SMD:C_0603_1608Metric"
    (layer "F.Cu")
    (at 28 15 0)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (footprint "LED_SMD:LED_0603_1608Metric"
    (layer "F.Cu")
    (at 36 18 0)
    (property "Reference" "D1")
    (property "Value" "GREEN")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 3 "SIG_OUT"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (gr_rect (start 0 0) (end 50 35) (layer "Edge.Cuts") (width 0.1))
)`;

describe("@modelscript/kicad — Local Plugin Bridge HTTP Server", () => {
  const handles: KiCadBridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const h = handles.pop()!;
      await h.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves /health, /api/plugin.py, /api/diff-card, /api/autoplace, /api/autoroute, /api/synthesize, /api/check, and /api/apply", async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-bridge-proj-"));
    tempDirs.push(projectDir);
    fs.writeFileSync(path.join(projectDir, "demo.kicad_pcb"), BEFORE_PCB, "utf8");

    const bridge = createKiCadBridgeServer({ host: "127.0.0.1", port: 0, projectDir });
    handles.push(bridge);
    const { url, port } = await bridge.start();
    assert.ok(port > 0, "Expected ephemeral port > 0");

    // GET /health
    const healthRes = await fetch(`${url}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as { status: string; version: string };
    assert.deepEqual(healthBody, { status: "ok", version: "1.0.0" });

    // GET /api/plugin.py
    const pluginRes = await fetch(`${url}/api/plugin.py`);
    assert.equal(pluginRes.status, 200);
    assert.ok(pluginRes.headers.get("content-type")?.includes("text/x-python"));
    const pluginScript = await pluginRes.text();
    assert.ok(pluginScript.includes("pcbnew.ActionPlugin"));
    assert.ok(pluginScript.includes(`http://127.0.0.1:${port}`));

    // POST /api/diff-card
    const diffRes = await fetch(`${url}/api/diff-card`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ beforeSexpr: BEFORE_PCB, afterSexpr: AFTER_PCB, includeDrc: true }),
    });
    assert.equal(diffRes.status, 200);
    const diffCard = (await diffRes.json()) as KiCadDiffCard;
    assert.equal(diffCard.summary.addedFootprints, 1);
    assert.equal(diffCard.summary.movedFootprints, 1);
    assert.equal(diffCard.summary.addedNets, 1);
    assert.ok(diffCard.drcDelta !== undefined);

    // POST /api/autoplace
    const placeRes = await fetch(`${url}/api/autoplace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kicadSexpr: BEFORE_PCB, options: { seed: 7, maxIterations: 50 } }),
    });
    assert.equal(placeRes.status, 200);
    const placeData = (await placeRes.json()) as AutoplaceBoardResult;
    assert.ok(placeData.kicadSexpr.includes("(kicad_pcb"));
    assert.equal(placeData.pcb.footprints.length, 2);
    assert.equal(typeof placeData.report.finalHpwlMm, "number");

    // POST /api/autoroute
    const routeRes = await fetch(`${url}/api/autoroute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kicadSexpr: placeData.kicadSexpr, options: { maxIterations: 8 } }),
    });
    assert.equal(routeRes.status, 200);
    const routeData = (await routeRes.json()) as AutorouteBoardResult;
    assert.ok(routeData.kicadSexpr.includes("(kicad_pcb"));
    assert.ok(routeData.report.totalSegments >= 0);

    // POST /api/synthesize
    const synthRes = await fetch(`${url}/api/synthesize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "40x25mm USB-C board with 3.3V LDO and status LED",
        boardName: "Bridge_Test_Board",
        includeEnclosure: false,
        includeQuote: false,
        seed: 42,
      }),
    });
    assert.equal(synthRes.status, 200);
    const synthData = (await synthRes.json()) as BoardSynthesisResult;
    assert.equal(synthData.boardName, "Bridge_Test_Board");
    assert.ok(synthData.kicadPcb.includes("(kicad_pcb"));
    assert.ok(synthData.kicadSch.includes("(kicad_sch"));
    assert.ok(synthData.bom.length > 0);

    // POST /api/check (direct kicadSexpr mode)
    const directCheckRes = await fetch(`${url}/api/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kicadSexpr: BEFORE_PCB }),
    });
    assert.equal(directCheckRes.status, 200);
    const directCheck = (await directCheckRes.json()) as KiCadLocalChecksResult;
    assert.equal(directCheck.engine, "modelscript-builtin");
    assert.equal(typeof directCheck.drcErrors, "number");
    assert.equal(typeof directCheck.warnings, "number");
    assert.ok(Array.isArray(directCheck.diagnostics));

    // POST /api/check (projectDir mode)
    const projectCheckRes = await fetch(`${url}/api/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(projectCheckRes.status, 200);
    const projectCheck = (await projectCheckRes.json()) as KiCadLocalChecksResult;
    assert.ok(projectCheck.engine === "kicad-cli" || projectCheck.engine === "modelscript-builtin");
    assert.ok(Array.isArray(projectCheck.diagnostics));

    // POST /api/apply
    const applyRes = await fetch(`${url}/api/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proposedPcbSexpr: AFTER_PCB }),
    });
    assert.equal(applyRes.status, 200);
    const applyData = (await applyRes.json()) as AppliedKiCadDiff;
    assert.equal(applyData.applied, true);
    assert.ok(fs.existsSync(applyData.backupPath));
    assert.equal(fs.readFileSync(path.join(projectDir, "demo.kicad_pcb"), "utf8"), AFTER_PCB);
  });

  it("enforces Bearer token auth on /api/* while keeping /health public, and handles CORS/400/404/413", async () => {
    const bridge = createKiCadBridgeServer({
      host: "127.0.0.1",
      port: 0,
      token: "secret-bridge-token",
      maxBodyBytes: 256,
    });
    handles.push(bridge);
    const { url } = await bridge.start();

    // /health remains public without auth
    const healthRes = await fetch(`${url}/health`);
    assert.equal(healthRes.status, 200);

    // CORS preflight succeeds without auth
    const optionsRes = await fetch(`${url}/api/diff-card`, { method: "OPTIONS" });
    assert.equal(optionsRes.status, 204);
    assert.equal(optionsRes.headers.get("access-control-allow-origin"), "*");

    // Missing token -> 401
    const unauthPluginRes = await fetch(`${url}/api/plugin.py`);
    assert.equal(unauthPluginRes.status, 401);

    // Wrong token -> 401
    const wrongAuthRes = await fetch(`${url}/api/diff-card`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ beforeSexpr: BEFORE_PCB, afterSexpr: AFTER_PCB }),
    });
    assert.equal(wrongAuthRes.status, 401);

    // Valid token -> 200
    const authPluginRes = await fetch(`${url}/api/plugin.py`, {
      headers: { Authorization: "Bearer secret-bridge-token" },
    });
    assert.equal(authPluginRes.status, 200);
    assert.ok((await authPluginRes.text()).includes("ModelScriptSyncPlugin"));

    // Invalid JSON -> 400
    const badJsonRes = await fetch(`${url}/api/diff-card`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-bridge-token",
      },
      body: "{not-valid-json",
    });
    assert.equal(badJsonRes.status, 400);

    // Missing route -> 404
    const notFoundRes = await fetch(`${url}/api/nonexistent`, {
      headers: { Authorization: "Bearer secret-bridge-token" },
    });
    assert.equal(notFoundRes.status, 404);

    // Oversized body -> 413
    const hugeRes = await fetch(`${url}/api/diff-card`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-bridge-token",
      },
      body: JSON.stringify({ padding: "x".repeat(512) }),
    });
    assert.equal(hugeRes.status, 413);
  });
});
