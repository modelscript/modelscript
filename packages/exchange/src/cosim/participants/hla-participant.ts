// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * IEEE 1516-2010 HLA Evolved Co-Simulation Participant.
 *
 * Implements Federation Object Model (FOM) attribute publish/subscribe mappings,
 * Time Advance Request (TAR) / Time Advance Grant (TAG) logical time synchronization,
 * and an in-memory RTI adapter for deterministic multi-federate co-simulation tests.
 */

import type { CosimValue } from "../coupling.js";
import type { ParticipantMetadata, ParticipantVariable } from "../mqtt/protocol.js";
import type { CoSimParticipant } from "../participant.js";

export interface HlaFomAttributeMapping {
  readonly attributeName: string;
  readonly fmiVariableName: string;
  readonly causality: "input" | "output";
  readonly dataType?: "Real" | "Integer" | "Boolean" | "String" | "Binary" | undefined;
  readonly encoding?: "float64" | "int32" | "boolean" | "utf8" | "raw" | undefined;
}

export interface HlaAttributeUpdate {
  readonly publisherFederate: string;
  readonly objectClassName: string;
  readonly instanceName: string;
  readonly attributes: ReadonlyMap<string, Uint8Array>;
  readonly logicalTime: number;
}

export interface HlaRtiAdapter {
  publishObjectClassAttributes(
    federateName: string,
    objectClassName: string,
    attributeNames: readonly string[],
  ): Promise<void>;
  subscribeObjectClassAttributes(
    federateName: string,
    objectClassName: string,
    attributeNames: readonly string[],
  ): Promise<void>;
  registerObjectInstance(federateName: string, objectClassName: string, instanceName: string): Promise<string>;
  updateAttributeValues(
    federateName: string,
    instanceName: string,
    attributes: ReadonlyMap<string, Uint8Array>,
    logicalTime: number,
  ): Promise<void>;
  timeAdvanceRequest(federateName: string, logicalTime: number): Promise<void>;
  grantTimeAdvance(federateName: string, logicalTime: number): Promise<number>;
  getSubscribedUpdates(federateName: string, upToLogicalTime?: number): Promise<HlaAttributeUpdate[]>;
}

interface FederateState {
  readonly published: Map<string, Set<string>>;
  readonly subscribed: Map<string, Set<string>>;
  readonly inbox: HlaAttributeUpdate[];
  requestedTime: number;
  grantedTime: number;
}

/**
 * Deterministic in-memory IEEE 1516-2010 HLA Evolved RTI bus.
 */
export class InMemoryHlaRtiAdapter implements HlaRtiAdapter {
  private readonly federates = new Map<string, FederateState>();
  private readonly instanceClasses = new Map<string, string>();

  private ensureFederate(federateName: string): FederateState {
    let state = this.federates.get(federateName);
    if (!state) {
      state = {
        published: new Map(),
        subscribed: new Map(),
        inbox: [],
        requestedTime: 0,
        grantedTime: 0,
      };
      this.federates.set(federateName, state);
    }
    return state;
  }

  public getFederateGrantedTime(federateName: string): number {
    return this.federates.get(federateName)?.grantedTime ?? 0;
  }

  public getFederateRequestedTime(federateName: string): number {
    return this.federates.get(federateName)?.requestedTime ?? 0;
  }

  public async publishObjectClassAttributes(
    federateName: string,
    objectClassName: string,
    attributeNames: readonly string[],
  ): Promise<void> {
    const fed = this.ensureFederate(federateName);
    let attrs = fed.published.get(objectClassName);
    if (!attrs) {
      attrs = new Set();
      fed.published.set(objectClassName, attrs);
    }
    for (const attr of attributeNames) {
      attrs.add(attr);
    }
  }

  public async subscribeObjectClassAttributes(
    federateName: string,
    objectClassName: string,
    attributeNames: readonly string[],
  ): Promise<void> {
    const fed = this.ensureFederate(federateName);
    let attrs = fed.subscribed.get(objectClassName);
    if (!attrs) {
      attrs = new Set();
      fed.subscribed.set(objectClassName, attrs);
    }
    for (const attr of attributeNames) {
      attrs.add(attr);
    }
  }

  public async registerObjectInstance(
    federateName: string,
    objectClassName: string,
    instanceName: string,
  ): Promise<string> {
    this.ensureFederate(federateName);
    this.instanceClasses.set(instanceName, objectClassName);
    return instanceName;
  }

  public async updateAttributeValues(
    federateName: string,
    instanceName: string,
    attributes: ReadonlyMap<string, Uint8Array>,
    logicalTime: number,
  ): Promise<void> {
    const fed = this.ensureFederate(federateName);
    const objectClassName = this.instanceClasses.get(instanceName) ?? "HLAobjectRoot";
    const publishedAttrs = fed.published.get(objectClassName);

    for (const [targetName, targetState] of this.federates.entries()) {
      if (targetName === federateName) continue;
      const subscribedAttrs = targetState.subscribed.get(objectClassName);
      if (!subscribedAttrs || subscribedAttrs.size === 0) continue;

      const filtered = new Map<string, Uint8Array>();
      for (const [attrName, bytes] of attributes.entries()) {
        if (publishedAttrs && !publishedAttrs.has(attrName)) continue;
        if (subscribedAttrs.has(attrName)) {
          filtered.set(attrName, bytes.slice());
        }
      }

      if (filtered.size > 0) {
        targetState.inbox.push({
          publisherFederate: federateName,
          objectClassName,
          instanceName,
          attributes: filtered,
          logicalTime,
        });
      }
    }
  }

  public async timeAdvanceRequest(federateName: string, logicalTime: number): Promise<void> {
    const fed = this.ensureFederate(federateName);
    if (logicalTime < fed.grantedTime) {
      throw new Error(
        `HLA TAR rejected for '${federateName}': requested time ${logicalTime} < granted time ${fed.grantedTime}`,
      );
    }
    fed.requestedTime = logicalTime;
  }

  public async grantTimeAdvance(federateName: string, logicalTime: number): Promise<number> {
    const fed = this.ensureFederate(federateName);
    const nextGranted = Math.max(fed.grantedTime, logicalTime);
    fed.grantedTime = nextGranted;
    fed.requestedTime = Math.max(fed.requestedTime, nextGranted);
    return nextGranted;
  }

  public async getSubscribedUpdates(federateName: string, upToLogicalTime?: number): Promise<HlaAttributeUpdate[]> {
    const fed = this.ensureFederate(federateName);
    if (upToLogicalTime === undefined) {
      const all = fed.inbox.splice(0, fed.inbox.length);
      return all;
    }

    const ready: HlaAttributeUpdate[] = [];
    const remaining: HlaAttributeUpdate[] = [];
    for (const item of fed.inbox) {
      if (item.logicalTime <= upToLogicalTime) {
        ready.push(item);
      } else {
        remaining.push(item);
      }
    }
    fed.inbox.length = 0;
    fed.inbox.push(...remaining);
    return ready;
  }
}

export function encodeHlaFomValue(value: CosimValue, mapping: HlaFomAttributeMapping): Uint8Array {
  if (value instanceof Uint8Array) {
    return value.slice();
  }
  const enc =
    mapping.encoding ??
    (mapping.dataType === "Integer"
      ? "int32"
      : mapping.dataType === "Boolean"
        ? "boolean"
        : mapping.dataType === "String"
          ? "utf8"
          : "float64");

  if (enc === "utf8" || typeof value === "string") {
    return new TextEncoder().encode(String(value));
  }
  if (enc === "boolean" || typeof value === "boolean") {
    return new Uint8Array([value ? 1 : 0]);
  }
  if (enc === "int32") {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setInt32(0, Math.trunc(Number(value)), false);
    return buf;
  }
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setFloat64(0, Number(value), false);
  return buf;
}

export function decodeHlaFomValue(bytes: Uint8Array, mapping: HlaFomAttributeMapping): CosimValue {
  if (mapping.dataType === "Binary" || mapping.encoding === "raw") {
    return bytes.slice();
  }
  const enc =
    mapping.encoding ??
    (mapping.dataType === "Integer"
      ? "int32"
      : mapping.dataType === "Boolean"
        ? "boolean"
        : mapping.dataType === "String"
          ? "utf8"
          : "float64");

  if (enc === "utf8") {
    return new TextDecoder().decode(bytes);
  }
  if (enc === "boolean") {
    return (bytes[0] ?? 0) !== 0;
  }
  if (enc === "int32") {
    if (bytes.byteLength < 4) return 0;
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(0, false);
  }
  if (bytes.byteLength < 8) return 0;
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat64(0, false);
}

export interface HlaCosimParticipantOptions {
  readonly id: string;
  readonly modelName?: string | undefined;
  readonly federateName?: string | undefined;
  readonly objectClassName: string;
  readonly objectInstanceName?: string | undefined;
  readonly rti: HlaRtiAdapter;
  readonly mappings: readonly HlaFomAttributeMapping[];
}

/**
 * IEEE 1516-2010 HLA Evolved Co-Simulation Participant.
 *
 * Bridges FMI variable inputs/outputs to HLA FOM attributes over an `HlaRtiAdapter`
 * and synchronizes logical simulation time via TAR/TAG.
 */
export class HlaCosimParticipant implements CoSimParticipant {
  public readonly id: string;
  public readonly modelName: string;
  public readonly metadata: ParticipantMetadata;

  private readonly federateName: string;
  private readonly objectClassName: string;
  private readonly objectInstanceName: string;
  private readonly rti: HlaRtiAdapter;
  private readonly mappings: readonly HlaFomAttributeMapping[];
  private readonly inputMappings: HlaFomAttributeMapping[];
  private readonly outputMappings: HlaFomAttributeMapping[];

  private readonly inputValues = new Map<string, CosimValue>();
  private readonly outputValues = new Map<string, CosimValue>();
  private registeredInstanceName: string | null = null;

  constructor(options: HlaCosimParticipantOptions) {
    this.id = options.id;
    this.modelName = options.modelName ?? `HLA_${options.id}`;
    this.federateName = options.federateName ?? options.id;
    this.objectClassName = options.objectClassName;
    this.objectInstanceName = options.objectInstanceName ?? `${this.federateName}_obj`;
    this.rti = options.rti;
    this.mappings = options.mappings;
    this.inputMappings = this.mappings.filter((m) => m.causality === "input");
    this.outputMappings = this.mappings.filter((m) => m.causality === "output");

    const variables: ParticipantVariable[] = this.mappings.map((m) => ({
      name: m.fmiVariableName,
      causality: m.causality,
      type: m.dataType ?? "Real",
      description: `HLA FOM ${this.objectClassName}.${m.attributeName}`,
    }));

    this.metadata = {
      participantId: this.id,
      modelName: this.modelName,
      type: "external",
      classKind: "block",
      description: `IEEE 1516-2010 HLA Evolved federate '${this.federateName}'`,
      variables,
      timestamp: new Date().toISOString(),
    };
  }

  public async initialize(_startTime: number, _stopTime: number, _stepSize: number): Promise<void> {
    if (this.inputMappings.length > 0) {
      await this.rti.publishObjectClassAttributes(
        this.federateName,
        this.objectClassName,
        this.inputMappings.map((m) => m.attributeName),
      );
      this.registeredInstanceName = await this.rti.registerObjectInstance(
        this.federateName,
        this.objectClassName,
        this.objectInstanceName,
      );
    }

    if (this.outputMappings.length > 0) {
      await this.rti.subscribeObjectClassAttributes(
        this.federateName,
        this.objectClassName,
        this.outputMappings.map((m) => m.attributeName),
      );
      for (const m of this.outputMappings) {
        if (!this.outputValues.has(m.fmiVariableName)) {
          this.outputValues.set(
            m.fmiVariableName,
            m.dataType === "Boolean"
              ? false
              : m.dataType === "String"
                ? ""
                : m.dataType === "Binary"
                  ? new Uint8Array(0)
                  : 0,
          );
        }
      }
    }
  }

  public async setInputs(values: Map<string, CosimValue>): Promise<void> {
    for (const [k, v] of values.entries()) {
      this.inputValues.set(k, v);
    }
  }

  public async doStep(currentTime: number, stepSize: number): Promise<void> {
    const targetTime = currentTime + stepSize;

    if (this.inputMappings.length > 0 && this.registeredInstanceName) {
      const updates = new Map<string, Uint8Array>();
      for (const m of this.inputMappings) {
        const val = this.inputValues.get(m.fmiVariableName);
        if (val !== undefined) {
          updates.set(m.attributeName, encodeHlaFomValue(val, m));
        }
      }
      if (updates.size > 0) {
        await this.rti.updateAttributeValues(this.federateName, this.registeredInstanceName, updates, targetTime);
      }
    }

    await this.rti.timeAdvanceRequest(this.federateName, targetTime);
    const grantedTime = await this.rti.grantTimeAdvance(this.federateName, targetTime);

    const received = await this.rti.getSubscribedUpdates(this.federateName, grantedTime);
    for (const update of received) {
      if (update.objectClassName !== this.objectClassName) continue;
      for (const m of this.outputMappings) {
        const raw = update.attributes.get(m.attributeName);
        if (raw) {
          this.outputValues.set(m.fmiVariableName, decodeHlaFomValue(raw, m));
        }
      }
    }
  }

  public async getOutputs(): Promise<Map<string, CosimValue>> {
    return new Map(this.outputValues);
  }

  public async terminate(): Promise<void> {
    this.registeredInstanceName = null;
  }
}
