// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { McuFirmwareSimulator } from "../src/ecad/engine/mcu-firmware-sim.js";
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
      U1: { refDes: "U1", value: "ESP32-S3", footprint: "QFN-48" },
      SW1: { refDes: "SW1", value: "Tactile Switch", footprint: "SW_PUSH_6x6" },
      R1: { refDes: "R1", value: "330R", footprint: "R_0603" },
      LED1: { refDes: "LED1", value: "Green LED", footprint: "LED_0603" },
      U_OLED: { refDes: "U_OLED", value: "SSD1306 128x64 OLED", footprint: "OLED_128x64_I2C" },
    },
  };
}

describe("McuFirmwareSimulator", () => {
  it("auto-binds MCU, button SW1, LED1, and OLED U_OLED from PCBLayout", () => {
    const layout = createTestBoardLayout();
    const sim = new McuFirmwareSimulator(layout, { vccVolts: 3.3, tickPeriodUs: 1000 });

    assert.equal(sim.getPrimaryMcuRefDes(), "U1");
    const pinMap = sim.getPinToNetMap();
    assert.equal(pinMap["GPIO2"], "BTN_NET");
    assert.equal(pinMap["2"], "BTN_NET");
    assert.equal(pinMap["GPIO13"], "LED_DRV");
    assert.equal(pinMap["13"], "LED_DRV");

    const init = sim.step(0);
    assert.equal(init.buttons.length, 1);
    assert.equal(init.buttons[0]!.refDes, "SW1");
    assert.equal(init.buttons[0]!.net, "BTN_NET");
    assert.equal(init.buttons[0]!.pressed, false);
    assert.equal(init.buttons[0]!.activeLow, true);

    assert.equal(init.leds.length, 1);
    assert.equal(init.leds[0]!.refDes, "LED1");
    assert.equal(init.leds[0]!.net, "LED_ANODE");
    assert.equal(init.leds[0]!.color, "green");
    assert.equal(init.leds[0]!.on, false);
    assert.equal(init.leds[0]!.brightness, 0);

    assert.ok(init.oled);
    assert.equal(init.oled.refDes, "U_OLED");
    assert.equal(init.oled.width, 128);
    assert.equal(init.oled.height, 64);
    assert.equal(init.oled.pixels.length, 128 * 64);
    assert.deepEqual(init.oled.textLines, []);
    assert.equal(init.netStates["VCC"], 1);
    assert.equal(init.netStates["GND"], 0);
    assert.equal(init.netStates["BTN_NET"], 1);
  });

  it("runs Arduino-subset sketch reacting to SW1 press/release, Serial.println, and OLED, and exports valid VCD", () => {
    const layout = createTestBoardLayout();
    const sim = new McuFirmwareSimulator(layout, { tickPeriodUs: 1000 });

    sim.loadArduinoSketch(`
      const int BTN_PIN = 2;
      const int LED_PIN = 13;
      int wasPressed = 0;

      void setup() {
        pinMode(BTN_PIN, INPUT_PULLUP);
        pinMode(LED_PIN, OUTPUT);
        digitalWrite(LED_PIN, LOW);
        display.clearDisplay();
        display.print("IDLE");
      }

      void loop() {
        int isPressed = !digitalRead(BTN_PIN);
        if (isPressed == 1) {
          digitalWrite(LED_PIN, HIGH);
          if (wasPressed != 1) {
            Serial.println("SW1 pressed -> LED1 ON");
            wasPressed = 1;
          }
          display.clearDisplay();
          display.drawPixel(64, 32, 1);
          display.print("PRESSED");
        } else {
          digitalWrite(LED_PIN, LOW);
          if (wasPressed != 0) {
            Serial.println("SW1 released -> LED1 OFF");
            wasPressed = 0;
          }
          display.clearDisplay();
          display.print("IDLE");
        }
        delay(5);
      }
    `);

    // Initial cycle with SW1 released
    const idleRes = sim.step();
    assert.equal(idleRes.tick, 1);
    assert.equal(idleRes.timeUs, 5000);
    assert.equal(idleRes.leds[0]!.on, false);
    assert.equal(idleRes.leds[0]!.brightness, 0);
    assert.deepEqual(idleRes.serialOutput, []);
    assert.deepEqual(idleRes.oled?.textLines, ["IDLE"]);
    assert.equal(idleRes.oled?.pixels[32 * 128 + 64], 0);

    // Press SW1 -> BTN_NET drops to 0, LED1 turns on, Serial prints, OLED updates
    sim.setButtonState("SW1", true);
    const pressedRes = sim.step();
    assert.equal(pressedRes.tick, 2);
    assert.equal(pressedRes.timeUs, 10000);
    assert.equal(pressedRes.buttons[0]!.pressed, true);
    assert.equal(pressedRes.netStates["BTN_NET"], 0);
    assert.equal(pressedRes.netStates["LED_DRV"], 1);
    assert.equal(pressedRes.netStates["LED_ANODE"], 1);
    assert.equal(pressedRes.leds[0]!.on, true);
    assert.equal(pressedRes.leds[0]!.brightness, 1);
    assert.deepEqual(pressedRes.serialOutput, ["SW1 pressed -> LED1 ON"]);
    assert.ok(pressedRes.oled);
    assert.deepEqual(pressedRes.oled.textLines, ["PRESSED"]);
    assert.equal(pressedRes.oled.pixels[32 * 128 + 64], 1);

    // Release SW1 -> BTN_NET returns to 1, LED1 turns off
    sim.setButtonState("SW1", false);
    const releasedRes = sim.runForMs(5);
    assert.equal(releasedRes.buttons[0]!.pressed, false);
    assert.equal(releasedRes.netStates["BTN_NET"], 1);
    assert.equal(releasedRes.netStates["LED_DRV"], 0);
    assert.equal(releasedRes.netStates["LED_ANODE"], 0);
    assert.equal(releasedRes.leds[0]!.on, false);
    assert.equal(releasedRes.leds[0]!.brightness, 0);
    assert.deepEqual(releasedRes.serialOutput, ["SW1 released -> LED1 OFF"]);
    assert.deepEqual(releasedRes.oled?.textLines, ["IDLE"]);
    assert.equal(releasedRes.oled?.pixels[32 * 128 + 64], 0);

    // Verify net waveform transitions
    const btnTransitions = sim.getNetWaveform("BTN_NET");
    assert.deepEqual(btnTransitions, [
      { timeUs: 5000, net: "BTN_NET", value: 0 },
      { timeUs: 10000, net: "BTN_NET", value: 1 },
    ]);

    const ledTransitions = sim.getNetWaveform("LED_ANODE");
    assert.deepEqual(ledTransitions, [
      { timeUs: 5000, net: "LED_ANODE", value: 1 },
      { timeUs: 10000, net: "LED_ANODE", value: 0 },
    ]);

    // Verify IEEE 1364 VCD output
    const vcd = sim.exportVcd();
    assert.match(vcd, /\$timescale 1us \$end/);
    assert.match(vcd, /\$var wire 1 \S+ BTN_NET \$end/);
    assert.match(vcd, /\$var wire 1 \S+ LED_DRV \$end/);
    assert.match(vcd, /\$var wire 1 \S+ LED_ANODE \$end/);
    assert.match(vcd, /\$enddefinitions \$end/);
    assert.match(vcd, /\$dumpvars/);
    assert.match(vcd, /#5000/);
    assert.match(vcd, /#10000/);
  });

  it("supports analogWrite PWM brightness, setNetLogic, and custom setStepHandler", () => {
    const layout = createTestBoardLayout();
    const sim = new McuFirmwareSimulator(layout, { tickPeriodUs: 500 });

    sim.setStepHandler((ctx) => {
      if (ctx.tick === 0) {
        ctx.analogWrite("GPIO13", 128);
        ctx.serialPrintln("PWM 50%");
      } else {
        ctx.digitalWrite("GPIO13", 0);
      }
    });

    const t1 = sim.step();
    assert.equal(t1.leds[0]!.on, true);
    assert.ok(Math.abs(t1.leds[0]!.brightness - 128 / 255) < 1e-6);
    assert.deepEqual(t1.serialOutput, ["PWM 50%"]);

    const t2 = sim.step();
    assert.equal(t2.leds[0]!.on, false);
    assert.equal(t2.leds[0]!.brightness, 0);

    sim.setNetLogic("I2C_SDA", 1);
    const t3 = sim.step(0);
    assert.equal(t3.netStates["I2C_SDA"], 1);
    const sdaWave = sim.getNetWaveform("I2C_SDA");
    assert.equal(sdaWave.length, 1);
    assert.equal(sdaWave[0]!.value, 1);
  });
});
