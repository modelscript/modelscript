// SPDX-License-Identifier: AGPL-3.0-or-later
// Typed share-nothing worker pool (`WorkerPool<Req, Resp>`, `Isolation`).
// Each worker thread owns an isolated detached `Region` pool swapped in around request execution.
// Automatically falls back to `Isolation.Local` when threading is unavailable (WASI / single-core MCU).
import { Vector } from "@modelscript/std/coll/vector";
import { Closeable } from "@modelscript/std/core/closeable";
import { Send, Sync } from "@modelscript/std/core/ops";
import { regionCreateDetached, regionDestroyDetached, regionSwapCurrent } from "@modelscript/std/mem/region";
import { ChildProcess, Command } from "@modelscript/std/sys/process";
import { String } from "@modelscript/std/text/string";
import { Atomic } from "./atomic";
import { Channel, RecvStatus } from "./channel";
import { Future, Promise } from "./future";
import { TaskRunner, spawnTaskRunner } from "./scope";

export enum Isolation {
  Auto = 0,
  Local = 1,
  Thread = 2,
  Process = 3,
}

function invokeWorkerHandler<Req, Resp>(handler: (Req) => Resp, req: Req): Resp {
  return handler(req);
}

class WorkerRequest<Req, Resp> implements Send {
  req: Req;
  promise: Promise<Resp>;

  constructor(req: Req, promise: Promise<Resp>) {
    this.req = req;
    this.promise = promise;
  }
}

class WorkerLoop<Req, Resp> extends TaskRunner implements Send {
  queue: Channel<WorkerRequest<Req, Resp>>;
  handler: (Req) => Resp;
  completed: Atomic<i64>;

  constructor(queue: Channel<WorkerRequest<Req, Resp>>, handler: (Req) => Resp, completed: Atomic<i64>) {
    this.queue = queue;
    this.handler = handler;
    this.completed = completed;
  }

  override run(): void {
    let pool = regionCreateDetached();
    let running = true;
    while (running) {
      let msg = this.queue.receive();
      switch (msg) {
        Ok(item) => {
          let prev = regionSwapCurrent(pool);
          let resp = invokeWorkerHandler<Req, Resp>(this.handler, item.req);
          regionSwapCurrent(prev);
          item.promise.resolve(resp);
          this.completed.fetchAdd(1);
        }
        Closed => {
          running = false;
        }
        Empty => {}
      }
    }
    regionDestroyDetached(pool);
  }
}

export class WorkerPool<Req, Resp> implements Closeable, Send, Sync {
  private handler: (Req) => Resp;
  private queue: Channel<WorkerRequest<Req, Resp>>;
  private tids: Vector<i32>;
  private completed: Atomic<i64>;
  private mode: Isolation;
  private closed: bool;

  constructor(handler: (Req) => Resp, workers: i32 = 4, isolation: Isolation = Isolation.Auto) {
    this.handler = handler;
    this.tids = new Vector<i32>(workers if workers > 0 else 1);
    this.completed = new Atomic<i64>(0);
    this.closed = false;

    if (isolation == Isolation.Local || workers <= 0) {
      this.queue = new Channel<WorkerRequest<Req, Resp>>(0);
      this.mode = Isolation.Local;
      return;
    }

    let cap: isize = (workers as isize) * 4;
    if (cap < 4) cap = 4;
    this.queue = Channel<WorkerRequest<Req, Resp>>.bounded(cap);
    let started: i32 = 0;
    let i: i32 = 0;
    while (i < workers) {
      let loop = new WorkerLoop<Req, Resp>(this.queue, handler, this.completed);
      let tid = spawnTaskRunner(loop);
      if (tid > 0) {
        this.tids.push(tid);
        started += 1;
      }
      i += 1;
    }
    if (started == 0) {
      this.mode = Isolation.Local;
    } else if (isolation == Isolation.Process) {
      this.mode = Isolation.Thread;
    } else {
      this.mode = Isolation.Thread;
    }
  }

  callAsync(req: Req): Future<Resp> {
    let p = new Promise<Resp>();
    if (this.mode == Isolation.Local) {
      let resp = invokeWorkerHandler<Req, Resp>(this.handler, req);
      this.completed.fetchAdd(1);
      p.resolve(resp);
      return p.future();
    }
    let item = new WorkerRequest<Req, Resp>(req, p);
    let sent = this.queue.send(item);
    if (!sent) {
      p.cancel();
    }
    return p.future();
  }

  call(req: Req): Resp {
    return this.callAsync(req).blockOn();
  }

  activeWorkers(): i32 {
    return this.tids.len as i32;
  }

  completedCount(): i64 {
    return this.completed.load();
  }

  isolationMode(): Isolation {
    return this.mode;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue.close();
    let i: isize = 0;
    while (i < this.tids.len) {
      let tid = this.tids.getUnchecked(i);
      if (tid > 0) {
        let _ = threadJoin(tid);
      }
      i += 1;
    }
    this.tids.clear();
  }
}

// OS process-isolated worker pool with automatic crash supervision and respawn.
export class ProcessWorkerPool implements Closeable {
  private program: String;
  private workers: Vector<ChildProcess>;
  private roundRobin: i32;
  private completed: Atomic<i64>;
  private restarts: Atomic<i64>;
  private maxRestarts: i32;
  private closed: bool;

  constructor(program: String, count: i32 = 2, maxRestarts: i32 = 4) {
    let n = count if count > 0 else 1;
    this.program = program;
    this.workers = new Vector<ChildProcess>(n as isize);
    this.roundRobin = 0;
    this.completed = new Atomic<i64>(0);
    this.restarts = new Atomic<i64>(0);
    this.maxRestarts = maxRestarts if maxRestarts >= 0 else 0;
    this.closed = false;
    let i: i32 = 0;
    while (i < n) {
      let cmd = new Command(program);
      let child = cmd.spawnPiped() catch (e) {
        let _ek = e.kind;
        i += 1;
        continue;
      };
      this.workers.push(child);
      i += 1;
    }
  }

  private respawnWorker(idx: i32): bool {
    if ((this.restarts.load() as i32) >= this.maxRestarts) return false;
    let oldChild = this.workers.getUnchecked(idx as isize);
    let _ = oldChild.kill(9);
    oldChild.close();
    let cmd = new Command(this.program);
    let fresh = cmd.spawnPiped() catch (e) {
      let _ek = e.kind;
      return false;
    };
    this.workers.setUnchecked(idx as isize, fresh);
    this.restarts.fetchAdd(1);
    return true;
  }

  callLine(line: String): String {
    let n = this.workers.len as i32;
    if (this.closed || n <= 0) return "";
    let idx = this.roundRobin % n;
    this.roundRobin = (idx + 1) % n;

    let attempt: i32 = 0;
    while (attempt < 2) {
      let child = this.workers.getUnchecked(idx as isize);
      let status = child.tryWait();
      if (status != null) {
        if (!this.respawnWorker(idx)) return "";
        attempt += 1;
        continue;
      }
      let nw = child.writeStdin(line);
      if (nw == (line.len as i32)) {
        let resp = child.readStdoutLine();
        if (resp.len > 0) {
          this.completed.fetchAdd(1);
          return resp;
        }
      }
      if (!this.respawnWorker(idx)) return "";
      attempt += 1;
    }
    return "";
  }

  simulateCrash(idx: i32): i32 {
    if (idx < 0 || (idx as isize) >= this.workers.len) return -1;
    let child = this.workers.getUnchecked(idx as isize);
    let kr = child.kill(9);
    let _ = child.wait();
    return kr;
  }

  activeWorkers(): i32 {
    return this.workers.len as i32;
  }

  completedCount(): i64 {
    return this.completed.load();
  }

  restartCount(): i64 {
    return this.restarts.load();
  }

  isolationMode(): Isolation {
    return Isolation.Process;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    let i: isize = 0;
    while (i < this.workers.len) {
      let child = this.workers.getUnchecked(i);
      child.closeStdin();
      let _ = child.kill(15);
      child.close();
      i += 1;
    }
    this.workers.clear();
  }
}
