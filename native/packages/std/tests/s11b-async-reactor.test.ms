// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S11B tests: async Reactor, TimerQueue, sleepMs/sleepUntil, readiness interests, JoinAll, Race.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import {
  Executor,
  INTEREST_READ,
  INTEREST_WRITE,
  JoinAllState,
  RaceState,
  Reactor,
  TimerQueue,
  Waker,
  sleepMs,
  sleepUntil,
  spawnJoinAll,
  spawnRace,
  spawnSleep,
} from "@modelscript/std/sync";
import { monotonicNowMs, monotonicNowNs } from "@modelscript/std/sys/time";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

class LogTask {
  tag: i32;
  log: Vector<i32>;
  polls: i32;
  doneFlag: bool;

  constructor(tag: i32, log: Vector<i32>) {
    this.tag = tag;
    this.log = log;
    this.polls = 0;
    this.doneFlag = false;
  }
}

function pollLogTask(ctx: usize): bool {
  let t: LogTask;
  unsafe { t = ctx as LogTask; }
  t.polls += 1;
  t.log.push(t.tag);
  return t.doneFlag;
}

class CountdownTask {
  remaining: i32;
  polls: i32;

  constructor(ticks: i32) {
    this.remaining = ticks;
    this.polls = 0;
  }
}

function pollCountdownTask(ctx: usize): bool {
  let t: CountdownTask;
  unsafe { t = ctx as CountdownTask; }
  t.polls += 1;
  t.remaining -= 1;
  return t.remaining <= 0;
}

export function test_monotonic_helpers(): i32 {
  arenaInit(16);
  let t1 = monotonicNowNs();
  let t2 = monotonicNowNs();
  if (assertTrue(t2 >= t1) != 0) return 1;
  let m1 = monotonicNowMs();
  let m2 = monotonicNowMs();
  if (assertTrue(m2 >= m1) != 0) return 2;
  return 0;
}

export function test_executor_run_one(): i32 {
  arenaInit(16);
  let exec = new Executor();
  let c1 = new CountdownTask(2);
  let c2 = new CountdownTask(1);
  let id1 = exec.spawn(pollCountdownTask, c1 as usize);
  let id2 = exec.spawn(pollCountdownTask, c2 as usize);

  if (assertTrue(exec.hasReady()) != 0) return 1;
  if (assertEqual(exec.pendingCount(), 2 as isize) != 0) return 2;
  if (assertTrue(exec.runOne()) != 0) return 3;
  if (assertEqual(c1.polls, 1) != 0) return 4;
  if (assertEqual(c2.polls, 0) != 0) return 5;
  if (assertFalse(exec.isDone(id1)) != 0) return 6;

  if (assertTrue(exec.runOne()) != 0) return 7;
  if (assertTrue(exec.isDone(id2)) != 0) return 8;
  if (assertEqual(exec.pendingCount(), 1 as isize) != 0) return 9;

  if (assertTrue(exec.runOne()) != 0) return 10;
  if (assertTrue(exec.isDone(id1)) != 0) return 11;
  if (assertFalse(exec.hasReady()) != 0) return 12;
  if (assertFalse(exec.runOne()) != 0) return 13;
  return 0;
}

export function test_timer_queue_ordering_and_cancel(): i32 {
  arenaInit(16);
  let exec = new Executor();
  let timers = new TimerQueue();
  let log = new Vector<i32>(16);

  if (assertFalse(timers.hasPending()) != 0) return 1;
  if (assertEqual(timers.pendingCount(), 0 as isize) != 0) return 2;

  let t1 = new LogTask(1, log);
  let t2 = new LogTask(2, log);
  let t3 = new LogTask(3, log);
  let t4 = new LogTask(4, log);
  let t5 = new LogTask(5, log);

  let id1 = exec.spawnParked(pollLogTask, t1 as usize);
  let id2 = exec.spawnParked(pollLogTask, t2 as usize);
  let id3 = exec.spawnParked(pollLogTask, t3 as usize);
  let id4 = exec.spawnParked(pollLogTask, t4 as usize);
  let id5 = exec.spawnParked(pollLogTask, t5 as usize);

  // Initial poll parks all five tasks.
  if (assertEqual(exec.runUntilIdle(), 5 as isize) != 0) return 3;
  log.len = 0;

  // Schedule out of order, including same deadline (200) for FIFO tie-break.
  let tm3 = timers.scheduleAt(300 as u64, exec.waker(id3));
  let tm1 = timers.scheduleAt(100 as u64, exec.waker(id1));
  let tm2 = timers.scheduleAt(200 as u64, exec.waker(id2));
  let tm5 = timers.scheduleAt(200 as u64, exec.waker(id5));
  let tm4 = timers.scheduleAt(50 as u64, exec.waker(id4));

  if (assertTrue(timers.hasPending()) != 0) return 4;
  if (assertEqual(timers.pendingCount(), 5 as isize) != 0) return 5;
  if (assertEqual(timers.nextDeadlineNs() as i64, 50 as i64) != 0) return 6;

  // Cancel the earliest timer (50) and one middle timer (300).
  timers.cancel(tm4);
  timers.cancel(tm4); // double cancel is safe no-op
  timers.cancel(tm3);
  if (assertEqual(timers.pendingCount(), 3 as isize) != 0) return 7;
  if (assertEqual(timers.nextDeadlineNs() as i64, 100 as i64) != 0) return 8;

  // Before deadline 100: nothing fires.
  if (assertEqual(timers.pollExpired(99 as u64), 0) != 0) return 9;
  if (assertEqual(timers.pendingCount(), 3 as isize) != 0) return 10;

  // At deadline 100: only task 1 fires.
  t1.doneFlag = true;
  if (assertEqual(timers.pollExpired(100 as u64), 1) != 0) return 11;
  timers.cancel(tm1); // cancelling already-fired timer is safe no-op
  if (assertEqual(timers.pendingCount(), 2 as isize) != 0) return 12;
  if (assertEqual(timers.nextDeadlineNs() as i64, 200 as i64) != 0) return 13;

  exec.runUntilIdle();
  if (assertEqual(log.len, 1 as isize) != 0) return 14;
  if (assertEqual(log.get(0), 1) != 0) return 15;
  if (assertTrue(exec.isDone(id1)) != 0) return 16;

  // At deadline 250: task 2 and task 5 fire in FIFO order (tm2 before tm5).
  t2.doneFlag = true;
  t5.doneFlag = true;
  if (assertEqual(timers.pollExpired(250 as u64), 2) != 0) return 17;
  if (assertFalse(timers.hasPending()) != 0) return 18;
  if (assertEqual(timers.pendingCount(), 0 as isize) != 0) return 19;

  exec.runUntilIdle();
  if (assertEqual(log.len, 3 as isize) != 0) return 20;
  if (assertEqual(log.get(1), 2) != 0) return 21;
  if (assertEqual(log.get(2), 5) != 0) return 22;

  // Cancelled timers must not fire even far in the future.
  if (assertEqual(timers.pollExpired(10000 as u64), 0) != 0) return 23;
  if (assertFalse(exec.isDone(id3)) != 0) return 24;
  if (assertFalse(exec.isDone(id4)) != 0) return 25;

  // Test scheduleAfterMsFrom deterministic helper.
  let tm6 = timers.scheduleAfterMsFrom(1000 as u64, 25 as u64, exec.waker(id3));
  if (assertEqual(timers.nextDeadlineNs() as i64, 25001000 as i64) != 0) return 26;
  t3.doneFlag = true;
  if (assertEqual(timers.pollExpired(25000999 as u64), 0) != 0) return 27;
  if (assertEqual(timers.pollExpired(25001000 as u64), 1) != 0) return 28;
  timers.cancel(tm6);
  exec.runUntilIdle();
  if (assertTrue(exec.isDone(id3)) != 0) return 29;
  return 0;
}

export function test_sleep_ms_and_sleep_until(): i32 {
  arenaInit(16);
  let reactor = new Reactor();
  reactor.setFakeNowNs(1000000 as u64); // 1 ms

  let s1 = sleepMs(reactor, 10 as u64); // deadline = 11 ms
  let s2 = sleepUntil(reactor, 5000000 as u64); // deadline = 5 ms
  let s3 = sleepMs(reactor, 50 as u64); // cancelled early

  let id1 = spawnSleep(reactor, s1);
  let id2 = spawnSleep(reactor, s2);
  let id3 = spawnSleep(reactor, s3);

  // Initial runUntilIdle polls each sleep once and parks them cleanly without spinning.
  let ticks0 = reactor.runUntilIdle(10);
  if (assertEqual(ticks0, 1) != 0) return 1;
  if (assertEqual(reactor.timers.pendingCount(), 3 as isize) != 0) return 2;
  if (assertFalse(reactor.executor.isDone(id1)) != 0) return 3;
  if (assertFalse(reactor.executor.isDone(id2)) != 0) return 4;

  // Cancel s3 before its deadline.
  s3.cancel();
  if (assertEqual(reactor.timers.pendingCount(), 2 as isize) != 0) return 5;

  // Advance to 4 ms: neither s1 nor s2 is due.
  reactor.advanceFakeClockMs(3 as u64);
  if (assertEqual(reactor.tick(reactor.nowNs()), 0) != 0) return 6;
  if (assertFalse(reactor.executor.isDone(id2)) != 0) return 7;

  // Advance to 5 ms: s2 completes, s1 still parked.
  reactor.advanceFakeClockMs(1 as u64);
  if (assertEqual(reactor.tick(reactor.nowNs()), 1) != 0) return 8;
  if (assertTrue(reactor.executor.isDone(id2)) != 0) return 9;
  if (assertTrue(s2.done) != 0) return 10;
  if (assertFalse(reactor.executor.isDone(id1)) != 0) return 11;

  // Advance to 11 ms: s1 completes via runUntilIdle.
  reactor.advanceFakeClockMs(6 as u64);
  reactor.runUntilIdle(10);
  if (assertTrue(reactor.executor.isDone(id1)) != 0) return 12;
  if (assertTrue(s1.done) != 0) return 13;
  if (assertFalse(reactor.timers.hasPending()) != 0) return 14;
  return 0;
}

export function test_reactor_readiness_interests(): i32 {
  arenaInit(16);
  let reactor = new Reactor();
  let log = new Vector<i32>(16);

  let reader = new LogTask(10, log);
  let writer = new LogTask(20, log);
  let both = new LogTask(30, log);

  let rid = reactor.executor.spawnParked(pollLogTask, reader as usize);
  let wid = reactor.executor.spawnParked(pollLogTask, writer as usize);
  let bid = reactor.executor.spawnParked(pollLogTask, both as usize);

  // Initial poll parks all tasks.
  reactor.tick(0 as u64);
  log.len = 0;

  let ir = reactor.registerInterest(7, INTEREST_READ, reactor.executor.waker(rid));
  let iw = reactor.registerInterest(7, INTEREST_WRITE, reactor.executor.waker(wid));
  let ib = reactor.registerInterest(7, INTEREST_READ | INTEREST_WRITE, reactor.executor.waker(bid));
  if (assertEqual(reactor.interestCount(), 3 as isize) != 0) return 1;

  // Different fd wakes nobody.
  if (assertEqual(reactor.notifyReady(8, INTEREST_READ | INTEREST_WRITE), 0) != 0) return 2;

  // READ on fd 7 wakes reader and both, not writer.
  if (assertEqual(reactor.notifyReady(7, INTEREST_READ), 2) != 0) return 3;
  reactor.tick(0 as u64);
  if (assertEqual(log.len, 2 as isize) != 0) return 4;
  if (assertEqual(log.get(0), 10) != 0) return 5;
  if (assertEqual(log.get(1), 30) != 0) return 6;

  // Cancel reader interest; next READ only wakes both.
  reactor.cancelInterest(ir);
  reactor.cancelInterest(ir); // double cancel safe
  if (assertEqual(reactor.interestCount(), 2 as isize) != 0) return 7;
  log.len = 0;
  if (assertEqual(reactor.notifyReady(7, INTEREST_READ), 1) != 0) return 8;
  reactor.tick(0 as u64);
  if (assertEqual(log.len, 1 as isize) != 0) return 9;
  if (assertEqual(log.get(0), 30) != 0) return 10;

  // WRITE wakes writer and both; mark both done.
  writer.doneFlag = true;
  both.doneFlag = true;
  log.len = 0;
  if (assertEqual(reactor.notifyReady(7, INTEREST_WRITE), 2) != 0) return 11;
  reactor.tick(0 as u64);
  if (assertEqual(log.len, 2 as isize) != 0) return 12;
  if (assertEqual(log.get(0), 20) != 0) return 13;
  if (assertEqual(log.get(1), 30) != 0) return 14;
  if (assertTrue(reactor.executor.isDone(wid)) != 0) return 15;
  if (assertTrue(reactor.executor.isDone(bid)) != 0) return 16;

  reactor.cancelInterest(iw);
  reactor.cancelInterest(ib);
  if (assertEqual(reactor.interestCount(), 0 as isize) != 0) return 17;
  return 0;
}

export function test_join_all_combinator(): i32 {
  arenaInit(16);
  let exec = new Executor();

  // Empty JoinAll completes immediately.
  let emptyJoin = new JoinAllState();
  if (assertTrue(emptyJoin.poll()) != 0) return 1;

  let c0 = new CountdownTask(1);
  let c1 = new CountdownTask(3);
  let c2 = new CountdownTask(2);

  let joinState = new JoinAllState();
  joinState.add(pollCountdownTask, c0 as usize);
  joinState.add(pollCountdownTask, c1 as usize);
  joinState.add(pollCountdownTask, c2 as usize);
  if (assertEqual(joinState.count(), 3 as isize) != 0) return 2;
  if (assertEqual(joinState.remaining(), 3 as isize) != 0) return 3;

  let jid = spawnJoinAll(exec, joinState);

  // Tick 1: c0 finishes, c1/c2 still pending.
  exec.runTick();
  if (assertFalse(exec.isDone(jid)) != 0) return 4;
  if (assertTrue(joinState.isChildDone(0)) != 0) return 5;
  if (assertFalse(joinState.isChildDone(1)) != 0) return 6;
  if (assertEqual(joinState.remaining(), 2 as isize) != 0) return 7;

  // Tick 2: c2 finishes; c0 was skipped (polls stays 1).
  exec.runTick();
  if (assertFalse(exec.isDone(jid)) != 0) return 8;
  if (assertEqual(c0.polls, 1) != 0) return 9;
  if (assertEqual(c2.polls, 2) != 0) return 10;
  if (assertEqual(joinState.remaining(), 1 as isize) != 0) return 11;

  // Tick 3: c1 finishes; JoinAll completes; c0 and c2 were skipped.
  exec.runTick();
  if (assertTrue(exec.isDone(jid)) != 0) return 12;
  if (assertTrue(joinState.done) != 0) return 13;
  if (assertEqual(joinState.remaining(), 0 as isize) != 0) return 14;
  if (assertEqual(c0.polls, 1) != 0) return 15;
  if (assertEqual(c1.polls, 3) != 0) return 16;
  if (assertEqual(c2.polls, 2) != 0) return 17;
  return 0;
}

export function test_race_combinator(): i32 {
  arenaInit(16);
  let exec = new Executor();

  // Empty Race completes immediately with winnerIndex == -1.
  let emptyRace = new RaceState();
  if (assertTrue(emptyRace.poll()) != 0) return 1;
  if (assertEqual(emptyRace.winnerIndex, -1) != 0) return 2;

  let slow = new CountdownTask(5);
  let fast = new CountdownTask(2);
  let med = new CountdownTask(4);

  let race = new RaceState();
  race.add(pollCountdownTask, slow as usize);
  race.add(pollCountdownTask, fast as usize);
  race.add(pollCountdownTask, med as usize);
  if (assertEqual(race.count(), 3 as isize) != 0) return 3;
  if (assertFalse(race.hasWinner()) != 0) return 4;

  let rid = spawnRace(exec, race);

  // Tick 1: nobody finishes.
  exec.runTick();
  if (assertFalse(exec.isDone(rid)) != 0) return 5;
  if (assertFalse(race.hasWinner()) != 0) return 6;

  // Tick 2: index 1 (`fast`) wins; `med` (index 2) is NOT polled a second time.
  exec.runTick();
  if (assertTrue(exec.isDone(rid)) != 0) return 7;
  if (assertTrue(race.done) != 0) return 8;
  if (assertTrue(race.hasWinner()) != 0) return 9;
  if (assertEqual(race.winnerIndex, 1) != 0) return 10;
  if (assertEqual(slow.polls, 2) != 0) return 11;
  if (assertEqual(fast.polls, 2) != 0) return 12;
  if (assertEqual(med.polls, 1) != 0) return 13;

  // Subsequent poll returns true immediately without touching any child.
  if (assertTrue(race.poll()) != 0) return 14;
  if (assertEqual(slow.polls, 2) != 0) return 15;
  if (assertEqual(fast.polls, 2) != 0) return 16;
  return 0;
}
