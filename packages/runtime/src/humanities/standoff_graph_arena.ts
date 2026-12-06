// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Zero-GC Standoff Graph Arena.
 *
 * Struct-of-Arrays (SoA) typed-array arena (`Int32Array` / `Uint32Array`) for
 * multi-layer overlapping standoff annotations, solving XML overlapping-hierarchy
 * limitations across TEI, TAGML, CoNLL-U, and IIIF corpora.
 */

export interface StandoffSpanRecord {
  id: number;
  layerId: number;
  kindId: number;
  startOffset: number;
  endOffset: number;
  parentSpanId: number;
}

export interface StandoffEdgeRecord {
  id: number;
  kindId: number;
  sourceSpanId: number;
  targetSpanId: number;
  label?: string | undefined;
}

export interface StandoffArenaStats {
  spanCount: number;
  edgeCount: number;
  spanCapacity: number;
  edgeCapacity: number;
  layerCount: number;
  kindCount: number;
  textLength: number;
  byteLength: number;
}

const DEFAULT_SPAN_CAPACITY = 256;
const DEFAULT_EDGE_CAPACITY = 256;

export class StandoffGraphArena {
  private text = "";

  private layerNameToId = new Map<string, number>();
  private layerNames: string[] = [];

  private kindNameToId = new Map<string, number>();
  private kindNames: string[] = [];

  private labelToId = new Map<string, number>();
  private labels: string[] = [];

  private spanCount = 0;
  private spanCapacity: number;
  private spanLayerIds!: Uint32Array;
  private spanKindIds!: Uint32Array;
  private spanStarts!: Int32Array;
  private spanEnds!: Int32Array;
  private spanParents!: Int32Array;
  private spanFirstOutEdge!: Int32Array;

  private edgeCount = 0;
  private edgeCapacity: number;
  private edgeKindIds!: Uint32Array;
  private edgeSourceSpans!: Int32Array;
  private edgeTargetSpans!: Int32Array;
  private edgeLabelIds!: Int32Array;
  private edgeNextOut!: Int32Array;

  constructor(initialSpanCapacity = DEFAULT_SPAN_CAPACITY, initialEdgeCapacity = DEFAULT_EDGE_CAPACITY) {
    if (!Number.isInteger(initialSpanCapacity) || initialSpanCapacity <= 0) {
      throw new RangeError(`Invalid initialSpanCapacity: ${initialSpanCapacity}`);
    }
    if (!Number.isInteger(initialEdgeCapacity) || initialEdgeCapacity <= 0) {
      throw new RangeError(`Invalid initialEdgeCapacity: ${initialEdgeCapacity}`);
    }
    this.spanCapacity = initialSpanCapacity;
    this.edgeCapacity = initialEdgeCapacity;
    this.allocateSpanArrays(this.spanCapacity);
    this.allocateEdgeArrays(this.edgeCapacity);
  }

  private allocateSpanArrays(capacity: number): void {
    this.spanLayerIds = new Uint32Array(capacity);
    this.spanKindIds = new Uint32Array(capacity);
    this.spanStarts = new Int32Array(capacity);
    this.spanEnds = new Int32Array(capacity);
    this.spanParents = new Int32Array(capacity);
    this.spanParents.fill(-1);
    this.spanFirstOutEdge = new Int32Array(capacity);
    this.spanFirstOutEdge.fill(-1);
  }

  private allocateEdgeArrays(capacity: number): void {
    this.edgeKindIds = new Uint32Array(capacity);
    this.edgeSourceSpans = new Int32Array(capacity);
    this.edgeTargetSpans = new Int32Array(capacity);
    this.edgeLabelIds = new Int32Array(capacity);
    this.edgeLabelIds.fill(-1);
    this.edgeNextOut = new Int32Array(capacity);
    this.edgeNextOut.fill(-1);
  }

  private growSpanCapacity(): void {
    const newCap = this.spanCapacity * 2;
    const nextLayerIds = new Uint32Array(newCap);
    const nextKindIds = new Uint32Array(newCap);
    const nextStarts = new Int32Array(newCap);
    const nextEnds = new Int32Array(newCap);
    const nextParents = new Int32Array(newCap);
    const nextFirstOutEdge = new Int32Array(newCap);

    nextLayerIds.set(this.spanLayerIds);
    nextKindIds.set(this.spanKindIds);
    nextStarts.set(this.spanStarts);
    nextEnds.set(this.spanEnds);
    nextParents.set(this.spanParents);
    nextParents.fill(-1, this.spanCapacity);
    nextFirstOutEdge.set(this.spanFirstOutEdge);
    nextFirstOutEdge.fill(-1, this.spanCapacity);

    this.spanLayerIds = nextLayerIds;
    this.spanKindIds = nextKindIds;
    this.spanStarts = nextStarts;
    this.spanEnds = nextEnds;
    this.spanParents = nextParents;
    this.spanFirstOutEdge = nextFirstOutEdge;
    this.spanCapacity = newCap;
  }

  private growEdgeCapacity(): void {
    const newCap = this.edgeCapacity * 2;
    const nextKindIds = new Uint32Array(newCap);
    const nextSourceSpans = new Int32Array(newCap);
    const nextTargetSpans = new Int32Array(newCap);
    const nextLabelIds = new Int32Array(newCap);
    const nextOut = new Int32Array(newCap);

    nextKindIds.set(this.edgeKindIds);
    nextSourceSpans.set(this.edgeSourceSpans);
    nextTargetSpans.set(this.edgeTargetSpans);
    nextLabelIds.set(this.edgeLabelIds);
    nextLabelIds.fill(-1, this.edgeCapacity);
    nextOut.set(this.edgeNextOut);
    nextOut.fill(-1, this.edgeCapacity);

    this.edgeKindIds = nextKindIds;
    this.edgeSourceSpans = nextSourceSpans;
    this.edgeTargetSpans = nextTargetSpans;
    this.edgeLabelIds = nextLabelIds;
    this.edgeNextOut = nextOut;
    this.edgeCapacity = newCap;
  }

  public setText(text: string): void {
    this.text = text;
  }

  public getText(): string {
    return this.text;
  }

  public internLayer(name: string): number {
    const existing = this.layerNameToId.get(name);
    if (existing !== undefined) return existing;
    const id = this.layerNames.length;
    this.layerNames.push(name);
    this.layerNameToId.set(name, id);
    return id;
  }

  public internKind(name: string): number {
    const existing = this.kindNameToId.get(name);
    if (existing !== undefined) return existing;
    const id = this.kindNames.length;
    this.kindNames.push(name);
    this.kindNameToId.set(name, id);
    return id;
  }

  private internLabel(label: string): number {
    const existing = this.labelToId.get(label);
    if (existing !== undefined) return existing;
    const id = this.labels.length;
    this.labels.push(label);
    this.labelToId.set(label, id);
    return id;
  }

  public addSpan(layerId: number, kindId: number, startOffset: number, endOffset: number, parentSpanId = -1): number {
    if (!Number.isInteger(layerId) || layerId < 0) {
      throw new RangeError(`Invalid layerId: ${layerId}`);
    }
    if (!Number.isInteger(kindId) || kindId < 0) {
      throw new RangeError(`Invalid kindId: ${kindId}`);
    }
    if (!Number.isInteger(startOffset) || !Number.isInteger(endOffset) || startOffset < 0 || startOffset > endOffset) {
      throw new RangeError(`Invalid standoff span offsets [${startOffset}, ${endOffset}]: expected 0 <= start <= end`);
    }
    if (
      parentSpanId !== -1 &&
      (!Number.isInteger(parentSpanId) || parentSpanId < 0 || parentSpanId >= this.spanCount)
    ) {
      throw new RangeError(`Invalid parentSpanId: ${parentSpanId}`);
    }

    if (this.spanCount >= this.spanCapacity) {
      this.growSpanCapacity();
    }

    const id = this.spanCount++;
    this.spanLayerIds[id] = layerId;
    this.spanKindIds[id] = kindId;
    this.spanStarts[id] = startOffset;
    this.spanEnds[id] = endOffset;
    this.spanParents[id] = parentSpanId;
    this.spanFirstOutEdge[id] = -1;
    return id;
  }

  public addEdge(kindId: number, sourceSpanId: number, targetSpanId: number, label?: string): number {
    if (!Number.isInteger(kindId) || kindId < 0) {
      throw new RangeError(`Invalid kindId: ${kindId}`);
    }
    if (!Number.isInteger(sourceSpanId) || sourceSpanId < 0 || sourceSpanId >= this.spanCount) {
      throw new RangeError(`Invalid sourceSpanId: ${sourceSpanId}`);
    }
    if (!Number.isInteger(targetSpanId) || targetSpanId < 0 || targetSpanId >= this.spanCount) {
      throw new RangeError(`Invalid targetSpanId: ${targetSpanId}`);
    }

    if (this.edgeCount >= this.edgeCapacity) {
      this.growEdgeCapacity();
    }

    const id = this.edgeCount++;
    this.edgeKindIds[id] = kindId;
    this.edgeSourceSpans[id] = sourceSpanId;
    this.edgeTargetSpans[id] = targetSpanId;
    this.edgeLabelIds[id] = label !== undefined ? this.internLabel(label) : -1;

    // Prepend to intrusive outgoing edge list for sourceSpanId
    this.edgeNextOut[id] = this.spanFirstOutEdge[sourceSpanId]!;
    this.spanFirstOutEdge[sourceSpanId] = id;
    return id;
  }

  private readSpanRecord(id: number): StandoffSpanRecord {
    return {
      id,
      layerId: this.spanLayerIds[id]!,
      kindId: this.spanKindIds[id]!,
      startOffset: this.spanStarts[id]!,
      endOffset: this.spanEnds[id]!,
      parentSpanId: this.spanParents[id]!,
    };
  }

  private readEdgeRecord(id: number): StandoffEdgeRecord {
    const labelId = this.edgeLabelIds[id]!;
    return {
      id,
      kindId: this.edgeKindIds[id]!,
      sourceSpanId: this.edgeSourceSpans[id]!,
      targetSpanId: this.edgeTargetSpans[id]!,
      label: labelId >= 0 ? this.labels[labelId] : undefined,
    };
  }

  public getSpan(id: number): StandoffSpanRecord | null {
    if (!Number.isInteger(id) || id < 0 || id >= this.spanCount) {
      return null;
    }
    return this.readSpanRecord(id);
  }

  public queryOverlappingSpans(start: number, end: number, layerId?: number): StandoffSpanRecord[] {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) {
      throw new RangeError(`Invalid query range [${start}, ${end}]: expected 0 <= start <= end`);
    }
    const results: StandoffSpanRecord[] = [];
    for (let i = 0; i < this.spanCount; i++) {
      if (layerId !== undefined && this.spanLayerIds[i] !== layerId) {
        continue;
      }
      const s = this.spanStarts[i]!;
      const e = this.spanEnds[i]!;
      const overlaps =
        (s < end && start < e) || (s === e && start <= s && s <= end) || (start === end && s <= start && start <= e);
      if (overlaps) {
        results.push(this.readSpanRecord(i));
      }
    }
    return results;
  }

  public queryContainedSpans(start: number, end: number, layerId?: number): StandoffSpanRecord[] {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) {
      throw new RangeError(`Invalid query range [${start}, ${end}]: expected 0 <= start <= end`);
    }
    const results: StandoffSpanRecord[] = [];
    for (let i = 0; i < this.spanCount; i++) {
      if (layerId !== undefined && this.spanLayerIds[i] !== layerId) {
        continue;
      }
      const s = this.spanStarts[i]!;
      const e = this.spanEnds[i]!;
      if (s >= start && e <= end) {
        results.push(this.readSpanRecord(i));
      }
    }
    return results;
  }

  public getEdgesFrom(spanId: number): StandoffEdgeRecord[] {
    if (!Number.isInteger(spanId) || spanId < 0 || spanId >= this.spanCount) {
      return [];
    }
    const out: StandoffEdgeRecord[] = [];
    let edgeId = this.spanFirstOutEdge[spanId]!;
    while (edgeId !== -1) {
      out.push(this.readEdgeRecord(edgeId));
      edgeId = this.edgeNextOut[edgeId]!;
    }
    // Reverse so edges are returned in insertion order
    out.reverse();
    return out;
  }

  public stats(): StandoffArenaStats {
    const byteLength =
      this.spanLayerIds.byteLength +
      this.spanKindIds.byteLength +
      this.spanStarts.byteLength +
      this.spanEnds.byteLength +
      this.spanParents.byteLength +
      this.spanFirstOutEdge.byteLength +
      this.edgeKindIds.byteLength +
      this.edgeSourceSpans.byteLength +
      this.edgeTargetSpans.byteLength +
      this.edgeLabelIds.byteLength +
      this.edgeNextOut.byteLength;

    return {
      spanCount: this.spanCount,
      edgeCount: this.edgeCount,
      spanCapacity: this.spanCapacity,
      edgeCapacity: this.edgeCapacity,
      layerCount: this.layerNames.length,
      kindCount: this.kindNames.length,
      textLength: this.text.length,
      byteLength,
    };
  }

  public reset(): void {
    this.text = "";
    this.layerNameToId.clear();
    this.layerNames = [];
    this.kindNameToId.clear();
    this.kindNames = [];
    this.labelToId.clear();
    this.labels = [];
    this.spanCount = 0;
    this.edgeCount = 0;
    this.spanParents.fill(-1);
    this.spanFirstOutEdge.fill(-1);
    this.edgeLabelIds.fill(-1);
    this.edgeNextOut.fill(-1);
  }
}
