// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { parseHmsBasin } from "../src/index.js";

const TENKILLER_BASIN = `Basin: Tenkiller Dam Basin
  Last Modified Date: 12 January 2026
  Unit System: Metric
End:

Subbasin: Illinois River Headwaters
  Area: 145.2
  Downstream: Reach 101
  Loss: SCS
  Transform: SCS
End:

Subbasin-Loss: Illinois River Headwaters
  Curve Number: 76.5
  Initial Abstraction: 15.6
  Impervious: 5.2
End:

Subbasin-Transform: Illinois River Headwaters
  Lag: 120.0
End:

Subbasin: Barren Fork
  Area: 89.4
  Downstream: Junction 1
  Loss: SCS
  Transform: SCS
End:

Subbasin-Loss: Barren Fork
  Curve Number: 80.0
  Initial Abstraction: 12.0
  Impervious: 8.0
End:

Reach: Reach 101
  Downstream: Junction 1
  Route: Muskingum
End:

Reach-Route: Reach 101
  Muskingum K: 2.5
  Muskingum X: 0.25
  Subreaches: 3
End:

Junction: Junction 1
  Downstream: Tenkiller Reservoir
End:

Reservoir: Tenkiller Reservoir
  Downstream: Basin Outlet
End:

Sink: Basin Outlet
End:
`;

test("HEC-HMS Parser: parses watershed basin topology correctly", () => {
  const basin = parseHmsBasin(TENKILLER_BASIN);

  assert.equal(basin.name, "Tenkiller Dam Basin");
  assert.equal(basin.unitSystem, "Metric");
  assert.equal(basin.subbasins.size, 2, "Should parse 2 subbasins");
  assert.equal(basin.reaches.size, 1, "Should parse 1 reach");
  assert.equal(basin.junctions.size, 1, "Should parse 1 junction");
  assert.equal(basin.reservoirs.size, 1, "Should parse 1 reservoir");
  assert.equal(basin.sinks.size, 1, "Should parse 1 sink");

  const sb1 = basin.subbasins.get("Illinois River Headwaters");
  assert.ok(sb1);
  assert.equal(sb1.area, 145.2);
  assert.equal(sb1.curveNumber, 76.5);
  assert.equal(sb1.initialAbstraction, 15.6);
  assert.equal(sb1.lagMinutes, 120.0);
  assert.equal(sb1.downstream, "Reach 101");

  const reach1 = basin.reaches.get("Reach 101");
  assert.ok(reach1);
  assert.equal(reach1.muskingumK, 2.5);
  assert.equal(reach1.muskingumX, 0.25);
  assert.equal(reach1.subreaches, 3);
});

const HEC_HMS_4X_INLINE_BASIN = `Basin: Basin 1
     Version: 4.1
     Unit System: Metric
End:

Subbasin: Upper
     Canvas X: 2557.0
     Canvas Y: 3371.3
     Area: 1740
     Downstream: Hanwella

     Canopy: Simple
     Plant Uptake Method: Default Tension-Factor
     Initial Canopy Storage Percent: 0
     End Canopy:

     Surface: Simple
     Initial Surface Storage Percent: 0
     End Surface:

     LossRate: Soil Moisture Account
     Percent Impervious Area: 40.0
     Soil Storage Capacity: 125

     Transform: Clark
     Time of Concentration: 18
     Storage Coefficient: 65
     Time Area Method: Default

     Baseflow: Recession
     Recession Factor: 0.54
End:

Subbasin: Lower
     Area: 540
     Downstream: Sea
     LossRate: SCS
     Percent Impervious Area: 12.5
     Curve Number: 78.5
     Initial Abstraction: 14.2
     Transform: SCS
     Lag: 42.5
End:

Reach: Hanwella to Sea
     Downstream: Sea
     Route: Muskingum
     Muskingum K: 1.8
     Muskingum X: 0.22
     Subreaches: 4
End:

Basin Schematic Properties:
     Last View N: 5000.0
End:

Junction: Hanwella
     Downstream: Hanwella to Sea
End:

Sink: Sea
End:
`;

test("HEC-HMS Parser: parses HEC-HMS 4.x inline Subbasin and Reach loss/transform/route fields", () => {
  const basin = parseHmsBasin(HEC_HMS_4X_INLINE_BASIN);

  assert.equal(basin.name, "Basin 1");
  assert.equal(basin.unitSystem, "Metric");
  assert.equal(basin.subbasins.size, 2);
  assert.equal(basin.reaches.size, 1);
  assert.equal(basin.junctions.size, 1);
  assert.equal(basin.sinks.size, 1);

  const upper = basin.subbasins.get("Upper");
  assert.ok(upper);
  assert.equal(upper.area, 1740);
  assert.equal(upper.downstream, "Hanwella");
  assert.equal(upper.lossMethod, "Soil Moisture Account");
  assert.equal(upper.imperviousPercent, 40);
  assert.equal(upper.transformMethod, "Clark");
  assert.equal(upper.timeOfConcentrationHours, 18);
  assert.equal(upper.storageCoefficientHours, 65);
  assert.equal(upper.baseflowMethod, "Recession");

  const lower = basin.subbasins.get("Lower");
  assert.ok(lower);
  assert.equal(lower.area, 540);
  assert.equal(lower.downstream, "Sea");
  assert.equal(lower.lossMethod, "SCS");
  assert.equal(lower.imperviousPercent, 12.5);
  assert.equal(lower.curveNumber, 78.5);
  assert.equal(lower.initialAbstraction, 14.2);
  assert.equal(lower.transformMethod, "SCS");
  assert.equal(lower.lagMinutes, 42.5);

  const reach = basin.reaches.get("Hanwella to Sea");
  assert.ok(reach);
  assert.equal(reach.downstream, "Sea");
  assert.equal(reach.routingMethod, "Muskingum");
  assert.equal(reach.muskingumK, 1.8);
  assert.equal(reach.muskingumX, 0.22);
  assert.equal(reach.subreaches, 4);
});
