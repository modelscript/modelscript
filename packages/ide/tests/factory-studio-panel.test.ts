// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderFactoryStudioPanelHtml, type FactoryStudioPanelInput } from "../src/factory-studio-panel.js";

describe("Factory Twin Studio Panel", () => {
  const sampleInput: FactoryStudioPanelInput = {
    factoryId: "FAB-TITANIUM-01",
    oee: 0.784,
    availability: 0.912,
    performance: 0.895,
    quality: 0.96,
    throughputPerHour: 14.5,
    peakPowerKw: 248.6,
    co2PerGoodPartKg: 3.42,
    bottleneckStationId: "st_cmm_03",
    floorplan: {
      factoryId: "FAB-TITANIUM-01",
      shell: {
        widthMm: 22000,
        depthMm: 12000,
        loadingDockMm: [1000, 6000, 0],
        shippingDockMm: [21000, 6000, 0],
      },
      stations: [
        {
          instanceId: "st_cnc_01",
          label: "5-Axis CNC",
          umpKind: "milling",
          positionMm: [6000, 5000, 0],
          widthMm: 3000,
          depthMm: 2200,
          utilization: 0.62,
        },
        {
          instanceId: "st_cmm_03",
          label: "CMM Inspection",
          umpKind: "inspect",
          positionMm: [14000, 5000, 0],
          widthMm: 2600,
          depthMm: 2000,
          utilization: 0.94,
        },
      ],
      robots: [
        {
          robotId: "ur10e_cell",
          positionMm: [9500, 5000, 0],
          reachRadiusMm: 1600,
        },
      ],
      buffers: [
        {
          bufferId: "wip_01",
          positionMm: [9500, 8800, 0],
          widthMm: 2000,
          depthMm: 1100,
        },
      ],
      agvPaths: [
        {
          edgeId: "agv_loop",
          waypointsMm: [
            [1000, 6000, 0],
            [6000, 6000, 0],
            [6000, 10000, 0],
            [21000, 10000, 0],
          ],
        },
      ],
    },
    gantt: {
      horizonSec: 3600,
      stations: [
        {
          stationId: "st_cnc_01",
          segments: [
            { startSec: 0, endSec: 2200, state: "RUN" },
            { startSec: 2200, endSec: 2600, state: "SETUP" },
            { startSec: 2600, endSec: 3600, state: "IDLE" },
          ],
        },
        {
          stationId: "st_cmm_03",
          segments: [
            { startSec: 0, endSec: 3380, state: "RUN" },
            { startSec: 3380, endSec: 3600, state: "BLOCKED" },
          ],
        },
      ],
    },
    stationStats: [
      {
        stationId: "st_cnc_01",
        busyFraction: 0.611,
        setupFraction: 0.111,
        downFraction: 0.0,
        partsProcessed: 58,
        energyKwh: 42.3,
      },
      {
        stationId: "st_cmm_03",
        busyFraction: 0.939,
        setupFraction: 0.0,
        downFraction: 0.02,
        partsProcessed: 56,
        energyKwh: 11.75,
      },
    ],
  };

  it("renders KPI cards, embedded floorplan & Gantt SVGs, and bottleneck table without inline handlers", () => {
    const html = renderFactoryStudioPanelHtml(sampleInput);

    assert.ok(html.includes("FAB-TITANIUM-01"), "Must include factoryId");
    assert.ok(html.includes("78.4%"), "Must render OEE KPI");
    assert.ok(html.includes("91.2%"), "Must render Availability KPI");
    assert.ok(html.includes("89.5%"), "Must render Performance KPI");
    assert.ok(html.includes("96.0%"), "Must render Quality KPI");
    assert.ok(html.includes("14.5 parts/hr"), "Must render Throughput KPI");
    assert.ok(html.includes("248.6 kW"), "Must render Peak Power KPI");
    assert.ok(html.includes("3.42 kg"), "Must render CO2/good part KPI");

    const svgMatches = html.match(/<svg /g) ?? [];
    assert.equal(svgMatches.length, 2, "Must embed both floorplan and Gantt SVGs");
    assert.ok(html.includes("LOADING DOCK"), "Must embed floorplan SVG content");
    assert.ok(html.includes("Station Utilization Gantt"), "Must embed Gantt SVG content");

    assert.ok(
      html.includes('<tr class="bottleneck-row" data-station-id="st_cmm_03">'),
      "Must highlight bottleneck station row",
    );
    assert.ok(html.includes("status-bottleneck") && html.includes(">BOTTLENECK<"), "Must render BOTTLENECK badge");
    assert.ok(html.includes("status-normal") && html.includes(">NORMAL<"), "Must render NORMAL badge");
    assert.ok(html.includes("42.30 kWh"), "Must render station energy");
    assert.equal(/\bon(?:click|input|change)\s*=/i.test(html), false, "Must not contain inline event handlers");
  });

  it("supports light theme, HTML escaping, and empty stationStats fallback", () => {
    const html = renderFactoryStudioPanelHtml({
      ...sampleInput,
      factoryId: "FAB <LIGHT>",
      bottleneckStationId: "st_<none>",
      stationStats: [],
      theme: "light",
    });

    assert.ok(html.includes("FAB &lt;LIGHT&gt;"), "Must escape factoryId in HTML");
    assert.ok(html.includes("st_&lt;none&gt;"), "Must escape bottleneckStationId in HTML");
    assert.ok(html.includes("color-scheme: light;"), "Must apply light color-scheme");
    assert.ok(html.includes("No station utilization statistics available."), "Must render empty table fallback");
  });

  it("embeds 2D/3D view switcher, interactive 3D canvas controls, animation keyframes, and usdaPreview with updated CSP", () => {
    const html = renderFactoryStudioPanelHtml({
      ...sampleInput,
      animation: {
        durationSec: 120,
        keyframes: [
          {
            timeSec: 0,
            entityId: "wp_01",
            entityKind: "workpiece",
            xMm: 1000,
            yMm: 6000,
            zMm: 800,
            state: "IN_TRANSIT",
          },
          {
            timeSec: 45,
            entityId: "wp_01",
            entityKind: "workpiece",
            xMm: 6000,
            yMm: 5000,
            zMm: 950,
            state: "MACHINING",
          },
          { timeSec: 0, entityId: "agv_01", entityKind: "agv", xMm: 1000, yMm: 6000, zMm: 0, state: "MOVING" },
          { timeSec: 60, entityId: "agv_01", entityKind: "agv", xMm: 14000, yMm: 10000, zMm: 0, state: "DELIVERED" },
          { timeSec: 20, entityId: "ur10e_cell", entityKind: "robot", xMm: 10100, yMm: 5000, zMm: 780, state: "PICK" },
          { timeSec: 30, entityId: "st_cmm_03", entityKind: "station", xMm: 14000, yMm: 5000, state: "BLOCKED" },
        ],
      },
      usdaPreview: '#usda 1.0\n(\n    defaultPrim = "FAB_TITANIUM_01"\n)\n</script>injection_guard',
    });

    assert.ok(
      html.includes("content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';\""),
      "Must allow inline script execution under CSP",
    );
    assert.ok(html.includes('id="btn-view-3d"') && html.includes(">3D Viewport<"), "Must render 3D Viewport tab");
    assert.ok(html.includes('id="btn-view-2d"') && html.includes(">2D Floorplan<"), "Must render 2D Floorplan tab");
    assert.ok(html.includes('<canvas id="factory-3d-canvas"'), "Must embed 3D HTML5 canvas");
    assert.ok(html.includes('id="btn-play-pause"'), "Must include Play/Pause control");
    assert.ok(
      html.includes('data-speed="1"') && html.includes('data-speed="5"') && html.includes('data-speed="20"'),
      "Must include 1x/5x/20x speed controls",
    );
    assert.ok(
      html.includes('id="timeline-scrubber"') && html.includes('max="120.00"'),
      "Must include timeline scrubber bound to animation duration",
    );
    assert.ok(html.includes('id="btn-reset-camera"'), "Must include Reset Camera control");
    assert.ok(html.includes('id="factory-3d-data"'), "Must serialize scene & animation payload");
    assert.ok(
      html.includes('"entityId":"wp_01"') && html.includes('"entityId":"agv_01"'),
      "Must serialize animation keyframes",
    );
    assert.ok(html.includes("OpenUSD (.usda) Stage Preview"), "Must render optional USDA preview section");
    assert.ok(html.includes("&lt;/script&gt;injection_guard"), "Must escape usdaPreview HTML");
    assert.equal(/\bon(?:click|input|change)\s*=/i.test(html), false, "Must not contain inline event handlers");
  });
});
