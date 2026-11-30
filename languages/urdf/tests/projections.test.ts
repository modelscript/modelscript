// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileTGGRules } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseUrdf } from "../src/parser/index.js";
import {
  simulationSeriesToUrdfTrajectory,
  urdfToAdams,
  urdfToCadShapes,
  urdfToCameraTour,
  urdfToHybridWamModelica,
  urdfToModelica,
  urdfToSimpack,
  urdfToUsd,
  urdfToUsdz,
} from "../src/projections/index.js";
import { urdfPolyglotConfig, urdfTggRules } from "../src/tgg/urdf-rules.js";
import { projectUrdfViaTgg, synchronizeModelicaToUrdf } from "../src/tgg/urdf-sync.js";

const ROBOT_XML = `<?xml version="1.0"?>
<robot name="scara">
  <link name="base_link">
    <visual>
      <geometry><cylinder radius="0.1" length="0.2"/></geometry>
    </visual>
  </link>
  <link name="link_1">
    <visual>
      <geometry><box size="0.5 0.1 0.1"/></geometry>
    </visual>
  </link>
  <joint name="j1" type="revolute">
    <parent link="base_link"/>
    <child link="link_1"/>
    <origin xyz="0 0 0.3"/>
    <axis xyz="0 0 1"/>
  </joint>
</robot>`;

describe("URDF Projections (@modelscript/urdf)", () => {
  it("should project to Modelica.Mechanics.MultiBody model", () => {
    const robot = parseUrdf(ROBOT_XML);
    const mo = urdfToModelica(robot);
    assert.ok(mo.includes("model scara"));
    assert.ok(mo.includes("MultiBody.World world"));
    assert.ok(mo.includes("Joints.Revolute j1"));
  });

  it("should project to hybrid WAM Modelica model and map trajectory", () => {
    const robot = parseUrdf(ROBOT_XML);
    const mo = urdfToHybridWamModelica(robot, {
      wamBlockName: "ScaraWam",
      wamBlockCode:
        "block ScaraWam\n  input Real q_j1;\n  input Real dq_j1;\n  input Real u_j1;\n  output Real tau_res_j1;\nequation\n  tau_res_j1 = 0.0;\nend ScaraWam;",
    });
    assert.ok(mo.includes("useAxisFlange = true"));
    assert.ok(mo.includes("model scara_HybridWAM"));
    assert.ok(mo.includes("extends scara;"));
    assert.ok(mo.includes("ScaraWam wam;"));
    assert.ok(mo.includes("connect(act_j1.flange, j1.axis);"));
    assert.ok(mo.includes("tau_total_j1 = tau_ctrl_j1 + tau_wam_j1;"));

    const standalone = urdfToHybridWamModelica(robot, {
      wamBlockName: "ScaraWam",
      wamBlockCode:
        "block ScaraWam\n  input Real q_j1;\n  input Real dq_j1;\n  input Real u_j1;\n  output Real tau_res_j1;\nequation\n  tau_res_j1 = 0.0;\nend ScaraWam;",
      standaloneEquationModel: true,
    });
    assert.ok(standalone.startsWith("model scara_HybridWAM"));
    assert.ok(!standalone.includes("Modelica.Mechanics.MultiBody"));
    assert.ok(standalone.includes("der(j1_phi) = j1_w;"));
    assert.ok(standalone.includes("I_j1 * der(j1_w) = tau_total_j1"));

    const prismaticRobot = parseUrdf(`<?xml version="1.0"?>
<robot name="1-slider">
  <link name="base_link"><inertial><mass value="1.0"/><inertia ixx="0.01" iyy="0.01" izz="0.01" ixy="0" ixz="0" iyz="0"/></inertial></link>
  <link name="carriage"><inertial><mass value="2.0"/><inertia ixx="0.02" iyy="0.02" izz="0.02" ixy="0" ixz="0" iyz="0"/></inertial></link>
  <joint name="1-arm" type="prismatic">
    <parent link="base_link"/><child link="carriage"/>
    <axis xyz="1 0 0"/><limit lower="-1" upper="1" effort="10" velocity="2"/>
  </joint>
</robot>`);
    const prismaticMo = urdfToHybridWamModelica(prismaticRobot, { wamBlockName: "SliderWam" });
    assert.ok(prismaticMo.includes("model _1_slider"));
    assert.ok(prismaticMo.includes("Joints.Prismatic _1_arm("));
    assert.ok(prismaticMo.includes("Translational.Sources.Force act__1_arm"));
    assert.ok(prismaticMo.includes("_1_arm.s"));
    assert.ok(prismaticMo.includes("_1_arm.v"));

    const traj = simulationSeriesToUrdfTrajectory([0, 0.5, 1.0], { j1: [0, 0.2, 0.4] });
    assert.deepEqual(traj.times, [0, 0.5, 1.0]);
    assert.deepEqual((traj.jointPositions as Record<string, number[]>).j1, [0, 0.2, 0.4]);
  });

  it("should project to MSC Adams dataset", () => {
    const robot = parseUrdf(ROBOT_XML);
    const adm = urdfToAdams(robot);
    assert.ok(adm.parts.size >= 2);
    assert.ok(adm.joints.size >= 1);
  });

  it("should project to SIMPACK model", () => {
    const robot = parseUrdf(ROBOT_XML);
    const spck = urdfToSimpack(robot);
    assert.ok(spck.bodies.size >= 2);
    assert.ok(spck.joints.size >= 1);
  });

  it("should project to 3D CAD Shapes", () => {
    const robot = parseUrdf(ROBOT_XML);
    const shapes = urdfToCadShapes(robot);
    assert.ok(shapes.length >= 2);
    assert.equal(shapes[0]?.type, "cylinder");
    assert.equal(shapes[1]?.type, "box");
  });

  it("should project to OpenUSD with UsdPhysics and animated trajectory", () => {
    const robot = parseUrdf(ROBOT_XML);
    const usda = urdfToUsd(robot, {
      stageName: "ScaraRobot",
      trajectory: {
        times: [0.0, 0.5, 1.0],
        jointPositions: {
          j1: [0.0, 0.785, 1.57],
        },
      },
    });

    assert.ok(usda.startsWith("#usda 1.0"));
    assert.ok(usda.includes('defaultPrim = "ScaraRobot"'));
    assert.ok(usda.includes('def Xform "base_link"'));
    assert.ok(usda.includes('prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]'));
    assert.ok(usda.includes('def PhysicsRevoluteJoint "j1"'));
    assert.ok(usda.includes("rel physics:body0 = </ScaraRobot/base_link>"));
    assert.ok(usda.includes("rel physics:body1 = </ScaraRobot/link_1>"));
    assert.ok(usda.includes('uniform token physics:axis = "Z"'));
    assert.ok(usda.includes("double3 xformOp:translate.timeSamples = {"));
    assert.ok(usda.includes("quatf xformOp:orient.timeSamples = {"));
  });

  it("should project to 64-byte aligned USDZ package", () => {
    const robot = parseUrdf(ROBOT_XML);
    const usdz = urdfToUsdz(robot, { stageName: "ScaraPackage" });
    assert.ok(usdz instanceof Uint8Array);
    assert.ok(usdz.length > 200);

    const view = new DataView(usdz.buffer, usdz.byteOffset, usdz.byteLength);
    assert.equal(view.getUint32(0, true), 0x04034b50); // ZIP LFH signature

    const fileNameLen = view.getUint16(26, true);
    const extraLen = view.getUint16(28, true);
    const dataOffset = 30 + fileNameLen + extraLen;

    assert.equal(dataOffset % 64, 0, "USDZ payload MUST be aligned to a 64-byte boundary");
  });

  it("should compile declarative URDF TGG rules and round-trip Modelica MultiBody edits back into URDF XML", () => {
    assert.equal(urdfTggRules.length, 7);
    const compiled = compileTGGRules(urdfPolyglotConfig);
    assert.equal(compiled.ruleCount, 7);
    assert.ok(compiled.sourceCode.includes("tgg_forward_UrdfLinkToMultiBodyBody"));
    assert.ok(compiled.sourceCode.includes("tgg_backward_UrdfRevoluteJointToModelicaRevolute"));
    assert.ok(compiled.sourceCode.includes("tgg_forward_UrdfOriginToFixedTranslation"));

    const origUrdf = `<robot name="Arm_6DOF">
  <!-- Base Link -->
  <link name="base_link">
    <inertial><mass value="4.0"/><inertia ixx="0.4" ixy="0" ixz="0" iyy="0.4" iyz="0" izz="0.4"/></inertial>
  </link>
  <link name="shoulder_link">
    <inertial>
      <mass value="3.45"/>
      <inertia ixx="0.021" ixy="0.005" ixz="0"
               iyy="0.018" iyz="0" izz="0.012"/>
    </inertial>
  </link>
  <joint name="shoulder_pan" type="revolute">
    <parent link="base_link"/>
    <child link="shoulder_link"/>
    <origin xyz="0 0 0.25" rpy="0 0 1.57"/>
    <axis xyz="0 0 1"/>
    <limit lower="-3.14" upper="3.14" effort="150" velocity="3.15"/>
  </joint>
</robot>`;

    const { modelicaText } = projectUrdfViaTgg(origUrdf, { compactSnippet: true });
    assert.ok(modelicaText.includes("Parts.Body shoulder_link(m = 3.45, I_11 = 0.021, I_22 = 0.018, I_33 = 0.012);"));
    assert.ok(modelicaText.includes("Parts.FixedTranslation shoulder_pan_trans(r = {0, 0, 0.25});"));

    const modifiedMo = modelicaText
      .replace("m = 3.45, I_11 = 0.021", "I_11 = 0.035, m = 5.25")
      .replace("r = {0, 0, 0.25}", "r = {0.1, 0.2, 0.5}")
      .replace("n = {0, 0, 1}", "n = {0, 1, 0}");

    const syncRes = synchronizeModelicaToUrdf(origUrdf, modifiedMo);
    assert.ok(syncRes.updatedText.includes("<!-- Base Link -->"));
    assert.ok(syncRes.updatedText.includes('<mass value="5.25"/>'));
    assert.ok(syncRes.updatedText.includes('ixx="0.035"'));
    assert.ok(syncRes.updatedText.includes('ixy="0.005"'));
    assert.ok(syncRes.updatedText.includes('<origin xyz="0.1 0.2 0.5" rpy="0 0 1.57"/>'));
    assert.ok(syncRes.updatedText.includes('<axis xyz="0 1 0"/>'));
    assert.ok(
      syncRes.updatedText.includes('<limit lower="-3.14" upper="3.14" effort="150" velocity="3.15"/>'),
      "Shadow complement must preserve joint limits",
    );
  });

  it("should generate a kinematic-chain 3D camera tour from base link to end-effector", () => {
    const armRobot = parseUrdf(`<?xml version="1.0"?>
<robot name="arm3dof">
  <link name="base_link"><visual><geometry><cylinder radius="0.1" length="0.2"/></geometry></visual></link>
  <link name="upper_arm"><visual><geometry><box size="0.4 0.1 0.1"/></geometry></visual></link>
  <link name="wrist"><visual><geometry><sphere radius="0.06"/></geometry></visual></link>
  <joint name="shoulder" type="revolute">
    <parent link="base_link"/><child link="upper_arm"/><origin xyz="0 0 0.25"/><axis xyz="0 0 1"/>
  </joint>
  <joint name="elbow" type="revolute">
    <parent link="upper_arm"/><child link="wrist"/><origin xyz="0.4 0 0.1"/><axis xyz="0 1 0"/>
  </joint>
</robot>`);
    const tour = urdfToCameraTour(armRobot);
    assert.ok(tour);
    assert.equal(tour.sourceFormat, "urdf");
    assert.ok(tour.stops.length >= 4);
    assert.ok(tour.stops.some((s) => s.label.startsWith("Base: base_link")));
    assert.ok(tour.stops.some((s) => s.label.startsWith("Joint: shoulder")));
    assert.ok(tour.stops.some((s) => s.label.startsWith("End-Effector: wrist")));
    for (const s of tour.stops) {
      for (const c of [...s.position, ...s.target]) {
        assert.ok(Number.isFinite(c));
      }
    }
  });
});
