// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseMot, parseOpenSim, parseTrc, serializeMot, serializeTrc } from "../src/parser/index.js";
import {
  computeOpenSimForwardDynamics,
  computeOpenSimForwardKinematics,
  computeOpenSimInverseDynamics,
  simulateMuscleDynamics,
  solveOpenSimInverseDynamicsTrajectory,
  solveOpenSimInverseKinematics,
  solveOpenSimStaticOptimization,
  transformLocalPointToWorld,
} from "../src/solvers/index.js";

const TWO_LINK_PENDULUM_OSIM = `<?xml version="1.0" encoding="UTF-8" ?>
<OpenSimDocument Version="40000">
  <Model name="two_link_arm">
    <gravity>0 -9.80665 0</gravity>
    <BodySet>
      <objects>
        <Body name="upper_arm">
          <mass>2.0</mass>
          <mass_center>0 -0.15 0</mass_center>
          <inertia>0.02 0.005 0.02 0 0 0</inertia>
        </Body>
        <Body name="forearm">
          <mass>1.5</mass>
          <mass_center>0 -0.15 0</mass_center>
          <inertia>0.015 0.003 0.015 0 0 0</inertia>
        </Body>
      </objects>
    </BodySet>
    <JointSet>
      <objects>
        <PinJoint name="shoulder">
          <socket_parent_frame>ground</socket_parent_frame>
          <socket_child_frame>upper_arm</socket_child_frame>
          <location_in_parent>0 1.0 0</location_in_parent>
          <orientation_in_parent>0 0 0</orientation_in_parent>
          <coordinates>
            <Coordinate name="shoulder_flex">
              <motion_type>rotational</motion_type>
              <default_value>0.4</default_value>
              <range>-3.14 3.14</range>
              <clamped>false</clamped>
              <locked>false</locked>
            </Coordinate>
          </coordinates>
        </PinJoint>
        <PinJoint name="elbow">
          <socket_parent_frame>upper_arm</socket_parent_frame>
          <socket_child_frame>forearm</socket_child_frame>
          <location_in_parent>0 -0.3 0</location_in_parent>
          <orientation_in_parent>0 0 0</orientation_in_parent>
          <coordinates>
            <Coordinate name="elbow_flex">
              <motion_type>rotational</motion_type>
              <default_value>0.3</default_value>
              <range>-3.14 3.14</range>
              <clamped>false</clamped>
              <locked>false</locked>
            </Coordinate>
          </coordinates>
        </PinJoint>
      </objects>
    </JointSet>
    <MarkerSet>
      <objects>
        <Marker name="elbow_lat">
          <socket_parent_frame>upper_arm</socket_parent_frame>
          <location>0.03 -0.28 0</location>
        </Marker>
        <Marker name="wrist_rad">
          <socket_parent_frame>forearm</socket_parent_frame>
          <location>0.02 -0.28 0.02</location>
        </Marker>
      </objects>
    </MarkerSet>
    <ForceSet>
      <objects>
        <Thelen2003Muscle name="flexor">
          <max_isometric_force>1200</max_isometric_force>
          <optimal_fiber_length>0.12</optimal_fiber_length>
          <tendon_slack_length>0.18</tendon_slack_length>
          <pennation_angle_at_optimal>0.0</pennation_angle_at_optimal>
          <activation_time_constant>0.01</activation_time_constant>
          <deactivation_time_constant>0.04</deactivation_time_constant>
          <max_contraction_velocity>10.0</max_contraction_velocity>
          <GeometryPath>
            <PathPointSet>
              <objects>
                <PathPoint name="p1">
                  <socket_parent_frame>upper_arm</socket_parent_frame>
                  <location>0.04 -0.10 0</location>
                </PathPoint>
                <PathPoint name="p2">
                  <socket_parent_frame>forearm</socket_parent_frame>
                  <location>0.04 -0.08 0</location>
                </PathPoint>
              </objects>
            </PathPointSet>
          </GeometryPath>
        </Thelen2003Muscle>
        <Thelen2003Muscle name="extensor">
          <max_isometric_force>1000</max_isometric_force>
          <optimal_fiber_length>0.12</optimal_fiber_length>
          <tendon_slack_length>0.18</tendon_slack_length>
          <pennation_angle_at_optimal>0.0</pennation_angle_at_optimal>
          <activation_time_constant>0.01</activation_time_constant>
          <deactivation_time_constant>0.04</deactivation_time_constant>
          <max_contraction_velocity>10.0</max_contraction_velocity>
          <GeometryPath>
            <PathPointSet>
              <objects>
                <PathPoint name="e1">
                  <socket_parent_frame>upper_arm</socket_parent_frame>
                  <location>-0.04 -0.10 0</location>
                </PathPoint>
                <PathPoint name="e2">
                  <socket_parent_frame>forearm</socket_parent_frame>
                  <location>-0.04 -0.08 0</location>
                </PathPoint>
              </objects>
            </PathPointSet>
          </GeometryPath>
        </Thelen2003Muscle>
      </objects>
    </ForceSet>
  </Model>
</OpenSimDocument>`;

describe("OpenSim Coupled Multibody Dynamics, .trc/.mot I/O, IK, ID & Static Optimization", () => {
  it("computes coupled mass matrix, exact ID/FD round-trip, and conserves mechanical energy in free swing", () => {
    const doc = parseOpenSim(TWO_LINK_PENDULUM_OSIM);
    const q = [0.4, 0.3];
    const qd = [0.7, -0.5];
    const tauInput = [1.5, -0.8];

    const fd = computeOpenSimForwardDynamics(doc, q, qd, tauInput);
    // Verify non-zero off-diagonal inertial coupling M_{0,1}
    assert.ok(Math.abs(fd.massMatrix[1]!) > 1e-3, `Expected coupled off-diagonal M_01 != 0, got ${fd.massMatrix[1]}`);
    assert.ok(Math.abs(fd.massMatrix[1]! - fd.massMatrix[2]!) < 1e-12, "Mass matrix must be symmetric");

    const id = computeOpenSimInverseDynamics(doc, q, qd, fd.qdd);
    assert.ok(Math.abs(id.tau[0]! - tauInput[0]!) < 1e-9);
    assert.ok(Math.abs(id.tau[1]! - tauInput[1]!) < 1e-9);

    // Strip muscles for pure passive conservative pendulum energy conservation test
    const passiveDoc = { ...doc, muscles: [] };
    const sim = simulateMuscleDynamics(passiveDoc, {
      duration: 0.4,
      dt: 0.005,
      damping: 0.0,
      dynamicsMode: "coupled",
    });

    const totalEnergyAtStep = (stepIdx: number): number => {
      const qS = [sim.coordinates["shoulder_flex"]!.q[stepIdx]!, sim.coordinates["elbow_flex"]!.q[stepIdx]!];
      const uS = [sim.coordinates["shoulder_flex"]!.u[stepIdx]!, sim.coordinates["elbow_flex"]!.u[stepIdx]!];
      const mRes = computeOpenSimInverseDynamics(passiveDoc, qS, [0, 0], [0, 0]);
      const M = mRes.massMatrix;
      const kinetic = 0.5 * (M[0]! * uS[0]! * uS[0]! + 2 * M[1]! * uS[0]! * uS[1]! + M[3]! * uS[1]! * uS[1]!);

      const tfs = computeOpenSimForwardKinematics(passiveDoc, {
        shoulder_flex: qS[0]!,
        elbow_flex: qS[1]!,
      });
      let potential = 0;
      for (const b of passiveDoc.bodies) {
        const pCom = transformLocalPointToWorld(tfs, b.name, b.massCenter);
        potential -=
          b.mass *
          (passiveDoc.gravity[0] * pCom[0] + passiveDoc.gravity[1] * pCom[1] + passiveDoc.gravity[2] * pCom[2]);
      }
      return kinetic + potential;
    };

    const e0 = totalEnergyAtStep(0);
    const eEnd = totalEnergyAtStep(sim.time.length - 1);
    const relDrift = Math.abs(eEnd - e0) / Math.max(1, Math.abs(e0));
    assert.ok(relDrift < 0.01, `Expected energy drift < 1%, got ${(relDrift * 100).toFixed(4)}%`);
  });

  it("round-trips .trc marker and .mot coordinate files", () => {
    const trc = {
      dataRate: 100,
      cameraRate: 100,
      numFrames: 2,
      numMarkers: 2,
      units: "mm" as const,
      markerNames: ["elbow_lat", "wrist_rad"],
      frames: [
        {
          frameNumber: 1,
          time: 0.0,
          markers: {
            elbow_lat: [10, 720, 0] as [number, number, number],
            wrist_rad: [20, 440, 20] as [number, number, number],
          },
        },
        {
          frameNumber: 2,
          time: 0.01,
          markers: {
            elbow_lat: [12, 721, 0] as [number, number, number],
            wrist_rad: [25, 442, 20] as [number, number, number],
          },
        },
      ],
    };
    const trcParsed = parseTrc(serializeTrc(trc));
    assert.equal(trcParsed.frames.length, 2);
    assert.deepEqual(trcParsed.markerNames, ["elbow_lat", "wrist_rad"]);
    assert.ok(Math.abs(trcParsed.frames[1]!.markers["wrist_rad"]![0] - 25) < 1e-4);

    const mot = {
      name: "arm_motion",
      nRows: 2,
      nColumns: 3,
      inDegrees: true,
      columnHeaders: ["shoulder_flex", "elbow_flex"],
      time: [0.0, 0.01],
      columns: { shoulder_flex: [15.0, 18.0], elbow_flex: [25.0, 30.0] },
    };
    const motParsed = parseMot(serializeMot(mot));
    assert.equal(motParsed.inDegrees, true);
    assert.deepEqual(motParsed.columnHeaders, ["shoulder_flex", "elbow_flex"]);
    assert.ok(Math.abs(motParsed.columns["elbow_flex"]![1]! - 30.0) < 1e-4);
  });

  it("recovers joint coordinates via IK, computes ID torques, and solves Static Optimization activations", () => {
    const doc = parseOpenSim(TWO_LINK_PENDULUM_OSIM);

    // Generate synthetic .trc markers from a known trajectory
    const times = [0.0, 0.05, 0.1, 0.15, 0.2];
    const trueShoulder = [0.2, 0.3, 0.45, 0.55, 0.6];
    const trueElbow = [0.1, 0.25, 0.4, 0.5, 0.55];

    const frames = times.map((time, idx) => {
      const tfs = computeOpenSimForwardKinematics(doc, {
        shoulder_flex: trueShoulder[idx]!,
        elbow_flex: trueElbow[idx]!,
      });
      const markers: Record<string, [number, number, number]> = {};
      for (const mk of doc.markers) {
        const w = transformLocalPointToWorld(tfs, mk.bodyFrame, mk.location);
        // Convert meters -> mm to test TRC mm scaling
        markers[mk.name] = [w[0] * 1000, w[1] * 1000, w[2] * 1000];
      }
      return { frameNumber: idx + 1, time, markers };
    });

    const trc = {
      dataRate: 20,
      cameraRate: 20,
      numFrames: frames.length,
      numMarkers: doc.markers.length,
      units: "mm" as const,
      markerNames: doc.markers.map((m) => m.name),
      frames,
    };

    const ik = solveOpenSimInverseKinematics(doc, trc, { maxIterations: 50, damping: 1e-6 });
    assert.ok(ik.maxRmsErrorM < 1e-3, `Expected max IK RMS error < 1mm, got ${ik.maxRmsErrorM}`);
    for (let i = 0; i < times.length; i++) {
      assert.ok(Math.abs(ik.motion.columns["shoulder_flex"]![i]! - trueShoulder[i]!) < 1e-2);
      assert.ok(Math.abs(ik.motion.columns["elbow_flex"]![i]! - trueElbow[i]!) < 1e-2);
    }

    const idMot = solveOpenSimInverseDynamicsTrajectory(doc, ik.motion);
    assert.equal(idMot.time.length, times.length);
    assert.ok(idMot.columns["elbow_flex_moment"]!.every((v) => Number.isFinite(v)));

    // Static optimization for positive elbow flexion torque -> flexor recruits above extensor
    const so = solveOpenSimStaticOptimization(
      doc,
      { shoulder_flex: 0.4, elbow_flex: 0.3 },
      { shoulder_flex: 0.0, elbow_flex: 8.0 },
    );
    assert.ok(so.activations["flexor"]! > so.activations["extensor"]!);
    assert.ok(so.residualTorqueNorm < 0.1, `Expected residual torque norm < 0.1, got ${so.residualTorqueNorm}`);
  });
});
