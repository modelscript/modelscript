// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Persistent 24/7 Electric ISA-95 Unified Namespace (UNS) Tag Engine.
 * Supports Value-Quality-Timestamp (VQT) semantics, absolute/percent deadbanding,
 * engineering-unit scaling, operator tag forcing, and pub/sub subscriptions.
 */

import type { ElectricTagDef, ElectricUnsAddress, QualityCode, VqtValue } from "../types.js";

/**
 * Builds a canonical Electric ISA-95 UNS MQTT/event topic string.
 */
export function buildElectricUnsTopic(addr: ElectricUnsAddress): string {
  const sanitize = (s: string): string => s.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  return (
    `modelscript/ba/${sanitize(addr.balancingAuthority)}` +
    `/substation/${sanitize(addr.substation)}` +
    `/voltage/${addr.voltageKv}kV` +
    `/bay/${sanitize(addr.bay)}` +
    `/ied/${sanitize(addr.ied)}` +
    `/${sanitize(addr.lnClass)}/${sanitize(addr.doName)}`
  );
}

export interface ManufacturingUnsAddress {
  enterprise: string;
  site: string;
  area: string;
  line: string;
  cell: string;
  ump: string;
  metric: string;
}

/**
 * Builds a canonical ISA-95 Manufacturing Unified Namespace (UNS) MQTT/event topic string.
 */
export function buildManufacturingUnsTopic(addr: ManufacturingUnsAddress): string {
  const sanitize = (s: string): string => s.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  return [
    sanitize(addr.enterprise),
    sanitize(addr.site),
    sanitize(addr.area),
    sanitize(addr.line),
    sanitize(addr.cell),
    sanitize(addr.ump),
    sanitize(addr.metric),
  ].join("/");
}

export type TagChangeListener = (tagId: string, vqt: VqtValue, def: ElectricTagDef) => void;

export interface TagWriteOptions {
  quality?: QualityCode | undefined;
  timestampMs?: number | undefined;
  source?: string | undefined;
  bypassDeadband?: boolean | undefined;
  applyScaling?: boolean | undefined;
}

/**
 * Persistent in-memory Electric UNS tag state store with VQT, deadbanding, and tag forcing.
 */
export class ElectricTagEngine {
  private readonly defs = new Map<string, ElectricTagDef>();
  private readonly topicToId = new Map<string, string>();
  private readonly values = new Map<string, VqtValue>();
  private readonly forcedValues = new Map<string, VqtValue>();
  private readonly listeners = new Set<TagChangeListener>();
  private readonly tagListeners = new Map<string, Set<TagChangeListener>>();

  public registerTag(def: ElectricTagDef): void {
    this.defs.set(def.tagId, def);
    this.topicToId.set(def.topic, def.tagId);
  }

  public registerTags(defs: readonly ElectricTagDef[]): void {
    for (const d of defs) {
      this.registerTag(d);
    }
  }

  public getTagDef(tagId: string): ElectricTagDef | undefined {
    return this.defs.get(tagId);
  }

  public getTagDefByTopic(topic: string): ElectricTagDef | undefined {
    const id = this.topicToId.get(topic);
    return id ? this.defs.get(id) : undefined;
  }

  public listTags(): ElectricTagDef[] {
    return Array.from(this.defs.values());
  }

  public subscribeAll(listener: TagChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public subscribeTag(tagId: string, listener: TagChangeListener): () => void {
    let set = this.tagListeners.get(tagId);
    if (!set) {
      set = new Set();
      this.tagListeners.set(tagId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  /**
   * Updates a tag value with VQT metadata and optional deadband filtering.
   * Returns true if the update was published (passed deadband or quality changed).
   */
  public updateTag(tagId: string, rawValue: number | boolean | string, options?: TagWriteOptions): boolean {
    const def = this.defs.get(tagId);
    if (!def) {
      throw new Error(`Unknown UNS tagId '${tagId}'`);
    }

    const timestampMs = options?.timestampMs ?? Date.now();
    const quality: QualityCode = options?.quality ?? "GOOD";

    let finalValue = rawValue;
    if (options?.applyScaling && typeof rawValue === "number") {
      const scale = def.scale ?? 1.0;
      const offset = def.offset ?? 0.0;
      finalValue = rawValue * scale + offset;
    }

    const nextVqt: VqtValue = {
      value: finalValue,
      quality,
      timestampMs,
      ...(options?.source !== undefined ? { source: options.source } : {}),
    };

    const prev = this.values.get(tagId);
    if (
      !options?.bypassDeadband &&
      prev &&
      prev.quality === quality &&
      !this.exceedsDeadband(def, prev.value, finalValue)
    ) {
      return false;
    }

    this.values.set(tagId, nextVqt);

    if (!this.forcedValues.has(tagId)) {
      this.emitChange(tagId, nextVqt, def);
    }
    return true;
  }

  /**
   * Forces a tag to an operator-specified override value (`quality = "FORCED"`).
   */
  public forceTag(tagId: string, value: number | boolean | string, operatorId: string): void {
    const def = this.defs.get(tagId);
    if (!def) {
      throw new Error(`Unknown UNS tagId '${tagId}'`);
    }
    const forced: VqtValue = {
      value,
      quality: "FORCED",
      timestampMs: Date.now(),
      source: `force:${operatorId}`,
    };
    this.forcedValues.set(tagId, forced);
    this.emitChange(tagId, forced, def);
  }

  public releaseForce(tagId: string): void {
    const def = this.defs.get(tagId);
    if (!def) return;
    this.forcedValues.delete(tagId);
    const live = this.values.get(tagId);
    if (live) {
      this.emitChange(tagId, live, def);
    }
  }

  /**
   * Marks all tags belonging to an IED or source prefix as BAD_COMM_FAILURE.
   */
  public markIedCommFailure(iedName: string, timestampMs = Date.now()): number {
    let count = 0;
    for (const def of this.defs.values()) {
      if (def.address.ied === iedName) {
        const cur = this.values.get(def.tagId);
        const next: VqtValue = {
          value: cur ? cur.value : 0,
          quality: "BAD_COMM_FAILURE",
          timestampMs,
          source: `comm-watchdog:${iedName}`,
        };
        this.values.set(def.tagId, next);
        if (!this.forcedValues.has(def.tagId)) {
          this.emitChange(def.tagId, next, def);
        }
        count++;
      }
    }
    return count;
  }

  public readTag(tagId: string): VqtValue | undefined {
    return this.forcedValues.get(tagId) ?? this.values.get(tagId);
  }

  public snapshotAll(): Record<string, VqtValue> {
    const out: Record<string, VqtValue> = {};
    for (const tagId of this.defs.keys()) {
      const v = this.readTag(tagId);
      if (v) out[tagId] = v;
    }
    return out;
  }

  private exceedsDeadband(
    def: ElectricTagDef,
    prev: number | boolean | string,
    next: number | boolean | string,
  ): boolean {
    if (typeof prev !== "number" || typeof next !== "number") {
      return prev !== next;
    }
    const diff = Math.abs(next - prev);
    if (def.deadbandAbs !== undefined && def.deadbandAbs > 0) {
      return diff >= def.deadbandAbs;
    }
    if (def.deadbandPct !== undefined && def.deadbandPct > 0) {
      const span =
        def.maxValue !== undefined && def.minValue !== undefined && def.maxValue > def.minValue
          ? def.maxValue - def.minValue
          : Math.max(1, Math.abs(prev));
      return (diff / span) * 100 >= def.deadbandPct;
    }
    return diff > 0;
  }

  private emitChange(tagId: string, vqt: VqtValue, def: ElectricTagDef): void {
    for (const cb of this.listeners) cb(tagId, vqt, def);
    const perTag = this.tagListeners.get(tagId);
    if (perTag) {
      for (const cb of perTag) cb(tagId, vqt, def);
    }
  }
}
