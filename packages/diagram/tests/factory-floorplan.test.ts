// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildFactoryFloorplanSvg,
  buildUtilizationGanttSvg,
  type FactoryFloorplanSvgInput,
  type UtilizationGanttEntry,
} from "../src/index.js";

describe("Factory Floorplan & Utilization Gantt SVG Builders", () => {
  const sampleFloorplan: FactoryFloorplanSvgInput = {
    factoryId: "FAB-ALPHA-01",
    shell: {
      widthMm: 24000,
      depthMm: 14000,
      loadingDockMm: [1200, 7000, 0],
      shippingDockMm: [22800, 7000, 0],
    },
    stations: [
      {
        instanceId: "st_cnc_01",
        label: "5-Axis CNC Cell",
        umpKind: "milling",
        positionMm: [6000, 5000, 0],
        widthMm: 3200,
        depthMm: 2400,
        utilization: 0.52,
      },
      {
        instanceId: "st_lpbf_02",
        label: "LPBF Printer",
        umpKind: "additive",
        positionMm: [12000, 5000, 0],
        widthMm: 3400,
        depthMm: 2600,
        utilization: 0.76,
      },
      {
        instanceId: "st_cmm_03",
        label: "QIF CMM & Laser",
        umpKind: "inspect",
        positionMm: [18000, 5000, 0],
        widthMm: 2800,
        depthMm: 2200,
        utilization: 0.93,
      },
    ],
    robots: [
      {
        robotId: "ur10e_tending_01",
        positionMm: [9000, 5000, 0],
        reachRadiusMm: 1800,
      },
    ],
    buffers: [
      {
        bufferId: "wip_rack_a",
        positionMm: [9000, 9500, 0],
        widthMm: 2200,
        depthMm: 1200,
      },
    ],
    agvPaths: [
      {
        edgeId: "aisle_main",
        waypointsMm: [
          [1200, 7000, 0],
          [6000, 7000, 0],
          [6000, 11000, 0],
          [22800, 11000, 0],
          [22800, 7000, 0],
        ],
      },
    ],
    theme: "light",
  };

  it("renders a scaled 2D CAD floorplan SVG with shell, docks, heatmap stations, robots, buffers, AGV aisles, and legend", () => {
    const svg = buildFactoryFloorplanSvg(sampleFloorplan);

    assert.ok(svg.startsWith("<svg"), "Output must start with <svg");
    assert.ok(svg.endsWith("</svg>"), "Output must end with </svg>");
    assert.ok(svg.includes("FAB-ALPHA-01"), "Must include factoryId");
    assert.ok(svg.includes("LOADING DOCK"), "Must render loading dock");
    assert.ok(svg.includes("SHIPPING DOCK"), "Must render shipping dock");
    assert.ok(svg.includes('data-station-id="st_cnc_01" data-utilization-band="green"'), "Station <65% must be green");
    assert.ok(
      svg.includes('data-station-id="st_lpbf_02" data-utilization-band="amber"'),
      "Station 65-85% must be amber",
    );
    assert.ok(svg.includes('data-station-id="st_cmm_03" data-utilization-band="red"'), "Station >85% must be red");
    assert.ok(svg.includes("5-Axis CNC Cell"), "Must render station label");
    assert.ok(svg.includes("52%"), "Must display station utilization");
    assert.ok(svg.includes('data-robot-id="ur10e_tending_01"'), "Must render robot reach group");
    assert.ok(svg.includes('stroke-dasharray="6 4"'), "Robot reach circle must be dashed");
    assert.ok(svg.includes('data-buffer-id="wip_rack_a"'), "Must render WIP buffer");
    assert.ok(svg.includes('data-agv-edge-id="aisle_main"'), "Must render AGV aisle polyline");
    assert.ok(svg.includes("<polyline"), "AGV aisle must be rendered as polyline");
    assert.ok(
      svg.includes("&lt; 65% Util") && svg.includes("65–85% Util") && svg.includes("&gt; 85% Util"),
      "Must include utilization legend",
    );
  });

  it("supports dark theme, percentage-scale utilization values, and XML-escaping", () => {
    const svg = buildFactoryFloorplanSvg({
      ...sampleFloorplan,
      factoryId: "FAB <2>",
      theme: "dark",
      stations: [
        {
          instanceId: "st_pct_64",
          label: "Low & Steady",
          umpKind: "turning",
          positionMm: [4000, 4000, 0],
          widthMm: 2000,
          depthMm: 1500,
          utilization: 64,
        },
        {
          instanceId: "st_pct_65",
          label: "Mid Boundary",
          umpKind: "grinding",
          positionMm: [9000, 4000, 0],
          widthMm: 2000,
          depthMm: 1500,
          utilization: 65,
        },
        {
          instanceId: "st_pct_85",
          label: "Upper Amber",
          umpKind: "welding",
          positionMm: [14000, 4000, 0],
          widthMm: 2000,
          depthMm: 1500,
          utilization: 85,
        },
        {
          instanceId: "st_pct_86",
          label: "Bottleneck >85",
          umpKind: "inspect",
          positionMm: [19000, 4000, 0],
          widthMm: 2000,
          depthMm: 1500,
          utilization: 86,
        },
      ],
    });

    assert.ok(svg.includes("FAB &lt;2&gt;"), "Must XML-escape factoryId");
    assert.ok(svg.includes("#0f172a"), "Dark theme must use dark background");
    assert.ok(svg.includes('data-station-id="st_pct_64" data-utilization-band="green"'));
    assert.ok(svg.includes('data-station-id="st_pct_65" data-utilization-band="amber"'));
    assert.ok(svg.includes('data-station-id="st_pct_85" data-utilization-band="amber"'));
    assert.ok(svg.includes('data-station-id="st_pct_86" data-utilization-band="red"'));
  });

  it("renders horizontal swimlane utilization Gantt SVG with all 5 states and legend", () => {
    const stations: UtilizationGanttEntry[] = [
      {
        stationId: "st_cnc_01",
        segments: [
          { startSec: 0, endSec: 1200, state: "RUN" },
          { startSec: 1200, endSec: 1600, state: "SETUP" },
          { startSec: 1600, endSec: 2000, state: "IDLE" },
          { startSec: 2000, endSec: 2400, state: "DOWN" },
          { startSec: 2400, endSec: 3600, state: "BLOCKED" },
        ],
      },
      {
        stationId: "st_cmm_03",
        segments: [{ startSec: 0, endSec: 3600, state: "RUN" }],
      },
    ];

    const svg = buildUtilizationGanttSvg({
      horizonSec: 3600,
      stations,
      theme: "dark",
    });

    assert.ok(svg.startsWith("<svg") && svg.endsWith("</svg>"));
    assert.ok(svg.includes("Station Utilization Gantt"));
    assert.ok(svg.includes("Horizon: 3600 s"));
    assert.ok(svg.includes('data-station-id="st_cnc_01"'));
    assert.ok(svg.includes('data-station-id="st_cmm_03"'));
    assert.ok(svg.includes('data-state="RUN"'));
    assert.ok(svg.includes('data-state="IDLE"'));
    assert.ok(svg.includes('data-state="SETUP"'));
    assert.ok(svg.includes('data-state="DOWN"'));
    assert.ok(svg.includes('data-state="BLOCKED"'));
  });

  it("handles empty Gantt station list gracefully", () => {
    const svg = buildUtilizationGanttSvg({
      horizonSec: 600,
      stations: [],
      theme: "light",
    });
    assert.ok(svg.includes("No station timeline data"));
  });
});
