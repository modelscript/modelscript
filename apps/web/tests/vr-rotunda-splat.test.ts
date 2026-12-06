// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  EngineeringRotunda,
  ROTUNDA_ENVIRONMENTS,
  ROTUNDA_SPLAT_PREFS_STORAGE_KEY,
  createInitialRotundaState,
  isSupportedSplatUrl,
  loadPersistedSplatPreferences,
  resolveActiveSplatConfig,
  resolveRotundaRenderPolicy,
  rotundaReducer,
  savePersistedSplatPreferences,
  type RotundaEnvironmentId,
} from "@modelscript/rotunda/index.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { gunzipSync } from "node:zlib";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

describe("Rotunda Spark 3D Gaussian Splatting helpers", () => {
  test("isSupportedSplatUrl accepts valid schemes and relative paths while rejecting unsafe or empty inputs", () => {
    assert.equal(isSupportedSplatUrl("https://cdn.example.com/office.spz"), true);
    assert.equal(isSupportedSplatUrl("  http://localhost:8080/factory.ply  "), true);
    assert.equal(isSupportedSplatUrl("/assets/splats/grass.rad"), true);
    assert.equal(isSupportedSplatUrl("./office.splat"), true);
    assert.equal(isSupportedSplatUrl("../shared/warehouse.ksplat"), true);
    assert.equal(isSupportedSplatUrl("blob:https://modelscript.org/1234-5678"), true);
    assert.equal(isSupportedSplatUrl("data:application/octet-stream;base64,AAAA"), true);

    assert.equal(isSupportedSplatUrl(""), false);
    assert.equal(isSupportedSplatUrl("   "), false);
    assert.equal(isSupportedSplatUrl("javascript:alert(1)"), false);
    assert.equal(isSupportedSplatUrl("  JAVASCRIPT:void(0)"), false);
    assert.equal(isSupportedSplatUrl("vbscript:msgbox(1)"), false);
    assert.equal(isSupportedSplatUrl("ftp://example.com/office.spz"), false);
    assert.equal(isSupportedSplatUrl("office.spz"), false);
  });

  test("all 5 non-passthrough environments provide photoreal defaultSplat presets backed by self-hosted SPZ v2 assets", () => {
    const nonPassthroughIds: Array<Exclude<RotundaEnvironmentId, "passthrough">> = [
      "atrium",
      "warehouse",
      "office",
      "outdoors",
      "dark-lab",
    ];
    const splatsDir = path.resolve(process.cwd(), "public/splats");

    for (const envId of nonPassthroughIds) {
      const expectedUrl = `/splats/${envId}.spz`;
      const meta = ROTUNDA_ENVIRONMENTS.find((entry) => entry.id === envId);
      assert.ok(meta?.defaultSplat, `Expected defaultSplat on ${envId}`);
      assert.equal(meta.defaultSplat.url, expectedUrl);

      const resolved = resolveActiveSplatConfig(envId, "splat");
      assert.equal(resolved?.url, expectedUrl);
      assert.deepEqual(resolved?.rotation, [Math.PI, 0, 0]);

      const filePath = path.join(splatsDir, `${envId}.spz`);
      assert.equal(fs.existsSync(filePath), true, `Missing self-hosted SPZ asset: ${filePath}`);
      const compressed = fs.readFileSync(filePath);
      assert.ok(compressed.byteLength > 1_000_000, `${envId}.spz should be > 1 MB photorealistic asset`);
      const raw = gunzipSync(compressed);
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      assert.equal(view.getUint32(0, true), 0x5053474e, `${envId}.spz must have NGSP magic`);
      assert.equal(view.getUint32(4, true), 2, `${envId}.spz must be SPZ v2`);
      const numPoints = view.getUint32(8, true);
      assert.ok(numPoints > 10_000, `${envId}.spz should contain > 10,000 splats (got ${numPoints})`);
    }

    const passthroughMeta = ROTUNDA_ENVIRONMENTS.find((entry) => entry.id === "passthrough");
    assert.equal(passthroughMeta?.defaultSplat, undefined);
  });

  test("resolveActiveSplatConfig returns null in procedural mode or passthrough environment", () => {
    const hostMap = {
      office: "https://cdn.example.com/office.spz",
      warehouse: "https://cdn.example.com/factory.spz",
      outdoors: "https://cdn.example.com/grass.spz",
    };

    assert.equal(resolveActiveSplatConfig("office", "procedural", undefined, hostMap), null);
    assert.equal(
      resolveActiveSplatConfig(
        "passthrough",
        "splat",
        { passthrough: { url: "https://cdn.example.com/x.spz" } },
        hostMap,
      ),
      null,
    );
  });

  test("resolveActiveSplatConfig prioritizes customSplats over hostSplats and defaultSplat and normalizes defaults", () => {
    const hostMap = {
      office: "  https://cdn.example.com/office.spz  ",
      warehouse: {
        url: "/splats/factory.ply",
        position: [1, -0.5, 2] as const,
        rotation: [0, Math.PI / 2, 0] as const,
        scale: 2.5,
        enableLod: false,
        lodScale: 0.75,
        floorShadowOpacity: 0.5,
      },
      outdoors: {
        url: "/splats/grass.rad",
        scale: [1.2, 1.0, 1.2] as const,
      },
    };

    const customSplats = {
      office: { url: "blob:https://modelscript.org/custom-office" },
      outdoors: { url: "javascript:alert(1)" },
    };

    const officeResolved = resolveActiveSplatConfig("office", "splat", customSplats, hostMap);
    assert.deepEqual(officeResolved, {
      url: "blob:https://modelscript.org/custom-office",
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      enableLod: true,
      lodScale: 1.0,
      floorShadowOpacity: 0.32,
    });

    const warehouseResolved = resolveActiveSplatConfig("warehouse", "splat", customSplats, hostMap);
    assert.deepEqual(warehouseResolved, {
      url: "/splats/factory.ply",
      position: [1, -0.5, 2],
      rotation: [0, Math.PI / 2, 0],
      scale: [2.5, 2.5, 2.5],
      enableLod: false,
      lodScale: 0.75,
      floorShadowOpacity: 0.5,
    });

    // Invalid custom URL is skipped in favor of valid hostSplats URL
    const outdoorsResolved = resolveActiveSplatConfig("outdoors", "splat", customSplats, hostMap);
    assert.deepEqual(outdoorsResolved, {
      url: "/splats/grass.rad",
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1.2, 1.0, 1.2],
      enableLod: true,
      lodScale: 1.0,
      floorShadowOpacity: 0.32,
    });

    // Host map overrides defaultSplat when no custom override exists
    const hostOfficeOnly = resolveActiveSplatConfig("office", "splat", undefined, hostMap);
    assert.equal(hostOfficeOnly?.url, "https://cdn.example.com/office.spz");
    assert.deepEqual(hostOfficeOnly?.scale, [1, 1, 1]);

    // Falls back to defaultSplat when neither customSplats nor hostSplats specifies that environment
    const fallbackAtrium = resolveActiveSplatConfig("atrium", "splat", undefined, hostMap);
    assert.equal(fallbackAtrium?.url, "/splats/atrium.spz");
  });

  test("rotundaReducer handles splat render mode, config overrides, and transform calibration", () => {
    const initial = createInitialRotundaState();
    assert.equal(initial.environmentRenderMode, "procedural");
    assert.deepEqual(initial.customSplatEnvironments, {});

    const splatMode = rotundaReducer(initial, { type: "setEnvironmentRenderMode", mode: "splat" });
    assert.equal(splatMode.environmentRenderMode, "splat");

    const withOffice = rotundaReducer(splatMode, {
      type: "setEnvironmentSplatConfig",
      environment: "office",
      config: { url: "https://cdn.example.com/office.spz" },
    });
    const withFactory = rotundaReducer(withOffice, {
      type: "setEnvironmentSplatConfig",
      environment: "warehouse",
      config: { url: "https://cdn.example.com/factory.spz", scale: 1.5 },
    });
    const withGrass = rotundaReducer(withFactory, {
      type: "setEnvironmentSplatConfig",
      environment: "outdoors",
      config: { url: "https://cdn.example.com/grass.rad" },
    });

    assert.equal(withGrass.customSplatEnvironments.office?.url, "https://cdn.example.com/office.spz");
    assert.equal(withGrass.customSplatEnvironments.warehouse?.scale, 1.5);
    assert.equal(withGrass.customSplatEnvironments.outdoors?.url, "https://cdn.example.com/grass.rad");

    // Transform calibration merges onto existing override or initializes from fallback URL
    const flippedOffice = rotundaReducer(withGrass, {
      type: "updateEnvironmentSplatTransform",
      environment: "office",
      url: "/splats/office.spz",
      rotation: [Math.PI, 0, 0],
      position: [0, -0.25, 0],
      scale: 1.25,
    });
    assert.equal(flippedOffice.customSplatEnvironments.office?.url, "https://cdn.example.com/office.spz");
    assert.deepEqual(flippedOffice.customSplatEnvironments.office?.rotation, [Math.PI, 0, 0]);
    assert.deepEqual(flippedOffice.customSplatEnvironments.office?.position, [0, -0.25, 0]);
    assert.equal(flippedOffice.customSplatEnvironments.office?.scale, 1.25);

    const calibratedAtrium = rotundaReducer(flippedOffice, {
      type: "updateEnvironmentSplatTransform",
      environment: "atrium",
      url: "/splats/atrium.spz",
      position: [0, 0.5, 0],
    });
    assert.equal(calibratedAtrium.customSplatEnvironments.atrium?.url, "/splats/atrium.spz");
    assert.deepEqual(calibratedAtrium.customSplatEnvironments.atrium?.position, [0, 0.5, 0]);

    const clearedOffice = rotundaReducer(calibratedAtrium, {
      type: "clearEnvironmentSplatConfig",
      environment: "office",
    });
    assert.equal(clearedOffice.customSplatEnvironments.office, undefined);
    assert.equal(clearedOffice.customSplatEnvironments.warehouse?.url, "https://cdn.example.com/factory.spz");

    // Clearing an absent environment is a referential no-op
    const noOpClear = rotundaReducer(clearedOffice, {
      type: "clearEnvironmentSplatConfig",
      environment: "office",
    });
    assert.equal(noOpClear, clearedOffice);

    const backToProcedural = rotundaReducer(clearedOffice, {
      type: "setEnvironmentRenderMode",
      mode: "procedural",
    });
    assert.equal(backToProcedural.environmentRenderMode, "procedural");
  });

  test("loadPersistedSplatPreferences and savePersistedSplatPreferences round-trip safely and strip blob/unsafe URLs", () => {
    const backing = new Map<string, string>();
    const mockStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, val: string) => {
        backing.set(key, val);
      },
    };

    savePersistedSplatPreferences(
      {
        environmentRenderMode: "splat",
        customSplatEnvironments: {
          office: {
            url: "https://cdn.example.com/office.spz",
            position: [0, -0.25, 0],
            rotation: [Math.PI, 0, 0],
            scale: 1.5,
          },
          warehouse: { url: "blob:https://modelscript.org/ephemeral-upload" },
          outdoors: { url: "javascript:alert(1)" },
        },
      },
      mockStorage,
    );

    const loaded = loadPersistedSplatPreferences(mockStorage);
    assert.deepEqual(loaded, {
      environmentRenderMode: "splat",
      customSplatEnvironments: {
        office: {
          url: "https://cdn.example.com/office.spz",
          position: [0, -0.25, 0],
          rotation: [Math.PI, 0, 0],
          scale: 1.5,
        },
      },
    });

    // Malformed JSON or unsafe persisted entries do not throw
    backing.set(ROTUNDA_SPLAT_PREFS_STORAGE_KEY, "{not-valid-json");
    assert.equal(loadPersistedSplatPreferences(mockStorage), null);

    // Null storage is a safe no-op
    assert.equal(loadPersistedSplatPreferences(null), null);
    savePersistedSplatPreferences({ environmentRenderMode: "procedural", customSplatEnvironments: {} }, null);
  });

  test("resolveRotundaRenderPolicy enforces stereo-safe splatLoDBudget in WebXR vs desktop", () => {
    const desktopPolicy = resolveRotundaRenderPolicy(false);
    const xrPolicy = resolveRotundaRenderPolicy(true);

    assert.equal(desktopPolicy.splatLodBudget, 1_200_000);
    assert.equal(xrPolicy.splatLodBudget, 350_000);
    assert.ok(xrPolicy.splatLodBudget < desktopPolicy.splatLodBudget);
  });

  test("EngineeringRotunda renders cleanly in SSR with splat mode enabled and standalone 3DGS toggle", () => {
    const html = renderToStaticMarkup(
      React.createElement(EngineeringRotunda, {
        initialEnvironment: "office",
        initialEnvironmentRenderMode: "splat",
        splatEnvironments: {
          office: "https://cdn.example.com/office.spz",
          warehouse: "https://cdn.example.com/factory.spz",
          outdoors: "https://cdn.example.com/grass.rad",
        },
      }),
    );
    assert.ok(html.includes('data-rotunda-env="office"'));
    assert.ok(html.includes('data-testid="rotunda-standalone-splat-toggle"'));
    assert.ok(html.includes("Engineering Rotunda"));
  });
});
