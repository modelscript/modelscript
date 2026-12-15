#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Inspects /dev/dri/renderD128 (Intel Arrow Lake-P i915/xe DRM driver) and validates compiled `.xe` EU kernels.
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const cliArgs = process.argv.slice(2);
const xeArg = cliArgs.find((a) => !a.startsWith("--"));
const xePath = xeArg ? path.resolve(xeArg) : path.join(pkgDir, "dist", "kernel.xe");

const renderNode = "/dev/dri/renderD128";
let drmDriver = "none";
try {
  drmDriver = path.basename(fs.realpathSync("/sys/class/drm/renderD128/device/driver"));
} catch {}

const buf = fs.readFileSync(xePath);
if (buf.length < 32 || buf.readUInt32LE(0) !== 0x4e4b4558) {
  console.error(`Invalid XEKN binary: ${xePath}`);
  process.exit(1);
}

const version = buf.readUInt32LE(4);
const kernOff = buf.readUInt32LE(8);
const kernLen = buf.readUInt32LE(12);
const pipelineCmd = buf.readUInt32LE(16);
const bbEndCmd = buf.readUInt32LE(20);
const euInsns = kernLen / 16;
const lastDw3 = buf.readUInt32LE(buf.length - 4);

const report = {
  drmDeviceExists: fs.existsSync(renderNode),
  drmDriver,
  xePath,
  version,
  kernOff,
  kernLen,
  euInsns,
  pipelineSelectCompute: pipelineCmd === 0x69040002,
  batchBufferEnd: bbEndCmd === 0x05000000,
  eotTerminated: lastDw3 >>> 0 === 0x80000000,
};

if (cliArgs.includes("--exec")) {
  const { execFileSync } = await import("node:child_process");
  const dispatchBin = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../dist/xe-dispatch");
  if (fs.existsSync(dispatchBin)) {
    report.liveDispatch = JSON.parse(execFileSync(dispatchBin, [renderNode], { encoding: "utf8" }).trim());
  } else {
    report.liveDispatch = { skipped: true, reason: "missing dist/xe-dispatch" };
  }
}

console.log(JSON.stringify(report));
