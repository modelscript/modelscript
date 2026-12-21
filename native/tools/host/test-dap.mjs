#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end integration test for the native ModelScript DAP server (`msc --dap`).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const binArg = args.find((a) => a.startsWith("--bin="));
const defaultNativeBin = binArg
  ? path.resolve(nativeRoot, binArg.slice(6))
  : path.join(nativeRoot, "dist", "msc_native");
const compilerWasm = path.join(nativeRoot, "dist", "msc.wasm");
const runWasmScript = path.join(nativeRoot, "tools", "host", "run-wasm.mjs");
const fixturePath = path.join(nativeRoot, "dist", `.dap-test-${process.pid}.ms`);

function encodeDapFrame(obj) {
  const json = JSON.stringify(obj);
  const body = Buffer.from(json, "utf8");
  const hdr = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([hdr, body]);
}

function nativeSupportsDap(binPath) {
  if (!fs.existsSync(binPath)) return false;
  const probe =
    encodeDapFrame({
      seq: 1,
      type: "request",
      command: "initialize",
      arguments: { adapterID: "modelscript" },
    }).toString("utf8") +
    encodeDapFrame({ seq: 2, type: "request", command: "disconnect", arguments: {} }).toString("utf8");
  const res = spawnSync(binPath, ["--dap"], {
    cwd: nativeRoot,
    input: probe,
    encoding: "utf8",
    timeout: 5000,
  });
  return !res.error && res.status === 0 && (res.stdout || "").includes("supportsConfigurationDoneRequest");
}

class DapClient {
  constructor(command, cmdArgs) {
    this.proc = spawn(command, cmdArgs, {
      cwd: nativeRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.buf = Buffer.alloc(0);
    this.stderr = "";
    this.seq = 1;
    this.waiters = [];
    this.pending = [];
    this.exited = false;
    this.exitCode = null;
    this.exitWaiters = [];

    this.proc.stdout.on("data", (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.drain();
    });
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    this.proc.on("exit", (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      while (this.waiters.length > 0) {
        const w = this.waiters.shift();
        clearTimeout(w.timer);
        w.reject(new Error(`DAP exited early (code=${code}, signal=${signal})\nstderr: ${this.stderr}`));
      }
      while (this.exitWaiters.length > 0) {
        this.exitWaiters.shift()({ code, signal });
      }
    });
  }

  drain() {
    while (true) {
      const sep = this.buf.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const hdr = this.buf.subarray(0, sep).toString("ascii");
      const m = /content-length:\s*(\d+)/i.exec(hdr);
      if (!m) throw new Error(`Malformed DAP header: ${JSON.stringify(hdr)}`);
      const len = Number.parseInt(m[1], 10);
      const start = sep + 4;
      if (this.buf.length < start + len) return;
      const bodyStr = this.buf.subarray(start, start + len).toString("utf8");
      this.buf = this.buf.subarray(start + len);
      const msg = JSON.parse(bodyStr);
      if (this.waiters.length > 0) {
        const w = this.waiters.shift();
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        this.pending.push(msg);
      }
    }
  }

  sendRequest(command, argsObj = {}) {
    const seq = this.seq++;
    this.proc.stdin.write(encodeDapFrame({ seq, type: "request", command, arguments: argsObj }));
    return seq;
  }

  nextMessage(timeoutMs = 15000) {
    if (this.pending.length > 0) return Promise.resolve(this.pending.shift());
    if (this.exited) {
      return Promise.reject(new Error(`DAP already exited (code=${this.exitCode})\nstderr: ${this.stderr}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(entry);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for DAP message after ${timeoutMs}ms\nstderr: ${this.stderr}`));
      }, timeoutMs);
      const entry = { resolve, reject, timer };
      this.waiters.push(entry);
    });
  }

  async waitForResponse(reqSeq, timeoutMs = 15000) {
    while (true) {
      const msg = await this.nextMessage(timeoutMs);
      if (msg.type === "response" && msg.request_seq === reqSeq) return msg;
    }
  }

  async waitForEvent(eventName, timeoutMs = 15000) {
    while (true) {
      const msg = await this.nextMessage(timeoutMs);
      if (msg.type === "event" && msg.event === eventName) return msg;
    }
  }

  waitForExit(timeoutMs = 5000) {
    if (this.exited) return Promise.resolve({ code: this.exitCode });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        reject(new Error(`DAP did not exit within ${timeoutMs}ms`));
      }, timeoutMs);
      this.exitWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  close() {
    if (!this.exited) {
      try {
        this.proc.stdin.end();
      } catch {}
      try {
        this.proc.kill("SIGTERM");
      } catch {}
    }
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`);
}

const TOTAL_CHECKS = 12;
let passed = 0;
function pass(label) {
  passed += 1;
  console.log(`PASS [${passed}/${TOTAL_CHECKS}] ${label}`);
}

// 1-indexed lines:
// 1: function addPair(a: i32, b: i32): i32 {
// 2:   let sum: i32 = a + b;
// 3:   return sum;
// 4: }
// 5:
// 6: export function main(): i32 {
// 7:   let x: i32 = 10;
// 8:   let y: i32 = 32;
// 9:   let total: i32 = addPair(x, y);
// 10:  return total;
// 11: }
const sampleProgram = [
  "function addPair(a: i32, b: i32): i32 {",
  "  let sum: i32 = a + b;",
  "  return sum;",
  "}",
  "",
  "export function main(): i32 {",
  "  let x: i32 = 10;",
  "  let y: i32 = 32;",
  "  let total: i32 = addPair(x, y);",
  "  return total;",
  "}",
  "",
].join("\n");

let client = null;
try {
  fs.writeFileSync(fixturePath, sampleProgram, "utf8");

  if (nativeSupportsDap(defaultNativeBin)) {
    console.log(`[dap] Using native ${path.relative(nativeRoot, defaultNativeBin)}`);
    client = new DapClient(defaultNativeBin, ["--dap"]);
  } else {
    console.log("[dap] Falling back to run-wasm.mjs dist/msc.wasm --dap");
    client = new DapClient(process.execPath, [runWasmScript, compilerWasm, "--dap"]);
  }

  // 1. initialize handshake + initialized event
  const initSeq = client.sendRequest("initialize", {
    clientID: "test-dap",
    adapterID: "modelscript",
    linesStartAt1: true,
    columnsStartAt1: true,
  });
  const initResp = await client.waitForResponse(initSeq);
  assert(initResp.success === true, `initialize failed: ${JSON.stringify(initResp)}`);
  assert(
    initResp.body && initResp.body.supportsConfigurationDoneRequest === true,
    `missing supportsConfigurationDoneRequest: ${JSON.stringify(initResp.body)}`,
  );
  await client.waitForEvent("initialized");
  pass("initialize handshake + initialized event");

  // 2. launch
  const launchSeq = client.sendRequest("launch", {
    program: fixturePath,
    stopOnEntry: false,
  });
  const launchResp = await client.waitForResponse(launchSeq);
  assert(launchResp.success === true, `launch failed: ${JSON.stringify(launchResp)}`);
  pass("launch loaded & parsed program");

  // 3. setBreakpoints on line 8 (`let y: i32 = 32;`)
  const bpSeq = client.sendRequest("setBreakpoints", {
    source: { path: fixturePath },
    breakpoints: [{ line: 8 }],
  });
  const bpResp = await client.waitForResponse(bpSeq);
  assert(
    bpResp.success === true &&
      bpResp.body &&
      Array.isArray(bpResp.body.breakpoints) &&
      bpResp.body.breakpoints.length === 1,
    `setBreakpoints failed: ${JSON.stringify(bpResp)}`,
  );
  assert(
    bpResp.body.breakpoints[0].verified === true && bpResp.body.breakpoints[0].line === 8,
    "breakpoint not verified at line 8",
  );
  pass("setBreakpoints verified line 8");

  // 4. configurationDone -> hit breakpoint at exact line 8
  const cfgSeq = client.sendRequest("configurationDone");
  const cfgResp = await client.waitForResponse(cfgSeq);
  assert(cfgResp.success === true, `configurationDone failed: ${JSON.stringify(cfgResp)}`);
  const bpStop = await client.waitForEvent("stopped");
  assert(bpStop.body && bpStop.body.reason === "breakpoint", `expected breakpoint stop, got ${JSON.stringify(bpStop)}`);
  pass("configurationDone ran and hit breakpoint");

  // 5. threads
  const thSeq = client.sendRequest("threads");
  const thResp = await client.waitForResponse(thSeq);
  assert(
    thResp.success === true && thResp.body && Array.isArray(thResp.body.threads) && thResp.body.threads.length === 1,
    `threads unexpected: ${JSON.stringify(thResp)}`,
  );
  pass("threads returned main thread (id=1)");

  // 6. stackTrace shows main at line 8
  const stSeq = client.sendRequest("stackTrace", { threadId: 1 });
  const stResp = await client.waitForResponse(stSeq);
  assert(
    stResp.success === true && stResp.body && Array.isArray(stResp.body.stackFrames),
    `stackTrace failed: ${JSON.stringify(stResp)}`,
  );
  const topFrame = stResp.body.stackFrames[0];
  assert(
    topFrame && topFrame.name === "main" && topFrame.line === 8,
    `expected main@8, got ${JSON.stringify(topFrame)}`,
  );
  pass("stackTrace reported main at exact line 8");

  // 7. scopes + variables confirms x == 10
  const scSeq = client.sendRequest("scopes", { frameId: topFrame.id });
  const scResp = await client.waitForResponse(scSeq);
  assert(
    scResp.success === true && scResp.body && Array.isArray(scResp.body.scopes) && scResp.body.scopes.length >= 1,
    `scopes failed: ${JSON.stringify(scResp)}`,
  );
  const localsRef = scResp.body.scopes[0].variablesReference;
  const varSeq = client.sendRequest("variables", { variablesReference: localsRef });
  const varResp = await client.waitForResponse(varSeq);
  assert(
    varResp.success === true && varResp.body && Array.isArray(varResp.body.variables),
    `variables failed: ${JSON.stringify(varResp)}`,
  );
  const xVar = varResp.body.variables.find((v) => v.name === "x");
  assert(xVar && xVar.value === "10", `expected x == "10", got ${JSON.stringify(varResp.body.variables)}`);
  pass("scopes + variables returned x = 10");

  // 8. next steps from line 8 -> line 9 (`y` now 32)
  const nextSeq = client.sendRequest("next", { threadId: 1 });
  const nextResp = await client.waitForResponse(nextSeq);
  assert(nextResp.success === true, "next failed");
  const nextStop = await client.waitForEvent("stopped");
  assert(
    nextStop.body && nextStop.body.reason === "step",
    `expected step stop after next, got ${JSON.stringify(nextStop)}`,
  );
  const st2Seq = client.sendRequest("stackTrace", { threadId: 1 });
  const st2Resp = await client.waitForResponse(st2Seq);
  assert(
    st2Resp.body.stackFrames[0].line === 9,
    `expected line 9 after next, got ${JSON.stringify(st2Resp.body.stackFrames[0])}`,
  );
  pass("next stepped cleanly from line 8 -> line 9");

  // 9. evaluate expression `x + y` == "42"
  const evalSeq = client.sendRequest("evaluate", {
    expression: "x + y",
    frameId: st2Resp.body.stackFrames[0].id,
    context: "watch",
  });
  const evalResp = await client.waitForResponse(evalSeq);
  assert(
    evalResp.success === true && evalResp.body && evalResp.body.result === "42",
    `evaluate(x + y) expected "42", got ${JSON.stringify(evalResp)}`,
  );
  pass("evaluate('x + y') returned 42");

  // 10. stepIn enters `addPair` (stack depth 2, line 2)
  const siSeq = client.sendRequest("stepIn", { threadId: 1 });
  const siResp = await client.waitForResponse(siSeq);
  assert(siResp.success === true, "stepIn failed");
  const siStop = await client.waitForEvent("stopped");
  assert(
    siStop.body && siStop.body.reason === "step",
    `expected step stop after stepIn, got ${JSON.stringify(siStop)}`,
  );
  const st3Seq = client.sendRequest("stackTrace", { threadId: 1 });
  const st3Resp = await client.waitForResponse(st3Seq);
  assert(
    st3Resp.body.stackFrames.length === 2,
    `expected stack depth 2 inside addPair, got ${JSON.stringify(st3Resp.body.stackFrames)}`,
  );
  assert(
    st3Resp.body.stackFrames[0].name === "addPair" && st3Resp.body.stackFrames[0].line === 2,
    `expected addPair@2, got ${JSON.stringify(st3Resp.body.stackFrames[0])}`,
  );
  pass("stepIn entered addPair at line 2 (stack depth 2)");

  // 11. continue runs to exit with exitCode == 42
  const contSeq = client.sendRequest("continue", { threadId: 1 });
  const contResp = await client.waitForResponse(contSeq);
  assert(contResp.success === true, "continue failed");
  const exitedEv = await client.waitForEvent("exited");
  assert(exitedEv.body && exitedEv.body.exitCode === 42, `expected exitCode 42, got ${JSON.stringify(exitedEv)}`);
  await client.waitForEvent("terminated");
  pass("continue ran to exit (exitCode=42) and emitted terminated");

  // 12. disconnect
  const discSeq = client.sendRequest("disconnect", {});
  const discResp = await client.waitForResponse(discSeq);
  assert(discResp.success === true, "disconnect failed");
  const exitInfo = await client.waitForExit(5000);
  assert(exitInfo.code === 0, `expected DAP exit code 0, got ${exitInfo.code}`);
  pass("disconnect exited cleanly with code 0");

  console.log(`ALL DAP TESTS PASSED (${passed}/${TOTAL_CHECKS})`);
} finally {
  if (client) client.close();
  fs.rmSync(fixturePath, { force: true });
}
