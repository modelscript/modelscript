// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseObjMesh, parseObjMeshGroups } from "@modelscript/cad";
import assert from "node:assert/strict";
import nodeFs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import { Context } from "../src/context.js";
import {
  ROBOT_ARM_RESOURCE_URIS,
  createModelicaResourceResolver,
  createMslGridSurfaceMesh,
  createMslPipeSurfaceMesh,
  createMslRectangleSurfaceMesh,
  createMslShapeMesh,
  createMslTorusMesh,
  extractArenaVisualizers,
  extractModelicaCadComponents,
  resolveBuiltinModelicaResource,
} from "../src/extensions/cad.js";
import { NodeFileSystem } from "./node-filesystem.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");
const { parser } = await createWasmParser(modelicaWasm);
Context.registerParser(".mo", parser as any);

describe("Modelica.Mechanics.MultiBody.Visualizers Extraction & Procedural Meshes", () => {
  it("generates canonical MSL unit meshes for all standard ShapeType primitives and Surfaces", () => {
    const shapeTypes = [
      "box",
      "sphere",
      "cylinder",
      "pipecylinder",
      "cone",
      "pipe",
      "beam",
      "gearwheel",
      "spring",
      "arrow",
      "doublearrow",
    ];

    for (const st of shapeTypes) {
      const mesh = createMslShapeMesh(st, st === "gearwheel" ? 16 : st === "spring" ? 6 : 0.5, [0.2, 0.5, 0.8], 0.15);
      assert.ok(mesh.vertices.length > 0, `Expected vertices for shapeType=${st}`);
      assert.equal(mesh.vertices.length, mesh.normals.length, `Normals length mismatch for shapeType=${st}`);
      assert.ok(mesh.indices.length > 0, `Expected triangle indices for shapeType=${st}`);
      assert.equal(mesh.indices.length % 3, 0, `Indices must be multiple of 3 for shapeType=${st}`);
      assert.deepEqual(mesh.color, [0.2, 0.5, 0.8, 1.0]);
    }

    const torus = createMslTorusMesh(0.2, 0.05, 0, Math.PI * 2, 16, 8, [0.1, 0.1, 0.1]);
    assert.ok(torus.vertices.length > 0);
    assert.equal(torus.indices.length % 3, 0);

    const rect = createMslRectangleSurfaceMesh(0.5, 0.3, 4, 4, [0.3, 0.6, 0.9]);
    assert.equal(rect.vertices.length, 4 * 4 * 3);
    assert.equal(rect.indices.length, 3 * 3 * 6);

    const pipeSurf = createMslPipeSurfaceMesh(1.0, 0.1, 8, 8, [0.8, 0.2, 0.2]);
    assert.equal(pipeSurf.vertices.length, 8 * 8 * 3);
    assert.equal(pipeSurf.indices.length, 7 * 7 * 6);

    const gridSurf = createMslGridSurfaceMesh(4, 4, [0.4, 0.7, 0.4]);
    assert.equal(gridSurf.vertices.length, 4 * 4 * 3);
    assert.equal(gridSurf.indices.length, 3 * 3 * 6);
  });

  it("automatically extracts Shape, Vector, and Surface visualizers from flattened Modelica models", async () => {
    const fs = new NodeFileSystem();
    const context = new Context(fs);

    const tempFile = path.join(__dirname, "TempVisualizersTest.mo");
    nodeFs.writeFileSync(
      tempFile,
      `
      package TempVisualizersTest
        model Shape
          parameter String shapeType = "box";
          input Real R_T[3, 3] = {{1, 0, 0}, {0, 1, 0}, {0, 0, 1}};
          input Real r[3] = {0, 0, 0};
          input Real r_shape[3] = {0, 0, 0};
          input Real lengthDirection[3] = {1, 0, 0};
          input Real widthDirection[3] = {0, 1, 0};
          input Real length = 1.0;
          input Real width = 0.2;
          input Real height = 0.2;
          input Real extra = 0.0;
          input Real color[3] = {0, 128, 255};
          input Real specularCoefficient = 0.7;
        end Shape;

        model Vector
          input Real R_T[3, 3] = {{1, 0, 0}, {0, 1, 0}, {0, 0, 1}};
          input Real r[3] = {0, 0, 0};
          input Real r_shape[3] = {0, 0, 0};
          input Real coordinates[3] = {1, 0, 0};
          input Real color[3] = {255, 0, 0};
          input Real specularCoefficient = 0.7;
          parameter Boolean quantity = true;
          parameter Boolean headAtOrigin = false;
          parameter Boolean twoHeadedArrow = false;
        end Vector;

        model Torus
          parameter Real ri = 0.5;
          parameter Real ro = 0.1;
          parameter Boolean opening = false;
          parameter Real startAngle = 0.0;
          parameter Real stopAngle = 6.283185307179586;
          parameter Integer nu = 16;
          parameter Integer nv = 8;
          parameter Boolean multiColoredSurface = false;
          input Real R_T[3, 3] = {{1, 0, 0}, {0, 1, 0}, {0, 0, 1}};
          input Real r_0[3] = {1.0, 2.0, 3.0};
          input Real color[3] = {255, 128, 0};
          input Real specularCoefficient = 0.7;
          input Real transparency = 0.0;
        end Torus;

        model RectangleSurface
          parameter Real length = 2.0;
          parameter Real width = 1.5;
          parameter Integer nu = 2;
          parameter Integer nv = 2;
          parameter Boolean multiColoredSurface = false;
          input Real R_T[3, 3] = {{1, 0, 0}, {0, 1, 0}, {0, 0, 1}};
          input Real r_0[3] = {0.0, 0.0, -0.5};
          input Real color[3] = {0, 200, 100};
          input Real specularCoefficient = 0.5;
          input Real transparency = 0.25;
        end RectangleSurface;

        model MultiBodyScene
          Real frame_r_0[3](each start = 0);
          Shape boxVis(
            shapeType = "box",
            r_shape = {0.1, 0.2, 0.3},
            lengthDirection = {0, 1, 0},
            widthDirection = {-1, 0, 0},
            length = 1.5,
            width = 0.4,
            height = 0.2,
            color = {255, 0, 0}
          );
          Shape springVis(
            shapeType = "spring",
            width = 0.1,
            height = 0.02,
            extra = 8,
            color = {100, 100, 100}
          );
          Shape gearVis(
            shapeType = "gearwheel",
            length = 0.05,
            width = 0.4,
            height = 0.4,
            extra = 12
          );
          Shape externalMesh(
            shapeType = "modelica://MyLib/Resources/Shapes/chassis.stl",
            length = 1.0,
            width = 1.0,
            height = 1.0
          );
          Vector forceVec(
            coordinates = {0, 3.0, 4.0},
            headAtOrigin = true,
            color = {0, 255, 0}
          );
          Torus wheelTire(ri = 0.3, ro = 0.08);
          RectangleSurface floorRect(length = 4.0, width = 3.0);
        equation
          der(frame_r_0[1]) = 1.0;
          der(frame_r_0[2]) = 0.5;
          der(frame_r_0[3]) = 0.0;
          boxVis.r[1] = frame_r_0[1];
          boxVis.r[2] = frame_r_0[2];
          boxVis.r[3] = frame_r_0[3];
          springVis.length = 0.5 + 0.1 * frame_r_0[1];
        end MultiBodyScene;
      end TempVisualizersTest;
      `,
    );

    try {
      await context.addLibrary(tempFile);
      const arena = context.flattenArena("TempVisualizersTest.MultiBodyScene", undefined, undefined, {
        foldConstants: false,
        eliminateAliases: false,
      });
      assert.ok(arena, "Expected flattened arena");

      const visualizers = extractArenaVisualizers(arena);
      const byName = new Map(visualizers.map((v) => [v.name, v]));

      // 1. Box visualizer with r_shape, lengthDirection=[0,1,0], widthDirection=[-1,0,0], and alias bindings to frame_r_0
      const boxVis = byName.get("boxVis");
      assert.ok(boxVis, "Expected boxVis to be extracted");
      assert.equal(boxVis.shapeType, "box");
      assert.ok(boxVis.proceduralMesh);
      assert.deepEqual(boxVis.defaults?.scale, [1.5, 0.4, 0.2]);
      assert.deepEqual(boxVis.defaults?.shapeOffset, [0.1, 0.2, 0.3]);
      assert.deepEqual(boxVis.defaults?.lengthDirection, [0, 1, 0]);
      assert.deepEqual(boxVis.defaults?.widthDirection, [-1, 0, 0]);
      assert.ok(boxVis.cad.includes("position={0.1, 0.2, 0.3}"));
      // Check that alias equation boxVis.r[1] = frame_r_0[1] bound both boxVis.r[1] and frame_r_0[1]
      const pos0Vars = boxVis.dynamicBindings
        ?.filter((b) => b.property === "position" && b.index === 0)
        .map((b) => b.variable);
      assert.ok(pos0Vars?.includes("boxVis.r[1]"));
      assert.ok(pos0Vars?.includes("frame_r_0[1]"));

      // 2. Spring visualizer: Y and Z scale both use coil width (0.1), while height (0.02) sets wire diameter
      const springVis = byName.get("springVis");
      assert.ok(springVis, "Expected springVis to be extracted");
      assert.equal(springVis.shapeType, "spring");
      assert.equal(springVis.defaults?.scale?.[1], 0.1);
      assert.equal(springVis.defaults?.scale?.[2], 0.1);

      // 3. Gearwheel visualizer
      const gearVis = byName.get("gearVis");
      assert.ok(gearVis, "Expected gearVis to be extracted");
      assert.equal(gearVis.shapeType, "gearwheel");
      assert.ok((gearVis.proceduralMesh?.vertices.length ?? 0) > 100);

      // 4. External mesh URI visualizer ("modelica://...") without resolver -> translucent bounding-box placeholder + metadata
      const externalMesh = byName.get("externalMesh");
      assert.ok(externalMesh, "Expected externalMesh to be extracted");
      assert.ok(externalMesh.cad.includes('uri="modelica://MyLib/Resources/Shapes/chassis.stl"'));
      assert.ok(externalMesh.cad.includes("placeholder=true"));
      assert.equal(externalMesh.unresolvedExternalUri, "modelica://MyLib/Resources/Shapes/chassis.stl");
      assert.ok(externalMesh.proceduralMesh, "Unresolved external URI should emit translucent placeholder mesh");
      assert.ok((externalMesh.proceduralMesh.vertices.length ?? 0) > 0);
      assert.ok((externalMesh.proceduralMesh.color?.[3] ?? 1.0) < 1.0, "Placeholder mesh must be translucent");

      // 4b. With resolveResource provided, .stl and .obj external URIs parse into real triangle meshes
      const asciiStl = [
        "solid tri",
        "  facet normal 0 0 1",
        "    outer loop",
        "      vertex 0 0 0",
        "      vertex 2 0 0",
        "      vertex 0 3 0",
        "    endloop",
        "  endfacet",
        "endsolid tri",
      ].join("\n");
      const resolvedVisualizers = extractArenaVisualizers(arena, {
        resolveResource: (uri) => (uri === "modelica://MyLib/Resources/Shapes/chassis.stl" ? asciiStl : undefined),
      });
      const resolvedMesh = resolvedVisualizers.find((v) => v.name === "externalMesh");
      assert.ok(resolvedMesh);
      assert.equal(resolvedMesh.unresolvedExternalUri, undefined);
      assert.equal(resolvedMesh.proceduralMesh?.vertices.length, 9);
      assert.deepEqual(resolvedMesh.proceduralMesh?.vertices, [0, 0, 0, 2, 0, 0, 0, 3, 0]);
      assert.ok(!resolvedMesh.cad.includes("placeholder=true"));

      const objRes = extractModelicaCadComponents(
        {
          varCount: 2,
          getVarName: (i: number) => (i === 0 ? "bodyObj.shapeType" : "bodyObj.length"),
          getVarExpression: (i: number) => i,
          getExprKind: (id: number) => (id === 0 ? 4 : 0),
          getExprData1: () => 0,
          getExprLeft: () => -1,
          getExprRight: () => -1,
          getExprRealValue: () => 1,
          interner: { resolve: () => '"modelica://Pkg/Resources/mesh.obj"' },
        } as never,
        "Dummy",
        undefined,
        undefined,
        {
          resolveResource: (uri) => (uri.endsWith(".obj") ? "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n" : undefined),
        },
      );
      assert.equal(objRes.length, 1);
      assert.equal(objRes[0]?.unresolvedExternalUri, undefined);
      assert.equal(objRes[0]?.proceduralMesh?.vertices.length, 9);

      // 5. Vector visualizer with coordinates={0, 3, 4} (length = 5) and headAtOrigin=true
      const forceVec = byName.get("forceVec");
      assert.ok(forceVec, "Expected forceVec to be extracted");
      assert.equal(forceVec.shapeType, "vector");
      assert.equal(forceVec.defaults?.headAtOrigin, true);
      assert.ok(Math.abs((forceVec.defaults?.scale?.[0] ?? 0) - 5.0) < 1e-5);
      // With headAtOrigin=true, origin in CAD string is shifted by -coordinates = [0, -3, -4]
      assert.ok(forceVec.cad.includes("position={0, -3, -4}"));

      // 6. Torus surface visualizer
      const wheelTire = byName.get("wheelTire");
      assert.ok(wheelTire, "Expected wheelTire to be extracted");
      assert.equal(wheelTire.shapeType, "torus");
      assert.deepEqual(wheelTire.defaults?.position, [1.0, 2.0, 3.0]);
      assert.ok((wheelTire.proceduralMesh?.vertices.length ?? 0) > 0);

      // 7. Rectangle surface visualizer with transparency
      const floorRect = byName.get("floorRect");
      assert.ok(floorRect, "Expected floorRect to be extracted");
      assert.equal(floorRect.shapeType, "rectangle");
      assert.deepEqual(floorRect.defaults?.position, [0.0, 0.0, -0.5]);
      assert.ok(Math.abs((floorRect.proceduralMesh?.color?.[3] ?? 1.0) - 0.75) < 1e-5);

      // 8. Also verify extractModelicaCadComponents end-to-end
      const allCad = extractModelicaCadComponents(context, "TempVisualizersTest.MultiBodyScene");
      assert.equal(allCad.length, 7);
    } finally {
      nodeFs.rmSync(tempFile, { force: true });
    }
  });

  it("resolves all built-in RobotArm OBJ meshes and extracts the upgraded RoboticArmMultiBody model", async () => {
    assert.equal(ROBOT_ARM_RESOURCE_URIS.length, 12);
    for (const uri of ROBOT_ARM_RESOURCE_URIS) {
      const objSource = resolveBuiltinModelicaResource(uri);
      assert.ok(objSource && objSource.length > 0, `Expected built-in OBJ text for ${uri}`);
      const parsed = parseObjMesh(objSource);
      assert.ok(parsed.vertices.length >= 9, `Expected triangles for ${uri}`);
      assert.equal(parsed.vertices.length, parsed.normals.length, `Normals length mismatch for ${uri}`);
      assert.ok(parsed.indices.length > 0 && parsed.indices.length % 3 === 0);
      const groups = parseObjMeshGroups(objSource);
      assert.ok(groups.length >= 1, `Expected OBJ mesh groups for ${uri}`);
      assert.ok(groups[0]!.vertices.length >= 9, `Expected group triangles for ${uri}`);
    }

    const fs = new NodeFileSystem();
    const context = new Context(fs);
    const tempFile = path.join(__dirname, "TempRobotArmTest.mo");
    nodeFs.writeFileSync(
      tempFile,
      `
      package TempRobotArmTest
        model Shape
          parameter String shapeType = "box";
          input Real R_T[3, 3] = {{1, 0, 0}, {0, 1, 0}, {0, 0, 1}};
          input Real r[3] = {0, 0, 0};
          input Real r_shape[3] = {0, 0, 0};
          input Real lengthDirection[3] = {1, 0, 0};
          input Real widthDirection[3] = {0, 1, 0};
          input Real length = 1.0;
          input Real width = 0.2;
          input Real height = 0.2;
          input Real extra = 0.0;
          input Real color[3] = {0, 128, 255};
          input Real specularCoefficient = 0.7;
        end Shape;

        model RoboticArmMultiBody
          parameter Real H_base = 0.35;
          parameter Real L1 = 0.55;
          parameter Real L2 = 0.45;
          Real q0(start = 0.0);
          Real phi1(start = 1.38);
          Real phi2(start = -1.25);
          Real can1X(start = 0.65);
          Real can1Y(start = 0.28);
          Real can1Z(start = 0.0);

          Shape baseFlange(
            shapeType = "modelica://ModelScript/Resources/RobotArm/base_flange.obj",
            r = {0.0, 0.0, 0.0},
            lengthDirection = {0, 1, 0},
            widthDirection = {1, 0, 0},
            length = H_base,
            width = H_base,
            height = H_base,
            color = {220, 62, 6});

          Shape slewRing(
            shapeType = "modelica://ModelScript/Resources/RobotArm/slew_ring.obj",
            r = {0.0, 0.0, 0.0},
            lengthDirection = {0, 1, 0},
            widthDirection = {cos(q0), 0.0, sin(q0)},
            length = H_base,
            width = H_base,
            height = H_base,
            color = {20, 22, 26});

          Shape shoulderTurret(
            shapeType = "modelica://ModelScript/Resources/RobotArm/shoulder_turret.obj",
            r = {0.0, 0.0, 0.0},
            lengthDirection = {0, 1, 0},
            widthDirection = {cos(q0), 0.0, sin(q0)},
            length = H_base,
            width = H_base,
            height = H_base,
            color = {220, 62, 6});

          Shape upperArm(
            shapeType = "modelica://ModelScript/Resources/RobotArm/upper_arm.obj",
            r = {0.0, H_base, 0.0},
            lengthDirection = {cos(q0) * cos(phi1), sin(phi1), sin(q0) * cos(phi1)},
            widthDirection = {-cos(q0) * sin(phi1), cos(phi1), -sin(q0) * sin(phi1)},
            length = L1,
            width = L1,
            height = L1,
            color = {220, 62, 6});

          Shape elbowMotor(
            shapeType = "modelica://ModelScript/Resources/RobotArm/elbow_motor.obj",
            r = {L1 * cos(phi1) * cos(q0), H_base + L1 * sin(phi1), L1 * cos(phi1) * sin(q0)},
            lengthDirection = {cos(q0) * cos(phi1), sin(phi1), sin(q0) * cos(phi1)},
            widthDirection = {-cos(q0) * sin(phi1), cos(phi1), -sin(q0) * sin(phi1)},
            length = L2,
            width = L2,
            height = L2,
            color = {20, 22, 26});

          Shape forearm(
            shapeType = "modelica://ModelScript/Resources/RobotArm/forearm.obj",
            r = {L1 * cos(phi1) * cos(q0), H_base + L1 * sin(phi1), L1 * cos(phi1) * sin(q0)},
            lengthDirection = {cos(q0) * cos(phi1 + phi2), sin(phi1 + phi2), sin(q0) * cos(phi1 + phi2)},
            widthDirection = {-cos(q0) * sin(phi1 + phi2), cos(phi1 + phi2), -sin(q0) * sin(phi1 + phi2)},
            length = L2,
            width = L2,
            height = L2,
            color = {220, 62, 6});

          Shape gripper(
            shapeType = "modelica://ModelScript/Resources/RobotArm/gripper.obj",
            r = {(L1 * cos(phi1) + L2 * cos(phi1 + phi2)) * cos(q0),
                 H_base + L1 * sin(phi1) + L2 * sin(phi1 + phi2),
                 (L1 * cos(phi1) + L2 * cos(phi1 + phi2)) * sin(q0)},
            lengthDirection = {cos(q0) * cos(phi1 + phi2), sin(phi1 + phi2), sin(q0) * cos(phi1 + phi2)},
            widthDirection = {-cos(q0) * sin(phi1 + phi2), cos(phi1 + phi2), -sin(q0) * sin(phi1 + phi2)},
            length = 0.20,
            width = 0.20,
            height = 0.20,
            color = {20, 22, 26});

          Shape conveyorFrame(
            shapeType = "modelica://ModelScript/Resources/RobotArm/conveyor.obj",
            r = {0.65, 0.0, 0.0},
            lengthDirection = {0, 0, 1}, widthDirection = {0, 1, 0},
            length = 1.0, width = 1.0, height = 1.0, color = {175, 182, 192});

          Shape conveyorBelt(
            shapeType = "modelica://ModelScript/Resources/RobotArm/conveyor_belt.obj",
            r = {0.65, 0.0, 0.0},
            lengthDirection = {0, 0, 1}, widthDirection = {0, 1, 0},
            length = 1.0, width = 1.0, height = 1.0, color = {32, 36, 42});

          Shape packingStand(
            shapeType = "modelica://ModelScript/Resources/RobotArm/packing_stand.obj",
            r = {0.0, 0.0, 0.65},
            lengthDirection = {1, 0, 0}, widthDirection = {0, 1, 0},
            length = 1.0, width = 1.0, height = 1.0, color = {44, 50, 58});

          Shape packingBox(
            shapeType = "modelica://ModelScript/Resources/RobotArm/packing_box.obj",
            r = {0.0, 0.0, 0.65},
            lengthDirection = {1, 0, 0}, widthDirection = {0, 1, 0},
            length = 1.0, width = 1.0, height = 1.0, color = {194, 152, 102});

          Shape sodaCan1(
            shapeType = "modelica://ModelScript/Resources/RobotArm/soda_can.obj",
            r = {can1X, can1Y, can1Z},
            lengthDirection = {0, 1, 0}, widthDirection = {1, 0, 0},
            length = 1.0, width = 1.0, height = 1.0, color = {214, 34, 42});
        equation
          der(q0) = 0;
          der(phi1) = 0;
          der(phi2) = 0;
          der(can1X) = 0;
          der(can1Y) = 0;
          der(can1Z) = 0;
        end RoboticArmMultiBody;
      end TempRobotArmTest;
      `,
      "utf-8",
    );

    try {
      await context.addLibrary(tempFile);
      const comps = extractModelicaCadComponents(context, "TempRobotArmTest.RoboticArmMultiBody");
      assert.equal(comps.length, 12);
      const byName = new Map(comps.map((c) => [c.name, c]));

      for (const name of ["baseFlange", "conveyorFrame", "conveyorBelt", "packingStand", "packingBox"]) {
        const c = byName.get(name);
        assert.ok(c, `Expected static component ${name}`);
        assert.equal(c.unresolvedExternalUri, undefined, `${name} should resolve without placeholder`);
        assert.ok((c.proceduralMesh?.vertices.length ?? 0) > 27, `${name} should have sculpted OBJ vertices`);
      }

      for (const name of ["slewRing", "shoulderTurret", "upperArm", "elbowMotor", "forearm", "gripper", "sodaCan1"]) {
        const c = byName.get(name);
        assert.ok(c, `Expected animated component ${name}`);
        assert.equal(c.unresolvedExternalUri, undefined, `${name} should resolve without placeholder`);
        assert.ok((c.proceduralMesh?.vertices.length ?? 0) > 27, `${name} should have sculpted OBJ vertices`);
        assert.ok(c.dynamicBindings.length > 0, `${name} should include dynamic bindings`);
      }

      const flangeColor = byName.get("baseFlange")?.proceduralMesh?.color;
      assert.ok(flangeColor && flangeColor[0] > 0.8 && flangeColor[1] < 0.3 && flangeColor[2] < 0.1);
      assert.equal(byName.get("baseFlange")?.proceduralMesh?.material, "safety-orange-accent");

      const gripperColor = byName.get("gripper")?.proceduralMesh?.color;
      assert.ok(gripperColor && gripperColor[0] < 0.15 && gripperColor[1] < 0.15 && gripperColor[2] < 0.15);
      assert.equal(byName.get("gripper")?.proceduralMesh?.material, "elastomer-rubber");

      assert.equal(byName.get("conveyorFrame")?.proceduralMesh?.material, "stainless-steel");
      assert.equal(byName.get("conveyorBelt")?.proceduralMesh?.material, "elastomer-rubber");
      assert.equal(byName.get("packingStand")?.proceduralMesh?.material, "elastomer-rubber");
      assert.equal(byName.get("packingBox")?.proceduralMesh?.metallic, 0.0);
      assert.equal(byName.get("packingBox")?.proceduralMesh?.roughness, 0.9);
      assert.equal(byName.get("sodaCan1")?.proceduralMesh?.material, "anodized-aluminum");

      // Verify initial pose evaluates start attributes (q0=0, phi1=1.38, phi2=-1.25) and repeated refs (gripper.r)
      const upperDir = byName.get("upperArm")?.defaults?.lengthDirection;
      assert.ok(
        upperDir && Math.abs(upperDir[0] - Math.cos(1.38)) < 1e-4 && Math.abs(upperDir[1] - Math.sin(1.38)) < 1e-4,
        `Expected upperArm lengthDirection for phi1=1.38, got ${JSON.stringify(upperDir)}`,
      );
      const gripperPos = byName.get("gripper")?.defaults?.position;
      const expectedGx = 0.55 * Math.cos(1.38) + 0.45 * Math.cos(1.38 - 1.25);
      const expectedGy = 0.35 + 0.55 * Math.sin(1.38) + 0.45 * Math.sin(1.38 - 1.25);
      assert.ok(
        gripperPos && Math.abs(gripperPos[0] - expectedGx) < 1e-4 && Math.abs(gripperPos[1] - expectedGy) < 1e-4,
        `Expected gripper at forearm tip (${expectedGx.toFixed(4)}, ${expectedGy.toFixed(4)}), got ${JSON.stringify(gripperPos)}`,
      );

      // Verify lint__brokenModelicaUri produces 0 M4134 warnings for the built-in RobotArm URIs
      const lintDiags = await context.queryEngine.runAllLintsAsync();
      const m4134 = lintDiags.filter((d: any) => d.code === 4134);
      assert.equal(m4134.length, 0, `Expected 0 M4134 warnings for built-in URIs, got: ${JSON.stringify(m4134)}`);
    } finally {
      nodeFs.rmSync(tempFile, { force: true });
    }
  });

  it("resolves unopened workspace OBJ/STL files, mounted /lib VFS resources, and open-document overrides", async () => {
    const tmpDir = nodeFs.mkdtempSync(path.join(__dirname, "temp-cad-ws-"));
    try {
      const pkgDir = path.join(tmpDir, "MyArmPkg");
      const resDir = path.join(pkgDir, "Resources");
      nodeFs.mkdirSync(resDir, { recursive: true });
      const diskObj = "v 0 0 0\nv 2 0 0\nv 0 2 0\nf 1 2 3\n";
      const objPath = path.join(resDir, "link.obj");
      nodeFs.writeFileSync(objPath, diskObj, "utf-8");

      const modelPath = path.join(pkgDir, "ArmModel.mo");
      nodeFs.writeFileSync(
        modelPath,
        `
        package MyArmPkg
          model Shape
            parameter String shapeType = "box";
            input Real R_T[3, 3] = {{1, 0, 0}, {0, 1, 0}, {0, 0, 1}};
            input Real r[3] = {0, 0, 0};
            input Real r_shape[3] = {0, 0, 0};
            input Real lengthDirection[3] = {1, 0, 0};
            input Real widthDirection[3] = {0, 1, 0};
            input Real length = 1.0;
            input Real width = 0.2;
            input Real height = 0.2;
            input Real extra = 0.0;
            input Real color[3] = {0, 128, 255};
            input Real specularCoefficient = 0.7;
          end Shape;

          model ArmModel
            Shape diskPkgLink(shapeType = "modelica://MyArmPkg/Resources/link.obj");
            Shape relLink(shapeType = "Resources/link.obj");
            Shape builtinLink(shapeType = "modelica://ModelScript/Resources/RobotArm/base_flange.obj");
          end ArmModel;
        end MyArmPkg;
        `,
        "utf-8",
      );

      // 1. Default Context.fs resolution (unopened disk files resolved automatically via modelica:// and relative paths)
      const fsImpl = new NodeFileSystem();
      const context = new Context(fsImpl);
      await context.addLibrary(modelPath);
      const comps = extractModelicaCadComponents(context, "MyArmPkg.ArmModel", undefined, `file://${modelPath}`);
      const byName = new Map(comps.map((c) => [c.name, c]));
      assert.equal(byName.get("diskPkgLink")?.unresolvedExternalUri, undefined);
      assert.deepEqual(byName.get("diskPkgLink")?.proceduralMesh?.vertices, [0, 0, 0, 2, 0, 0, 0, 2, 0]);
      assert.equal(byName.get("relLink")?.unresolvedExternalUri, undefined);
      assert.deepEqual(byName.get("relLink")?.proceduralMesh?.vertices, [0, 0, 0, 2, 0, 0, 0, 2, 0]);
      assert.equal(byName.get("builtinLink")?.unresolvedExternalUri, undefined);
      assert.ok((byName.get("builtinLink")?.proceduralMesh?.vertices.length ?? 0) > 27);

      // 2. Mock BrowserFileSystem /lib/<Pkg>/... binary STL mount + open-document precedence
      const stlBytes = new Uint8Array(84 + 50);
      new DataView(stlBytes.buffer).setUint32(80, 1, true);
      const mockVfs = {
        exists: (p: string) => p === "/lib/Modelica/Resources/Data/part.stl" || p === objPath.replace(/\\/g, "/"),
        read: (p: string) => (p === objPath.replace(/\\/g, "/") ? diskObj : undefined),
        readBinary: (p: string) => (p === "/lib/Modelica/Resources/Data/part.stl" ? stlBytes : undefined),
      };
      const editedObj = "v 0 0 0\nv 5 0 0\nv 0 5 0\nf 1 2 3\n";
      const resolver = createModelicaResourceResolver({
        fs: mockVfs,
        documentUri: `file://${modelPath}`,
        openDocuments: {
          all: () => [{ uri: `file://${objPath}`, getText: () => editedObj }],
        },
      });
      assert.equal(resolver("modelica://MyArmPkg/Resources/link.obj"), editedObj);
      assert.equal(resolver("modelica://Modelica/Resources/Data/part.stl"), stlBytes);
    } finally {
      nodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
