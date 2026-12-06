// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyzeGbXmlEnvelope,
  computeBishopSlopeSafetyFactor,
  computeCityBuildingMetrics,
  parseAgs4,
  parseCityJson,
  parseFlacFish,
  parseGbXml,
  parseGeoJson,
  parseSap2000S2k,
  parseStaadStd,
  parseSumoNetwork,
  parseSumoRoutes,
  safToOpenSeesModel,
  serializeAgs4,
  solveOpenSeesStatic,
  validateAgs4,
  validateSumoScenario,
} from "../src/civil/index.js";

describe("Civil Extended Formats: SAP2000, STAAD, SAF, AGS, FLAC, CityJSON, SUMO, gbXML", () => {
  it("parses SAP2000 (.s2k) & STAAD (.std) to SAF and solves via OpenSees bridge", () => {
    const s2k = `
      TABLE: "JOINT COORDINATES"
        JOINT=1 XORDR=0 YORDR=0 ZORDR=0
        JOINT=2 XORDR=4 YORDR=0 ZORDR=0
      TABLE: "JOINT RESTRAINT ASSIGNMENTS"
        JOINT=1 U1=Yes U2=Yes U3=Yes R1=Yes R2=Yes R3=Yes
      TABLE: "MATERIAL PROPERTIES 02 - BASIC MECHANICAL PROPERTIES"
        MATERIAL=STEEL E1=200e9 U12=0.3
      TABLE: "FRAME SECTION PROPERTIES 01 - GENERAL"
        SECTIONNAME=W10X49 AREA=0.01 I33=1e-4
      TABLE: "CONNECTIVITY - FRAME"
        FRAME=B1 JOINTI=1 JOINTJ=2 SECTION=W10X49
      TABLE: "JOINT LOADS - FORCE"
        JOINT=2 LOADPAT=DEAD F2=-1000
    `;
    const saf = parseSap2000S2k(s2k);
    assert.equal(saf.joints.length, 2);
    assert.equal(saf.members.length, 1);

    const osModel = safToOpenSeesModel(saf);
    const res = solveOpenSeesStatic(osModel);
    const expected = (-1000 * 64) / (3 * 200e9 * 1e-4);
    assert.ok(Math.abs(res.displacements[2]![1]! - expected) < 1e-9);

    const staad = parseStaadStd(`
      JOINT COORDINATES
      1 0 0 0; 2 5 0 0
      MEMBER INCIDENCES
      1 1 2
      SUPPORTS
      1 FIXED
      CONSTANTS
      E 2.1e11 ALL
      LOAD 1
      JOINT LOAD
      2 FY -500
      PERFORM ANALYSIS
    `);
    assert.equal(staad.joints.length, 2);
    assert.equal(staad.materials[0]!.eModulus, 2.1e11);
  });

  it("parses/validates AGS 4.0 geotechnical logs, FLAC FISH, and Bishop slope FoS", () => {
    const agsText = `"GROUP","PROJ"
"HEADING","PROJ_ID","PROJ_NAME"
"UNIT","",""
"TYPE","ID","X"
"DATA","P1","Bridge Abutment"
"GROUP","LOCA"
"HEADING","LOCA_ID","LOCA_NATE","LOCA_NATN"
"UNIT","","m","m"
"TYPE","ID","2DP","2DP"
"DATA","BH01","100.00","200.00"
"GROUP","GEOL"
"HEADING","LOCA_ID","GEOL_TOP","GEOL_BASE","GEOL_DESC"
"UNIT","","m","m",""
"TYPE","ID","2DP","2DP","X"
"DATA","BH01","0.00","5.50","Clay"
"DATA","BH99","6.00","4.00","Bad"
`;
    const ags = parseAgs4(agsText);
    const val = validateAgs4(ags);
    assert.equal(val.valid, false);
    assert.ok(val.issues.some((i) => i.code === "AGS_DANGLING_LOCA_ID"));
    assert.ok(val.issues.some((i) => i.code === "AGS_INVERTED_DEPTH"));
    assert.equal(parseAgs4(serializeAgs4(ags)).groups["GEOL"]!.rows.length, 2);

    const flac = parseFlacFish(`
      zone cmodel assign mohr-coulomb
      zone property density 1900 cohesion 15000 friction 30
      fish define compute_fos
        local x = 1
      end
    `);
    assert.deepEqual(flac.constitutiveModels, ["mohr-coulomb"]);
    assert.equal(flac.properties["friction"], 30);
    assert.deepEqual(flac.fishFunctions, ["compute_fos"]);

    const slope = computeBishopSlopeSafetyFactor([
      { widthM: 2, weightKN: 120, baseAngleRad: 0.15, cohesionKPa: 15, frictionAngleRad: (30 * Math.PI) / 180 },
      { widthM: 2, weightKN: 180, baseAngleRad: 0.35, cohesionKPa: 15, frictionAngleRad: (30 * Math.PI) / 180 },
    ]);
    assert.equal(slope.converged, true);
    assert.ok(slope.factorOfSafety > 1.0 && slope.factorOfSafety < 5.0);
  });

  it("parses GeoJSON, CityJSON building metrics, SUMO routes, and gbXML thermal envelope", () => {
    const gj = parseGeoJson(
      `{"type":"Feature","geometry":{"type":"Point","coordinates":[0,0]},"properties":{"name":"Station"}}`,
    );
    assert.equal(gj.features.length, 1);

    const cj = parseCityJson(
      JSON.stringify({
        type: "CityJSON",
        version: "1.1",
        vertices: [
          [0, 0, 0],
          [10, 0, 0],
          [10, 10, 0],
          [0, 10, 0],
          [0, 0, 12],
          [10, 0, 12],
          [10, 10, 12],
          [0, 10, 12],
        ],
        CityObjects: {
          B1: {
            type: "Building",
            geometry: [{ type: "Solid", lod: "1", boundaries: [[[[0, 1, 2, 3]], [[4, 5, 6, 7]]]] }],
          },
        },
      }),
    );
    const metrics = computeCityBuildingMetrics(cj);
    assert.equal(metrics.length, 1);
    assert.ok(Math.abs(metrics[0]!.volumeM3 - 1200) < 1e-6);

    const net = parseSumoNetwork(
      `<net><junction id="J1" x="0" y="0" /><edge id="E1" from="J1" to="J2"><lane id="E1_0" speed="13.89" length="150" /></edge></net>`,
    );
    const rts = parseSumoRoutes(
      `<routes><vehicle id="v1" depart="0"><route edges="E1 E_MISSING" /></vehicle></routes>`,
    );
    const sumVal = validateSumoScenario(net, rts);
    assert.equal(sumVal.valid, false);
    assert.equal(sumVal.missingEdges[0]!.edgeId, "E_MISSING");

    const gb = parseGbXml(`
      <gbXML lengthUnit="Meters" temperatureUnit="C">
        <Construction id="C_WALL"><U-value>0.25</U-value></Construction>
        <Building><Space><Area>100</Area></Space></Building>
        <Surface id="W1" surfaceType="ExteriorWall" constructionIdRef="C_WALL">
          <RectangularGeometry><Width>10</Width><Height>3</Height></RectangularGeometry>
          <Opening><Width>3</Width><Height>2</Height></Opening>
        </Surface>
      </gbXML>
    `);
    const env = analyzeGbXmlEnvelope(gb);
    assert.equal(env.totalFloorAreaM2, 100);
    assert.ok(Math.abs(env.windowToWallRatio - 0.2) < 1e-9);
    assert.ok(Math.abs(env.areaWeightedUValue - 0.25) < 1e-9);
  });
});
