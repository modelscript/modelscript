// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import {
  computeGdbChecksum,
  createTcpGdbTransport,
  decodeGdbPacket,
  EmbeddedDebugProbe,
  encodeGdbPacket,
  parseIntelHex,
  type DebugProbeTransport,
} from "../src/embedded/index.js";

function createMockGdbServerTransport(options?: { supportVFlash?: boolean }): {
  transport: DebugProbeTransport;
  sentPackets: string[];
  rawWrites: string[];
  memory: Map<number, number>;
  breakpoints: Set<string>;
} {
  const memory = new Map<number, number>();
  const breakpoints = new Set<string>();
  const sentPackets: string[] = [];
  const rawWrites: string[] = [];
  const supportVFlash = options?.supportVFlash ?? true;

  let dataCb: ((data: string | Uint8Array) => void) | null = null;
  let openCb: (() => void) | null = null;
  let closeCb: ((err?: unknown) => void) | null = null;
  let readyState = 0;

  const emitPacket = (payload: string): void => {
    const pkt = encodeGdbPacket(payload);
    // Split into two chunks to test streaming frame reassembly
    const mid = Math.max(1, Math.floor(pkt.length / 2));
    queueMicrotask(() => {
      dataCb?.("+" + pkt.slice(0, mid));
      dataCb?.(pkt.slice(mid));
    });
  };

  const emitConsoleAndOk = (consoleText: string): void => {
    const hex = Buffer.from(consoleText, "utf8").toString("hex");
    const oPkt = encodeGdbPacket(`O${hex}`);
    const okPkt = encodeGdbPacket("OK");
    queueMicrotask(() => {
      dataCb?.(`+${oPkt}${okPkt}`);
    });
  };

  const handlePayload = (payload: string): void => {
    sentPackets.push(payload);

    if (payload === "?") {
      emitPacket("T05thread:01;");
      return;
    }
    if (payload === "c") {
      return;
    }
    if (payload === "g") {
      // 17 little-endian 32-bit registers (r0..r12, sp, lr, pc, xpsr)
      const buf = Buffer.alloc(17 * 4);
      for (let i = 0; i < 17; i++) {
        buf.writeUInt32LE(0x10000000 + i, i * 4);
      }
      buf.writeUInt32LE(0x20004000, 13 * 4); // sp
      buf.writeUInt32LE(0x08000101, 14 * 4); // lr
      buf.writeUInt32LE(0x08000240, 15 * 4); // pc
      emitPacket(buf.toString("hex"));
      return;
    }
    if (payload.startsWith("m")) {
      const [addrStr, lenStr] = payload.slice(1).split(",");
      const addr = Number.parseInt(addrStr!, 16);
      const len = Number.parseInt(lenStr!, 16);
      const out = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        out[i] = memory.get(addr + i) ?? 0xff;
      }
      emitPacket(out.toString("hex"));
      return;
    }
    if (payload.startsWith("M")) {
      const colonIdx = payload.indexOf(":");
      const [addrStr] = payload.slice(1, colonIdx).split(",");
      const addr = Number.parseInt(addrStr!, 16);
      const bytes = Buffer.from(payload.slice(colonIdx + 1), "hex");
      for (let i = 0; i < bytes.length; i++) {
        memory.set(addr + i, bytes[i]!);
      }
      emitPacket("OK");
      return;
    }
    if (payload.startsWith("Z0,") || payload.startsWith("Z1,")) {
      breakpoints.add(payload);
      emitPacket("OK");
      return;
    }
    if (payload.startsWith("z0,") || payload.startsWith("z1,")) {
      breakpoints.delete("Z" + payload.slice(1));
      emitPacket("OK");
      return;
    }
    if (payload.startsWith("vFlashErase:")) {
      if (!supportVFlash) {
        emitPacket("");
        return;
      }
      emitPacket("OK");
      return;
    }
    if (payload.startsWith("vFlashWrite:")) {
      const firstColon = payload.indexOf(":");
      const secondColon = payload.indexOf(":", firstColon + 1);
      const addr = Number.parseInt(payload.slice(firstColon + 1, secondColon), 16);
      const rawLatin1 = payload.slice(secondColon + 1);
      let outIdx = 0;
      for (let i = 0; i < rawLatin1.length; i++) {
        let b = rawLatin1.charCodeAt(i);
        if (b === 0x7d && i + 1 < rawLatin1.length) {
          i++;
          b = rawLatin1.charCodeAt(i) ^ 0x20;
        }
        memory.set(addr + outIdx, b);
        outIdx++;
      }
      emitPacket("OK");
      return;
    }
    if (payload === "vFlashDone") {
      emitPacket("OK");
      return;
    }
    if (payload.startsWith("qRcmd,")) {
      const cmd = Buffer.from(payload.slice(6), "hex").toString("utf8");
      if (cmd.startsWith("reset")) {
        emitConsoleAndOk("target halted due to debug-request\n");
        return;
      }
      if (cmd.startsWith("rtt read")) {
        emitConsoleAndOk("[RTT] boot ok: v1.4.2\n");
        return;
      }
      emitPacket("OK");
      return;
    }
    emitPacket("");
  };

  let rxAccum = "";
  const transport: DebugProbeTransport = {
    get readyState() {
      return readyState;
    },
    send(data: string | Uint8Array) {
      const str = typeof data === "string" ? data : Buffer.from(data).toString("latin1");
      rawWrites.push(str);
      rxAccum += str;
      while (rxAccum.length > 0) {
        if (rxAccum[0] === "+" || rxAccum[0] === "-") {
          rxAccum = rxAccum.slice(1);
          continue;
        }
        if (rxAccum[0] === "\x03") {
          rxAccum = rxAccum.slice(1);
          sentPackets.push("<CTRL-C>");
          emitPacket("S02");
          continue;
        }
        const dollar = rxAccum.indexOf("$");
        if (dollar === -1) {
          rxAccum = "";
          break;
        }
        if (dollar > 0) rxAccum = rxAccum.slice(dollar);
        const hash = rxAccum.indexOf("#", 1);
        if (hash === -1 || hash + 3 > rxAccum.length) break;
        const frame = rxAccum.slice(0, hash + 3);
        rxAccum = rxAccum.slice(hash + 3);
        const decoded = decodeGdbPacket(frame);
        handlePayload(decoded.payload);
      }
    },
    close() {
      readyState = 3;
      closeCb?.();
    },
    onData(cb) {
      dataCb = cb;
    },
    onOpen(cb) {
      openCb = cb;
      queueMicrotask(() => {
        readyState = 1;
        openCb?.();
      });
    },
    onClose(cb) {
      closeCb = cb;
    },
    onError() {},
  };

  return { transport, sentPackets, rawWrites, memory, breakpoints };
}

describe("GDB RSP Codec & EmbeddedDebugProbe Suite", () => {
  it("encodeGdbPacket and decodeGdbPacket compute and verify $...#cc checksums", () => {
    const pkt = encodeGdbPacket("qSupported:multiprocess+");
    assert.ok(pkt.startsWith("$qSupported:multiprocess+#"));
    assert.strictEqual(computeGdbChecksum("OK"), "9a");
    assert.strictEqual(encodeGdbPacket("OK"), "$OK#9a");

    const decoded = decodeGdbPacket("+$OK#9a");
    assert.strictEqual(decoded.payload, "OK");
    assert.strictEqual(decoded.checksum, "9a");
    assert.strictEqual(decoded.ack, "+");

    assert.throws(() => decodeGdbPacket("$OK#00"), /checksum mismatch/i);
    assert.throws(() => decodeGdbPacket("OK#9a"), /expected '\$'/i);
  });

  it("parseIntelHex parses extended linear address records and coalesces segments", () => {
    // Extended linear address 0x0800 -> base 0x08000000
    // Record: :020000040800F2
    // Data at 0x0000: 4 bytes 01 02 03 04 -> :0400000001020304F2
    // EOF: :00000001FF
    const ihex = [":020000040800F2", ":0400000001020304F2", ":00000001FF"].join("\n");
    const segs = parseIntelHex(ihex);
    assert.strictEqual(segs.length, 1);
    assert.strictEqual(segs[0]!.address, 0x08000000);
    assert.deepStrictEqual(Array.from(segs[0]!.data), [1, 2, 3, 4]);
  });

  it("full EmbeddedDebugProbe lifecycle: connect, halt/resume/reset, mem/regs, breakpoints, vFlash, RTT", async () => {
    const mock = createMockGdbServerTransport({ supportVFlash: true });
    const probe = new EmbeddedDebugProbe({ transportFactory: () => mock.transport });

    const conn = await probe.connect({
      backend: "probe-rs",
      host: "127.0.0.1",
      chip: "STM32F407VG",
      protocol: "swd",
    });
    assert.strictEqual(conn.connected, true);
    assert.strictEqual(conn.port, 1337);
    assert.strictEqual(probe.isConnected(), true);

    const halt1 = await probe.halt();
    assert.strictEqual(halt1.kind, "thread_signal");
    assert.strictEqual(halt1.signal, 5);
    assert.strictEqual(halt1.threadId, "01");

    const res = await probe.resume();
    assert.strictEqual(res.resumed, true);
    const halt2 = await probe.halt();
    assert.strictEqual(halt2.kind, "signal");
    assert.strictEqual(halt2.signal, 2);
    assert.ok(mock.sentPackets.includes("<CTRL-C>"));

    await probe.writeMemory(0x20000000, "deadbeef");
    const mem = await probe.readMemory(0x20000000, 4);
    assert.strictEqual(mem.hex, "deadbeef");
    assert.strictEqual(mem.addressHex, "0x20000000");

    const regs = await probe.readRegisters();
    assert.strictEqual(regs.registerCount, 17);
    assert.strictEqual(regs.named["sp"], 0x20004000);
    assert.strictEqual(regs.named["pc"], 0x08000240);

    const bp = await probe.setBreakpoint(0x08000240);
    assert.strictEqual(bp.active, true);
    assert.strictEqual(mock.breakpoints.size, 1);
    const rbp = await probe.removeBreakpoint(0x08000240);
    assert.strictEqual(rbp.removed, true);
    assert.strictEqual(mock.breakpoints.size, 0);

    // Dry-run flash does not modify memory
    const dry = await probe.flashFirmware("01020304", { baseAddress: 0x08001000, dryRun: true });
    assert.strictEqual(dry.dryRun, true);
    assert.strictEqual(dry.flashed, false);
    assert.strictEqual(dry.totalBytes, 4);
    assert.strictEqual(mock.memory.has(0x08001000), false);

    // Live flash with vFlash + binary escaping (# $ }) + verify
    const payload = new Uint8Array([0x23, 0x24, 0x7d, 0x2a, 0xaa, 0x55]);
    const flashRes = await probe.flashFirmware(payload, {
      baseAddress: 0x08002000,
      verify: true,
      resetAfterFlash: true,
    });
    assert.strictEqual(flashRes.flashed, true);
    assert.strictEqual(flashRes.verified, true);
    assert.strictEqual(flashRes.method, "vflash");
    assert.strictEqual(flashRes.resetAfterFlash, true);

    // Monitor RTT read
    const rtt = await probe.readRttChannel(0, 1024);
    assert.strictEqual(rtt.source, "monitor");
    assert.match(rtt.text, /\[RTT\] boot ok/);

    probe.disconnect();
    assert.strictEqual(probe.isConnected(), false);
  });

  it("falls back to memory writes when vFlash is unsupported and reads SEGGER RTT control block", async () => {
    const mock = createMockGdbServerTransport({ supportVFlash: false });
    const probe = new EmbeddedDebugProbe({ transportFactory: () => mock.transport });
    await probe.connect({ backend: "openocd", rttControlBlockAddr: 0x20001000 });

    const flashRes = await probe.flashFirmware("cafebabe", {
      baseAddress: 0x08000000,
      verify: true,
    });
    assert.strictEqual(flashRes.method, "memory");
    assert.strictEqual(flashRes.verified, true);

    // Populate SEGGER RTT Control Block at 0x20001000 in mock SRAM
    const cbAddr = 0x20001000;
    const hdr = Buffer.alloc(24);
    hdr.write("SEGGER RTT\0\0\0\0\0\0", 0, "ascii");
    hdr.writeInt32LE(1, 16); // MaxNumUpBuffers
    hdr.writeInt32LE(1, 20); // MaxNumDownBuffers
    for (let i = 0; i < hdr.length; i++) mock.memory.set(cbAddr + i, hdr[i]!);

    const ringAddr = 0x20002000;
    const ringSize = 16;
    const msg = Buffer.from("HELLO_RTT", "utf8");
    // Write with wrap-around: RdOff=12, WrOff=5 => 4 bytes at [12..16) + 5 bytes at [0..5) = 9 bytes
    for (let i = 0; i < 4; i++) mock.memory.set(ringAddr + 12 + i, msg[i]!);
    for (let i = 0; i < 5; i++) mock.memory.set(ringAddr + i, msg[4 + i]!);

    const desc = Buffer.alloc(24);
    desc.writeUInt32LE(0x20001800, 0); // sName
    desc.writeUInt32LE(ringAddr, 4); // pBuffer
    desc.writeUInt32LE(ringSize, 8); // SizeOfBuffer
    desc.writeUInt32LE(5, 12); // WrOff
    desc.writeUInt32LE(12, 16); // RdOff
    desc.writeUInt32LE(0, 20); // Flags
    for (let i = 0; i < desc.length; i++) mock.memory.set(cbAddr + 24 + i, desc[i]!);

    const rtt = await probe.readRttChannel(0, 64);
    assert.strictEqual(rtt.source, "control-block");
    assert.strictEqual(rtt.text, "HELLO_RTT");
    assert.strictEqual(rtt.byteCount, 9);

    // Verify RdOff was updated to WrOff (5)
    const rdOffUpdated = await probe.readMemory(cbAddr + 24 + 16, 4);
    assert.strictEqual(Buffer.from(rdOffUpdated.bytes).readUInt32LE(0), 5);

    probe.disconnect();
  });

  it("createTcpGdbTransport communicates over real loopback TCP socket", async () => {
    const server = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (text.includes("$?#3f")) {
          socket.write("+" + encodeGdbPacket("S05"));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;

    try {
      const probe = new EmbeddedDebugProbe({
        transportFactory: (t) => createTcpGdbTransport(t.host ?? "127.0.0.1", t.port ?? addr.port),
      });
      await probe.connect({ host: "127.0.0.1", port: addr.port });
      const stop = await probe.halt();
      assert.strictEqual(stop.kind, "signal");
      assert.strictEqual(stop.signal, 5);
      probe.disconnect();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
