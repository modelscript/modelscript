// SPDX-License-Identifier: AGPL-3.0-or-later

import { RosbridgeClient } from "../../ros2/rosbridge-client.js";
import { Ros2CommandGuard } from "../../ros2/safety-guard.js";
import type { Ros2SafetyPolicy, RosbridgeTransportFactory } from "../../ros2/types.js";
import type { CosimValue } from "../coupling.js";
import type { ParticipantMetadata, ParticipantVariable } from "../mqtt/protocol.js";
import type { CoSimParticipant } from "../participant.js";

export interface Ros2TopicBinding {
  readonly variableName: string;
  readonly topic: string;
  readonly msgType: string;
  readonly fieldPath?: string | undefined;
}

export interface Ros2CosimParticipantOptions {
  readonly id: string;
  readonly modelName?: string | undefined;
  readonly rosbridgeUrl: string;
  readonly inputs?: readonly Ros2TopicBinding[] | undefined;
  readonly outputs?: readonly Ros2TopicBinding[] | undefined;
  readonly safetyPolicy?: Ros2SafetyPolicy | undefined;
  readonly transportFactory?: RosbridgeTransportFactory | undefined;
  readonly client?: RosbridgeClient | undefined;
}

function getByPath(obj: Record<string, unknown>, fieldPath?: string): unknown {
  if (!fieldPath) return obj["data"] ?? obj["value"] ?? 0;
  const parts = fieldPath.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function setByPath(fieldPath: string | undefined, value: CosimValue): Record<string, unknown> {
  if (!fieldPath) return { data: value };
  const parts = fieldPath.split(".");
  const root: Record<string, unknown> = {};
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const next: Record<string, unknown> = {};
    cur[parts[i]!] = next;
    cur = next;
  }
  cur[parts[parts.length - 1]!] = value;
  return root;
}

/**
 * Co-simulation participant bridging ModelScript's CoSimOrchestrator to a live
 * ROS 2 robot or simulator via `rosbridge` v2 WebSocket and {@link Ros2CommandGuard}.
 */
export class Ros2CosimParticipant implements CoSimParticipant {
  public readonly id: string;
  public readonly modelName: string;
  public readonly metadata: ParticipantMetadata;

  private readonly rosbridgeUrl: string;
  private readonly inputBindings: readonly Ros2TopicBinding[];
  private readonly outputBindings: readonly Ros2TopicBinding[];
  private readonly client: RosbridgeClient;
  private readonly guard: Ros2CommandGuard;
  private readonly inputValues = new Map<string, CosimValue>();
  private readonly outputValues = new Map<string, CosimValue>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: Ros2CosimParticipantOptions) {
    this.id = options.id;
    this.modelName = options.modelName ?? `ROS2_${options.id}`;
    this.rosbridgeUrl = options.rosbridgeUrl;
    this.inputBindings = options.inputs ?? [];
    this.outputBindings = options.outputs ?? [];
    this.client = options.client ?? new RosbridgeClient({ transportFactory: options.transportFactory });
    this.guard = new Ros2CommandGuard(options.safetyPolicy);

    const variables: ParticipantVariable[] = [
      ...this.inputBindings.map((b) => ({
        name: b.variableName,
        causality: "input" as const,
        type: "Real" as const,
        description: `ROS 2 publish topic ${b.topic} (${b.msgType})`,
      })),
      ...this.outputBindings.map((b) => ({
        name: b.variableName,
        causality: "output" as const,
        type: "Real" as const,
        description: `ROS 2 subscribe topic ${b.topic} (${b.msgType})`,
      })),
    ];

    this.metadata = {
      participantId: this.id,
      modelName: this.modelName,
      type: "external",
      classKind: "block",
      description: `ROS 2 rosbridge participant (${this.rosbridgeUrl})`,
      variables,
      timestamp: new Date().toISOString(),
    };
  }

  public async initialize(_startTime: number, _stopTime: number, _stepSize: number): Promise<void> {
    if (!this.client.isConnected()) {
      await this.client.connect(this.rosbridgeUrl);
    }

    for (const binding of this.inputBindings) {
      this.client.advertise(binding.topic, binding.msgType);
    }

    for (const binding of this.outputBindings) {
      if (!this.outputValues.has(binding.variableName)) {
        this.outputValues.set(binding.variableName, 0);
      }
      const unsub = this.client.subscribe(
        binding.topic,
        (msg) => {
          const val = getByPath(msg, binding.fieldPath);
          if (typeof val === "number" || typeof val === "boolean" || typeof val === "string") {
            this.outputValues.set(binding.variableName, val);
          }
        },
        { type: binding.msgType },
      );
      this.unsubscribers.push(unsub);
    }
  }

  public async setInputs(values: Map<string, CosimValue>): Promise<void> {
    for (const [k, v] of values.entries()) {
      this.inputValues.set(k, v);
    }
  }

  public async doStep(_currentTime: number, _stepSize: number): Promise<void> {
    for (const binding of this.inputBindings) {
      const val = this.inputValues.get(binding.variableName);
      if (val === undefined) continue;
      const payload = setByPath(binding.fieldPath, val);
      const verdict = this.guard.verifyPublish(binding.topic, binding.msgType, payload);
      if (!verdict.allowed) {
        const msg = verdict.violations.map((v) => v.message).join("; ");
        throw new Error(`Ros2CosimParticipant '${this.id}' blocked unsafe command on '${binding.topic}': ${msg}`);
      }
      this.client.publish(binding.topic, payload, binding.msgType);
    }
  }

  public async getOutputs(): Promise<Map<string, CosimValue>> {
    return new Map(this.outputValues);
  }

  public async terminate(): Promise<void> {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.client.disconnect();
  }
}
