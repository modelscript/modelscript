// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Live Over-the-Wire MQTT Sparkplug B Transport for Brownfield Sidecar & Edge Gateways.
 * Connects to any MQTT 3.1.1/5.0 or WebSocket broker (including `@modelscript/exchange` NodeBroker)
 * and enforces fail-closed offline Ed25519 `SupervisoryCommandToken` verification on all DCMD writes.
 */

import mqtt, { type MqttClient } from "mqtt";
import type { ElectricTagDef, QualityCode, SupervisoryCommand, SupervisoryCommandToken, VqtValue } from "../types.js";
import { exportSparkplugBBirthPayload, type SparkplugBBirthPayload } from "../uns/exporters.js";
import { verifyTokenOfflineAtGateway } from "./driver-spi.js";

export interface SparkplugMqttOptions {
  brokerUrl: string;
  groupId: string;
  edgeNodeId: string;
  deviceId: string;
  clientId?: string | undefined;
}

export interface SparkplugDataPayload {
  timestamp: number;
  metrics: Array<{
    name: string;
    value: number | boolean | string;
    quality: QualityCode;
    timestamp: number;
  }>;
}

export interface SparkplugDcmdPayload {
  command: SupervisoryCommand;
  token: SupervisoryCommandToken;
}

export class LiveSparkplugMqttTransport {
  private readonly opts: SparkplugMqttOptions;
  private client: MqttClient | null = null;
  private readonly metricHandlers = new Set<(tagId: string, vqt: VqtValue) => void>();
  private readonly birthHandlers = new Set<(birth: SparkplugBBirthPayload) => void>();
  private dcmdHandler: ((cmd: SupervisoryCommand, ack: { accepted: boolean; reason: string }) => void) | null = null;
  private trustedPublicKeyPem: string | null = null;
  public blockedUnauthorizedCmdCount = 0;
  public executedCmdCount = 0;

  constructor(opts: SparkplugMqttOptions) {
    this.opts = opts;
  }

  public topicFor(msgType: "NBIRTH" | "DBIRTH" | "NDATA" | "DDATA" | "DCMD" | "NDEATH"): string {
    if (msgType === "NBIRTH" || msgType === "NDATA" || msgType === "NDEATH") {
      return `spBv1.0/${this.opts.groupId}/${msgType}/${this.opts.edgeNodeId}`;
    }
    return `spBv1.0/${this.opts.groupId}/${msgType}/${this.opts.edgeNodeId}/${this.opts.deviceId}`;
  }

  public async connect(): Promise<void> {
    if (this.client?.connected) return;
    await new Promise<void>((resolve, reject) => {
      const c = mqtt.connect(this.opts.brokerUrl, {
        clientId: this.opts.clientId ?? `msx-spb-${this.opts.edgeNodeId}-${Math.random().toString(36).slice(2, 8)}`,
        clean: true,
        reconnectPeriod: 0,
      });

      const onErr = (err: Error): void => {
        c.removeListener("connect", onConnect);
        reject(err);
      };
      const onConnect = (): void => {
        c.removeListener("error", onErr);
        this.client = c;
        c.on("message", (topic, payload) => this.handleMessage(topic, payload));
        resolve();
      };

      c.once("error", onErr);
      c.once("connect", onConnect);
    });
  }

  public async disconnect(): Promise<void> {
    if (!this.client) return;
    const c = this.client;
    this.client = null;
    await new Promise<void>((resolve) => {
      c.end(true, {}, () => resolve());
    });
  }

  public async subscribeTelemetry(
    onMetric: (tagId: string, vqt: VqtValue) => void,
    onBirth?: (birth: SparkplugBBirthPayload) => void,
  ): Promise<() => void> {
    if (!this.client) throw new Error("LiveSparkplugMqttTransport is not connected.");
    this.metricHandlers.add(onMetric);
    if (onBirth) this.birthHandlers.add(onBirth);

    const topics = [
      `spBv1.0/${this.opts.groupId}/DBIRTH/${this.opts.edgeNodeId}/+`,
      `spBv1.0/${this.opts.groupId}/DDATA/${this.opts.edgeNodeId}/+`,
    ];
    await new Promise<void>((resolve, reject) => {
      this.client!.subscribe(topics, (err) => (err ? reject(err) : resolve()));
    });

    return () => {
      this.metricHandlers.delete(onMetric);
      if (onBirth) this.birthHandlers.delete(onBirth);
    };
  }

  public async publishBirth(tags: readonly ElectricTagDef[]): Promise<SparkplugBBirthPayload> {
    if (!this.client) throw new Error("LiveSparkplugMqttTransport is not connected.");
    const payload = exportSparkplugBBirthPayload(this.opts.groupId, this.opts.edgeNodeId, this.opts.deviceId, tags);
    await new Promise<void>((resolve, reject) => {
      this.client!.publish(payload.topic, JSON.stringify(payload), { qos: 1, retain: true }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
    return payload;
  }

  public async publishData(tagId: string, vqt: VqtValue): Promise<void> {
    if (!this.client) throw new Error("LiveSparkplugMqttTransport is not connected.");
    const payload: SparkplugDataPayload = {
      timestamp: vqt.timestampMs,
      metrics: [
        {
          name: tagId,
          value: vqt.value,
          quality: vqt.quality,
          timestamp: vqt.timestampMs,
        },
      ],
    };
    await new Promise<void>((resolve, reject) => {
      this.client!.publish(this.topicFor("DDATA"), JSON.stringify(payload), { qos: 0 }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
  }

  /**
   * Registers an edge/field DCMD listener that verifies Ed25519 `SupervisoryCommandToken` offline
   * before invoking the executor callback.
   */
  public async registerVerifiedCommandExecutor(
    trustedPublicKeyPem: string,
    handler: (cmd: SupervisoryCommand, ack: { accepted: boolean; reason: string }) => void,
  ): Promise<void> {
    if (!this.client) throw new Error("LiveSparkplugMqttTransport is not connected.");
    this.trustedPublicKeyPem = trustedPublicKeyPem;
    this.dcmdHandler = handler;
    await new Promise<void>((resolve, reject) => {
      this.client!.subscribe(this.topicFor("DCMD"), (err) => (err ? reject(err) : resolve()));
    });
  }

  public async sendVerifiedDcmd(command: SupervisoryCommand, token: SupervisoryCommandToken): Promise<void> {
    if (!this.client) throw new Error("LiveSparkplugMqttTransport is not connected.");
    const envelope: SparkplugDcmdPayload = { command, token };
    await new Promise<void>((resolve, reject) => {
      this.client!.publish(this.topicFor("DCMD"), JSON.stringify(envelope), { qos: 1 }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
  }

  private handleMessage(topic: string, rawPayload: Buffer): void {
    try {
      const parsed = JSON.parse(rawPayload.toString("utf8")) as Record<string, unknown>;
      if (topic.includes("/DBIRTH/")) {
        const birth = parsed as unknown as SparkplugBBirthPayload;
        for (const h of this.birthHandlers) h(birth);
      } else if (topic.includes("/DDATA/")) {
        const data = parsed as unknown as SparkplugDataPayload;
        for (const m of data.metrics ?? []) {
          const vqt: VqtValue = {
            value: m.value,
            quality: m.quality ?? "GOOD",
            timestampMs: m.timestamp ?? data.timestamp ?? Date.now(),
            source: `sparkplug-b:${topic}`,
          };
          for (const h of this.metricHandlers) h(m.name, vqt);
        }
      } else if (topic.includes("/DCMD/")) {
        const dcmd = parsed as unknown as SparkplugDcmdPayload;
        if (!this.trustedPublicKeyPem || !dcmd.command || !dcmd.token) {
          this.blockedUnauthorizedCmdCount++;
          return;
        }
        const auth = verifyTokenOfflineAtGateway(dcmd.command, dcmd.token, this.trustedPublicKeyPem);
        if (!auth.valid) {
          this.blockedUnauthorizedCmdCount++;
          this.dcmdHandler?.(dcmd.command, { accepted: false, reason: auth.reason });
          return;
        }
        this.executedCmdCount++;
        this.dcmdHandler?.(dcmd.command, { accepted: true, reason: auth.reason });
      }
    } catch {
      // Ignore malformed payloads
    }
  }
}
