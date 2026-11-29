// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TopologyGraph } from "@modelscript/diagram";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeSysML2ElementInsert,
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  extractSysml2CadComponents,
  getSysmlParser,
  SysML2DiagramBackend,
} from "../src/index.js";

describe("SysML v2 extractTopology (Connections, Flows, Interfaces, Ports, Allocations)", () => {
  it("extracts full topology including ports, connections, flows, interfaces, bindings, and allocations", async () => {
    const parser = getSysmlParser();
    assert.ok(parser, "SysML v2 WASM parser should be available");

    const source = `
package VehicleArch {
  port def FuelPort;
  port def PowerPort;
  item def Fuel;

  part def Tank {
    port fuelOut : FuelPort;
  }

  part def Engine {
    port fuelIn : FuelPort;
    port mechOut : PowerPort;
  }

  part def Gearbox {
    port mechIn : PowerPort;
  }

  part def LogicalPropulsion;

  part def Vehicle {
    part tank : Tank;
    part engine : Engine;
    part gearbox : Gearbox;
    part logicalProp : LogicalPropulsion;

    connection fuelConn connect tank.fuelOut to engine.fuelIn;
    flow of Fuel from tank.fuelOut to engine.fuelIn;
    interface driveShaft connect engine.mechOut to gearbox.mechIn;
    allocate logicalProp to engine;
  }
}
`;

    const workspaceIndex = createSysML2WorkspaceIndex();
    workspaceIndex.register("file:///test/VehicleArch.sysml", () => {
      const tree = parser!.parse(source);
      return tree?.rootNode ? (tree.rootNode as never) : null;
    });
    const unified = await workspaceIndex.getIndexAsync();
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const vehicleSym = db.byName("Vehicle").find((s) => s.ruleName === "PartDefinition");
    assert.ok(vehicleSym, "Vehicle PartDefinition should be indexed");

    const topo = db.query<TopologyGraph>("extractTopology", vehicleSym!.id);
    assert.ok(topo, "extractTopology should return a TopologyGraph");
    assert.deepStrictEqual(topo.rootIds, [vehicleSym!.id]);

    // Check nodes & populated typeNames
    const tankNode = [...topo.nodes.values()].find((n) => n.path.endsWith(".tank"));
    const engineNode = [...topo.nodes.values()].find((n) => n.path.endsWith(".engine"));
    const gearboxNode = [...topo.nodes.values()].find((n) => n.path.endsWith(".gearbox"));
    const logicalNode = [...topo.nodes.values()].find((n) => n.path.endsWith(".logicalProp"));

    assert.ok(tankNode, "tank node should exist");
    assert.ok(engineNode, "engine node should exist");
    assert.ok(gearboxNode, "gearbox node should exist");
    assert.ok(logicalNode, "logicalProp node should exist");
    assert.strictEqual(tankNode!.typeName, "Tank");
    assert.strictEqual(engineNode!.typeName, "Engine");
    assert.strictEqual(gearboxNode!.typeName, "Gearbox");

    // Check inherited ports on part usages
    assert.ok(
      tankNode!.children.some((c) => c.path.endsWith(".fuelOut")),
      "tank should expose fuelOut port",
    );
    assert.ok(
      engineNode!.children.some((c) => c.path.endsWith(".fuelIn")),
      "engine should expose fuelIn port",
    );
    assert.ok(
      engineNode!.children.some((c) => c.path.endsWith(".mechOut")),
      "engine should expose mechOut port",
    );

    // Check connection, flow, interface, and allocation edges
    const tankToEngineEdges = topo.edges.filter(
      (e) => e.sourceId === tankNode!.usageId && e.targetId === engineNode!.usageId,
    );
    assert.ok(
      tankToEngineEdges.length >= 2,
      `Expected connection + flow edges tank->engine, got ${tankToEngineEdges.length}`,
    );
    assert.ok(
      tankToEngineEdges.some((e) => e.sourcePort === "fuelOut" && e.targetPort === "fuelIn"),
      "tank->engine edge should carry sourcePort/targetPort",
    );

    const engineToGearboxEdge = topo.edges.find(
      (e) => e.sourceId === engineNode!.usageId && e.targetId === gearboxNode!.usageId,
    );
    assert.ok(engineToGearboxEdge, "interface edge engine->gearbox should be extracted");
    assert.strictEqual(engineToGearboxEdge!.sourcePort, "mechOut");
    assert.strictEqual(engineToGearboxEdge!.targetPort, "mechIn");

    const allocEdge = topo.edges.find((e) => e.sourceId === logicalNode!.usageId && e.targetId === engineNode!.usageId);
    assert.ok(allocEdge, "allocation edge logicalProp->engine should be extracted");
    assert.strictEqual(logicalNode!.targetClassId, engineNode!.usageId);

    // Also verify extractTopology works on the enclosing Package
    const pkgSym = db.byName("VehicleArch").find((s) => s.ruleName === "Package");
    assert.ok(pkgSym);
    const pkgTopo = db.query<TopologyGraph>("extractTopology", pkgSym!.id);
    assert.ok(pkgTopo.nodes.size >= 5);
    assert.ok(pkgTopo.edges.length >= 4);
  });
});

describe("SysML v2 Expanded Diagram Palette (15 Definitions)", () => {
  it("exposes all 15 SysML v2 definitions across 3 categories and supports Package insertion", () => {
    const backend = new SysML2DiagramBackend({
      getDocumentText: () => "",
      getLayout: () => ({}),
      setLayout: () => {},
      createEmptyLayout: () => ({}),
      updateElementPositions: (l) => l,
      updateConnectionVertices: (l) => l,
      removeElements: (l) => l,
      buildDiagramData: () => null,
      getSysML2Parser: () => null,
      computeConnectionInsert: () => [],
      computeConnectionDelete: () => [],
      computeElementInsert: () => [],
      computeElementDelete: () => [],
      generateUniqueName: (_t, base) => base,
      computeNameEdit: () => [],
      computeDescriptionEdit: () => [],
      computeParameterEdit: () => [],
    });

    const palette = backend.getPalette({ uri: "file:///model.sysml" });
    assert.ok(palette !== null);
    assert.deepStrictEqual(
      palette!.categories.map((c) => c.name),
      ["Structure", "Behavior", "Requirements & Verification"],
    );

    const allItems = palette!.categories.flatMap((c) => c.items);
    assert.strictEqual(allItems.length, 15);

    const expectedClassNames = [
      "PartDefinition",
      "PortDefinition",
      "ItemDefinition",
      "AttributeDefinition",
      "ConnectionDefinition",
      "InterfaceDefinition",
      "AllocationDefinition",
      "Package",
      "ActionDefinition",
      "StateDefinition",
      "CalculationDefinition",
      "UseCaseDefinition",
      "RequirementDefinition",
      "ConstraintDefinition",
      "VerificationCaseDefinition",
    ];
    for (const cn of expectedClassNames) {
      assert.ok(
        allItems.some((item) => item.className === cn),
        `Palette should include ${cn}`,
      );
    }

    // Verify Package template works in computeSysML2ElementInsert
    const pkgEdits = computeSysML2ElementInsert("package Root {\n}\n", "Package", "SubPkg");
    assert.ok(pkgEdits.length > 0);
    assert.ok(pkgEdits[0]!.newText.includes("package SubPkg"));
  });
});

describe("SysML v2 3D Spatial Architecture Extractor (extractSysml2CadComponents)", () => {
  it("extracts spatial box and cylinder parts with dimensions, units, positions, mass, and ports", () => {
    const source = `
package Spacecraft {
  part def BusChassis {
    attribute length = 2.0 [m];
    attribute width = 1.5 [m];
    attribute height = 1.0 [m];
    attribute mass = 250 [kg];
    attribute position = (0, 0.5, 0);
    port powerBus;
    port thermalPort;
  }

  part def PropellantTank {
    attribute radius = 400 [mm];
    attribute height = 120 [cm];
    attribute mass = 80 [kg];
    attribute x = 1.8;
    attribute y = 0.6;
    attribute z = 0.0;
  }

  part def StarTracker {
    attribute boundingBox = (0.3, 0.25, 0.2);
  }

  part def Satellite {
    part bus : BusChassis;
    part tank : PropellantTank;
    part tracker : StarTracker;
  }
}
`;

    const components = extractSysml2CadComponents(source);
    assert.strictEqual(components.length, 3);

    const bus = components.find((c) => c.name === "Satellite.bus");
    const tank = components.find((c) => c.name === "Satellite.tank");
    const tracker = components.find((c) => c.name === "Satellite.tracker");

    assert.ok(bus && tank && tracker);

    assert.strictEqual(bus.shapeType, "box");
    assert.deepStrictEqual(bus.dimensions, [2.0, 1.0, 1.5]);
    assert.strictEqual(bus.mass, 250);
    assert.deepStrictEqual(bus.cad.position, [0, 0.5, 0]);
    assert.strictEqual(bus.ports.length, 2);
    assert.strictEqual(bus.proceduralMesh.vertices.length, 24 * 3);
    assert.strictEqual(bus.proceduralMesh.indices.length, 36);
    assert.strictEqual(bus.proceduralMesh.normals.length, 24 * 3);

    assert.strictEqual(tank.shapeType, "cylinder");
    assert.ok(Math.abs(tank.dimensions[0] - 0.8) < 1e-6); // 2 * 400mm
    assert.ok(Math.abs(tank.dimensions[1] - 1.2) < 1e-6); // 120cm
    assert.deepStrictEqual(tank.cad.position, [1.8, 0.6, 0]);
    assert.ok(tank.proceduralMesh.vertices.length > 0);
    assert.ok(tank.proceduralMesh.indices.length > 0);

    // Verify all triangle indices are valid vertex indices
    for (const comp of components) {
      const vertCount = comp.proceduralMesh.vertices.length / 3;
      assert.strictEqual(comp.proceduralMesh.normals.length, comp.proceduralMesh.vertices.length);
      for (const idx of comp.proceduralMesh.indices) {
        assert.ok(idx >= 0 && idx < vertCount, `Index ${idx} out of bounds for ${comp.name}`);
      }
    }

    assert.strictEqual(tracker.shapeType, "box");
    assert.deepStrictEqual(tracker.dimensions, [0.3, 0.2, 0.25]);
    assert.ok(tracker.cad.position !== undefined);
  });

  it("synthesizes arranged default subsystem blocks for bare part def hierarchies without geometry attributes", () => {
    const source = `
package BareArchitecture {
  part def Sensor;
  part def Controller;
  part def Actuator;
}
`;
    const components = extractSysml2CadComponents(source);
    assert.strictEqual(components.length, 3);
    const positions = components.map((c) => c.cad.position!.join(","));
    // All 3 auto-arranged blocks should occupy distinct positions
    assert.strictEqual(new Set(positions).size, 3);
  });
});
