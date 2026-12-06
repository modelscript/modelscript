// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { McuFirmwareSimulator } from "../src/ecad/engine/mcu-firmware-sim.js";
import {
  Rv32iCore,
  assembleRv32i,
  attachRv32iToSimulator,
  encodeRv32i,
  formatIntelHex,
  parseIntelHex,
  wordsToBytes,
} from "../src/ecad/engine/rv32i-core.js";
import type { PCBLayout } from "../src/ecad/gerber.js";
import type { NetlistGraph } from "../src/ecad/netlist.js";

function createTestBoardLayout(): PCBLayout {
  const netlist: NetlistGraph = {
    components: [
      {
        name: "U1",
        pins: ["VCC", "GND", "GPIO2", "GPIO13", "SDA", "SCL"],
        placement: { footprint: "QFN-48", layer: "TopCopper", x: 25, y: 25, angle: 0 },
      },
      {
        name: "SW1",
        pins: ["1", "2"],
        placement: { footprint: "SW_PUSH_6x6", layer: "TopCopper", x: 10, y: 15, angle: 0 },
      },
      {
        name: "R1",
        pins: ["1", "2"],
        placement: { footprint: "R_0603", layer: "TopCopper", x: 35, y: 15, angle: 0 },
      },
      {
        name: "LED1",
        pins: ["A", "K"],
        placement: { footprint: "LED_0603", layer: "TopCopper", x: 40, y: 15, angle: 0 },
      },
      {
        name: "U_OLED",
        pins: ["VCC", "GND", "SDA", "SCL"],
        placement: { footprint: "OLED_128x64_I2C", layer: "TopCopper", x: 25, y: 45, angle: 0 },
      },
    ],
    nets: [
      {
        id: "VCC",
        pins: [
          { name: "U1.VCC", component: "U1", localName: "VCC" },
          { name: "U_OLED.VCC", component: "U_OLED", localName: "VCC" },
        ],
      },
      {
        id: "GND",
        pins: [
          { name: "U1.GND", component: "U1", localName: "GND" },
          { name: "SW1.2", component: "SW1", localName: "2" },
          { name: "LED1.K", component: "LED1", localName: "K" },
          { name: "U_OLED.GND", component: "U_OLED", localName: "GND" },
        ],
      },
      {
        id: "BTN_NET",
        pins: [
          { name: "U1.GPIO2", component: "U1", localName: "GPIO2" },
          { name: "SW1.1", component: "SW1", localName: "1" },
        ],
      },
      {
        id: "LED_DRV",
        pins: [
          { name: "U1.GPIO13", component: "U1", localName: "GPIO13" },
          { name: "R1.1", component: "R1", localName: "1" },
        ],
      },
      {
        id: "LED_ANODE",
        pins: [
          { name: "R1.2", component: "R1", localName: "2" },
          { name: "LED1.A", component: "LED1", localName: "A" },
        ],
      },
      {
        id: "I2C_SDA",
        pins: [
          { name: "U1.SDA", component: "U1", localName: "SDA" },
          { name: "U_OLED.SDA", component: "U_OLED", localName: "SDA" },
        ],
      },
      {
        id: "I2C_SCL",
        pins: [
          { name: "U1.SCL", component: "U1", localName: "SCL" },
          { name: "U_OLED.SCL", component: "U_OLED", localName: "SCL" },
        ],
      },
    ],
    totalPins: 18,
    totalConnections: 11,
  };

  return {
    traces: [],
    pads: [],
    vias: [],
    outline: {
      vertices: [
        [0, 0],
        [60, 0],
        [60, 60],
        [0, 60],
      ],
    },
    netlist,
    bom: {
      U1: { refDes: "U1", value: "CH32V003", footprint: "QFN-48" },
      SW1: { refDes: "SW1", value: "Tactile Switch", footprint: "SW_PUSH_6x6" },
      R1: { refDes: "R1", value: "330R", footprint: "R_0603" },
      LED1: { refDes: "LED1", value: "Green LED", footprint: "LED_0603" },
      U_OLED: { refDes: "U_OLED", value: "SSD1306 128x64 OLED", footprint: "OLED_128x64_I2C" },
    },
  };
}

describe("Intel HEX parser and formatter", () => {
  it("round-trips binary images through formatIntelHex and parseIntelHex", () => {
    const original = new Uint8Array(40);
    for (let i = 0; i < original.length; i++) {
      original[i] = (i * 17 + 5) & 0xff;
    }

    const hex = formatIntelHex(original, 0);
    const parsed = parseIntelHex(hex);
    assert.deepEqual(parsed, original);
  });

  it("supports extended linear (04), extended segment (02), and start address (03/05) records", () => {
    const payload = new Uint8Array([0x13, 0x00, 0x00, 0x00, 0x73, 0x00, 0x00, 0x00]);
    const hexWithLinear = formatIntelHex(payload, 0x00010004);
    assert.match(hexWithLinear, /:020000040001F9/);

    const parsedLinear = parseIntelHex(hexWithLinear);
    assert.equal(parsedLinear.length, 0x00010004 + payload.length);
    assert.deepEqual(parsedLinear.subarray(0x00010004), payload);

    // Record type 02 (segment 0x0100 => base 0x1000), type 03, type 05, type 00, type 01
    const hexSegment = [
      ":020000020100FB",
      ":0400000300000000F9",
      ":0400000500000000F7",
      ":02001000ABCD76",
      ":00000001FF",
    ].join("\n");
    const parsedSeg = parseIntelHex(hexSegment);
    assert.equal(parsedSeg.length, 0x1012);
    assert.equal(parsedSeg[0x1010], 0xab);
    assert.equal(parsedSeg[0x1011], 0xcd);
  });

  it("rejects corrupted Intel HEX checksums and malformed records", () => {
    const badChecksum = ":0400000013000000E8\n:00000001FF";
    assert.throws(() => parseIntelHex(badChecksum), /checksum/i);

    assert.throws(() => parseIntelHex("0400000013000000E9"), /does not start with ':'/);
    assert.throws(() => parseIntelHex(":040000991300000050"), /Unsupported Intel HEX record type/);
  });
});

describe("RV32I Assembler and Rv32iCore", () => {
  it("encodes individual instructions and executes ALU, shift, and x0 hardwiring", () => {
    assert.equal(encodeRv32i("NOP"), 0x00000013);
    assert.equal(encodeRv32i("ECALL"), 0x00000073);

    const words = assembleRv32i([
      "ADDI x0, x0, 123", // x0 remains 0
      "ADDI a0, zero, 10", // a0 = 10
      "ADDI a1, zero, -3", // a1 = -3 (0xfffffffd)
      "ADD a2, a0, a1", // a2 = 7
      "SUB a3, a0, a1", // a3 = 13
      "SLLI a4, a2, 2", // a4 = 28
      "SRLI a5, a4, 1", // a5 = 14
      "SRAI t0, a1, 1", // t0 = -2 (0xfffffffe)
      "SLTI t1, a1, 0", // t1 = 1 (-3 < 0)
      "SLT t2, a0, a1", // t2 = 0 (10 < -3 is false)
      "XORI t3, a0, 0x0f", // t3 = 5
      "ORI t4, t3, 0x10", // t4 = 21
      "ANDI t5, t4, 0x07", // t5 = 5
      "XOR s0, a0, t5", // s0 = 15
      "OR s1, a0, t5", // s1 = 15
      "AND s2, a0, t5", // s2 = 0
      "SLL s3, t5, t5", // s3 = 5 << 5 = 160
      "SRL s4, s3, t5", // s4 = 5
      "SRA s5, t0, t5", // s5 = -1 (0xffffffff)
      "LI s6, 0x12345800", // LUI + ADDI with bit-11 carry compensation
      "AUIPC s7, 1", // pc (0x54) + 0x1000
      "ECALL",
    ]);

    const core = new Rv32iCore();
    core.loadBinary(wordsToBytes(words));
    const res = core.run(100);

    assert.equal(res.halted, true);
    assert.equal(res.executed, words.length);
    assert.equal(core.getReg(0), 0);
    assert.equal(core.getReg(10), 10); // a0
    assert.equal(core.getReg(11) | 0, -3); // a1
    assert.equal(core.getReg(12), 7); // a2
    assert.equal(core.getReg(13), 13); // a3
    assert.equal(core.getReg(14), 28); // a4
    assert.equal(core.getReg(15), 14); // a5
    assert.equal(core.getReg(5) | 0, -2); // t0
    assert.equal(core.getReg(6), 1); // t1
    assert.equal(core.getReg(7), 0); // t2
    assert.equal(core.getReg(28), 5); // t3
    assert.equal(core.getReg(29), 21); // t4
    assert.equal(core.getReg(30), 5); // t5
    assert.equal(core.getReg(8), 15); // s0
    assert.equal(core.getReg(9), 15); // s1
    assert.equal(core.getReg(18), 0); // s2
    assert.equal(core.getReg(19), 160); // s3
    assert.equal(core.getReg(20), 5); // s4
    assert.equal(core.getReg(21), 0xffffffff); // s5
    assert.equal(core.getReg(22), 0x12345800); // s6
    assert.equal(core.getReg(23), 21 * 4 + 0x1000); // s7 (AUIPC at index 21)

    // Subsequent step while halted stays halted
    const extra = core.step();
    assert.equal(extra.halted, true);
  });

  it("executes load/store (byte, half, word) and branch/loop/call-ret control flow", () => {
    const program = assembleRv32i([
      // Stack / scratch base at 0x2000
      "LI sp, 0x2000",
      "LI t0, -128",
      "SB t0, 0(sp)", // store 0x80 at 0x2000
      "LI t1, 0x8042",
      "SH t1, 2(sp)", // store 0x8042 at 0x2002
      "LI t2, 0xdeadbeef",
      "SW t2, 4(sp)", // store 0xdeadbeef at 0x2004
      "LB s0, 0(sp)", // -128 (0xffffff80)
      "LBU s1, 0(sp)", // 0x80
      "LH s2, 2(sp)", // -32702 (0xffff8042)
      "LHU s3, 2(sp)", // 0x8042
      "LW s4, 4(sp)", // 0xdeadbeef

      // Sum 1..10 via subroutine call + loop
      "LI a0, 10",
      "JAL ra, sum_to_n",
      "MV s5, a0", // s5 = 55
      "ECALL",

      "sum_to_n:",
      "LI t0, 0", // acc = 0
      "LI t1, 1", // i = 1
      "loop:",
      "BGT_UNSUPPORTED_CHECK_PASS:", // label on own line test
      "BLT a0, t1, done", // if n < i, done
      "ADD t0, t0, t1",
      "ADDI t1, t1, 1",
      "J loop",
      "done:",
      "MV a0, t0",
      "RET",
    ]);

    const core = new Rv32iCore();
    core.loadBinary(wordsToBytes(program));
    const res = core.run(500);

    assert.equal(res.halted, true);
    assert.equal(core.getReg(8) | 0, -128); // s0
    assert.equal(core.getReg(9), 0x80); // s1
    assert.equal(core.getReg(18) | 0, -32702); // s2
    assert.equal(core.getReg(19), 0x8042); // s3
    assert.equal(core.getReg(20), 0xdeadbeef); // s4
    assert.equal(core.getReg(21), 55); // s5

    // Verify reset clears registers and re-runs identically
    core.reset(0);
    assert.equal(core.halted, false);
    assert.equal(core.getReg(21), 0);
    const res2 = core.run(500);
    assert.equal(res2.halted, true);
    assert.equal(core.getReg(21), 55);
  });

  it("tests all branch variants (BEQ, BNE, BLT, BGE, BLTU, BGEU) and JALR", () => {
    const program = assembleRv32i([
      "LI t0, -1", // 0xffffffff
      "LI t1, 1",
      "LI s0, 0",
      "BEQ t0, t0, ok1",
      "ADDI s0, s0, 100",
      "ok1: BNE t0, t1, ok2",
      "ADDI s0, s0, 100",
      "ok2: BLT t0, t1, ok3", // -1 < 1 (signed)
      "ADDI s0, s0, 100",
      "ok3: BGE t1, t0, ok4", // 1 >= -1 (signed)
      "ADDI s0, s0, 100",
      "ok4: BLTU t1, t0, ok5", // 1 < 0xffffffff (unsigned)
      "ADDI s0, s0, 100",
      "ok5: BGEU t0, t1, ok6", // 0xffffffff >= 1 (unsigned)
      "ADDI s0, s0, 100",
      "ok6: ADDI s0, s0, 1",
      "ECALL",
    ]);

    const core = new Rv32iCore();
    core.loadBinary(wordsToBytes(program));
    const res = core.run(100);
    assert.equal(res.halted, true);
    assert.equal(core.getReg(8), 1);
  });
});

describe("End-to-end RV32I Intel HEX firmware on McuFirmwareSimulator PCBLayout", () => {
  it("drives GPIO_OUT LED, reads GPIO_IN button, prints HI\\n via UART_TX, draws OLED_PIXEL, and exports VCD", () => {
    const layout = createTestBoardLayout();
    const sim = new McuFirmwareSimulator(layout, { vccVolts: 3.3, tickPeriodUs: 1000 });

    // Compile RV32I assembly to Intel HEX
    const firmwareWords = assembleRv32i([
      // s0 = MMIO base (0x40000000)
      // s1 = edge-trigger latch for SW1 press
      "LI s0, 0x40000000",
      "LI t0, 0x2000", // bit 13 -> GPIO13 (LED1) OUTPUT
      "SW t0, 8(s0)", // GPIO_DIR = 0x2000
      "LI s1, 0",

      "poll_loop:",
      "LW t0, 4(s0)", // read GPIO_IN (0x40000004)
      "ANDI t0, t0, 4", // bit 2 -> GPIO2 (SW1, active-low)
      "BNE t0, zero, btn_released",

      // Button pressed (bit 2 == 0): drive LED1 HIGH
      "LI t1, 0x2000",
      "SW t1, 0(s0)", // GPIO_OUT = 0x2000
      "BNE s1, zero, poll_loop",
      "LI s1, 1",

      // Write "HI\n" to UART_TX (0x40000010)
      "LI t2, 'H'",
      "SB t2, 16(s0)",
      "LI t2, 'I'",
      "SB t2, 16(s0)",
      "LI t2, '\\n'",
      "SB t2, 16(s0)",

      // Draw pixel (64, 32, 1) to OLED_PIXEL (0x40000020): (64 | (32 << 8) | (1 << 16)) = 0x12040
      "LI t2, 0x12040",
      "SW t2, 32(s0)",
      "J poll_loop",

      "btn_released:",
      "SW zero, 0(s0)", // GPIO_OUT = 0 -> LED1 OFF
      "LI s1, 0",
      "J poll_loop",
    ]);

    const hexFirmware = formatIntelHex(wordsToBytes(firmwareWords));
    const core = new Rv32iCore();
    core.loadIntelHex(hexFirmware);

    attachRv32iToSimulator(sim, core, {
      gpioPinMap: {
        2: "GPIO2",
        13: "GPIO13",
      },
      instructionsPerTick: 200,
    });

    // Tick 1: SW1 released -> BTN_NET is HIGH (pull-up), LED1 is OFF
    const idleTick = sim.step();
    assert.equal(idleTick.netStates["BTN_NET"], 1);
    assert.equal(idleTick.netStates["LED_DRV"], 0);
    assert.equal(idleTick.leds[0]!.on, false);
    assert.deepEqual(idleTick.serialOutput, []);
    assert.equal(idleTick.oled?.pixels[32 * 128 + 64], 0);

    // Press SW1 -> BTN_NET drops to 0; next tick sets LED1 ON, prints "HI", draws OLED pixel (64, 32)
    sim.setButtonState("SW1", true);
    const pressedTick = sim.step();
    assert.equal(pressedTick.netStates["BTN_NET"], 0);
    assert.equal(pressedTick.netStates["LED_DRV"], 1);
    assert.equal(pressedTick.netStates["LED_ANODE"], 1);
    assert.equal(pressedTick.leds[0]!.on, true);
    assert.deepEqual(pressedTick.serialOutput, ["HI"]);
    assert.equal(pressedTick.oled?.pixels[32 * 128 + 64], 1);

    // Release SW1 -> BTN_NET rises to 1; next tick drives LED1 OFF
    sim.setButtonState("SW1", false);
    const releasedTick = sim.step();
    assert.equal(releasedTick.netStates["BTN_NET"], 1);
    assert.equal(releasedTick.netStates["LED_DRV"], 0);
    assert.equal(releasedTick.netStates["LED_ANODE"], 0);
    assert.equal(releasedTick.leds[0]!.on, false);

    // Export and validate IEEE 1364 VCD waveform
    const vcd = sim.exportVcd();
    assert.match(vcd, /\$timescale 1us \$end/);
    assert.match(vcd, /\$var wire 1 \S+ BTN_NET \$end/);
    assert.match(vcd, /\$var wire 1 \S+ LED_DRV \$end/);
    assert.match(vcd, /\$var wire 1 \S+ LED_ANODE \$end/);
    assert.match(vcd, /\$enddefinitions \$end/);
    assert.match(vcd, /\$dumpvars/);
    assert.match(vcd, /#1000/);
    assert.match(vcd, /#2000/);
  });
});
