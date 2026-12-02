// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Ros2JointLimit, Ros2SafetyPolicy, Ros2SafetyVerdict, Ros2SafetyViolation } from "./types.js";

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/**
 * Validates outgoing ROS 2 publish payloads against URDF joint limits,
 * velocity/effort caps, topic allowlists/blocklists, and Cartesian geofences.
 */
export class Ros2CommandGuard {
  private readonly policy: Ros2SafetyPolicy;
  private readonly jointMap: Map<string, Ros2JointLimit>;

  constructor(policy: Ros2SafetyPolicy = {}) {
    this.policy = policy;
    this.jointMap = new Map<string, Ros2JointLimit>();
    for (const jl of policy.jointLimits ?? []) {
      this.jointMap.set(jl.name, jl);
    }
  }

  public getPolicy(): Ros2SafetyPolicy {
    return this.policy;
  }

  public verifyPublish(topic: string, msgType: string, message: Record<string, unknown>): Ros2SafetyVerdict {
    const violations: Ros2SafetyViolation[] = [];

    if (this.policy.blockedTopics?.includes(topic)) {
      violations.push({
        code: "TOPIC_BLOCKED",
        field: "topic",
        value: topic,
        limit: "not blocked",
        message: `Topic '${topic}' is explicitly blocked by safety policy.`,
      });
    }

    if (
      this.policy.allowedTopics &&
      this.policy.allowedTopics.length > 0 &&
      !this.policy.allowedTopics.includes(topic)
    ) {
      violations.push({
        code: "TOPIC_NOT_ALLOWED",
        field: "topic",
        value: topic,
        limit: this.policy.allowedTopics.join(", "),
        message: `Topic '${topic}' is not in allowedTopics policy.`,
      });
    }

    const normalizedType = msgType.trim();

    // 1. Twist / TwistStamped velocity limits
    if (
      normalizedType === "geometry_msgs/msg/Twist" ||
      normalizedType === "geometry_msgs/Twist" ||
      normalizedType === "geometry_msgs/msg/TwistStamped" ||
      normalizedType === "geometry_msgs/TwistStamped"
    ) {
      const twist = asRecord(message["twist"]) ?? message;
      this.checkTwist(twist, violations);
    }

    // 2. JointTrajectory / JointState limits
    if (
      normalizedType === "trajectory_msgs/msg/JointTrajectory" ||
      normalizedType === "trajectory_msgs/JointTrajectory"
    ) {
      this.checkJointTrajectory(message, violations);
    } else if (normalizedType === "sensor_msgs/msg/JointState" || normalizedType === "sensor_msgs/JointState") {
      this.checkJointState(message, violations);
    }

    // 3. Pose / PoseStamped / Point geofence bounds
    if (
      normalizedType === "geometry_msgs/msg/PoseStamped" ||
      normalizedType === "geometry_msgs/PoseStamped" ||
      normalizedType === "geometry_msgs/msg/Pose" ||
      normalizedType === "geometry_msgs/Pose" ||
      normalizedType === "geometry_msgs/msg/Point" ||
      normalizedType === "geometry_msgs/Point"
    ) {
      this.checkGeofence(message, violations);
    }

    return {
      allowed: violations.length === 0,
      violations,
    };
  }

  private checkTwist(twist: Record<string, unknown>, violations: Ros2SafetyViolation[]): void {
    const lin = asRecord(twist["linear"]);
    const ang = asRecord(twist["angular"]);

    if (lin) {
      const lx = lin["x"] ?? 0;
      const ly = lin["y"] ?? 0;
      const lz = lin["z"] ?? 0;
      if (!isFiniteNumber(lx) || !isFiniteNumber(ly) || !isFiniteNumber(lz)) {
        violations.push({
          code: "NON_FINITE_VALUE",
          field: "linear",
          value: `${String(lx)},${String(ly)},${String(lz)}`,
          limit: "finite",
          message: "Twist linear velocity contains non-finite value (NaN/Infinity).",
        });
      } else {
        const speed = Math.hypot(lx, ly, lz);
        if (this.policy.maxLinearSpeedMps !== undefined && speed > this.policy.maxLinearSpeedMps + 1e-9) {
          violations.push({
            code: "LINEAR_SPEED_EXCEEDED",
            field: "linear",
            value: Number(speed.toFixed(6)),
            limit: this.policy.maxLinearSpeedMps,
            message: `Linear speed ${speed.toFixed(4)} m/s exceeds maxLinearSpeedMps ${this.policy.maxLinearSpeedMps} m/s.`,
          });
        }
      }
    }

    if (ang) {
      const ax = ang["x"] ?? 0;
      const ay = ang["y"] ?? 0;
      const az = ang["z"] ?? 0;
      if (!isFiniteNumber(ax) || !isFiniteNumber(ay) || !isFiniteNumber(az)) {
        violations.push({
          code: "NON_FINITE_VALUE",
          field: "angular",
          value: `${String(ax)},${String(ay)},${String(az)}`,
          limit: "finite",
          message: "Twist angular velocity contains non-finite value (NaN/Infinity).",
        });
      } else {
        const omega = Math.hypot(ax, ay, az);
        if (this.policy.maxAngularSpeedRadps !== undefined && omega > this.policy.maxAngularSpeedRadps + 1e-9) {
          violations.push({
            code: "ANGULAR_SPEED_EXCEEDED",
            field: "angular",
            value: Number(omega.toFixed(6)),
            limit: this.policy.maxAngularSpeedRadps,
            message: `Angular speed ${omega.toFixed(4)} rad/s exceeds maxAngularSpeedRadps ${this.policy.maxAngularSpeedRadps} rad/s.`,
          });
        }
      }
    }
  }

  private checkJointArrays(
    jointNames: unknown[],
    positions: unknown[] | undefined,
    velocities: unknown[] | undefined,
    efforts: unknown[] | undefined,
    prefix: string,
    violations: Ros2SafetyViolation[],
  ): void {
    for (let i = 0; i < jointNames.length; i++) {
      const jName = String(jointNames[i] ?? `joint_${i}`);
      const limit = this.jointMap.get(jName);

      if (positions && i < positions.length) {
        const pos = positions[i];
        if (!isFiniteNumber(pos)) {
          violations.push({
            code: "NON_FINITE_VALUE",
            field: `${prefix}.${jName}.position`,
            value: String(pos),
            limit: "finite",
            message: `Joint '${jName}' position is non-finite.`,
          });
        } else if (limit) {
          if (limit.lower !== undefined && pos < limit.lower - 1e-9) {
            violations.push({
              code: "JOINT_LOWER_LIMIT",
              field: `${prefix}.${jName}.position`,
              value: pos,
              limit: limit.lower,
              message: `Joint '${jName}' position ${pos} < lower limit ${limit.lower}.`,
            });
          }
          if (limit.upper !== undefined && pos > limit.upper + 1e-9) {
            violations.push({
              code: "JOINT_UPPER_LIMIT",
              field: `${prefix}.${jName}.position`,
              value: pos,
              limit: limit.upper,
              message: `Joint '${jName}' position ${pos} > upper limit ${limit.upper}.`,
            });
          }
        }
      }

      if (velocities && i < velocities.length) {
        const vel = velocities[i];
        if (!isFiniteNumber(vel)) {
          violations.push({
            code: "NON_FINITE_VALUE",
            field: `${prefix}.${jName}.velocity`,
            value: String(vel),
            limit: "finite",
            message: `Joint '${jName}' velocity is non-finite.`,
          });
        } else if (limit?.maxVelocity !== undefined && Math.abs(vel) > limit.maxVelocity + 1e-9) {
          violations.push({
            code: "JOINT_VELOCITY_LIMIT",
            field: `${prefix}.${jName}.velocity`,
            value: Math.abs(vel),
            limit: limit.maxVelocity,
            message: `Joint '${jName}' |velocity| ${Math.abs(vel)} > maxVelocity ${limit.maxVelocity}.`,
          });
        }
      }

      if (efforts && i < efforts.length) {
        const eff = efforts[i];
        if (!isFiniteNumber(eff)) {
          violations.push({
            code: "NON_FINITE_VALUE",
            field: `${prefix}.${jName}.effort`,
            value: String(eff),
            limit: "finite",
            message: `Joint '${jName}' effort is non-finite.`,
          });
        } else if (limit?.maxEffort !== undefined && Math.abs(eff) > limit.maxEffort + 1e-9) {
          violations.push({
            code: "JOINT_EFFORT_LIMIT",
            field: `${prefix}.${jName}.effort`,
            value: Math.abs(eff),
            limit: limit.maxEffort,
            message: `Joint '${jName}' |effort| ${Math.abs(eff)} > maxEffort ${limit.maxEffort}.`,
          });
        }
      }
    }
  }

  private checkJointTrajectory(message: Record<string, unknown>, violations: Ros2SafetyViolation[]): void {
    const jointNames = Array.isArray(message["joint_names"]) ? message["joint_names"] : [];
    const points = Array.isArray(message["points"]) ? message["points"] : [];
    for (let pIdx = 0; pIdx < points.length; pIdx++) {
      const pt = asRecord(points[pIdx]);
      if (!pt) continue;
      this.checkJointArrays(
        jointNames,
        Array.isArray(pt["positions"]) ? pt["positions"] : undefined,
        Array.isArray(pt["velocities"]) ? pt["velocities"] : undefined,
        Array.isArray(pt["effort"]) ? pt["effort"] : undefined,
        `points[${pIdx}]`,
        violations,
      );
    }
  }

  private checkJointState(message: Record<string, unknown>, violations: Ros2SafetyViolation[]): void {
    const jointNames = Array.isArray(message["name"]) ? message["name"] : [];
    this.checkJointArrays(
      jointNames,
      Array.isArray(message["position"]) ? message["position"] : undefined,
      Array.isArray(message["velocity"]) ? message["velocity"] : undefined,
      Array.isArray(message["effort"]) ? message["effort"] : undefined,
      "joint_state",
      violations,
    );
  }

  private checkGeofence(message: Record<string, unknown>, violations: Ros2SafetyViolation[]): void {
    const pose = asRecord(message["pose"]) ?? message;
    const pos = asRecord(pose["position"]) ?? pose;
    const x = pos["x"];
    const y = pos["y"];
    const z = pos["z"];

    if (x === undefined && y === undefined && z === undefined) return;
    if (
      (x !== undefined && !isFiniteNumber(x)) ||
      (y !== undefined && !isFiniteNumber(y)) ||
      (z !== undefined && !isFiniteNumber(z))
    ) {
      violations.push({
        code: "NON_FINITE_VALUE",
        field: "position",
        value: `${String(x)},${String(y)},${String(z)}`,
        limit: "finite",
        message: "Target position contains non-finite coordinate.",
      });
      return;
    }

    const fence = this.policy.geofence;
    if (!fence) return;

    if (isFiniteNumber(x) && (x < fence.minX || x > fence.maxX)) {
      violations.push({
        code: "GEOFENCE_X",
        field: "position.x",
        value: x,
        limit: `[${fence.minX}, ${fence.maxX}]`,
        message: `Target X=${x} outside geofence [${fence.minX}, ${fence.maxX}].`,
      });
    }
    if (isFiniteNumber(y) && (y < fence.minY || y > fence.maxY)) {
      violations.push({
        code: "GEOFENCE_Y",
        field: "position.y",
        value: y,
        limit: `[${fence.minY}, ${fence.maxY}]`,
        message: `Target Y=${y} outside geofence [${fence.minY}, ${fence.maxY}].`,
      });
    }
    if (isFiniteNumber(z)) {
      if (fence.minZ !== undefined && z < fence.minZ) {
        violations.push({
          code: "GEOFENCE_Z",
          field: "position.z",
          value: z,
          limit: `>= ${fence.minZ}`,
          message: `Target Z=${z} below geofence minZ ${fence.minZ}.`,
        });
      }
      if (fence.maxZ !== undefined && z > fence.maxZ) {
        violations.push({
          code: "GEOFENCE_Z",
          field: "position.z",
          value: z,
          limit: `<= ${fence.maxZ}`,
          message: `Target Z=${z} above geofence maxZ ${fence.maxZ}.`,
        });
      }
    }
  }
}
