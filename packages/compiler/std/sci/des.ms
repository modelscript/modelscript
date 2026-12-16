// SPDX-License-Identifier: AGPL-3.0-or-later
// Discrete-Event Simulation (DES) Kernel: Priority Event Queue & Seize/Release Resources.
import { stdAlloc } from "../alloc/arena";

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

  fn create(capacity: i32, queueCap: i32): ptr<DesResource> {
    return desResourceNew(capacity, queueCap) as ptr<DesResource>;
  }

  fn seize(self: ptr<DesResource>, entityId: DesEntityId): bool {
    return desSeize(self as usize, entityId as i32);
  }

  fn release(self: ptr<DesResource>): DesEntityId {
    return desRelease(self as usize) as DesEntityId;
  }

  fn available(self: ptr<DesResource>): i32 {
    return self.capacity - self.inUse;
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

  fn create(cap: i32): ptr<DesEngine> {
    let c: i32 = cap > 0 ? cap : 64;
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

  fn reset(self: ptr<DesEngine>): void {
    self.now = 0.0;
    self.count = 0;
    self.lastStatus = DesStatus.Ok;
  }

  fn schedule(
    self: ptr<DesEngine>,
    delay: f64,
    kind: DesEventKind,
    entityId: DesEntityId,
    payload: i32
  ): DesStatus {
    return desEngineScheduleKernel(self, delay, kind as i32, entityId as i32, payload);
  }

  fn popNext(self: ptr<DesEngine>, outEv: ptr<DesEvent>): bool {
    return desEnginePopKernel(self, outEv);
  }

  fn currentTime(self: ptr<DesEngine>): f64 {
    return self.now;
  }

  fn pendingCount(self: ptr<DesEngine>): i32 {
    return self.count;
  }

  fn status(self: ptr<DesEngine>): DesStatus {
    return self.lastStatus;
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
export fn desEngineScheduleKernel(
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
  e.evTime[idx] = e.now + (delay > 0.0 ? delay : 0.0);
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
export fn desEnginePopKernel(e: ptr<DesEngine>, outEv: ptr<DesEvent>): bool {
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
export fn desNew(cap: i32): usize {
  let sPtr: usize = stdAlloc(sizeof(DesScheduler) as i32);
  let s: DesScheduler = changetype<DesScheduler>(sPtr);
  s.now = 0.0;
  s.count = 0;
  s.cap = cap > 0 ? cap : 64;
  s.eventsPtr = stdAlloc(s.cap * (sizeof(DesEvent) as i32));
  return sPtr;
}

@unsafe
fn desSwap(ptr: usize, i: i32, j: i32): void {
  let stride: usize = sizeof(DesEvent) as usize;
  let a: DesEvent = changetype<DesEvent>(ptr + ((i as usize) * stride));
  let b: DesEvent = changetype<DesEvent>(ptr + ((j as usize) * stride));
  let t: f64 = a.time; let k: i32 = a.kind; let e: i32 = a.entityId; let p: i32 = a.payload;
  a.time = b.time; a.kind = b.kind; a.entityId = b.entityId; a.payload = b.payload;
  b.time = t; b.kind = k; b.entityId = e; b.payload = p;
}

@unsafe
export fn desSchedule(sPtr: usize, delay: f64, kind: i32, entityId: i32, payload: i32): bool {
  let s: DesScheduler = changetype<DesScheduler>(sPtr);
  if (s.count >= s.cap) return false;
  let idx: i32 = s.count;
  let ev: DesEvent = changetype<DesEvent>(s.eventsPtr + ((idx as usize) * (sizeof(DesEvent) as usize)));
  ev.time = s.now + (delay > 0.0 ? delay : 0.0);
  ev.kind = kind;
  ev.entityId = entityId;
  ev.payload = payload;
  s.count += 1;
  while (idx > 0) {
    let parent: i32 = (idx - 1) >> 1;
    let pe: DesEvent = changetype<DesEvent>(s.eventsPtr + ((parent as usize) * (sizeof(DesEvent) as usize)));
    let ce: DesEvent = changetype<DesEvent>(s.eventsPtr + ((idx as usize) * (sizeof(DesEvent) as usize)));
    if (pe.time <= ce.time) break;
    desSwap(s.eventsPtr, idx, parent);
    idx = parent;
  }
  return true;
}

@unsafe
export fn desPopNext(sPtr: usize, outEvPtr: usize): bool {
  let s: DesScheduler = changetype<DesScheduler>(sPtr);
  if (s.count <= 0) return false;
  let top: DesEvent = changetype<DesEvent>(s.eventsPtr);
  let outEv: DesEvent = changetype<DesEvent>(outEvPtr);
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
        let el: DesEvent = changetype<DesEvent>(s.eventsPtr + ((l as usize) * (sizeof(DesEvent) as usize)));
        let es: DesEvent = changetype<DesEvent>(s.eventsPtr + ((sm as usize) * (sizeof(DesEvent) as usize)));
        if (el.time < es.time) sm = l;
      }
      if (r < s.count) {
        let er: DesEvent = changetype<DesEvent>(s.eventsPtr + ((r as usize) * (sizeof(DesEvent) as usize)));
        let es2: DesEvent = changetype<DesEvent>(s.eventsPtr + ((sm as usize) * (sizeof(DesEvent) as usize)));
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
export fn desResourceNew(capacity: i32, queueCap: i32): usize {
  let rPtr: usize = stdAlloc(sizeof(DesResource) as i32);
  let r: DesResource = changetype<DesResource>(rPtr);
  r.capacity = capacity > 0 ? capacity : 1;
  r.inUse = 0;
  r.waitHead = 0;
  r.waitTail = 0;
  r.waitCap = queueCap > 0 ? queueCap : 64;
  r.waitQueuePtr = stdAlloc(r.waitCap * 4);
  return rPtr;
}

@unsafe
export fn desSeize(rPtr: usize, entityId: i32): bool {
  let r: DesResource = changetype<DesResource>(rPtr);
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
export fn desRelease(rPtr: usize): i32 {
  let r: DesResource = changetype<DesResource>(rPtr);
  if (r.waitHead != r.waitTail) {
    let woken: i32 = load<i32>(r.waitQueuePtr + ((r.waitHead * 4) as usize));
    r.waitHead = (r.waitHead + 1) % r.waitCap;
    return woken;
  }
  if (r.inUse > 0) r.inUse -= 1;
  return -1;
}
