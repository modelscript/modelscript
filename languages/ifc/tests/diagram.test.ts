// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildIfcDiagram, extractIfcSummary } from "../src/diagram.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIMPLE_BUILDING_PATH = path.resolve(__dirname, "../examples/simple-building.ifc");
const simpleBuildingIfc = fs.readFileSync(SIMPLE_BUILDING_PATH, "utf8");

describe("@modelscript/ifc Diagram Builder & BIM Summary", () => {
  it("extracts spatial hierarchy, elements, property sets, and MEP summary for simple-building.ifc", () => {
    const summary = extractIfcSummary(simpleBuildingIfc);
    assert.equal(summary.schema, "IFC4");
    assert.equal(summary.fileName, "simple-building.ifc");
    assert.equal(summary.storeys.length, 2);
    assert.ok(summary.spatialNodes.some((n) => n.ifcType === "IFCPROJECT" && n.name === "SimpleTwoStoreyBuilding"));
    assert.ok(summary.spatialNodes.some((n) => n.ifcType === "IFCSPACE" && n.name === "Office_101"));
    assert.ok(summary.elements.some((e) => e.ifcType === "IFCWALL" && e.name === "SouthExteriorWall"));
    assert.ok(summary.elements.some((e) => e.ifcType === "IFCDOOR" && e.name === "OfficeEntryDoor"));
    assert.ok(summary.propertySets.some((p) => p.kind === "Pset" && p.name === "Pset_WallCommon"));
    assert.ok(summary.propertySets.some((p) => p.kind === "Qto" && p.name === "Qto_SpaceBaseQuantities"));
    assert.equal(summary.mepSystems.length, 1);
    assert.equal(summary.mepConnections.length, 1);
    assert.equal(summary.spaceBoundariesCount, 7);
  });

  it("builds 'spatial' diagram mode with Project -> Site -> Building -> Storey -> Space & Elements", () => {
    const diagram = buildIfcDiagram(simpleBuildingIfc, "spatial");
    assert.equal(diagram.activeView, "spatial");
    assert.equal(diagram.metadata["mode"], "spatial");

    const projectNode = diagram.nodes.find((n) => n.properties.className === "IFCPROJECT");
    const siteNode = diagram.nodes.find((n) => n.properties.className === "IFCSITE");
    const buildingNode = diagram.nodes.find((n) => n.properties.className === "IFCBUILDING");
    const storeyNodes = diagram.nodes.filter((n) => n.properties.className === "IFCBUILDINGSTOREY");
    const spaceNodes = diagram.nodes.filter((n) => n.properties.className === "IFCSPACE");
    const wallNodes = diagram.nodes.filter((n) => n.properties.className === "IFCWALL");

    assert.ok(projectNode, "Expected IFCPROJECT node");
    assert.ok(siteNode && siteNode.y > projectNode.y, "Expected IFCSITE below IFCPROJECT");
    assert.ok(buildingNode && buildingNode.y > siteNode.y, "Expected IFCBUILDING below IFCSITE");
    assert.equal(storeyNodes.length, 2, "Expected 2 IFCBUILDINGSTOREY nodes");
    assert.equal(spaceNodes.length, 3, "Expected 3 IFCSPACE nodes");
    assert.equal(wallNodes.length, 3, "Expected 3 IFCWALL nodes");

    assert.ok(diagram.edges.some((e) => e.data?.["kind"] === "aggregates"));
    assert.ok(diagram.edges.some((e) => e.data?.["kind"] === "contains"));
    assert.ok(diagram.edges.some((e) => e.data?.["kind"] === "hosts_opening"));
  });

  it("builds 'floorplan' diagram mode with 2D storey coordinates and space boundaries", () => {
    const diagram = buildIfcDiagram(simpleBuildingIfc, "floorplan");
    assert.equal(diagram.activeView, "floorplan");
    assert.equal(diagram.metadata["mode"], "floorplan");

    const storeyFrames = diagram.nodes.filter((n) => n.data?.["kind"] === "storey_frame");
    assert.equal(storeyFrames.length, 2, "Expected 2 floorplan storey frames");

    const office = diagram.nodes.find((n) => n.properties.name === "Office_101");
    const corridor = diagram.nodes.find((n) => n.properties.name === "Corridor_102");
    const door = diagram.nodes.find((n) => n.properties.className === "IFCDOOR");
    const win = diagram.nodes.find((n) => n.properties.className === "IFCWINDOW");

    assert.ok(office && corridor, "Expected Office_101 and Corridor_102 in floorplan");
    assert.ok(corridor.y < office.y, "Corridor (+Y north) should sit above Office (+Y flipped upward)");
    assert.ok(door && win, "Expected door and window nodes in floorplan");
    assert.ok(diagram.edges.some((e) => e.data?.["kind"] === "space_boundary"));
  });

  it("builds 'mep' diagram mode with distribution system, equipment ports, and directional port edges", () => {
    const diagram = buildIfcDiagram(simpleBuildingIfc, "mep");
    assert.equal(diagram.activeView, "mep");
    assert.equal(diagram.metadata["mode"], "mep");

    const sysNode = diagram.nodes.find((n) => n.properties.className === "IFCDISTRIBUTIONSYSTEM");
    const ductNode = diagram.nodes.find((n) => n.properties.className === "IFCDUCTSEGMENT");
    const fittingNode = diagram.nodes.find((n) => n.properties.className === "IFCDUCTFITTING");

    assert.ok(sysNode, "Expected SupplyAirSystem node");
    assert.ok(ductNode, "Expected SupplyDuct01 node");
    assert.ok(fittingNode, "Expected SupplyDiffuser01 node");

    const portEdge = diagram.edges.find((e) => e.data?.["kind"] === "port_connection");
    assert.ok(portEdge, "Expected IFCRELCONNECTSPORTS directional edge");
    assert.equal(portEdge.source.cell, fittingNode.id, "Flow should originate at SOURCE port (#179 on Diffuser)");
    assert.equal(portEdge.target.cell, ductNode.id, "Flow should terminate at SINK port (#178 on Duct)");
    assert.ok(diagram.edges.some((e) => e.data?.["kind"] === "system_member"));
  });
});
