// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OpenChannelHydraulicsInspector } from "../src/workbench/panels/inspectors/OpenChannelHydraulicsInspector.js";
import {
  analyzeThermoFluidNetwork,
  ThermoFluidInspector,
} from "../src/workbench/panels/inspectors/ThermoFluidInspector.js";
import { TransitCockpitInspector } from "../src/workbench/panels/inspectors/TransitCockpitInspector.js";

describe("Editor Inspector Upgrades (Tasks 2-4 SSR & Solvers)", () => {
  it("Task 2: OpenChannelHydraulicsInspector solves 1D standard-step backwater and gates preview banner", () => {
    const explicitHecRas = [
      "Flow: 100.0",
      "Type RM 1000",
      "Mann=0.03",
      "#Sta/Elev",
      "0 106 10 101 30 101 40 106",
      "Type RM 0",
      "Mann=0.03",
      "#Sta/Elev",
      "0 105 10 100 30 100 40 105",
    ].join("\n");

    const explicitHtml = renderToStaticMarkup(
      React.createElement(OpenChannelHydraulicsInspector, {
        code: explicitHecRas,
        lines: explicitHecRas.split("\n"),
        colorMode: "light",
      }),
    );
    assert.ok(!explicitHtml.includes("Preview hydraulics:"));
    assert.ok(explicitHtml.includes("100.0 m³/s"));

    const fallbackHecRas = ["Type RM 500", "Invert=100.5", "Type RM 0", "Invert=100.0"].join("\n");
    const fallbackHtml = renderToStaticMarkup(
      React.createElement(OpenChannelHydraulicsInspector, {
        code: fallbackHecRas,
        lines: fallbackHecRas.split("\n"),
        colorMode: "dark",
      }),
    );
    assert.ok(fallbackHtml.includes("Preview hydraulics:"));
    assert.ok(fallbackHtml.includes("140.0 m³/s"));
  });

  it("Task 3: analyzeThermoFluidNetwork solves nodal continuity and Darcy-Weisbach head losses", () => {
    const epanet = [
      "[RESERVOIRS]",
      "R1 100",
      "[JUNCTIONS]",
      "J1 10 50",
      "J2 10 30",
      "[PIPES]",
      "P1 R1 J1 500 300 120",
      "P2 J1 J2 400 250 120",
    ].join("\n");

    const res = analyzeThermoFluidNetwork(epanet, epanet.split("\n"));
    const r1 = res.nodes.find((n) => n.id === "R1")!;
    const j1 = res.nodes.find((n) => n.id === "J1")!;
    const j2 = res.nodes.find((n) => n.id === "J2")!;
    const p1 = res.conduits.find((c) => c.id === "P1")!;
    const p2 = res.conduits.find((c) => c.id === "P2")!;

    assert.equal(r1.headM, 100);
    assert.ok(j1.headM < r1.headM && j1.headM > 80);
    assert.ok(j2.headM < j1.headM && j2.headM > 70);
    // Pipe 1 carries 80 L/s through D=0.3m -> v ~ 1.13 m/s; Pipe 2 carries 30 L/s through D=0.25m -> v ~ 0.61 m/s
    assert.ok(Math.abs(p1.velocityMs - 1.13) < 0.08);
    assert.ok(Math.abs(p2.velocityMs - 0.61) < 0.08);
    assert.ok(p1.reynolds > 200000);
    assert.equal(p1.regime, "Turbulent");

    const html = renderToStaticMarkup(
      React.createElement(ThermoFluidInspector, {
        code: epanet,
        lines: epanet.split("\n"),
        colorMode: "dark",
      }),
    );
    assert.ok(html.includes("P1"));
    assert.ok(html.includes("P2"));
  });

  it("Task 4: TransitCockpitInspector parses multi-file GTFS tables with Haversine corridor distances", () => {
    const stopsTxt = [
      "stop_id,stop_name,stop_lat,stop_lon",
      "S1,Depot,37.7749,-122.4194",
      "S2,Midtown,37.7849,-122.4094",
      "S3,Terminal,37.8049,-122.3994",
    ].join("\n");
    const routesTxt = ["route_id,route_short_name", "R1,Rapid-10"].join("\n");
    const tripsTxt = ["route_id,trip_id", "R1,T_AM_1"].join("\n");
    const stopTimesTxt = [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      "T_AM_1,07:00:00,07:05:00,S1,1",
      "T_AM_1,07:15:00,07:16:00,S2,2",
      "T_AM_1,07:35:00,07:35:00,S3,3",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(TransitCockpitInspector, {
        code: stopTimesTxt,
        lines: stopTimesTxt.split("\n"),
        colorMode: "light",
        projectFiles: {
          "gtfs/stops.txt": stopsTxt,
          "gtfs/routes.txt": routesTxt,
          "gtfs/trips.txt": tripsTxt,
          "gtfs/stop_times.txt": stopTimesTxt,
        },
      }),
    );
    assert.ok(html.includes("Active GTFS feed tables:"));
    assert.ok(html.includes("Haversine corridor distances"));
    assert.ok(html.includes("Depot"));
    assert.ok(html.includes("Terminal"));
    assert.ok(html.includes("1 Trips"));
  });
});
