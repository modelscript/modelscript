// SPDX-License-Identifier: AGPL-3.0-or-later
// Discrete-Event Simulation (DES) Kernel: Priority Event Queue & Seize/Release Resources.
import { stdAlloc } from "../../alloc/arena";

export newtype DesEntityId = i32;

export enum DesStatus {
  Ok = 0,
  QueueFull = 1,
  Empty = 2
}

export enum DesEventKind {
  Arrival = 0,
  Departure = 1,
  Timeout = 2,
  Custom = 3
}

export struct DesEvent {
  time: f64;
  kind: i32;
  entityId: i32;
  payload: i32;
}

export struct DesScheduler {
  now: f64;
  count: i32;
  cap: i32;
  eventsPtr: usize;
}

export struct DesResource {
  capacity: i32;
  inUse: i32;
  waitHead: i32;
  waitTail: i32;
  waitCap: i32;
  waitQueuePtr: usize;

  create(capacity: i32, queueCap: i32): ptr<DesResource> {
    return desResourceNew(capacity, queueCap) as ptr<DesResource>;
  }

  seize(entityId: DesEntityId): bool {
    return desSeize(this as usize, entityId as i32);
  }

  release(): DesEntityId {
    return desRelease(this as usize) as DesEntityId;
  }

  available(): i32 {
    return this.capacity - this.inUse;
  }
}

// SoA Priority Event Queue for high-throughput Discrete-Event Simulation
export struct DesEngine {
  now: f64;
  count: i32;
  cap: i32;
  lastStatus: DesStatus;
  evTime: ptr<f64>;
  evKind: ptr<i32>;
  evEntity: ptr<i32>;
  evPayload: ptr<i32>;

  create(cap: i32): ptr<DesEngine> {
    let c: i32 = cap if cap > 0 else 64;
    let e: ptr<DesEngine> = stdAlloc(sizeof(DesEngine) as i32) as ptr<DesEngine>;
    e.now = 0.0;
    e.count = 0;
    e.cap = c;
    e.lastStatus = DesStatus.Ok;
    e.evTime = stdAlloc(c * 8) as ptr<f64>;
    e.evKind = stdAlloc(c * 4) as ptr<i32>;
    e.evEntity = stdAlloc(c * 4) as ptr<i32>;
    e.evPayload = stdAlloc(c * 4) as ptr<i32>;
    return e;
  }

  reset(): void {
    this.now = 0.0;
    this.count = 0;
    this.lastStatus = DesStatus.Ok;
  }

  schedule(
    delay: f64,
    kind: DesEventKind,
    entityId: DesEntityId,
    payload: i32
  ): DesStatus {
    return desEngineScheduleKernel(this, delay, kind as i32, entityId as i32, payload);
  }

  popNext(outEv: ptr<DesEvent>): bool {
    return desEnginePopKernel(this, outEv);
  }

  currentTime(): f64 {
    return this.now;
  }

  pendingCount(): i32 {
    return this.count;
  }

  status(): DesStatus {
    return this.lastStatus;
  }
}

@no_gc
function desEngineSwapKernel(e: ptr<DesEngine>, i: i32, j: i32): void {
  let t: f64 = e.evTime[i];
  let k: i32 = e.evKind[i];
  let ent: i32 = e.evEntity[i];
  let p: i32 = e.evPayload[i];
  e.evTime[i] = e.evTime[j];
  e.evKind[i] = e.evKind[j];
  e.evEntity[i] = e.evEntity[j];
  e.evPayload[i] = e.evPayload[j];
  e.evTime[j] = t;
  e.evKind[j] = k;
  e.evEntity[j] = ent;
  e.evPayload[j] = p;
}

@no_gc
export function desEngineScheduleKernel(
  e: ptr<DesEngine>,
  delay: f64,
  kind: i32,
  entityId: i32,
  payload: i32
): DesStatus {
  if (e.count >= e.cap) {
    e.lastStatus = DesStatus.QueueFull;
    return DesStatus.QueueFull;
  }
  let idx: i32 = e.count;
  e.evTime[idx] = e.now + (delay if delay > 0.0 else 0.0);
  e.evKind[idx] = kind;
  e.evEntity[idx] = entityId;
  e.evPayload[idx] = payload;
  e.count += 1;
  while (idx > 0) {
    let parent: i32 = (idx - 1) >> 1;
    if (e.evTime[parent] <= e.evTime[idx]) break;
    desEngineSwapKernel(e, idx, parent);
    idx = parent;
  }
  e.lastStatus = DesStatus.Ok;
  return DesStatus.Ok;
}

@no_gc
export function desEnginePopKernel(e: ptr<DesEngine>, outEv: ptr<DesEvent>): bool {
  if (e.count <= 0) {
    e.lastStatus = DesStatus.Empty;
    return false;
  }
  if ((outEv as usize) != 0) {
    outEv.time = e.evTime[0];
    outEv.kind = e.evKind[0];
    outEv.entityId = e.evEntity[0];
    outEv.payload = e.evPayload[0];
  }
  e.now = e.evTime[0];
  e.count -= 1;
  if (e.count > 0) {
    desEngineSwapKernel(e, 0, e.count);
    let idx: i32 = 0;
    while (true) {
      let l: i32 = idx * 2 + 1;
      let r: i32 = l + 1;
      let sm: i32 = idx;
      if (l < e.count && e.evTime[l] < e.evTime[sm]) sm = l;
      if (r < e.count && e.evTime[r] < e.evTime[sm]) sm = r;
      if (sm == idx) break;
      desEngineSwapKernel(e, idx, sm);
      idx = sm;
    }
  }
  e.lastStatus = DesStatus.Ok;
  return true;
}

@unsafe
export function desNew(cap: i32): usize {
  let sPtr: usize = stdAlloc(sizeof(DesScheduler) as i32);
  let s: DesScheduler = (sPtr as DesScheduler);
  s.now = 0.0;
  s.count = 0;
  s.cap = cap if cap > 0 else 64;
  s.eventsPtr = stdAlloc(s.cap * (sizeof(DesEvent) as i32));
  return sPtr;
}

@unsafe
function desSwap(ptr: usize, i: i32, j: i32): void {
  let stride: usize = sizeof(DesEvent) as usize;
  let a: DesEvent = ((ptr + ((i as usize) * stride)) as DesEvent);
  let b: DesEvent = ((ptr + ((j as usize) * stride)) as DesEvent);
  let t: f64 = a.time; let k: i32 = a.kind; let e: i32 = a.entityId; let p: i32 = a.payload;
  a.time = b.time; a.kind = b.kind; a.entityId = b.entityId; a.payload = b.payload;
  b.time = t; b.kind = k; b.entityId = e; b.payload = p;
}

@unsafe
export function desSchedule(sPtr: usize, delay: f64, kind: i32, entityId: i32, payload: i32): bool {
  let s: DesScheduler = (sPtr as DesScheduler);
  if (s.count >= s.cap) return false;
  let idx: i32 = s.count;
  let ev: DesEvent = ((s.eventsPtr + ((idx as usize) * (sizeof(DesEvent) as usize))) as DesEvent);
  ev.time = s.now + (delay if delay > 0.0 else 0.0);
  ev.kind = kind;
  ev.entityId = entityId;
  ev.payload = payload;
  s.count += 1;
  while (idx > 0) {
    let parent: i32 = (idx - 1) >> 1;
    let pe: DesEvent = ((s.eventsPtr + ((parent as usize) * (sizeof(DesEvent) as usize))) as DesEvent);
    let ce: DesEvent = ((s.eventsPtr + ((idx as usize) * (sizeof(DesEvent) as usize))) as DesEvent);
    if (pe.time <= ce.time) break;
    desSwap(s.eventsPtr, idx, parent);
    idx = parent;
  }
  return true;
}

@unsafe
export function desPopNext(sPtr: usize, outEvPtr: usize): bool {
  let s: DesScheduler = (sPtr as DesScheduler);
  if (s.count <= 0) return false;
  let top: DesEvent = (s.eventsPtr as DesEvent);
  let outEv: DesEvent = (outEvPtr as DesEvent);
  outEv.time = top.time;
  outEv.kind = top.kind;
  outEv.entityId = top.entityId;
  outEv.payload = top.payload;
  s.now = top.time;
  s.count -= 1;
  if (s.count > 0) {
    desSwap(s.eventsPtr, 0, s.count);
    let idx: i32 = 0;
    while (true) {
      let l: i32 = idx * 2 + 1;
      let r: i32 = l + 1;
      let sm: i32 = idx;
      if (l < s.count) {
        let el: DesEvent = ((s.eventsPtr + ((l as usize) * (sizeof(DesEvent) as usize))) as DesEvent);
        let es: DesEvent = ((s.eventsPtr + ((sm as usize) * (sizeof(DesEvent) as usize))) as DesEvent);
        if (el.time < es.time) sm = l;
      }
      if (r < s.count) {
        let er: DesEvent = ((s.eventsPtr + ((r as usize) * (sizeof(DesEvent) as usize))) as DesEvent);
        let es2: DesEvent = ((s.eventsPtr + ((sm as usize) * (sizeof(DesEvent) as usize))) as DesEvent);
        if (er.time < es2.time) sm = r;
      }
      if (sm == idx) break;
      desSwap(s.eventsPtr, idx, sm);
      idx = sm;
    }
  }
  return true;
}

@unsafe
export function desResourceNew(capacity: i32, queueCap: i32): usize {
  let rPtr: usize = stdAlloc(sizeof(DesResource) as i32);
  let r: DesResource = (rPtr as DesResource);
  r.capacity = capacity if capacity > 0 else 1;
  r.inUse = 0;
  r.waitHead = 0;
  r.waitTail = 0;
  r.waitCap = queueCap if queueCap > 0 else 64;
  r.waitQueuePtr = stdAlloc(r.waitCap * 4);
  return rPtr;
}

@unsafe
export function desSeize(rPtr: usize, entityId: i32): bool {
  let r: DesResource = (rPtr as DesResource);
  if (r.inUse < r.capacity) {
    r.inUse += 1;
    return true;
  }
  let nextTail: i32 = (r.waitTail + 1) % r.waitCap;
  if (nextTail != r.waitHead) {
    store<i32>(r.waitQueuePtr + ((r.waitTail * 4) as usize), entityId);
    r.waitTail = nextTail;
  }
  return false;
}

@unsafe
export function desRelease(rPtr: usize): i32 {
  let r: DesResource = (rPtr as DesResource);
  if (r.waitHead != r.waitTail) {
    let woken: i32 = load<i32>(r.waitQueuePtr + ((r.waitHead * 4) as usize));
    r.waitHead = (r.waitHead + 1) % r.waitCap;
    return woken;
  }
  if (r.inUse > 0) r.inUse -= 1;
  return -1;
}
