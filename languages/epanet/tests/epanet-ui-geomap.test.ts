// SPDX-License-Identifier: AGPL-3.0-or-later

import { renderEpanet3dTerrainSvg } from "@modelscript/diagram/epanet-3d-builder";
import {
  buildEpanetDiagram,
  renderEpanetPlanSvg,
  type EpanetModelLike,
} from "@modelscript/diagram/epanet-diagram-builder";
import {
  DEFAULT_GEO_MAP_CONFIG,
  inferBounds4326FromCoordinates,
  resolveGeoTerrainUrl,
  resolveGeoTileUrl,
} from "@modelscript/diagram/geo-map-config";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { arenaToEpanetNetwork, epanetLanguage, parseInpToArena, validateEpanet } from "../src/index.js";

describe("EPANET 2D/3D Geo-Map & Terrain Layer Suite", () => {
  it("resolves API-key-free public tiles by default and switches to self-hosted or offline-vector", () => {
    assert.strictEqual(DEFAULT_GEO_MAP_CONFIG.mode, "public-no-key");
    const pubSat = resolveGeoTileUrl(DEFAULT_GEO_MAP_CONFIG, 14, 9840, 6570);
    assert(pubSat?.includes("arcgisonline.com/ArcGIS/rest/services/World_Imagery"));
    const pubDem = resolveGeoTerrainUrl(DEFAULT_GEO_MAP_CONFIG, 14, 9840, 6570);
    assert(pubDem?.includes("elevation-tiles-prod/terrarium"));

    const selfTile = resolveGeoTileUrl(
      { mode: "self-hosted", style: "street-dark", selfHostedTileUrl: "/api/tiles/{style}/{z}/{x}/{y}.png" },
      14,
      9840,
      6570,
    );
    assert.strictEqual(selfTile, "/api/tiles/street-dark/14/9840/6570.png");

    const offTile = resolveGeoTileUrl({ mode: "offline-vector", style: "satellite" }, 14, 9840, 6570);
    assert.strictEqual(offTile, null);
  });

  it("renders 2D tile-basemap, diameter-colored pipes, layer visibility, and 3D terrain SVG", () => {
    const inp = `[RESERVOIRS]
R1 100
[JUNCTIONS]
J1 20 10
J2 45 15
[PIPES]
P1 R1 J1 400 300 130 0 OPEN
P2 J1 J2 400 150 130 0 OPEN
[COORDINATES]
R1 0 0
J1 400 0
J2 800 300
`;
    const net = arenaToEpanetNetwork(parseInpToArena(inp));
    const svg2d = renderEpanetPlanSvg(net as unknown as EpanetModelLike, {
      theme: "dark",
      linkColorMode: "diameter",
      visibleLayers: { labels: false, basemap: true },
      geoMapConfig: DEFAULT_GEO_MAP_CONFIG,
    });
    assert(svg2d.includes('<g id="tile-basemap"><image href="https://server.arcgisonline.com'));
    assert(svg2d.includes("display: none"));

    const svg3d = renderEpanet3dTerrainSvg(net as unknown as EpanetModelLike, {
      theme: "dark",
      geoMapConfig: DEFAULT_GEO_MAP_CONFIG,
    });
    assert(svg3d.includes('<g id="terrain-3d">'));
    assert(svg3d.includes('<g id="hgl-stems">'));
  });

  it("infers EPSG:4326 bounds from UTM coordinates and renders flow animation & selection halo", () => {
    const utmBounds = inferBounds4326FromCoordinates([
      { x: 243500, y: 3710000 },
      { x: 245000, y: 3711500 },
    ]);
    assert(utmBounds !== null);
    assert(utmBounds.minLon > 36.0 && utmBounds.maxLon < 36.5);
    assert(utmBounds.minLat > 33.0 && utmBounds.maxLat < 34.0);

    const model: EpanetModelLike = {
      junctions: [{ id: "J1", elevation: 20, x: 400, y: 0, pressure: 40 }],
      reservoirs: [{ id: "R1", totalHead: 100, x: 0, y: 0 }],
      tanks: [],
      pipes: [{ id: "P1", node1: "R1", node2: "J1", length: 400, diameter: 250, flow: 15.0, velocity: 0.8 }],
    };
    const svg = renderEpanetPlanSvg(model, {
      theme: "dark",
      animateFlow: true,
      selectedEntityId: "P1",
    });
    assert(svg.includes("@keyframes epanetFlowFwd"));
    assert(svg.includes("animation:epanetFlowFwd"));
    assert(svg.includes("#a855f7"));
  });

  it("flags syntax errors in validateEpanet, runs EPS in epanet_solve, and builds landscape X6 diagram", async () => {
    const validInp = `[RESERVOIRS]\nR1 100\n[JUNCTIONS]\nJ1 20 10\n[TANKS]\nT1 30 5 1 10 15 0\n[PIPES]\nP1 R1 J1 400 300 130 0 OPEN\nP2 J1 T1 400 200 130 0 OPEN\n[TIMES]\nDURATION 6:00\n[COORDINATES]\nR1 0 0\nJ1 400 0\nT1 800 300\n`;
    const okDiags = validateEpanet(validInp);
    assert.strictEqual(okDiags.filter((d) => d.severity === 1).length, 0);

    const badInp = `BAD_OUTSIDE_LINE\n[UNKNOWN_SEC]\n[JUNCTIONS\n[JUNCTIONS]\nJ1 NOT_A_NUMBER 10\n`;
    const badDiags = validateEpanet(badInp);
    const syntaxOnly = badDiags.filter((d) => d.severity === 1 && d.code === "M8100");
    assert.strictEqual(syntaxOnly.length, 4);

    const solveAction = epanetLanguage.actions?.find((a) => a.id === "epanet_solve");
    assert(solveAction);
    const simRes = (await solveAction.execute({ documentText: validInp } as Parameters<
      typeof solveAction.execute
    >[0])) as {
      time: number[];
      series: Record<string, number[]>;
    };
    assert(Array.isArray(simRes.time) && simRes.time.length >= 6);
    assert(Array.isArray(simRes.series["Tank_T1_Level_m"]));

    const net = arenaToEpanetNetwork(parseInpToArena(validInp));
    const x6 = buildEpanetDiagram(net as unknown as EpanetModelLike);
    assert.strictEqual(x6.nodes.length, 3);
    assert.strictEqual(x6.edges.length, 2);
  });
});
