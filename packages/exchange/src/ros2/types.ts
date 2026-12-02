// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/exchange — ROS 2 rosbridge v2 wire protocol, safety policy, and introspection types.
 */

export interface RosbridgeBaseMsg {
  op: string;
  id?: string | undefined;
}

export interface AdvertiseMsg extends RosbridgeBaseMsg {
  op: "advertise";
  topic: string;
  type: string;
}

export interface UnadvertiseMsg extends RosbridgeBaseMsg {
  op: "unadvertise";
  topic: string;
}

export interface PublishMsg extends RosbridgeBaseMsg {
  op: "publish";
  topic: string;
  msg: Record<string, unknown>;
}

export interface SubscribeMsg extends RosbridgeBaseMsg {
  op: "subscribe";
  topic: string;
  type?: string | undefined;
  throttle_rate?: number | undefined;
  queue_length?: number | undefined;
}

export interface UnsubscribeMsg extends RosbridgeBaseMsg {
  op: "unsubscribe";
  topic: string;
}

export interface CallServiceMsg extends RosbridgeBaseMsg {
  op: "call_service";
  service: string;
  args?: Record<string, unknown> | unknown[] | undefined;
}

export interface ServiceResponseMsg extends RosbridgeBaseMsg {
  op: "service_response";
  service: string;
  values?: Record<string, unknown> | undefined;
  result?: boolean | undefined;
}

export interface SendActionGoalMsg extends RosbridgeBaseMsg {
  op: "send_action_goal";
  action: string;
  action_type: string;
  args?: Record<string, unknown> | undefined;
  feedback?: boolean | undefined;
}

export interface CancelActionGoalMsg extends RosbridgeBaseMsg {
  op: "cancel_action_goal";
  action: string;
  id: string;
}

export interface ActionResultMsg extends RosbridgeBaseMsg {
  op: "action_result";
  action: string;
  values?: Record<string, unknown> | undefined;
  result?: boolean | undefined;
  status?: number | undefined;
}

export interface ActionFeedbackMsg extends RosbridgeBaseMsg {
  op: "action_feedback";
  action: string;
  values?: Record<string, unknown> | undefined;
}

export type RosbridgeMessage =
  | AdvertiseMsg
  | UnadvertiseMsg
  | PublishMsg
  | SubscribeMsg
  | UnsubscribeMsg
  | CallServiceMsg
  | ServiceResponseMsg
  | SendActionGoalMsg
  | CancelActionGoalMsg
  | ActionResultMsg
  | ActionFeedbackMsg
  | (RosbridgeBaseMsg & Record<string, unknown>);

export interface Ros2TopicInfo {
  readonly topic: string;
  readonly type: string;
}

export interface Ros2TfTransform {
  readonly parentFrame: string;
  readonly childFrame: string;
  readonly translation: readonly [number, number, number];
  readonly rotation: readonly [number, number, number, number];
}

export interface Ros2GraphSnapshot {
  readonly topics: readonly Ros2TopicInfo[];
  readonly nodes: readonly string[];
  readonly services: readonly string[];
  readonly actions: readonly string[];
}

export interface Ros2JointLimit {
  readonly name: string;
  readonly lower?: number | undefined;
  readonly upper?: number | undefined;
  readonly maxVelocity?: number | undefined;
  readonly maxEffort?: number | undefined;
}

export interface Ros2GeofenceBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ?: number | undefined;
  readonly maxZ?: number | undefined;
}

export interface Ros2SafetyPolicy {
  readonly jointLimits?: readonly Ros2JointLimit[] | undefined;
  readonly maxLinearSpeedMps?: number | undefined;
  readonly maxAngularSpeedRadps?: number | undefined;
  readonly geofence?: Ros2GeofenceBounds | undefined;
  readonly allowedTopics?: readonly string[] | undefined;
  readonly blockedTopics?: readonly string[] | undefined;
}

export interface Ros2SafetyViolation {
  readonly code: string;
  readonly field: string;
  readonly value: number | string;
  readonly limit: number | string;
  readonly message: string;
}

export interface Ros2SafetyVerdict {
  readonly allowed: boolean;
  readonly violations: readonly Ros2SafetyViolation[];
}

/**
 * Injectable WebSocket-compatible transport for deterministic headless/in-process testing
 * alongside native `WebSocket` in Node 24+ and browsers.
 */
export interface RosbridgeTransport {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onMessage(cb: (data: string) => void): void;
  onOpen(cb: () => void): void;
  onClose(cb: (code?: number, reason?: string) => void): void;
  onError(cb: (err: unknown) => void): void;
}

export type RosbridgeTransportFactory = (url: string) => RosbridgeTransport;
