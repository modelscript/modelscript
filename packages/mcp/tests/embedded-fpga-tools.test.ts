// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TclSessionTransport } from "@modelscript/eda";
import { decodeGdbPacket, encodeGdbPacket, type DebugProbeTransport } from "@modelscript/exchange";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import {
  registerEmbeddedFpgaTools,
  setEmbeddedProbeTransportFactoryForTests,
  setVivadoTransportFactoryForTests,
} from "../src/tools/embedded-fpga-tools.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

function createMockProbeTransport(): { transport: DebugProbeTransport; memory: Map<number, number> } {
  const memory = new Map<number, number>();
  let dataCb: ((data: string | Uint8Array) => void) | null = null;
  let readyState = 0;

  const reply = (payload: string) => {
    queueMicrotask(() => dataCb?.("+" + encodeGdbPacket(payload)));
  };

  let rx = "";
  const transport: DebugProbeTransport = {
    get readyState() {
      return readyState;
    },
    send(data) {
      const s = typeof data === "string" ? data : Buffer.from(data).toString("latin1");
      rx += s;
      while (rx.length > 0) {
        if (rx[0] === "+" || rx[0] === "-") {
          rx = rx.slice(1);
          continue;
        }
        const d = rx.indexOf("$");
        if (d === -1) {
          rx = "";
          break;
        }
        if (d > 0) rx = rx.slice(d);
        const h = rx.indexOf("#", 1);
        if (h === -1 || h + 3 > rx.length) break;
        const frame = rx.slice(0, h + 3);
        rx = rx.slice(h + 3);
        const { payload } = decodeGdbPacket(frame);

        if (payload === "?") {
          reply("S05");
        } else if (payload === "g") {
          const buf = Buffer.alloc(17 * 4);
          buf.writeUInt32LE(0x20008000, 13 * 4);
          buf.writeUInt32LE(0x08000120, 15 * 4);
          reply(buf.toString("hex"));
        } else if (payload.startsWith("m")) {
          const [a, l] = payload.slice(1).split(",");
          const addr = Number.parseInt(a!, 16);
          const len = Number.parseInt(l!, 16);
          const out = Buffer.alloc(len);
          for (let i = 0; i < len; i++) out[i] = memory.get(addr + i) ?? 0x00;
          reply(out.toString("hex"));
        } else if (payload.startsWith("M")) {
          const c = payload.indexOf(":");
          const [a] = payload.slice(1, c).split(",");
          const addr = Number.parseInt(a!, 16);
          const bytes = Buffer.from(payload.slice(c + 1), "hex");
          for (let i = 0; i < bytes.length; i++) memory.set(addr + i, bytes[i]!);
          reply("OK");
        } else if (
          payload.startsWith("vFlashErase:") ||
          payload.startsWith("vFlashWrite:") ||
          payload === "vFlashDone"
        ) {
          if (payload.startsWith("vFlashWrite:")) {
            const c1 = payload.indexOf(":");
            const c2 = payload.indexOf(":", c1 + 1);
            const addr = Number.parseInt(payload.slice(c1 + 1, c2), 16);
            const bytes = Buffer.from(payload.slice(c2 + 1), "latin1");
            for (let i = 0; i < bytes.length; i++) memory.set(addr + i, bytes[i]!);
          }
          reply("OK");
        } else if (payload.startsWith("qRcmd,")) {
          const cmd = Buffer.from(payload.slice(6), "hex").toString("utf8");
          if (cmd.startsWith("rtt read")) {
            const hexOut = Buffer.from("sensor_tick=42\n", "utf8").toString("hex");
            queueMicrotask(() => dataCb?.("+" + encodeGdbPacket(`O${hexOut}`) + encodeGdbPacket("OK")));
          } else {
            reply("OK");
          }
        } else if (payload.startsWith("Z") || payload.startsWith("z")) {
          reply("OK");
        } else {
          reply("");
        }
      }
    },
    close() {
      readyState = 3;
    },
    onData(cb) {
      dataCb = cb;
    },
    onOpen(cb) {
      queueMicrotask(() => {
        readyState = 1;
        cb();
      });
    },
    onClose() {},
    onError() {},
  };

  return { transport, memory };
}

function createMockVivadoTransport(): { transport: TclSessionTransport; commands: string[] } {
  let isOpen = true;
  let stdoutCb: ((chunk: string) => void) | null = null;
  let exitCb: ((code: number | null) => void) | null = null;
  const commands: string[] = [];

  const transport: TclSessionTransport = {
    get isOpen() {
      return isOpen;
    },
    write(data: string) {
      commands.push(data);
      const token = /__MSX_TCL_OK_(\d+)__/.exec(data)?.[1] ?? "1";
      queueMicrotask(() => {
        stdoutCb?.(`Vivado% ran_ok\n__MSX_TCL_OK_${token}__\n`);
      });
    },
    close() {
      isOpen = false;
      exitCb?.(0);
    },
    onStdout(cb) {
      stdoutCb = cb;
    },
    onStderr() {},
    onExit(cb) {
      exitCb = cb;
    },
    onError() {},
  };

  return { transport, commands };
}

describe("Embedded Debug Probe & Vivado FPGA MCP Tools Suite", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;
  if (!tools["embedded_probe_connect"]) {
    registerEmbeddedFpgaTools(server, ctx);
  }

  it("embedded probe lifecycle: connect, flash (dryRun + live), memory/registers, and RTT", async () => {
    const mock = createMockProbeTransport();
    setEmbeddedProbeTransportFactoryForTests(() => mock.transport);

    try {
      const connRes = await tools["embedded_probe_connect"]!.handler({
        sessionId: "mcu_test",
        backend: "probe-rs",
        chip: "STM32F407VG",
        haltOnConnect: true,
      });
      assert.ok(!connRes.isError, connRes.content[0]?.text);
      const connData = JSON.parse(connRes.content[0]!.text);
      assert.strictEqual(connData.connected, true);
      assert.strictEqual(connData.port, 1337);
      assert.strictEqual(connData.haltReply.signal, 5);

      const ihex = [":020000040800F2", ":04000000DEADBEEFC4", ":00000001FF"].join("\n");
      const dryRes = await tools["embedded_probe_flash"]!.handler({
        sessionId: "mcu_test",
        imagePathOrHex: ihex,
        dryRun: true,
      });
      assert.ok(!dryRes.isError, dryRes.content[0]?.text);
      const dryData = JSON.parse(dryRes.content[0]!.text);
      assert.strictEqual(dryData.dryRun, true);
      assert.strictEqual(dryData.flashed, false);

      const flashRes = await tools["embedded_probe_flash"]!.handler({
        sessionId: "mcu_test",
        imagePathOrHex: ihex,
        verify: true,
        resetAfterFlash: true,
      });
      assert.ok(!flashRes.isError, flashRes.content[0]?.text);
      const flashData = JSON.parse(flashRes.content[0]!.text);
      assert.strictEqual(flashData.flashed, true);
      assert.strictEqual(flashData.verified, true);

      const writeRes = await tools["embedded_probe_memory"]!.handler({
        sessionId: "mcu_test",
        operation: "write",
        address: "0x20000000",
        hexBytes: "aabbccdd",
      });
      assert.ok(!writeRes.isError, writeRes.content[0]?.text);

      const readRes = await tools["embedded_probe_memory"]!.handler({
        sessionId: "mcu_test",
        operation: "read",
        address: 0x20000000,
        length: 4,
      });
      assert.ok(!readRes.isError, readRes.content[0]?.text);
      assert.strictEqual(JSON.parse(readRes.content[0]!.text).hex, "aabbccdd");

      const regRes = await tools["embedded_probe_memory"]!.handler({
        sessionId: "mcu_test",
        operation: "registers",
      });
      assert.ok(!regRes.isError, regRes.content[0]?.text);
      const regData = JSON.parse(regRes.content[0]!.text);
      assert.strictEqual(regData.named.sp, 0x20008000);
      assert.strictEqual(regData.named.pc, 0x08000120);

      const rttRes = await tools["embedded_probe_rtt"]!.handler({
        sessionId: "mcu_test",
        channel: 0,
        maxBytes: 256,
      });
      assert.ok(!rttRes.isError, rttRes.content[0]?.text);
      assert.match(JSON.parse(rttRes.content[0]!.text).text, /sensor_tick=42/);
    } finally {
      setEmbeddedProbeTransportFactoryForTests(undefined);
    }
  });

  it("fpga_vivado_run and fpga_parse_timing_report execute Tcl flow and parse timing/utilization reports", async () => {
    const mock = createMockVivadoTransport();
    setVivadoTransportFactoryForTests(() => mock.transport);

    try {
      const openRes = await tools["fpga_vivado_run"]!.handler({
        sessionId: "fpga_test",
        action: "open",
        projectPath: "fpga/demo.xpr",
      });
      assert.ok(!openRes.isError, openRes.content[0]?.text);
      assert.strictEqual(JSON.parse(openRes.content[0]!.text).ok, true);

      const synthRes = await tools["fpga_vivado_run"]!.handler({
        sessionId: "fpga_test",
        action: "synth",
        jobs: 4,
      });
      assert.ok(!synthRes.isError, synthRes.content[0]?.text);
      assert.ok(mock.commands.some((c) => c.includes("launch_runs synth_1 -jobs 4")));

      const tclRes = await tools["fpga_vivado_run"]!.handler({
        sessionId: "fpga_test",
        action: "tcl",
        tclScript: "report_utilization",
        closeAfter: true,
      });
      assert.ok(!tclRes.isError, tclRes.content[0]?.text);
      assert.strictEqual(JSON.parse(tclRes.content[0]!.text).sessionOpen, false);
    } finally {
      setVivadoTransportFactoryForTests(undefined);
    }

    const timingText = [
      "    WNS(ns)      TNS(ns)  TNS Failing Endpoints  TNS Total Endpoints      WHS(ns)      THS(ns)  THS Failing Endpoints  THS Total Endpoints",
      "    -------      -------  ---------------------  -------------------      -------      -------  ---------------------  -------------------",
      "      0.750        0.000                      0                  400        0.120        0.000                      0                  400",
    ].join("\n");
    const utilText = [
      "| Site Type | Used | Fixed | Prohibited | Available | Util% |",
      "| CLB LUTs* | 800  | 0     | 0          | 20800     | 3.85  |",
      "| CLB Registers | 1200 | 0 | 0          | 41600     | 2.88  |",
      "| Block RAM Tile | 4 | 0   | 0          | 50        | 8.00  |",
      "| DSPs      | 2    | 0     | 0          | 90        | 2.22  |",
      "| Bonded IOB | 16  | 16    | 0          | 106       | 15.09 |",
    ].join("\n");

    const parseRes = await tools["fpga_parse_timing_report"]!.handler({
      timingReport: timingText,
      utilizationReport: utilText,
    });
    assert.ok(!parseRes.isError, parseRes.content[0]?.text);
    const parsed = JSON.parse(parseRes.content[0]!.text);
    assert.strictEqual(parsed.timing.wnsNs, 0.75);
    assert.strictEqual(parsed.timing.timingMet, true);
    assert.strictEqual(parsed.utilization.lut.used, 800);
    assert.strictEqual(parsed.utilization.dsp.used, 2);
  });
});
