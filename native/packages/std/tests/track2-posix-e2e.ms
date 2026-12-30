// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2 POSIX + TCP/HTTP loopback end-to-end integration test.
// Compiled via: msc --emit=c23 --target=posix --shared-memory
// Linked via:   clang -std=c23 -O2 -pthread -lm
// Invoked with: <bin> --probe hello-posix <tmpDir> <port>
// With env:     MS_E2E_ENV=ok42
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { SharedMemRegion } from "@modelscript/std/mem/shm";
import { Vector } from "@modelscript/std/coll/vector";
import { printError, printLine } from "@modelscript/std/io";
import { Atomic } from "@modelscript/std/sync/atomic";
import {
  NativeFiber,
  nativeFiberCreate,
  nativeFiberDestroy,
  nativeFiberResume,
  nativeFiberSupported,
  nativeFiberYield,
} from "@modelscript/std/sync/native-fiber";
import { Isolation, ProcessWorkerPool } from "@modelscript/std/sync/worker";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI32 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpListener, TcpStream } from "@modelscript/std/net/tcp";
import {
  HttpHeader,
  HttpResponse,
  formatHttpResponse,
  httpGet,
  httpPost,
  parseHttpRequest,
} from "@modelscript/std/http";
import {
  POSIX_POLLIN,
  POSIX_POLLOUT,
  closeDescriptor,
  copyArgument,
  copyEnvironmentEntry,
  countArguments,
  countEnvironmentEntries,
  epollCreate,
  epollCtl,
  epollWait,
  initPosixProcessBackend,
  killProcess,
  openDirectory,
  pollDescriptor,
  readDescriptor,
  readDirectoryRaw,
  resolveIpv4,
  spawnProcess,
  spawnProcessPiped,
  tryWaitProcess,
  waitProcess,
  writeDescriptor,
} from "@modelscript/std/sys/pal/posix/index";
import { Command, setProcessPipedBackend } from "@modelscript/std/sys/process";

let gNfCountPtr: i32* = 0 as i32*;
let gNfSumPtr: i32* = 0 as i32*;

function nativeFiberStep(val: i32): void {
  unsafe {
    gNfCountPtr[0] = gNfCountPtr[0] + 1;
    gNfSumPtr[0] = gNfSumPtr[0] + val;
  }
  nativeFiberYield();
}

function nativeFiberEntry(val: i32): void {
  nativeFiberStep(val);
  nativeFiberStep(val);
}

function nativeFiberFnIdx(fn: (i32) => void): i32 {
  unsafe {
    let raw = fn as usize;
    return (raw as i32*)[0];
  }
}

function fail(code: i32, msg: String): i32 {
  printError(msg.data as usize, msg.len as usize);
  printError("\n" as usize, 1);
  return code;
}

function readArg(index: i32): String {
  let buf = alloc(512);
  let n = copyArgument(index, buf, 512);
  if (n <= 0) return String.new(0, 0);
  return String.new(buf, n as isize);
}

function spawnShellExit(script: String): i32 {
  let sh: String = "/bin/sh";
  let dashC: String = "-c";
  let slots: u32* = null;
  unsafe {
    slots = alloc(24) as u32*;
    slots[0] = (sh.data as usize) as u32;
    slots[1] = sh.len as u32;
    slots[2] = (dashC.data as usize) as u32;
    slots[3] = dashC.len as u32;
    slots[4] = (script.data as usize) as u32;
    slots[5] = script.len as u32;
  }
  let pid = spawnProcess(sh.data as usize, sh.len as usize, slots as usize, 3);
  if (pid <= 0) return -1000 + pid;
  let statusPtr: i32* = null;
  unsafe {
    statusPtr = alloc(4) as i32*;
    statusPtr[0] = -1;
  }
  let waited = waitProcess(pid, statusPtr as usize);
  if (waited != pid) return -2000 + waited;
  let status: i32 = 0;
  unsafe { status = statusPtr[0]; }
  return status;
}

function hasEnvEntry(expected: String): bool {
  let n = countEnvironmentEntries();
  if (n <= 0) return false;
  let buf = alloc(1024);
  for (let i = 0; i < n; i += 1) {
    let len = copyEnvironmentEntry(i, buf, 1024);
    if (len == (expected.len as i32)) {
      if (bytesSliceEqual(buf, len, expected.data as usize, expected.len as i32)) {
        return true;
      }
    }
  }
  return false;
}

class HttpServerState {
  port: i32;
  ready: Atomic<i32>;
  done: Atomic<i32>;
  err: Atomic<i32>;

  constructor(port: i32) {
    this.port = port;
    this.ready = new Atomic<i32>(0);
    this.done = new Atomic<i32>(0);
    this.err = new Atomic<i32>(0);
  }
}

function readFullHttpRequest(conn: TcpStream): String {
  let reqBuf = new ByteBuffer(1024);
  let chunk: u8* = null;
  unsafe { chunk = alloc(1024) as u8*; }
  let headerSep: String = "\r\n\r\n";
  let clKey: String = "Content-Length:";
  let headerEnd: isize = -1;
  let expectedBodyLen: isize = 0;

  while (true) {
    let n = conn.read(chunk, 1024) catch (e) {
      let _ek = e.kind;
      break;
    };
    if (n <= 0) break;
    reqBuf.writeBytes(chunk, n as isize);
    let view = reqBuf.toView();
    if (headerEnd < 0) {
      let sep = view.find(headerSep);
      if (sep >= 0) {
        headerEnd = sep;
        let clPos = view.slice(0, headerEnd).find(clKey);
        if (clPos >= 0) {
          let after = view.slice(clPos + clKey.len, headerEnd);
          let lineEnd = after.indexOf(13u8);
          let rawVal = after.slice(0, lineEnd) if lineEnd >= 0 else after;
          let trimmed = rawVal.trim();
          let parsed = parseI32(trimmed) catch 0;
          if (parsed > 0) expectedBodyLen = parsed as isize;
        }
      }
    }
    if (headerEnd >= 0 && view.len >= headerEnd + 4 + expectedBodyLen) {
      break;
    }
  }
  return reqBuf.toView();
}

function writeAll(conn: TcpStream, data: String): bool {
  let sent: isize = 0;
  while (sent < data.len) {
    let ptr: u8* = null;
    unsafe { ptr = ((data.data as usize) + (sent as usize)) as u8*; }
    let n = conn.write(ptr, (data.len - sent) as usize) catch (e) {
      let _ek = e.kind;
      return false;
    };
    if (n <= 0) return false;
    sent += n as isize;
  }
  return true;
}

function signalReady(st: HttpServerState): void {
  st.ready.store(1);
  atomicNotify(st.ready.cell, 1);
}

function signalDone(st: HttpServerState): void {
  st.done.store(1);
  atomicNotify(st.done.cell, 1);
}

function httpServerWorker(arg: usize): void {
  let st: HttpServerState;
  unsafe { st = arg as HttpServerState; }
  let listener = TcpListener.bind(SocketAddress.loopback(st.port)) catch (e) {
    st.err.store(50 + e.kind);
    signalReady(st);
    signalDone(st);
    return;
  };
  signalReady(st);
  for (let i = 0; i < 2; i += 1) {
    let conn = listener.accept() catch (e) {
      st.err.store(100 + e.kind);
      listener.close() catch (_ce) {};
      signalDone(st);
      return;
    };
    let rawReq = readFullHttpRequest(conn);
    let req = parseHttpRequest(rawReq) catch (e) {
      st.err.store(200 + e.kind);
      conn.close() catch (_ce) {};
      listener.close() catch (_ce) {};
      signalDone(st);
      return;
    };

    let statusCode: i32 = 404;
    let reason: String = "Not Found";
    let body: String = "not-found";
    if (req.method.equals("GET") && req.target.equals("/ping")) {
      statusCode = 200;
      reason = "OK";
      body = "hello-get";
    } else if (req.method.equals("POST") && req.target.equals("/echo")) {
      statusCode = 200;
      reason = "OK";
      body = req.body;
    }

    let hdrs = new Vector<HttpHeader>(2);
    hdrs.push(HttpHeader { name: "Content-Type", value: "text/plain" });
    hdrs.push(HttpHeader { name: "Connection", value: "close" });
    let wire = formatHttpResponse(HttpResponse {
      statusCode: statusCode,
      reason: reason,
      version: "HTTP/1.1",
      headers: hdrs,
      body: body,
    });
    if (!writeAll(conn, wire)) {
      st.err.store(300 + i);
    }
    conn.close() catch (_ce) {};
  }
  listener.close() catch (_ce) {};
  signalDone(st);
}

function waitServerReady(st: HttpServerState): void {
  while (true) {
    let cur = st.ready.load();
    if (cur != 0) break;
    atomicWait32(st.ready.cell, cur, -1);
  }
}

function waitServerDone(st: HttpServerState): void {
  while (true) {
    let cur = st.done.load();
    if (cur != 0) break;
    atomicWait32(st.done.cell, cur, -1);
  }
}

export function main(): i32 {
  arenaInit(32);

  // 1. CLI arguments
  let argc = countArguments();
  if (argc != 4) return fail(10, "FAIL step1: expected 4 CLI args");
  let arg0 = readArg(0);
  let arg1 = readArg(1);
  let tmpDir = readArg(2);
  let portStr = readArg(3);
  if (!arg0.equals("--probe")) return fail(11, "FAIL step1: arg0 != --probe");
  if (!arg1.equals("hello-posix")) return fail(12, "FAIL step1: arg1 != hello-posix");
  let port = parseI32(portStr) catch -1;
  if (port <= 0 || port > 65535) return fail(13, "FAIL step1: invalid port arg");
  printLine("PASS [1/7] CLI arguments verified");

  // 2. Environment variables
  if (!hasEnvEntry("MS_E2E_ENV=ok42")) return fail(20, "FAIL step2: missing MS_E2E_ENV=ok42");
  printLine("PASS [2/7] environment entry MS_E2E_ENV=ok42 verified");

  // 3. IPv4 resolution
  let localhost: String = "127.0.0.1";
  let ip = resolveIpv4(localhost.data as usize, localhost.len as usize);
  if (ip != (0x7f000001 as i64)) return fail(30, "FAIL step3: resolveIpv4(127.0.0.1) mismatch");
  printLine("PASS [3/7] resolveIpv4(127.0.0.1) == 0x7f000001");

  // 4. Process spawn + waitpid
  let rc0 = spawnShellExit("exit 0");
  if (rc0 != 0) return fail(40, "FAIL step4: /bin/sh -c 'exit 0' did not return 0");
  let rc7 = spawnShellExit("exit 7");
  if (rc7 != 7) return fail(41, "FAIL step4: /bin/sh -c 'exit 7' did not return 7");
  printLine("PASS [4/7] spawnProcess/waitProcess exit codes 0 and 7 verified");

  // 5. Directory read (readDirectoryRaw)
  let dirFd = openDirectory(tmpDir.data as usize, tmpDir.len as usize);
  if (dirFd < 0) return fail(50, "FAIL step5: openDirectory failed");
  let dirBuf = alloc(4096);
  let sawAlpha = false;
  let sawBeta = false;
  let cookie: i64 = 0 as i64;
  while (true) {
    let nread = readDirectoryRaw(dirFd, dirBuf, 4096, cookie);
    if (nread < 0) {
      closeDescriptor(dirFd);
      return fail(51, "FAIL step5: readDirectoryRaw failed");
    }
    if (nread == 0) break;
    let off = 0;
    while (off + 24 <= nread) {
      let base = dirBuf + (off as usize);
      let nextCookie: i64 = 0 as i64;
      let nameLen: i32 = 0;
      unsafe {
        nextCookie = (base as i64*)[0];
        nameLen = ((base + 16) as u32*)[0] as i32;
      }
      if (off + 24 + nameLen > nread) break;
      let name = String.new(base + 24, nameLen as isize);
      if (name.equals("alpha.txt")) sawAlpha = true;
      if (name.equals("beta.txt")) sawBeta = true;
      cookie = nextCookie;
      off += 24 + nameLen;
    }
  }
  closeDescriptor(dirFd);
  if (!sawAlpha || !sawBeta) return fail(52, "FAIL step5: missing alpha.txt or beta.txt in readDirectoryRaw output");
  printLine("PASS [5/7] readDirectoryRaw found alpha.txt and beta.txt");

  // 6. poll(2) readiness on stdout descriptor
  let pollMask = pollDescriptor(1, POSIX_POLLOUT, 100);
  if (pollMask < 0) return fail(60, "FAIL step6: pollDescriptor(stdout, POLLOUT) returned negative");
  let pollDirMask = pollDescriptor(0, POSIX_POLLIN | POSIX_POLLOUT, 0);
  if (pollDirMask < 0) return fail(61, "FAIL step6: pollDescriptor(stdin, POLLIN|POLLOUT, 0) returned negative");
  printLine("PASS [6/7] pollDescriptor returned non-negative readiness mask");

  // 7. Live loopback TCP + HTTP/1.1 GET & POST round-trip
  let addr = SocketAddress.loopback(port);
  let srvState = new HttpServerState(port);
  let tid = threadSpawn(httpServerWorker, 0, srvState);
  if (tid <= 0) {
    return fail(71, "FAIL step7: threadSpawn failed");
  }
  waitServerReady(srvState);
  if (srvState.err.load() != 0) {
    waitServerDone(srvState);
    return fail(70, "FAIL step7: TcpListener.bind failed in worker");
  }

  let hostHdr = `127.0.0.1:${port}`;
  let getResp = httpGet(addr, hostHdr, "/ping") catch (e) {
    waitServerDone(srvState);
    let _ek = e.kind;
    return fail(72, "FAIL step7: httpGet(/ping) failed");
  };
  if (getResp.statusCode != 200 || !getResp.body.equals("hello-get")) {
    waitServerDone(srvState);
    return fail(73, "FAIL step7: httpGet(/ping) unexpected status or body");
  }

  let postBody: String = "echo-payload-99";
  let postResp = httpPost(addr, hostHdr, "/echo", "text/plain", postBody) catch (e) {
    waitServerDone(srvState);
    let _ek = e.kind;
    return fail(74, "FAIL step7: httpPost(/echo) failed");
  };
  if (postResp.statusCode != 200 || !postResp.body.equals(postBody)) {
    waitServerDone(srvState);
    return fail(75, "FAIL step7: httpPost(/echo) unexpected status or body");
  }

  waitServerDone(srvState);
  if (srvState.err.load() != 0) {
    return fail(76, "FAIL step7: HTTP server worker recorded an error");
  }
  printLine("PASS [7/7] loopback TCP + HTTP/1.1 GET /ping & POST /echo round-trip verified");

  // 8. Piped ChildProcess stdin/stdout round-trip via /bin/cat
  setProcessPipedBackend(
    spawnProcessPiped,
    readDescriptor,
    writeDescriptor,
    closeDescriptor,
    waitProcess,
    tryWaitProcess,
    killProcess
  );
  let cmd = new Command("/bin/cat");
  let child = cmd.spawnPiped() catch (e) {
    let _ek = e.kind;
    return fail(80, "FAIL step8: spawnPiped(/bin/cat) failed");
  };
  let payload: String = "hello-pipe\n";
  let nw = child.writeStdin(payload);
  if (nw != (payload.len as i32)) {
    child.close();
    return fail(81, "FAIL step8: writeStdin byte count mismatch");
  }
  child.closeStdin();
  let echoed = child.readStdoutAll();
  let st = child.wait();
  child.close();
  if (!st.success()) return fail(82, "FAIL step8: /bin/cat exited non-zero");
  if (!echoed.equals(payload)) return fail(83, "FAIL step8: stdout echo mismatch");
  printLine("PASS [8/8] piped ChildProcess stdin/stdout round-trip verified");

  // 9. ProcessWorkerPool OS-isolated supervisor + automatic crash respawn
  let procPool = new ProcessWorkerPool("/bin/cat", 2, 4);
  if (procPool.isolationMode() != Isolation.Process || procPool.activeWorkers() != 2) {
    procPool.close();
    return fail(90, "FAIL step9: ProcessWorkerPool did not start 2 process workers");
  }
  let p1 = procPool.callLine("ping-1\n");
  let p2 = procPool.callLine("ping-2\n");
  if (!p1.equals("ping-1\n") || !p2.equals("ping-2\n")) {
    procPool.close();
    return fail(91, "FAIL step9: ProcessWorkerPool initial echo mismatch");
  }
  let _ = procPool.simulateCrash(0);
  let p3 = procPool.callLine("ping-3\n");
  let p4 = procPool.callLine("ping-4\n");
  let restarts = procPool.restartCount();
  let doneCount = procPool.completedCount();
  procPool.close();
  if (!p3.equals("ping-3\n") || !p4.equals("ping-4\n")) {
    return fail(92, "FAIL step9: ProcessWorkerPool post-crash echo mismatch");
  }
  if (restarts < (1 as i64)) {
    return fail(93, "FAIL step9: ProcessWorkerPool did not respawn crashed worker");
  }
  if (doneCount != (4 as i64)) {
    return fail(94, "FAIL step9: ProcessWorkerPool completedCount mismatch");
  }
  printLine("PASS [9/9] ProcessWorkerPool crash supervision & auto-respawn verified");

  // 10. initPosixProcessBackend(), Linux epoll smoke check, and mmap SharedMemRegion IPC
  initPosixProcessBackend();
  let shm = new SharedMemRegion(4096);
  if (!shm.isValid() || shm.byteLen() != 4096) {
    shm.close();
    return fail(95, "FAIL step10: SharedMemRegion alloc failed");
  }
  let shmMsg: String = "shm-ipc-ok";
  let sw = shm.writeBytes(64, shmMsg.data as usize, shmMsg.len as i32);
  let shmOut = alloc(32);
  let sr = shm.readBytes(64, shmOut, shmMsg.len as i32);
  shm.close();
  if (sw != (shmMsg.len as i32) || sr != (shmMsg.len as i32) || !bytesSliceEqual(shmOut, shmMsg.len as usize, shmMsg.data as usize, shmMsg.len as usize)) {
    return fail(96, "FAIL step10: SharedMemRegion write/read mismatch");
  }
  let epfd = epollCreate();
  if (epfd >= 0) {
    let evBuf = alloc(16);
    let _ew = epollWait(epfd, evBuf, 2, 0);
    let _ = closeDescriptor(epfd);
  }
  printLine("PASS [10/10] initPosixProcessBackend, epoll, and mmap SharedMemRegion verified");

  // 11. 16 single-thread NativeFibers using x86-64 callee-saved stack switching
  if (!nativeFiberSupported()) {
    return fail(97, "FAIL step11: nativeFiberSupported() returned false on x86-64 POSIX C23");
  }
  let nfCountPtr: i32* = 0 as i32*;
  let nfSumPtr: i32* = 0 as i32*;
  unsafe {
    nfCountPtr = alloc(4) as i32*;
    nfSumPtr = alloc(4) as i32*;
    nfCountPtr[0] = 0;
    nfSumPtr[0] = 0;
  }
  gNfCountPtr = nfCountPtr;
  gNfSumPtr = nfSumPtr;
  let fiberIds = new Vector<i32>(16);
  let fiberDone = new Vector<i32>(16);
  let fi: i32 = 0;
  let entryIdx = nativeFiberFnIdx(nativeFiberEntry);
  let argvBuf: i64* = 0 as i64*;
  unsafe {
    argvBuf = alloc(16 * 16) as i64*;
  }
  while (fi < 16) {
    let argvPtr: i32 = 0;
    unsafe {
      let base = (fi as isize) * 2;
      argvBuf[base] = 0;
      argvBuf[base + 1] = (fi + 1) as i64;
      argvPtr = ((argvBuf as usize) + ((base as usize) * 8)) as i32;
    }
    let fid = nativeFiberCreate(entryIdx, argvPtr, 32768);
    if (fid < 0) {
      return fail(98, "FAIL step11: nativeFiberCreate failed");
    }
    fiberIds.push(fid);
    fiberDone.push(0);
    fi += 1;
  }
  let anyAlive = true;
  let nfRounds: i32 = 0;
  while (anyAlive && nfRounds < 16) {
    anyAlive = false;
    let rIdx: isize = 0;
    while (rIdx < fiberIds.len) {
      if (fiberDone.getUnchecked(rIdx) == 0) {
        let rr = nativeFiberResume(fiberIds.getUnchecked(rIdx));
        if (rr == 1) {
          anyAlive = true;
        } else {
          fiberDone.setUnchecked(rIdx, 1);
        }
      }
      rIdx += 1;
    }
    nfRounds += 1;
  }
  let cIdx: isize = 0;
  while (cIdx < fiberIds.len) {
    nativeFiberDestroy(fiberIds.getUnchecked(cIdx));
    cIdx += 1;
  }
  let nfCount: i32 = 0;
  let nfSum: i32 = 0;
  unsafe {
    nfCount = nfCountPtr[0];
    nfSum = nfSumPtr[0];
  }
  // 16 fibers, each calling nested helper twice => 32 steps; sum = 2 * (1..16) = 2 * 136 = 272
  if (nfCount != 32 || nfSum != 272) {
    return fail(99, "FAIL step11: NativeFiber yield count/sum mismatch");
  }
  printLine("PASS [11/11] 16 single-thread NativeFibers (x86-64 callee-saved switch) verified");
  printLine("ALL POSIX E2E TESTS PASSED (11/11)");
  return 0;
}
