// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseFlow, parseGeometry, parseHecRas } from "../src/parser/hec-ras-parser.js";

const SAMPLE_GEOMETRY = `
Geom Title=Columbia River Reach 1
Program Version=6.3.1
River Reach=Columbia,ReachA
Reach XY=3
0, 1000
500, 1500
1000, 2000

Type RM CEM CS= 1 ,1000    ,        ,
Node Last Edited Time=2024-01-01
DESCRIPTION=Upstream Boundary Cross Section
Station Elevation Data= 5
0, 110  25, 98  50, 92  75, 98  100, 110
Cross Section Reach Lengths and Manning Values=
250, 250, 250, 3, 0.045, 0.035, 0.045, 0, 0
Bank Sta=25,75
Exp/Contr=0.1,0.3

Type RM CEM CS= 1 ,750     ,        ,
DESCRIPTION=Middle Cross Section
Station Elevation Data= 5
0, 108  20, 96  50, 90  80, 96  100, 108
Cross Section Reach Lengths and Manning Values=
250, 250, 250, 3, 0.045, 0.035, 0.045, 0, 0
Bank Sta=20,80

Type RM CEM CS= 2 ,500     ,        ,
Inline Structure
Weir Data= 95, 60, 1.44
`;

const SAMPLE_FLOW = `
Flow Title=100-Year Flood Run
Boundary for River Reach & Node=Columbia,ReachA,1000
Boundary Type=Flow Hydrograph
Hydrograph Data= 3
0, 150  12, 450  24, 180

Boundary for River Reach & Node=Columbia,ReachA,750
Boundary Type=Normal Depth
Friction Slope=0.0015
`;

describe("HEC-RAS Parser", () => {
  it("parses river reaches and cross sections from geometry deck", () => {
    const geom = parseGeometry(SAMPLE_GEOMETRY);
    assert.strictEqual(geom.title, "Columbia River Reach 1");
    assert.strictEqual(geom.version, "6.3.1");
    assert.strictEqual(geom.reaches.length, 1);
    assert.strictEqual(geom.reaches[0]?.river, "Columbia");
    assert.strictEqual(geom.reaches[0]?.reach, "ReachA");
    assert.strictEqual(geom.reaches[0]?.coords.length, 3);

    assert.strictEqual(geom.crossSections.length, 2);
    const cs1 = geom.crossSections[0]!;
    assert.strictEqual(cs1.station, 1000);
    assert.strictEqual(cs1.description, "Upstream Boundary Cross Section");
    assert.strictEqual(cs1.stationElevations.length, 5);
    assert.strictEqual(cs1.stationElevations[2]?.elevation, 92);
    assert.strictEqual(cs1.reachLengths.channel, 250);
    assert.strictEqual(cs1.manning.channel, 0.035);
    assert.strictEqual(cs1.bankStations.left, 25);
    assert.strictEqual(cs1.bankStations.right, 75);

    assert.strictEqual(geom.inlineStructures.length, 1);
    const weir = geom.inlineStructures[0]!;
    assert.strictEqual(weir.station, 500);
    assert.strictEqual(weir.weirCrestElevation, 95);
    assert.strictEqual(weir.weirLength, 60);
  });

  it("parses boundary conditions from flow deck", () => {
    const flow = parseFlow(SAMPLE_FLOW);
    assert.strictEqual(flow.title, "100-Year Flood Run");
    assert.strictEqual(flow.boundaryConditions.length, 2);

    const bc1 = flow.boundaryConditions[0]!;
    assert.strictEqual(bc1.river, "Columbia");
    assert.strictEqual(bc1.station, 1000);
    assert.strictEqual(bc1.type, "Flow Hydrograph");
    assert.strictEqual(bc1.hydrograph?.length, 3);
    assert.strictEqual(bc1.hydrograph?.[1]?.flowOrStage, 450);

    const bc2 = flow.boundaryConditions[1]!;
    assert.strictEqual(bc2.station, 750);
    assert.strictEqual(bc2.type, "Normal Depth");
    assert.strictEqual(bc2.frictionSlope, 0.0015);
  });

  it("detects mixed decks in parseHecRas", () => {
    const res = parseHecRas(SAMPLE_GEOMETRY);
    assert.ok(res.geometry);
    assert.strictEqual(res.geometry.crossSections.length, 2);
  });

  it("indexes geometry and flow decks in UnifiedWorkspace via hecRasLanguage", async () => {
    const { UnifiedWorkspace } = await import("@modelscript/runtime");
    const { getHecRasProjectModels, hecRasLanguage } = await import("../src/index.js");
    const ws = new UnifiedWorkspace(hecRasLanguage);
    ws.setDocument("file:///river.g01", SAMPLE_GEOMETRY);
    ws.setDocument("file:///river.u01", SAMPLE_FLOW);
    const idx = ws.getIndex();
    assert.ok(idx.byName.has("Columbia:ReachA"));
    assert.ok(idx.byName.has("RS_1000"));
    const models = getHecRasProjectModels(ws);
    assert.strictEqual(models.geometryFiles.size, 1);
    assert.strictEqual(models.flowFiles.size, 1);
  });

  it("parses standard USACE .g01 geometry keywords including junctions, #Sta/Elev, #Mann, Exp/Cntr, and bridges", () => {
    const usaceGeom = `
Geom Title=USACE Channel With Confluence and Bridge
Program Version=4.00
Junct Name=MainJunc
Up River,Reach=Trib Cr.       ,Upper
Up River,Reach=Main R.        ,Upper
Dn River,Reach=Main R.        ,Lower

River Reach=Trib Cr.       ,Upper
Reach XY= 2
0 100
100 0

Type RM Length L Ch R = 1 ,0.2     ,500,500,500
BEGIN DESCRIPTION:
Upstream Trib Section
END DESCRIPTION:
XS GIS Cut Line=2
0 100 10 100
#Sta/Elev= 6
     210      90     220      82     260      80     265      70     270      71
     310      91
#Mann= 3 , 0 , 0
     210     .07       0     260     .04       0     270     .07       0
Bank Sta=260,270
Exp/Cntr=0.3,0.1

Type RM Length L Ch R = 1 ,0.0     ,0,0,0
#Sta/Elev= 4
     210      89     260      79     270      79     310      90
#Mann= 3 , 0 , 0
     210     .07       0     260     .04       0     270     .07       0
Bank Sta=260,270
Exp/Cntr=0.3,0.1

Type RM Length L Ch R = 3 ,0.1     ,50,50,50
BEGIN DESCRIPTION:
County Road Bridge
END DESCRIPTION:
Bridge/Culvert Data=1
Deck Dist Width WeirC
100 20 2.6
`;
    const geom = parseGeometry(usaceGeom);
    assert.strictEqual(geom.title, "USACE Channel With Confluence and Bridge");
    assert.strictEqual(geom.reaches.length, 1);
    assert.strictEqual(geom.reaches[0]?.river, "Trib Cr.");
    assert.strictEqual(geom.reaches[0]?.reach, "Upper");
    assert.strictEqual(geom.junctions?.length, 1);
    assert.strictEqual(geom.junctions?.[0]?.upstreamReaches.length, 2);

    // Bridge (type 3) must not be counted as a cross section
    assert.strictEqual(geom.crossSections.length, 2);

    const xs0 = geom.crossSections[0]!;
    assert.strictEqual(xs0.station, 0.2);
    assert.strictEqual(xs0.description, "Upstream Trib Section");
    assert.strictEqual(xs0.reachLengths.leftOverbank, 500);
    assert.strictEqual(xs0.reachLengths.channel, 500);
    assert.strictEqual(xs0.reachLengths.rightOverbank, 500);
    assert.strictEqual(xs0.stationElevations.length, 6);
    assert.strictEqual(xs0.stationElevations[3]?.elevation, 70);
    assert.strictEqual(xs0.manning.leftOverbank, 0.07);
    assert.strictEqual(xs0.manning.channel, 0.04);
    assert.strictEqual(xs0.manning.rightOverbank, 0.07);
    assert.strictEqual(xs0.bankStations.left, 260);
    assert.strictEqual(xs0.bankStations.right, 270);
    // USACE Exp/Cntr=0.3,0.1 means expansion=0.3, contraction=0.1
    assert.strictEqual(xs0.expansionCoefficient, 0.3);
    assert.strictEqual(xs0.contractionCoefficient, 0.1);

    // Downstream reach lengths of 0,0,0 must be preserved (not defaulted to 100)
    const xs1 = geom.crossSections[1]!;
    assert.strictEqual(xs1.station, 0);
    assert.strictEqual(xs1.reachLengths.channel, 0);

    const mixed = parseHecRas(usaceGeom);
    assert.ok(mixed.geometry);
    assert.strictEqual(mixed.geometry.crossSections.length, 2);
  });

  it("parses standard USACE .f01 steady flow keywords (River Rch & RM=, Boundary for River Rch & Prof#=, Normal S=, Known WS=)", () => {
    const usaceFlow = `
Flow Title=10, 2 and 1% chance events
Number of Profiles= 3
Profile Names=10 yr       ,50 yr       ,100 yr
River Rch & RM=Butte Cr.,Tributary   ,0.2
     100     500    1500
River Rch & RM=Fall River,Lower Reach ,9.79
     600    2500    6500
Boundary for River Rch & Prof#=Butte Cr.,Tributary   , 1
Up Type= 0
Dn Type= 0
Boundary for River Rch & Prof#=Fall River,Lower Reach , 1
Up Type= 0
Dn Type= 3
Dn Slope=0.0004
Boundary for River Rch & Prof#=Fall River,Lower Reach , 2
Known WS=75.25
Boundary for River Rch & Prof#=Fall River,Lower Reach , 3
Normal S=0.0006
`;
    const flow = parseFlow(usaceFlow);
    assert.strictEqual(flow.title, "10, 2 and 1% chance events");
    assert.strictEqual(flow.numberOfProfiles, 3);
    assert.deepStrictEqual(flow.profileNames, ["10 yr", "50 yr", "100 yr"]);
    // 2 River Rch & RM entries + 3 active Boundary for River Rch & Prof# entries (Up=0/Dn=0 skipped)
    assert.strictEqual(flow.boundaryConditions.length, 5);

    const q1 = flow.boundaryConditions[0]!;
    assert.strictEqual(q1.river, "Butte Cr.");
    assert.strictEqual(q1.reach, "Tributary");
    assert.strictEqual(q1.station, 0.2);
    assert.strictEqual(q1.type, "Flow Hydrograph");
    assert.strictEqual(q1.hydrograph?.[0]?.flowOrStage, 100);
    assert.strictEqual(q1.hydrograph?.[2]?.flowOrStage, 1500);

    const bcNormal = flow.boundaryConditions[2]!;
    assert.strictEqual(bcNormal.river, "Fall River");
    assert.strictEqual(bcNormal.reach, "Lower Reach");
    assert.strictEqual(bcNormal.type, "Normal Depth");
    assert.strictEqual(bcNormal.frictionSlope, 0.0004);

    const bcKnownWs = flow.boundaryConditions[3]!;
    assert.strictEqual(bcKnownWs.type, "Known WS");
    assert.strictEqual(bcKnownWs.knownStage, 75.25);

    const bcNormalS = flow.boundaryConditions[4]!;
    assert.strictEqual(bcNormalS.type, "Normal Depth");
    assert.strictEqual(bcNormalS.frictionSlope, 0.0006);

    const mixed = parseHecRas(usaceFlow);
    assert.ok(mixed.flow);
    assert.strictEqual(mixed.flow.boundaryConditions.length, 5);
  });
});
