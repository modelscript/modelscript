// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decodeCdrFloat64,
  decodeCdrOdometry,
  decodeCdrPoseStamped,
  decodeCdrTwist,
  decodeMcapMessagePayload,
  encodeCdrFloat64,
  encodeCdrOdometry,
  encodeCdrPoseStamped,
  encodeCdrTwist,
  quaternionToYaw,
  yawToQuaternion,
} from "../src/parser/cdr-codec.js";

describe("ROS 2 Little-Endian CDR Codec", () => {
  it("should encode and decode std_msgs/msg/Float64 with 4-byte CDR_LE encapsulation header", () => {
    const bytes = encodeCdrFloat64(42.125);
    assert.deepEqual(Array.from(bytes.subarray(0, 4)), [0x00, 0x01, 0x00, 0x00]);
    const decoded = decodeCdrFloat64(bytes);
    assert.equal(decoded.data, 42.125);
  });

  it("should encode and decode geometry_msgs/msg/Twist", () => {
    const bytes = encodeCdrTwist({
      linear: { x: 10.5, y: -0.25, z: 0 },
      angular: { x: 0.01, y: -0.02, z: 0.35 },
    });
    const decoded = decodeCdrTwist(bytes);
    assert.equal(decoded.linear.x, 10.5);
    assert.equal(decoded.linear.y, -0.25);
    assert.equal(decoded.angular.z, 0.35);
  });

  it("should encode and decode geometry_msgs/msg/PoseStamped with aligned strings", () => {
    const q = yawToQuaternion(Math.PI / 4);
    const bytes = encodeCdrPoseStamped({
      header: { stamp: { sec: 123, nanosec: 456789 }, frameId: "odom_frame" },
      pose: { position: { x: 15.2, y: -3.4, z: 0.5 }, orientation: q },
    });
    const decoded = decodeCdrPoseStamped(bytes);
    assert.equal(decoded.header.stamp.sec, 123);
    assert.equal(decoded.header.stamp.nanosec, 456789);
    assert.equal(decoded.header.frameId, "odom_frame");
    assert.equal(decoded.pose.position.x, 15.2);
    assert.ok(Math.abs(quaternionToYaw(decoded.pose.orientation) - Math.PI / 4) < 1e-12);
  });

  it("should encode and decode nav_msgs/msg/Odometry and support JSON fallback", () => {
    const q = yawToQuaternion(-0.5);
    const bytes = encodeCdrOdometry({
      header: { stamp: { sec: 10, nanosec: 250_000_000 }, frameId: "map" },
      childFrameId: "ego_base",
      pose: { position: { x: 100.0, y: 3.5, z: 0.0 }, orientation: q },
      twist: { linear: { x: 22.0, y: 0.1, z: 0.0 }, angular: { x: 0, y: 0, z: -0.05 } },
    });
    const decoded = decodeCdrOdometry(bytes);
    assert.equal(decoded.header.frameId, "map");
    assert.equal(decoded.childFrameId, "ego_base");
    assert.equal(decoded.pose.pose.position.x, 100.0);
    assert.equal(decoded.pose.covariance.length, 36);
    assert.equal(decoded.twist.twist.linear.x, 22.0);
    assert.ok(Math.abs(quaternionToYaw(decoded.pose.pose.orientation) + 0.5) < 1e-12);

    const jsonBytes = new TextEncoder().encode(JSON.stringify({ x: 5, y: 2, speed: 14 }));
    const jsonDecoded = decodeMcapMessagePayload("", "json", jsonBytes) as Record<string, number>;
    assert.equal(jsonDecoded["speed"], 14);
  });
});
