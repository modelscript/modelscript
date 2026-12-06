// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Southbound & Sidecar OT Driver Service Provider Interface (SPI) and Adapters.
 * Enforces fail-closed offline Ed25519 `SupervisoryCommandToken` verification on all field writes.
 */

import crypto from "node:crypto";
import type { QualityCode, SupervisoryCommand, SupervisoryCommandToken, VqtValue } from "../types.js";

export type DriverProtocol =
  | "OPC_UA"
  | "SPARKPLUG_B"
  | "MTCONNECT"
  | "DNP3"
  | "IEC_104"
  | "IEC_61850"
  | "IEEE_C37_118"
  | "MODBUS_TCP"
  | "SIEMENS_S7"
  | "ETHERNET_IP";

export interface DriverHealthStatus {
  protocol: DriverProtocol;
  connected: boolean;
  endpoint: string;
  rxCount: number;
  txCount: number;
  blockedUnauthorizedWrites: number;
  lastHeartbeatMs: number;
}

export interface CommandExecutionAck {
  accepted: boolean;
  protocol: DriverProtocol;
  commandId: string;
  executedAtMs: number;
  reason: string;
}

export type DriverTelemetryHandler = (tagId: string, vqt: VqtValue) => void;

export interface ScadaDriver {
  readonly protocol: DriverProtocol;
  readonly endpoint: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  subscribe(tagIds: readonly string[], handler: DriverTelemetryHandler): () => void;
  readTag(tagId: string): Promise<VqtValue | undefined>;
  executeSboCommand(
    command: SupervisoryCommand,
    token: SupervisoryCommandToken,
    trustedPublicKeyPem: string,
    nowMs?: number,
  ): Promise<CommandExecutionAck>;
  health(): DriverHealthStatus;
}

/**
 * Computes canonical SHA-256 digest of a supervisory command for tamper-evident token binding.
 */
export function computeSupervisoryCommandHash(command: SupervisoryCommand): string {
  const canonical = JSON.stringify({
    commandId: command.commandId,
    kind: command.kind,
    targetDeviceId: command.targetDeviceId,
    value: command.value,
    operatorId: command.operatorId,
    coSignerOperatorId: command.coSignerOperatorId ?? null,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * Verifies an asymmetric (Ed25519 or ML-DSA) `SupervisoryCommandToken` offline at the OT Edge Gateway.
 */
export function verifyTokenOfflineAtGateway(
  command: SupervisoryCommand,
  token: SupervisoryCommandToken,
  trustedPublicKeyPem: string,
  nowMs = Date.now(),
): { valid: boolean; reason: string } {
  if (token.commandId !== command.commandId) {
    return { valid: false, reason: "Token commandId does not match supervisory command." };
  }
  const expectedCmdHash = computeSupervisoryCommandHash(command);
  if (token.commandHashSha256 !== expectedCmdHash) {
    return { valid: false, reason: "Supervisory command payload hash mismatch (possible tampering)." };
  }
  if (nowMs > token.expiresAtMs) {
    return { valid: false, reason: `Supervisory command token expired at ${token.expiresAtMs}.` };
  }

  const signingPayload = [
    token.tokenId,
    token.commandId,
    token.commandHashSha256,
    token.gridSnapshotSha256,
    token.proofDigestSha256,
    token.issuedAtMs,
    token.expiresAtMs,
  ].join("::");

  try {
    const pubKey = crypto.createPublicKey(trustedPublicKeyPem);
    const keyAlg = String(pubKey.asymmetricKeyType ?? "").toLowerCase();
    if (keyAlg && keyAlg !== token.signatureAlgorithm) {
      return {
        valid: false,
        reason: `Public key algorithm '${keyAlg}' does not match token signatureAlgorithm '${token.signatureAlgorithm}'.`,
      };
    }
    const verified = crypto.verify(
      null,
      Buffer.from(signingPayload, "utf8"),
      pubKey,
      Buffer.from(token.signatureHex, "hex"),
    );
    if (!verified) {
      const algLabel = token.signatureAlgorithm === "ed25519" ? "Ed25519" : token.signatureAlgorithm.toUpperCase();
      return { valid: false, reason: `${algLabel} signature verification failed at OT Edge Gateway.` };
    }
    return { valid: true, reason: "Verified offline by OT Edge Gateway." };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { valid: false, reason: `Signature verification error (${token.signatureAlgorithm}): ${msg}` };
  }
}

/**
 * Base deterministic OT driver supporting both live transport hooks and air-gapped HIL simulation/loopback.
 */
export class BaseElectricScadaDriver implements ScadaDriver {
  public readonly protocol: DriverProtocol;
  public readonly endpoint: string;
  private connected = false;
  private rxCount = 0;
  private txCount = 0;
  private blockedUnauthorizedWrites = 0;
  private lastHeartbeatMs = 0;
  private readonly cache = new Map<string, VqtValue>();
  private readonly handlers = new Set<DriverTelemetryHandler>();
  public readonly executedCommands: SupervisoryCommand[] = [];

  constructor(protocol: DriverProtocol, endpoint: string) {
    this.protocol = protocol;
    this.endpoint = endpoint;
  }

  public async connect(): Promise<void> {
    this.connected = true;
    this.lastHeartbeatMs = Date.now();
  }

  public async disconnect(): Promise<void> {
    this.connected = false;
  }

  public subscribe(_tagIds: readonly string[], handler: DriverTelemetryHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  public async readTag(tagId: string): Promise<VqtValue | undefined> {
    return this.cache.get(tagId);
  }

  /**
   * Simulates or delivers an inbound telemetry sample from the OT field or host SCADA.
   */
  public ingestFieldSample(
    tagId: string,
    value: number | boolean | string,
    quality: QualityCode = "GOOD",
    timestampMs = Date.now(),
  ): void {
    this.rxCount++;
    this.lastHeartbeatMs = timestampMs;
    const vqt: VqtValue = { value, quality, timestampMs, source: `${this.protocol}:${this.endpoint}` };
    this.cache.set(tagId, vqt);
    for (const h of this.handlers) {
      h(tagId, vqt);
    }
  }

  public async executeSboCommand(
    command: SupervisoryCommand,
    token: SupervisoryCommandToken,
    trustedPublicKeyPem: string,
    nowMs = Date.now(),
  ): Promise<CommandExecutionAck> {
    if (!this.connected) {
      return {
        accepted: false,
        protocol: this.protocol,
        commandId: command.commandId,
        executedAtMs: nowMs,
        reason: `${this.protocol} driver is disconnected.`,
      };
    }

    const auth = verifyTokenOfflineAtGateway(command, token, trustedPublicKeyPem, nowMs);
    if (!auth.valid) {
      this.blockedUnauthorizedWrites++;
      return {
        accepted: false,
        protocol: this.protocol,
        commandId: command.commandId,
        executedAtMs: nowMs,
        reason: `FAIL-CLOSED BLOCK: ${auth.reason}`,
      };
    }

    this.txCount++;
    this.executedCommands.push(command);
    return {
      accepted: true,
      protocol: this.protocol,
      commandId: command.commandId,
      executedAtMs: nowMs,
      reason: `${this.protocol} Select-Before-Operate executed with verified ProofManifest token ${token.tokenId}.`,
    };
  }

  public health(): DriverHealthStatus {
    return {
      protocol: this.protocol,
      connected: this.connected,
      endpoint: this.endpoint,
      rxCount: this.rxCount,
      txCount: this.txCount,
      blockedUnauthorizedWrites: this.blockedUnauthorizedWrites,
      lastHeartbeatMs: this.lastHeartbeatMs,
    };
  }
}

export class OpcUaSidecarDriver extends BaseElectricScadaDriver {
  constructor(endpoint = "opc.tcp://127.0.0.1:4840") {
    super("OPC_UA", endpoint);
  }
}

export class SparkplugBDriver extends BaseElectricScadaDriver {
  constructor(endpoint = "mqtt://127.0.0.1:1883") {
    super("SPARKPLUG_B", endpoint);
  }
}

export class Dnp3MasterDriver extends BaseElectricScadaDriver {
  constructor(endpoint = "dnp3://127.0.0.1:20000") {
    super("DNP3", endpoint);
  }
}

export class Iec104MasterDriver extends BaseElectricScadaDriver {
  constructor(endpoint = "iec104://127.0.0.1:2404") {
    super("IEC_104", endpoint);
  }
}

export class Iec61850Driver extends BaseElectricScadaDriver {
  constructor(endpoint = "mms://127.0.0.1:102") {
    super("IEC_61850", endpoint);
  }
}

export class C37118PmuDriver extends BaseElectricScadaDriver {
  constructor(endpoint = "c37118://127.0.0.1:4712") {
    super("IEEE_C37_118", endpoint);
  }
}

export type MtConnectFetchLike = (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export class MtConnectDriver extends BaseElectricScadaDriver {
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(endpoint = "http://127.0.0.1:5000/current") {
    super("MTCONNECT", endpoint);
  }

  /**
   * Fetches a single MTConnect XML Streams/Current payload from `this.endpoint`
   * and ingests all non-UNAVAILABLE samples onto the SCADA driver bus.
   */
  public async pollOnce(
    fetchFn: MtConnectFetchLike = globalThis.fetch as MtConnectFetchLike,
    devicePrefix = "",
  ): Promise<number> {
    const res = await fetchFn(this.endpoint);
    if (!res.ok) {
      throw new Error(`MTConnect HTTP poll failed (${res.status}) from ${this.endpoint}`);
    }
    const xml = await res.text();
    return this.ingestMtConnectXml(xml, devicePrefix);
  }

  /**
   * Starts periodic HTTP polling of `this.endpoint` at the requested interval.
   */
  public startPolling(
    intervalMs: number,
    options?: { fetchFn?: MtConnectFetchLike | undefined; devicePrefix?: string | undefined },
  ): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      void this.pollOnce(options?.fetchFn, options?.devicePrefix).catch(() => {});
    }, intervalMs);
  }

  /**
   * Stops periodic HTTP polling if active.
   */
  public stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public override async disconnect(): Promise<void> {
    this.stopPolling();
    await super.disconnect();
  }

  /**
   * Parses an MTConnect XML Streams/Current document (`dataItemId="..."`) and ingests
   * non-UNAVAILABLE samples onto the SCADA driver bus. Returns ingested sample count.
   */
  public ingestMtConnectXml(xml: string, devicePrefix = "", timestampMs = Date.now()): number {
    const pattern = /<([A-Za-z0-9_:.-]+)\b[^>]*\bdataItemId=["']([^"']+)["'][^>]*>([^<]*)<\/\1>/g;
    let ingested = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(xml)) !== null) {
      const dataItemId = match[2]!.trim();
      const rawValue = match[3]!.trim();
      if (!dataItemId || !rawValue || rawValue.toUpperCase() === "UNAVAILABLE") {
        continue;
      }
      const tagId = devicePrefix ? `${devicePrefix}.${dataItemId}` : dataItemId;
      const numeric = Number(rawValue);
      const parsedValue: number | boolean | string =
        rawValue.toLowerCase() === "true"
          ? true
          : rawValue.toLowerCase() === "false"
            ? false
            : Number.isFinite(numeric)
              ? numeric
              : rawValue;
      this.ingestFieldSample(tagId, parsedValue, "GOOD", timestampMs);
      ingested += 1;
    }
    return ingested;
  }
}
