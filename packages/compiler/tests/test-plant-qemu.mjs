// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: pkgDir, encoding: "utf8", ...opts });
  if (res.status !== 0) {
    throw new Error(
      `Command failed (${res.status}): ${cmd} ${args.join(" ")}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    );
  }
  return res;
}

async function main() {
  const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
  const kernelCompiler = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
  if (!fs.existsSync(kernelCompiler)) {
    console.log("0. Building dist/arch_x86_64_kernel.wasm...");
    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
  }

  console.log("1. Compiling tests/plant-qemu-kernel.ms -> dist/tmp_plant_qemu.elf...");
  run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/plant-qemu-kernel.ms", "-o", "dist/tmp_plant_qemu.elf"]);

  const elfPath = path.join(pkgDir, "dist/tmp_plant_qemu.elf");
  const elf = fs.readFileSync(elfPath);
  assert.equal(elf.subarray(0, 4).toString("latin1"), "\x7fELF", "expected ELF64 multiboot kernel");
  console.log(`   OK: ELF64 Multiboot1 kernel generated (${elf.length}B)`);

  console.log("2. Booting live QEMU with VirtIO-GPU PCI...");
  const whichQemu = spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" });
  assert.equal(whichQemu.status, 0, "qemu-system-x86_64 must be installed to run Track P2-C verification");

  const serialLog = path.join(pkgDir, "dist/tmp_plant_qemu_serial.log");
  if (fs.existsSync(serialLog)) fs.unlinkSync(serialLog);

  const qRes = spawnSync(
    "timeout",
    [
      "10",
      "qemu-system-x86_64",
      "-kernel",
      "dist/tmp_plant_qemu.elf",
      "-device",
      "virtio-gpu-pci",
      "-display",
      "none",
      "-no-reboot",
      "-serial",
      `file:${serialLog}`,
    ],
    { cwd: pkgDir, encoding: "utf8" }
  );

  const serialTxt = fs.existsSync(serialLog) ? fs.readFileSync(serialLog, "utf8") : "";
  const markers = [
    "PLANT-QEMU-HYDRAULICS OK",
    "PLANT-QEMU-3D OK",
    "PLANT-QEMU-PID OK",
    "PLANT-QEMU-SYNC-VR OK",
    "PLANT-QEMU-VIRTIO OK",
    "PLANT-QEMU-ALL OK",
  ];
  for (const marker of markers) {
    assert.ok(
      serialTxt.includes(marker),
      `Missing QEMU marker '${marker}' (qemu status=${qRes.status}) in serial output:\n${serialTxt}\nstderr:\n${qRes.stderr}`
    );
  }
  console.log("   OK: QEMU serial output verified:\n" + serialTxt.trim().split("\n").map((l) => "     " + l).join("\n"));
  console.log("Track P2-C bare-metal x86-64 QEMU water plant test PASSED.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
