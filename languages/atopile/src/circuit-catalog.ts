// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/atopile — Open-Hardware Reference Circuit Catalog.
 *
 * Provides 26 verified, parser-, linter-, and elaborator-checked `.ato` circuit
 * modules spanning power, MCU, interface, indicator, debug, sensor, motor, RF,
 * audio, and robotics reference boards.
 */

import { VERIFIED_HARDWARE_BLOCKS, type VerifiedHardwareBlock } from "./blocks.js";

export type CatalogCategory = VerifiedHardwareBlock["category"] | "sensor" | "motor" | "rf" | "audio" | "robotics";

export interface CircuitCatalogEntry {
  id: string;
  name: string;
  category: CatalogCategory;
  kind: "block" | "reference_board";
  difficulty: "starter" | "intermediate" | "advanced";
  targetDimensionsMm: [number, number];
  layerCount: 2 | 4;
  license: string;
  description: string;
  tags: string[];
  atoSource: string;
  defaultFootprints: Record<string, string>;
  electricalSpecs: Record<string, string>;
}

const BASE_BLOCK_METADATA: Record<
  string,
  Pick<CircuitCatalogEntry, "difficulty" | "targetDimensionsMm" | "layerCount" | "license">
> = {
  usb_c_power_5v: {
    difficulty: "starter",
    targetDimensionsMm: [25, 20],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
  },
  ldo_3v3_ams1117: {
    difficulty: "starter",
    targetDimensionsMm: [20, 18],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
  },
  buck_5v_to_3v3: {
    difficulty: "intermediate",
    targetDimensionsMm: [30, 22],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
  },
  mcu_esp32_s3_core: {
    difficulty: "intermediate",
    targetDimensionsMm: [35, 30],
    layerCount: 4,
    license: "CERN-OHL-P-2.0",
  },
  mcu_rp2040_core: {
    difficulty: "intermediate",
    targetDimensionsMm: [38, 30],
    layerCount: 4,
    license: "CERN-OHL-P-2.0",
  },
  i2c_pullups: {
    difficulty: "starter",
    targetDimensionsMm: [18, 15],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
  },
  status_led: {
    difficulty: "starter",
    targetDimensionsMm: [15, 12],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
  },
  can_transceiver_mcp2551: {
    difficulty: "intermediate",
    targetDimensionsMm: [28, 22],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
  },
  swd_debug_header: {
    difficulty: "starter",
    targetDimensionsMm: [20, 15],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
  },
};

const CONVERTED_BASE_BLOCKS: CircuitCatalogEntry[] = VERIFIED_HARDWARE_BLOCKS.map((block) => {
  const meta = BASE_BLOCK_METADATA[block.id] ?? {
    difficulty: "starter" as const,
    targetDimensionsMm: [25, 20] as [number, number],
    layerCount: 2 as const,
    license: "CERN-OHL-P-2.0",
  };
  return {
    ...block,
    kind: "block",
    difficulty: meta.difficulty,
    targetDimensionsMm: meta.targetDimensionsMm,
    layerCount: meta.layerCount,
    license: meta.license,
  };
});

const EXTENDED_CATALOG_ENTRIES: CircuitCatalogEntry[] = [
  // ── Sensors (4) ───────────────────────────────────────────────────────────
  {
    id: "bme280_env_sensor",
    name: "BME280 Environmental Sensor (Temp / Humidity / Pressure)",
    category: "sensor",
    kind: "block",
    difficulty: "starter",
    targetDimensionsMm: [20, 18],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "Bosch BME280 I2C barometric pressure, humidity, and temperature sensor breakout with 4.7kohm I2C pull-ups, address strap resistor, CSB pull-up, and dual 100nF supply decoupling.",
    tags: ["bme280", "sensor", "i2c", "temperature", "humidity", "pressure", "environmental"],
    atoSource: `component BME280_LGA8:
    pin gnd1
    pin csb
    pin sdi
    pin sck
    pin sdo
    pin vddio
    pin gnd2
    pin vdd

component Header4PinI2C:
    pin vcc
    pin gnd
    pin sda
    pin scl

module Bme280EnvSensor:
    signal vcc_3v3
    signal gnd
    signal sda
    signal scl
    signal csb
    signal sdo

    u_bme = new BME280_LGA8
    j_i2c = new Header4PinI2C
    c_vdd = new Capacitor
    c_vddio = new Capacitor
    r_sda = new Resistor
    r_scl = new Resistor
    r_csb = new Resistor
    r_sdo = new Resistor

    u_bme.footprint = "SOIC-8"
    u_bme.mpn = "BME280"
    j_i2c.footprint = "PinHeader_1x04"
    j_i2c.mpn = "HDR-1x04-2.54"
    c_vdd.capacitance = 100nF +/- 10%
    c_vdd.footprint = "0402"
    c_vdd.mpn = "CL05B104KO5NNNC"
    c_vddio.capacitance = 100nF +/- 10%
    c_vddio.footprint = "0402"
    c_vddio.mpn = "CL05B104KO5NNNC"
    r_sda.resistance = 4.7kohm +/- 1%
    r_sda.footprint = "0603"
    r_sda.mpn = "RC0603FR-074K7L"
    r_scl.resistance = 4.7kohm +/- 1%
    r_scl.footprint = "0603"
    r_scl.mpn = "RC0603FR-074K7L"
    r_csb.resistance = 10kohm +/- 1%
    r_csb.footprint = "0402"
    r_csb.mpn = "RC0402FR-0710KL"
    r_sdo.resistance = 10kohm +/- 1%
    r_sdo.footprint = "0402"
    r_sdo.mpn = "RC0402FR-0710KL"

    u_bme.vdd ~ u_bme.vddio ~ vcc_3v3
    u_bme.gnd1 ~ u_bme.gnd2 ~ gnd
    u_bme.sdi ~ sda
    u_bme.sck ~ scl
    u_bme.csb ~ csb
    u_bme.sdo ~ sdo

    j_i2c.vcc ~ vcc_3v3
    j_i2c.gnd ~ gnd
    j_i2c.sda ~ sda
    j_i2c.scl ~ scl

    vcc_3v3 ~> c_vdd ~> gnd
    vcc_3v3 ~> c_vddio ~> gnd
    vcc_3v3 ~> r_sda ~> sda
    vcc_3v3 ~> r_scl ~> scl
    vcc_3v3 ~> r_csb ~> csb
    sdo ~> r_sdo ~> gnd
`,
    defaultFootprints: {
      u_bme: "SOIC-8",
      j_i2c: "PinHeader_1x04",
      c_vdd: "0402",
      c_vddio: "0402",
      r_sda: "0603",
      r_scl: "0603",
      r_csb: "0402",
      r_sdo: "0402",
    },
    electricalSpecs: {
      supplyVoltage: "1.8V to 3.6V",
      interface: "I2C (0x76) / SPI",
      pressureRange: "300 to 1100 hPa",
      supplyCurrent: "3.6uA at 1Hz",
    },
  },
  {
    id: "mpu6050_imu_breakout",
    name: "MPU-6050 6-Axis Accelerometer & Gyroscope IMU",
    category: "sensor",
    kind: "block",
    difficulty: "intermediate",
    targetDimensionsMm: [24, 20],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "InvenSense MPU-6050 6-DOF MEMS IMU with charge-pump and regulator bypass capacitors, I2C bus pull-up resistors, AD0 address strap, and 6-pin sensor header.",
    tags: ["mpu6050", "imu", "accelerometer", "gyroscope", "i2c", "sensor", "mems"],
    atoSource: `component MPU6050_QFN24:
    pin clkin
    pin aux_da
    pin aux_cl
    pin vlogic
    pin ad0
    pin regout
    pin fsync
    pin int_out
    pin vdd
    pin gnd
    pin cpout
    pin scl
    pin sda

component Header6PinIMU:
    pin vcc
    pin gnd
    pin scl
    pin sda
    pin int_pin
    pin ad0

module Mpu6050ImuBreakout:
    signal vcc_3v3
    signal gnd
    signal sda
    signal scl
    signal regout
    signal cpout
    signal int_sig
    signal ad0_sig

    u_imu = new MPU6050_QFN24
    j_imu = new Header6PinIMU
    c_vdd = new Capacitor
    c_vlogic = new Capacitor
    c_cpout = new Capacitor
    c_regout = new Capacitor
    r_sda = new Resistor
    r_scl = new Resistor
    r_ad0 = new Resistor

    u_imu.footprint = "QFN-32"
    u_imu.mpn = "MPU-6050"
    j_imu.footprint = "PinHeader_1x06"
    j_imu.mpn = "HDR-1x06-2.54"
    c_vdd.capacitance = 100nF +/- 10%
    c_vdd.footprint = "0402"
    c_vdd.mpn = "CL05B104KO5NNNC"
    c_vlogic.capacitance = 10nF +/- 10%
    c_vlogic.footprint = "0402"
    c_vlogic.mpn = "CL05B103KO5NNNC"
    c_cpout.capacitance = 2.2nF +/- 10%
    c_cpout.footprint = "0402"
    c_cpout.mpn = "CL05B222KB5NNNC"
    c_regout.capacitance = 100nF +/- 10%
    c_regout.footprint = "0402"
    c_regout.mpn = "CL05B104KO5NNNC"
    r_sda.resistance = 4.7kohm +/- 1%
    r_sda.footprint = "0603"
    r_sda.mpn = "RC0603FR-074K7L"
    r_scl.resistance = 4.7kohm +/- 1%
    r_scl.footprint = "0603"
    r_scl.mpn = "RC0603FR-074K7L"
    r_ad0.resistance = 10kohm +/- 1%
    r_ad0.footprint = "0402"
    r_ad0.mpn = "RC0402FR-0710KL"

    u_imu.vdd ~ u_imu.vlogic ~ vcc_3v3
    u_imu.gnd ~ u_imu.clkin ~ u_imu.fsync ~ gnd
    u_imu.sda ~ sda
    u_imu.scl ~ scl
    u_imu.regout ~ regout
    u_imu.cpout ~ cpout
    u_imu.int_out ~ int_sig
    u_imu.ad0 ~ ad0_sig

    j_imu.vcc ~ vcc_3v3
    j_imu.gnd ~ gnd
    j_imu.scl ~ scl
    j_imu.sda ~ sda
    j_imu.int_pin ~ int_sig
    j_imu.ad0 ~ ad0_sig

    vcc_3v3 ~> c_vdd ~> gnd
    vcc_3v3 ~> c_vlogic ~> gnd
    cpout ~> c_cpout ~> gnd
    regout ~> c_regout ~> gnd
    vcc_3v3 ~> r_sda ~> sda
    vcc_3v3 ~> r_scl ~> scl
    ad0_sig ~> r_ad0 ~> gnd
`,
    defaultFootprints: {
      u_imu: "QFN-32",
      j_imu: "PinHeader_1x06",
      c_vdd: "0402",
      c_vlogic: "0402",
      c_cpout: "0402",
      c_regout: "0402",
      r_sda: "0603",
      r_scl: "0603",
      r_ad0: "0402",
    },
    electricalSpecs: {
      supplyVoltage: "2.375V to 3.46V",
      gyroRange: "+/- 250 to 2000 deg/s",
      accelRange: "+/- 2g to 16g",
      interface: "I2C (400kHz, addr 0x68)",
    },
  },
  {
    id: "ina219_current_sense",
    name: "INA219 High-Side I2C Current & Power Monitor",
    category: "sensor",
    kind: "block",
    difficulty: "starter",
    targetDimensionsMm: [25, 20],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "TI INA219 bidirectional high-side current, bus voltage, and power monitor with 0.1-ohm 1% 1206 shunt resistor, I2C pull-ups, and decoupling capacitor.",
    tags: ["ina219", "current-sense", "shunt", "power-monitor", "i2c", "sensor"],
    atoSource: `component INA219_SOIC8:
    pin in_pos
    pin in_neg
    pin gnd
    pin vs
    pin scl
    pin sda
    pin a0
    pin a1

component Header4PinBus:
    pin vin_pos
    pin vload_pos
    pin vcc
    pin gnd

component Header4PinI2C:
    pin vcc
    pin gnd
    pin sda
    pin scl

module Ina219CurrentSense:
    signal vcc_3v3
    signal gnd
    signal vin_pos
    signal vload_pos
    signal sda
    signal scl

    u_ina = new INA219_SOIC8
    r_shunt = new Resistor
    c_vs = new Capacitor
    r_sda = new Resistor
    r_scl = new Resistor
    j_bus = new Header4PinBus
    j_i2c = new Header4PinI2C

    u_ina.footprint = "SOIC-8"
    u_ina.mpn = "INA219AIDR"
    r_shunt.resistance = 100mohm +/- 1%
    r_shunt.footprint = "1206"
    r_shunt.mpn = "WSL1206R1000FEA"
    c_vs.capacitance = 100nF +/- 10%
    c_vs.footprint = "0603"
    c_vs.mpn = "CL10B104KB8NNNC"
    r_sda.resistance = 4.7kohm +/- 1%
    r_sda.footprint = "0603"
    r_sda.mpn = "RC0603FR-074K7L"
    r_scl.resistance = 4.7kohm +/- 1%
    r_scl.footprint = "0603"
    r_scl.mpn = "RC0603FR-074K7L"
    j_bus.footprint = "PinHeader_1x04"
    j_bus.mpn = "HDR-1x04-2.54"
    j_i2c.footprint = "PinHeader_1x04"
    j_i2c.mpn = "HDR-1x04-2.54"

    u_ina.vs ~ vcc_3v3
    u_ina.gnd ~ u_ina.a0 ~ u_ina.a1 ~ gnd
    u_ina.in_pos ~ vin_pos
    u_ina.in_neg ~ vload_pos
    u_ina.sda ~ sda
    u_ina.scl ~ scl

    j_bus.vin_pos ~ vin_pos
    j_bus.vload_pos ~ vload_pos
    j_bus.vcc ~ vcc_3v3
    j_bus.gnd ~ gnd

    j_i2c.vcc ~ vcc_3v3
    j_i2c.gnd ~ gnd
    j_i2c.sda ~ sda
    j_i2c.scl ~ scl

    vin_pos ~> r_shunt ~> vload_pos
    vcc_3v3 ~> c_vs ~> gnd
    vcc_3v3 ~> r_sda ~> sda
    vcc_3v3 ~> r_scl ~> scl
`,
    defaultFootprints: {
      u_ina: "SOIC-8",
      r_shunt: "1206",
      c_vs: "0603",
      r_sda: "0603",
      r_scl: "0603",
      j_bus: "PinHeader_1x04",
      j_i2c: "PinHeader_1x04",
    },
    electricalSpecs: {
      busVoltageRange: "0V to 26V",
      shuntResistor: "0.1ohm +/- 1% (1W)",
      maxMeasureCurrent: "3.2A",
      adcResolution: "12-bit (0.8mA LSB)",
    },
  },
  {
    id: "ntc_thermistor_divider",
    name: "NTC 10kOhm Thermistor RC-Filtered Analog Divider",
    category: "sensor",
    kind: "block",
    difficulty: "starter",
    targetDimensionsMm: [18, 14],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "10kohm NTC thermistor half-bridge temperature sensor with precision 0.1% reference resistor, 1kohm/100nF anti-aliasing low-pass filter, and 4-pin analog header.",
    tags: ["ntc", "thermistor", "temperature", "analog", "adc", "sensor", "filter"],
    atoSource: `component Header4PinAnalog:
    pin vcc
    pin gnd
    pin adc_out
    pin raw_div

module NtcThermistorDivider:
    signal vcc_3v3
    signal gnd
    signal div_node
    signal adc_out

    r_ref = new Resistor
    r_ntc = new Resistor
    r_filt = new Resistor
    c_filt = new Capacitor
    j_out = new Header4PinAnalog

    r_ref.resistance = 10kohm +/- 0.1%
    r_ref.footprint = "0603"
    r_ref.mpn = "ERA-3AEB103V"
    r_ntc.resistance = 10kohm +/- 1%
    r_ntc.footprint = "0603"
    r_ntc.mpn = "NCP18XH103F03RB"
    r_filt.resistance = 1kohm +/- 1%
    r_filt.footprint = "0603"
    r_filt.mpn = "RC0603FR-071KL"
    c_filt.capacitance = 100nF +/- 10%
    c_filt.footprint = "0603"
    c_filt.mpn = "CL10B104KB8NNNC"
    j_out.footprint = "PinHeader_1x04"
    j_out.mpn = "HDR-1x04-2.54"

    assert r_ref.resistance within 9.95kohm to 10.05kohm

    j_out.vcc ~ vcc_3v3
    j_out.gnd ~ gnd
    j_out.adc_out ~ adc_out
    j_out.raw_div ~ div_node

    vcc_3v3 ~> r_ref ~> div_node
    div_node ~> r_ntc ~> gnd
    div_node ~> r_filt ~> adc_out
    adc_out ~> c_filt ~> gnd
`,
    defaultFootprints: {
      r_ref: "0603",
      r_ntc: "0603",
      r_filt: "0603",
      c_filt: "0603",
      j_out: "PinHeader_1x04",
    },
    electricalSpecs: {
      supplyVoltage: "3.3V",
      ntcR25: "10kohm +/- 1% (B=3380K)",
      filterCutoff: "1.59kHz (1kohm / 100nF)",
    },
  },

  // ── Motor Drivers (3) ─────────────────────────────────────────────────────
  {
    id: "drv8833_dual_hbridge",
    name: "DRV8833 Dual H-Bridge Brushed DC Motor Driver",
    category: "motor",
    kind: "block",
    difficulty: "intermediate",
    targetDimensionsMm: [32, 24],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "TI DRV8833 dual 1.5A RMS H-bridge motor driver (HTSSOP-16) with charge-pump and VINT capacitors, dual 0.2-ohm current-limit sense resistors, sleep pull-up, and motor/logic headers.",
    tags: ["drv8833", "motor", "h-bridge", "dc-motor", "pwm", "driver"],
    atoSource: `component DRV8833_TSSOP16:
    pin nsleep
    pin aout1
    pin aisense
    pin aout2
    pin bout2
    pin bisense
    pin bout1
    pin nfault
    pin bin1
    pin bin2
    pin vm
    pin vint
    pin gnd
    pin vcp
    pin ain2
    pin ain1

component Header4PinMotorOut:
    pin aout1
    pin aout2
    pin bout1
    pin bout2

component Header6PinMotorCtrl:
    pin vm
    pin gnd
    pin ain1
    pin ain2
    pin bin1
    pin bin2

module Drv8833DualHBridge:
    signal vm
    signal gnd
    signal vint
    signal vcp
    signal nsleep
    signal aisense
    signal bisense
    signal aout1
    signal aout2
    signal bout1
    signal bout2
    signal ain1
    signal ain2
    signal bin1
    signal bin2

    u_drv = new DRV8833_TSSOP16
    c_vm_bulk = new Capacitor
    c_vm_hf = new Capacitor
    c_vint = new Capacitor
    c_vcp = new Capacitor
    r_isense_a = new Resistor
    r_isense_b = new Resistor
    r_sleep = new Resistor
    j_mot = new Header4PinMotorOut
    j_ctrl = new Header6PinMotorCtrl

    u_drv.footprint = "SOIC-16"
    u_drv.mpn = "DRV8833PWPR"
    c_vm_bulk.capacitance = 10uF +/- 10%
    c_vm_bulk.footprint = "0805"
    c_vm_bulk.mpn = "CL21A106KOQNNNE"
    c_vm_hf.capacitance = 100nF +/- 10%
    c_vm_hf.footprint = "0603"
    c_vm_hf.mpn = "CL10B104KB8NNNC"
    c_vint.capacitance = 2.2uF +/- 10%
    c_vint.footprint = "0603"
    c_vint.mpn = "CL10A225KO8NNNC"
    c_vcp.capacitance = 10nF +/- 10%
    c_vcp.footprint = "0402"
    c_vcp.mpn = "CL05B103KO5NNNC"
    r_isense_a.resistance = 200mohm +/- 1%
    r_isense_a.footprint = "0805"
    r_isense_a.mpn = "RL1220S-R20-F"
    r_isense_b.resistance = 200mohm +/- 1%
    r_isense_b.footprint = "0805"
    r_isense_b.mpn = "RL1220S-R20-F"
    r_sleep.resistance = 10kohm +/- 1%
    r_sleep.footprint = "0402"
    r_sleep.mpn = "RC0402FR-0710KL"
    j_mot.footprint = "PinHeader_1x04"
    j_mot.mpn = "HDR-1x04-2.54"
    j_ctrl.footprint = "PinHeader_1x06"
    j_ctrl.mpn = "HDR-1x06-2.54"

    u_drv.vm ~ vm
    u_drv.gnd ~ gnd
    u_drv.vint ~ vint
    u_drv.vcp ~ vcp
    u_drv.nsleep ~ nsleep
    u_drv.aisense ~ aisense
    u_drv.bisense ~ bisense
    u_drv.aout1 ~ aout1
    u_drv.aout2 ~ aout2
    u_drv.bout1 ~ bout1
    u_drv.bout2 ~ bout2
    u_drv.ain1 ~ ain1
    u_drv.ain2 ~ ain2
    u_drv.bin1 ~ bin1
    u_drv.bin2 ~ bin2

    j_mot.aout1 ~ aout1
    j_mot.aout2 ~ aout2
    j_mot.bout1 ~ bout1
    j_mot.bout2 ~ bout2

    j_ctrl.vm ~ vm
    j_ctrl.gnd ~ gnd
    j_ctrl.ain1 ~ ain1
    j_ctrl.ain2 ~ ain2
    j_ctrl.bin1 ~ bin1
    j_ctrl.bin2 ~ bin2

    vm ~> c_vm_bulk ~> gnd
    vm ~> c_vm_hf ~> gnd
    vint ~> c_vint ~> gnd
    vm ~> c_vcp ~> vcp
    vm ~> r_sleep ~> nsleep
    aisense ~> r_isense_a ~> gnd
    bisense ~> r_isense_b ~> gnd
`,
    defaultFootprints: {
      u_drv: "SOIC-16",
      c_vm_bulk: "0805",
      c_vm_hf: "0603",
      c_vint: "0603",
      c_vcp: "0402",
      r_isense_a: "0805",
      r_isense_b: "0805",
      r_sleep: "0402",
      j_mot: "PinHeader_1x04",
      j_ctrl: "PinHeader_1x06",
    },
    electricalSpecs: {
      motorSupply: "2.7V to 10.8V",
      rmsCurrentPerChannel: "1.5A (2.0A peak)",
      currentLimit: "1.0A via 0.2ohm sense",
    },
  },
  {
    id: "tmc2209_stepper_stage",
    name: "TMC2209 SilentStepStick Stepper Motor Driver Stage",
    category: "motor",
    kind: "block",
    difficulty: "advanced",
    targetDimensionsMm: [35, 28],
    layerCount: 4,
    license: "CERN-OHL-P-2.0",
    description:
      "Trinamic TMC2209 StealthChop2 bipolar stepper driver with 0.11-ohm coil current-sense resistors, charge pump, 5V internal regulator decoupling, UART resistor, and STEP/DIR header.",
    tags: ["tmc2209", "stepper", "motor", "stealthchop", "uart", "driver"],
    atoSource: `component TMC2209_QFN28:
    pin vcc_io
    pin vs
    pin gnd
    pin vout_5v
    pin cpo
    pin cpi
    pin oa1
    pin oa2
    pin ob1
    pin ob2
    pin bra
    pin brb
    pin step
    pin dir
    pin enn
    pin pdn_uart

component Header4PinStepper:
    pin oa1
    pin oa2
    pin ob1
    pin ob2

component Header6PinStepCtrl:
    pin vm
    pin vcc_io
    pin gnd
    pin step
    pin dir
    pin enn

module Tmc2209StepperStage:
    signal vm
    signal vcc_io
    signal gnd
    signal v5out
    signal cpo
    signal cpi
    signal bra
    signal brb
    signal oa1
    signal oa2
    signal ob1
    signal ob2
    signal step_sig
    signal dir_sig
    signal enn_sig
    signal uart_sig

    u_tmc = new TMC2209_QFN28
    c_vm_bulk = new Capacitor
    c_vm_hf = new Capacitor
    c_vio = new Capacitor
    c_5v = new Capacitor
    c_cp = new Capacitor
    r_sense_a = new Resistor
    r_sense_b = new Resistor
    r_uart = new Resistor
    j_coils = new Header4PinStepper
    j_ctrl = new Header6PinStepCtrl

    u_tmc.footprint = "QFN-32"
    u_tmc.mpn = "TMC2209-LA-T"
    c_vm_bulk.capacitance = 47uF +/- 20%
    c_vm_bulk.footprint = "1206"
    c_vm_bulk.mpn = "CL31A476MQHNNNE"
    c_vm_hf.capacitance = 100nF +/- 10%
    c_vm_hf.footprint = "0603"
    c_vm_hf.mpn = "CL10B104KB8NNNC"
    c_vio.capacitance = 100nF +/- 10%
    c_vio.footprint = "0402"
    c_vio.mpn = "CL05B104KO5NNNC"
    c_5v.capacitance = 2.2uF +/- 10%
    c_5v.footprint = "0603"
    c_5v.mpn = "CL10A225KO8NNNC"
    c_cp.capacitance = 22nF +/- 10%
    c_cp.footprint = "0402"
    c_cp.mpn = "CL05B223KO5NNNC"
    r_sense_a.resistance = 110mohm +/- 1%
    r_sense_a.footprint = "1206"
    r_sense_a.mpn = "RL1632R-R11-F"
    r_sense_b.resistance = 110mohm +/- 1%
    r_sense_b.footprint = "1206"
    r_sense_b.mpn = "RL1632R-R11-F"
    r_uart.resistance = 1kohm +/- 1%
    r_uart.footprint = "0402"
    r_uart.mpn = "RC0402FR-071KL"
    j_coils.footprint = "PinHeader_1x04"
    j_coils.mpn = "HDR-1x04-2.54"
    j_ctrl.footprint = "PinHeader_1x06"
    j_ctrl.mpn = "HDR-1x06-2.54"

    u_tmc.vs ~ vm
    u_tmc.vcc_io ~ vcc_io
    u_tmc.gnd ~ gnd
    u_tmc.vout_5v ~ v5out
    u_tmc.cpo ~ cpo
    u_tmc.cpi ~ cpi
    u_tmc.bra ~ bra
    u_tmc.brb ~ brb
    u_tmc.oa1 ~ oa1
    u_tmc.oa2 ~ oa2
    u_tmc.ob1 ~ ob1
    u_tmc.ob2 ~ ob2
    u_tmc.step ~ step_sig
    u_tmc.dir ~ dir_sig
    u_tmc.enn ~ enn_sig
    u_tmc.pdn_uart ~ uart_sig

    j_coils.oa1 ~ oa1
    j_coils.oa2 ~ oa2
    j_coils.ob1 ~ ob1
    j_coils.ob2 ~ ob2

    j_ctrl.vm ~ vm
    j_ctrl.vcc_io ~ vcc_io
    j_ctrl.gnd ~ gnd
    j_ctrl.step ~ step_sig
    j_ctrl.dir ~ dir_sig
    j_ctrl.enn ~ enn_sig

    vm ~> c_vm_bulk ~> gnd
    vm ~> c_vm_hf ~> gnd
    vcc_io ~> c_vio ~> gnd
    v5out ~> c_5v ~> gnd
    cpo ~> c_cp ~> cpi
    bra ~> r_sense_a ~> gnd
    brb ~> r_sense_b ~> gnd
    vcc_io ~> r_uart ~> uart_sig
`,
    defaultFootprints: {
      u_tmc: "QFN-32",
      c_vm_bulk: "1206",
      c_vm_hf: "0603",
      c_vio: "0402",
      c_5v: "0603",
      c_cp: "0402",
      r_sense_a: "1206",
      r_sense_b: "1206",
      r_uart: "0402",
      j_coils: "PinHeader_1x04",
      j_ctrl: "PinHeader_1x06",
    },
    electricalSpecs: {
      motorSupply: "4.75V to 29V",
      rmsPhaseCurrent: "2.0A (2.8A peak)",
      microstepping: "256 microsteps (StealthChop2)",
    },
  },
  {
    id: "bldc_esc_gate_driver",
    name: "3-Phase BLDC Half-Bridge Gate Driver Stage",
    category: "motor",
    kind: "block",
    difficulty: "advanced",
    targetDimensionsMm: [40, 32],
    layerCount: 4,
    license: "CERN-OHL-P-2.0",
    description:
      "Bootstrap half-bridge MOSFET gate-driver power stage for BLDC ESCs with high/low-side N-FETs, gate drive resistors, bootstrap diode/cap, and low-side current-sense shunt.",
    tags: ["bldc", "esc", "gate-driver", "mosfet", "half-bridge", "motor", "power-electronics"],
    atoSource: `component HalfBridgeDriverSOIC8:
    pin vcc
    pin hin
    pin lin
    pin com
    pin lo
    pin vs
    pin ho
    pin vb

component NChannelMOSFET:
    pin g
    pin d
    pin s

component Header4PinPhase:
    pin vbat
    pin gnd
    pin phase_out
    pin isense

component Header4PinPwmIn:
    pin vcc
    pin gnd
    pin hin
    pin lin

module BldcEscGateDriver:
    signal vbat
    signal vcc_12v
    signal gnd
    signal vb
    signal vs_phase
    signal ho_gate
    signal lo_gate
    signal gh_fet
    signal gl_fet
    signal hin_sig
    signal lin_sig
    signal isense_node

    u_gd = new HalfBridgeDriverSOIC8
    q_hs = new NChannelMOSFET
    q_ls = new NChannelMOSFET
    d_boot = new Diode
    c_boot = new Capacitor
    c_vcc = new Capacitor
    c_vbat = new Capacitor
    r_gh = new Resistor
    r_gl = new Resistor
    r_shunt = new Resistor
    j_phase = new Header4PinPhase
    j_pwm = new Header4PinPwmIn

    u_gd.footprint = "SOIC-8"
    u_gd.mpn = "IR2104STRPBF"
    q_hs.footprint = "SOT-23"
    q_hs.mpn = "IRF7480MTRPBF"
    q_ls.footprint = "SOT-23"
    q_ls.mpn = "IRF7480MTRPBF"
    d_boot.footprint = "0805"
    d_boot.mpn = "BAT54HT1G"
    c_boot.capacitance = 100nF +/- 10%
    c_boot.footprint = "0603"
    c_boot.mpn = "CL10B104KB8NNNC"
    c_vcc.capacitance = 1uF +/- 10%
    c_vcc.footprint = "0603"
    c_vcc.mpn = "CL10A105KB8NNNC"
    c_vbat.capacitance = 22uF +/- 20%
    c_vbat.footprint = "1206"
    c_vbat.mpn = "CL31A226KAHNNNE"
    r_gh.resistance = 10ohm +/- 5%
    r_gh.footprint = "0603"
    r_gh.mpn = "RC0603JR-0710RL"
    r_gl.resistance = 10ohm +/- 5%
    r_gl.footprint = "0603"
    r_gl.mpn = "RC0603JR-0710RL"
    r_shunt.resistance = 10mohm +/- 1%
    r_shunt.footprint = "1206"
    r_shunt.mpn = "WSL1206R0100FEA"
    j_phase.footprint = "PinHeader_1x04"
    j_phase.mpn = "HDR-1x04-2.54"
    j_pwm.footprint = "PinHeader_1x04"
    j_pwm.mpn = "HDR-1x04-2.54"

    u_gd.vcc ~ vcc_12v
    u_gd.com ~ gnd
    u_gd.vb ~ vb
    u_gd.vs ~ vs_phase
    u_gd.ho ~ ho_gate
    u_gd.lo ~ lo_gate
    u_gd.hin ~ hin_sig
    u_gd.lin ~ lin_sig

    q_hs.d ~ vbat
    q_hs.s ~ vs_phase
    q_hs.g ~ gh_fet
    q_ls.d ~ vs_phase
    q_ls.s ~ isense_node
    q_ls.g ~ gl_fet

    j_phase.vbat ~ vbat
    j_phase.gnd ~ gnd
    j_phase.phase_out ~ vs_phase
    j_phase.isense ~ isense_node

    j_pwm.vcc ~ vcc_12v
    j_pwm.gnd ~ gnd
    j_pwm.hin ~ hin_sig
    j_pwm.lin ~ lin_sig

    vcc_12v ~> d_boot ~> vb
    vb ~> c_boot ~> vs_phase
    vcc_12v ~> c_vcc ~> gnd
    vbat ~> c_vbat ~> gnd
    ho_gate ~> r_gh ~> gh_fet
    lo_gate ~> r_gl ~> gl_fet
    isense_node ~> r_shunt ~> gnd
`,
    defaultFootprints: {
      u_gd: "SOIC-8",
      q_hs: "SOT-23",
      q_ls: "SOT-23",
      d_boot: "0805",
      c_boot: "0603",
      c_vcc: "0603",
      c_vbat: "1206",
      r_gh: "0603",
      r_gl: "0603",
      r_shunt: "1206",
      j_phase: "PinHeader_1x04",
      j_pwm: "PinHeader_1x04",
    },
    electricalSpecs: {
      gateDriveVoltage: "10V to 20V",
      busVoltageMax: "48V",
      gateResistor: "10ohm +/- 5%",
      shuntSense: "10mohm +/- 1%",
    },
  },

  // ── RF & Wireless (3) ─────────────────────────────────────────────────────
  {
    id: "lora_sx1262_rf_frontend",
    name: "SX1262 Sub-GHz LoRa Transceiver & Pi-Match RF Frontend",
    category: "rf",
    kind: "block",
    difficulty: "advanced",
    targetDimensionsMm: [36, 26],
    layerCount: 4,
    license: "CERN-OHL-P-2.0",
    description:
      "Semtech SX1262 Sub-GHz LoRa transceiver (868/915MHz) with 32MHz crystal reference, 50-ohm LC Pi-matching harmonic filter network, SMA feed header, and SPI host interface.",
    tags: ["lora", "sx1262", "rf", "sub-ghz", "915mhz", "868mhz", "spi", "antenna"],
    atoSource: `component SX1262_QFN24:
    pin vdd_in
    pin gnd1
    pin gnd2
    pin xta
    pin xtb
    pin vreg
    pin vr_pa
    pin rfi_p
    pin rfo
    pin busy
    pin dio1
    pin nrst
    pin nss
    pin sck
    pin mosi
    pin miso

component Crystal4PinRF:
    pin x1
    pin gnd1
    pin x2
    pin gnd2

component CoaxPort2Pin:
    pin rf_center
    pin shield_gnd

component Header8PinSpiRF:
    pin vcc
    pin gnd
    pin nss
    pin sck
    pin mosi
    pin miso
    pin busy
    pin dio1

module LoraSx1262RfFrontend:
    signal vcc_3v3
    signal gnd
    signal xta
    signal xtb
    signal rf_tx
    signal rf_node
    signal rf_ant
    signal nss
    signal sck
    signal mosi
    signal miso
    signal busy
    signal dio1

    u_rf = new SX1262_QFN24
    y_xtal = new Crystal4PinRF
    j_ant = new CoaxPort2Pin
    j_spi = new Header8PinSpiRF
    l_ser1 = new Inductor
    l_ser2 = new Inductor
    c_shunt1 = new Capacitor
    c_shunt2 = new Capacitor
    c_vdd_bulk = new Capacitor
    c_vdd_hf = new Capacitor

    u_rf.footprint = "QFN-32"
    u_rf.mpn = "SX1262IMLTRT"
    y_xtal.footprint = "PinHeader_1x04"
    y_xtal.mpn = "ABM8-32.000MHZ-B2-T"
    j_ant.footprint = "PinHeader_1x02"
    j_ant.mpn = "SMA-J-P-H-ST-EM1"
    j_spi.footprint = "PinHeader_1x08"
    j_spi.mpn = "HDR-1x08-2.54"
    l_ser1.inductance = 12nH +/- 5%
    l_ser1.footprint = "0402"
    l_ser1.mpn = "LQP15MN12NG02D"
    l_ser2.inductance = 22nH +/- 5%
    l_ser2.footprint = "0402"
    l_ser2.mpn = "LQP15MN22NG02D"
    c_shunt1.capacitance = 3.3pF +/- 5%
    c_shunt1.footprint = "0402"
    c_shunt1.mpn = "GJM1555C1H3R3BB01D"
    c_shunt2.capacitance = 4.7pF +/- 5%
    c_shunt2.footprint = "0402"
    c_shunt2.mpn = "GJM1555C1H4R7BB01D"
    c_vdd_bulk.capacitance = 10uF +/- 10%
    c_vdd_bulk.footprint = "0805"
    c_vdd_bulk.mpn = "CL21A106KOQNNNE"
    c_vdd_hf.capacitance = 100nF +/- 10%
    c_vdd_hf.footprint = "0402"
    c_vdd_hf.mpn = "CL05B104KO5NNNC"

    u_rf.vdd_in ~ vcc_3v3
    u_rf.gnd1 ~ u_rf.gnd2 ~ gnd
    u_rf.xta ~ y_xtal.x1 ~ xta
    u_rf.xtb ~ y_xtal.x2 ~ xtb
    y_xtal.gnd1 ~ y_xtal.gnd2 ~ gnd
    u_rf.rfo ~ rf_tx
    u_rf.nss ~ nss
    u_rf.sck ~ sck
    u_rf.mosi ~ mosi
    u_rf.miso ~ miso
    u_rf.busy ~ busy
    u_rf.dio1 ~ dio1

    j_ant.rf_center ~ rf_ant
    j_ant.shield_gnd ~ gnd

    j_spi.vcc ~ vcc_3v3
    j_spi.gnd ~ gnd
    j_spi.nss ~ nss
    j_spi.sck ~ sck
    j_spi.mosi ~ mosi
    j_spi.miso ~ miso
    j_spi.busy ~ busy
    j_spi.dio1 ~ dio1

    rf_tx ~> l_ser1 ~> rf_node
    rf_node ~> c_shunt1 ~> gnd
    rf_node ~> l_ser2 ~> rf_ant
    rf_ant ~> c_shunt2 ~> gnd
    vcc_3v3 ~> c_vdd_bulk ~> gnd
    vcc_3v3 ~> c_vdd_hf ~> gnd
`,
    defaultFootprints: {
      u_rf: "QFN-32",
      y_xtal: "PinHeader_1x04",
      j_ant: "PinHeader_1x02",
      j_spi: "PinHeader_1x08",
      l_ser1: "0402",
      l_ser2: "0402",
      c_shunt1: "0402",
      c_shunt2: "0402",
      c_vdd_bulk: "0805",
      c_vdd_hf: "0402",
    },
    electricalSpecs: {
      frequencyBand: "868MHz / 915MHz ISM",
      maxTxPower: "+22 dBm",
      rxSensitivity: "-148 dBm",
      impedance: "50ohm Pi-match",
    },
  },
  {
    id: "nrf52840_ble_core",
    name: "nRF52840 Bluetooth LE 5.3 SoC Core & Antenna Match",
    category: "rf",
    kind: "block",
    difficulty: "advanced",
    targetDimensionsMm: [38, 30],
    layerCount: 4,
    license: "CERN-OHL-P-2.0",
    description:
      "Nordic nRF52840 BLE 5.3 / Thread / Zigbee SoC core with 32MHz crystal + load capacitors, DC/DC buck inductor, 2.4GHz antenna matching network, and SWD header.",
    tags: ["nrf52840", "ble", "bluetooth", "2.4ghz", "rf", "mcu", "swd"],
    atoSource: `component NRF52840_QFN48:
    pin vdd1
    pin vdd2
    pin vddh
    pin dcc
    pin dec4
    pin xc1
    pin xc2
    pin ant
    pin swdclk
    pin swdio
    pin usb_dp
    pin usb_dn
    pin gnd1
    pin gnd2

component Crystal4PinBLE:
    pin x1
    pin gnd1
    pin x2
    pin gnd2

component CoaxPort2PinBLE:
    pin rf_in
    pin gnd

component Header4PinSwdBLE:
    pin vcc
    pin gnd
    pin swclk
    pin swdio

module Nrf52840BleCore:
    signal vcc_3v3
    signal gnd
    signal xc1
    signal xc2
    signal dcc
    signal dec4
    signal ant_pin
    signal ant_port
    signal swclk
    signal swdio

    u_soc = new NRF52840_QFN48
    y_hf = new Crystal4PinBLE
    j_ant = new CoaxPort2PinBLE
    j_swd = new Header4PinSwdBLE
    c_xtal1 = new Capacitor
    c_xtal2 = new Capacitor
    l_dcdc = new Inductor
    l_ant = new Inductor
    c_ant = new Capacitor
    c_vdd1 = new Capacitor
    c_vdd2 = new Capacitor

    u_soc.footprint = "QFN-48"
    u_soc.mpn = "NRF52840-QIAA-R"
    y_hf.footprint = "PinHeader_1x04"
    y_hf.mpn = "ABM8-32.000MHZ-B2-T"
    j_ant.footprint = "PinHeader_1x02"
    j_ant.mpn = "U.FL-R-SMT-1"
    j_swd.footprint = "PinHeader_1x04"
    j_swd.mpn = "HDR-1x04-2.54"
    c_xtal1.capacitance = 12pF +/- 5%
    c_xtal1.footprint = "0402"
    c_xtal1.mpn = "CL05C120JB5NNNC"
    c_xtal2.capacitance = 12pF +/- 5%
    c_xtal2.footprint = "0402"
    c_xtal2.mpn = "CL05C120JB5NNNC"
    l_dcdc.inductance = 10uH +/- 20%
    l_dcdc.footprint = "0603"
    l_dcdc.mpn = "LQM18PN100MFRD"
    l_ant.inductance = 3.9nH +/- 5%
    l_ant.footprint = "0402"
    l_ant.mpn = "LQP15MN3N9B02D"
    c_ant.capacitance = 1.2pF +/- 5%
    c_ant.footprint = "0402"
    c_ant.mpn = "GJM1555C1H1R2BB01D"
    c_vdd1.capacitance = 4.7uF +/- 10%
    c_vdd1.footprint = "0603"
    c_vdd1.mpn = "CL10A475KQ8NNNC"
    c_vdd2.capacitance = 100nF +/- 10%
    c_vdd2.footprint = "0402"
    c_vdd2.mpn = "CL05B104KO5NNNC"

    u_soc.vdd1 ~ u_soc.vdd2 ~ u_soc.vddh ~ vcc_3v3
    u_soc.gnd1 ~ u_soc.gnd2 ~ gnd
    u_soc.xc1 ~ y_hf.x1 ~ xc1
    u_soc.xc2 ~ y_hf.x2 ~ xc2
    y_hf.gnd1 ~ y_hf.gnd2 ~ gnd
    u_soc.dcc ~ dcc
    u_soc.dec4 ~ dec4
    u_soc.ant ~ ant_pin
    u_soc.swdclk ~ swclk
    u_soc.swdio ~ swdio

    j_ant.rf_in ~ ant_port
    j_ant.gnd ~ gnd

    j_swd.vcc ~ vcc_3v3
    j_swd.gnd ~ gnd
    j_swd.swclk ~ swclk
    j_swd.swdio ~ swdio

    xc1 ~> c_xtal1 ~> gnd
    xc2 ~> c_xtal2 ~> gnd
    dcc ~> l_dcdc ~> dec4
    ant_pin ~> l_ant ~> ant_port
    ant_pin ~> c_ant ~> gnd
    vcc_3v3 ~> c_vdd1 ~> gnd
    vcc_3v3 ~> c_vdd2 ~> gnd
`,
    defaultFootprints: {
      u_soc: "QFN-48",
      y_hf: "PinHeader_1x04",
      j_ant: "PinHeader_1x02",
      j_swd: "PinHeader_1x04",
      c_xtal1: "0402",
      c_xtal2: "0402",
      l_dcdc: "0603",
      l_ant: "0402",
      c_ant: "0402",
      c_vdd1: "0603",
      c_vdd2: "0402",
    },
    electricalSpecs: {
      radioProtocol: "BLE 5.3 / 802.15.4 (2.4GHz)",
      supplyVoltage: "1.7V to 5.5V",
      crystalFreq: "32.000MHz",
      txPower: "+8 dBm",
    },
  },
  {
    id: "gps_ublox_neo_m8n",
    name: "u-blox NEO-M8N GNSS/GPS Receiver & Active Antenna Bias",
    category: "rf",
    kind: "block",
    difficulty: "intermediate",
    targetDimensionsMm: [34, 28],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "u-blox NEO-M8N concurrent GNSS module with bias-tee RF inductor/resistor for active GPS antenna, DC-blocking capacitor, UART series damping, and decoupling capacitors.",
    tags: ["gps", "gnss", "ublox", "neo-m8n", "rf", "uart", "antenna"],
    atoSource: `component UBLOX_NEOM8N_24:
    pin vcc
    pin gnd1
    pin gnd2
    pin rf_in
    pin vcc_rf
    pin v_bckp
    pin txd1
    pin rxd1
    pin timepulse
    pin reset_n

component CoaxPort2PinGPS:
    pin rf_center
    pin gnd

component Header6PinGPS:
    pin vcc
    pin gnd
    pin txd
    pin rxd
    pin pps
    pin rst

module GpsUbloxNeoM8n:
    signal vcc_3v3
    signal gnd
    signal rf_in
    signal rf_ant
    signal bias_node
    signal txd_mod
    signal rxd_mod
    signal txd_hdr
    signal rxd_hdr
    signal pps
    signal rst

    u_gps = new UBLOX_NEOM8N_24
    j_ant = new CoaxPort2PinGPS
    j_uart = new Header6PinGPS
    l_bias = new Inductor
    r_bias = new Resistor
    c_rf_dc = new Capacitor
    c_vcc_bulk = new Capacitor
    c_vcc_hf = new Capacitor
    r_tx = new Resistor
    r_rx = new Resistor

    u_gps.footprint = "QFN-32"
    u_gps.mpn = "NEO-M8N-0"
    j_ant.footprint = "PinHeader_1x02"
    j_ant.mpn = "SMA-J-P-H-ST-EM1"
    j_uart.footprint = "PinHeader_1x06"
    j_uart.mpn = "HDR-1x06-2.54"
    l_bias.inductance = 47nH +/- 5%
    l_bias.footprint = "0402"
    l_bias.mpn = "LQW15AN47NJ00D"
    r_bias.resistance = 10ohm +/- 5%
    r_bias.footprint = "0402"
    r_bias.mpn = "RC0402JR-0710RL"
    c_rf_dc.capacitance = 100nF +/- 10%
    c_rf_dc.footprint = "0402"
    c_rf_dc.mpn = "CL05B104KO5NNNC"
    c_vcc_bulk.capacitance = 10uF +/- 10%
    c_vcc_bulk.footprint = "0805"
    c_vcc_bulk.mpn = "CL21A106KOQNNNE"
    c_vcc_hf.capacitance = 100nF +/- 10%
    c_vcc_hf.footprint = "0402"
    c_vcc_hf.mpn = "CL05B104KO5NNNC"
    r_tx.resistance = 33ohm +/- 1%
    r_tx.footprint = "0402"
    r_tx.mpn = "RC0402FR-0733RL"
    r_rx.resistance = 33ohm +/- 1%
    r_rx.footprint = "0402"
    r_rx.mpn = "RC0402FR-0733RL"

    u_gps.vcc ~ u_gps.vcc_rf ~ u_gps.v_bckp ~ vcc_3v3
    u_gps.gnd1 ~ u_gps.gnd2 ~ gnd
    u_gps.rf_in ~ rf_in
    u_gps.txd1 ~ txd_mod
    u_gps.rxd1 ~ rxd_mod
    u_gps.timepulse ~ pps
    u_gps.reset_n ~ rst

    j_ant.rf_center ~ rf_ant
    j_ant.gnd ~ gnd

    j_uart.vcc ~ vcc_3v3
    j_uart.gnd ~ gnd
    j_uart.txd ~ txd_hdr
    j_uart.rxd ~ rxd_hdr
    j_uart.pps ~ pps
    j_uart.rst ~ rst

    vcc_3v3 ~> r_bias ~> bias_node
    bias_node ~> l_bias ~> rf_ant
    rf_ant ~> c_rf_dc ~> rf_in
    vcc_3v3 ~> c_vcc_bulk ~> gnd
    vcc_3v3 ~> c_vcc_hf ~> gnd
    txd_mod ~> r_tx ~> txd_hdr
    rxd_hdr ~> r_rx ~> rxd_mod
`,
    defaultFootprints: {
      u_gps: "QFN-32",
      j_ant: "PinHeader_1x02",
      j_uart: "PinHeader_1x06",
      l_bias: "0402",
      r_bias: "0402",
      c_rf_dc: "0402",
      c_vcc_bulk: "0805",
      c_vcc_hf: "0402",
      r_tx: "0402",
      r_rx: "0402",
    },
    electricalSpecs: {
      supplyVoltage: "2.7V to 3.6V",
      gnssConstellations: "GPS / GLONASS / Galileo / BeiDou",
      rfFrequency: "1575.42MHz L1",
      antennaBias: "3.3V active bias-tee",
    },
  },

  // ── Audio (2) ─────────────────────────────────────────────────────────────
  {
    id: "max98357_i2s_amp",
    name: "MAX98357A 3.2W Class-D I2S Audio Amplifier",
    category: "audio",
    kind: "block",
    difficulty: "starter",
    targetDimensionsMm: [24, 20],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "Maxim MAX98357A filterless Class-D mono I2S speaker amplifier delivering up to 3.2W into 4 ohms, with 9dB gain strap, shutdown pull-up, decoupling, and speaker terminal.",
    tags: ["max98357", "i2s", "audio", "amplifier", "class-d", "speaker"],
    atoSource: `component MAX98357_QFN16:
    pin din
    pin gain_slot
    pin gnd1
    pin sd_mode
    pin nc1
    pin gnd2
    pin vdd1
    pin vdd2
    pin outp
    pin gnd3
    pin outn
    pin bclk
    pin lrclk

component Header6PinI2S:
    pin vdd
    pin gnd
    pin din
    pin bclk
    pin lrclk
    pin sd_mode

component Header2PinSpeaker:
    pin spk_p
    pin spk_n

module Max98357I2sAmp:
    signal vcc_5v
    signal gnd
    signal din
    signal bclk
    signal lrclk
    signal sd_mode
    signal gain_pin
    signal outp
    signal outn

    u_amp = new MAX98357_QFN16
    j_i2s = new Header6PinI2S
    j_spk = new Header2PinSpeaker
    c_vdd_bulk = new Capacitor
    c_vdd_hf = new Capacitor
    r_gain = new Resistor
    r_sd = new Resistor

    u_amp.footprint = "SOIC-16"
    u_amp.mpn = "MAX98357AETE+T"
    j_i2s.footprint = "PinHeader_1x06"
    j_i2s.mpn = "HDR-1x06-2.54"
    j_spk.footprint = "PinHeader_1x02"
    j_spk.mpn = "HDR-1x02-2.54"
    c_vdd_bulk.capacitance = 10uF +/- 10%
    c_vdd_bulk.footprint = "0805"
    c_vdd_bulk.mpn = "CL21A106KOQNNNE"
    c_vdd_hf.capacitance = 100nF +/- 10%
    c_vdd_hf.footprint = "0402"
    c_vdd_hf.mpn = "CL05B104KO5NNNC"
    r_gain.resistance = 100kohm +/- 1%
    r_gain.footprint = "0402"
    r_gain.mpn = "RC0402FR-07100KL"
    r_sd.resistance = 100kohm +/- 1%
    r_sd.footprint = "0402"
    r_sd.mpn = "RC0402FR-07100KL"

    u_amp.vdd1 ~ u_amp.vdd2 ~ vcc_5v
    u_amp.gnd1 ~ u_amp.gnd2 ~ u_amp.gnd3 ~ gnd
    u_amp.din ~ din
    u_amp.bclk ~ bclk
    u_amp.lrclk ~ lrclk
    u_amp.sd_mode ~ sd_mode
    u_amp.gain_slot ~ gain_pin
    u_amp.outp ~ outp
    u_amp.outn ~ outn

    j_i2s.vdd ~ vcc_5v
    j_i2s.gnd ~ gnd
    j_i2s.din ~ din
    j_i2s.bclk ~ bclk
    j_i2s.lrclk ~ lrclk
    j_i2s.sd_mode ~ sd_mode

    j_spk.spk_p ~ outp
    j_spk.spk_n ~ outn

    vcc_5v ~> c_vdd_bulk ~> gnd
    vcc_5v ~> c_vdd_hf ~> gnd
    gain_pin ~> r_gain ~> gnd
    vcc_5v ~> r_sd ~> sd_mode
`,
    defaultFootprints: {
      u_amp: "SOIC-16",
      j_i2s: "PinHeader_1x06",
      j_spk: "PinHeader_1x02",
      c_vdd_bulk: "0805",
      c_vdd_hf: "0402",
      r_gain: "0402",
      r_sd: "0402",
    },
    electricalSpecs: {
      supplyVoltage: "2.5V to 5.5V",
      outputPower: "3.2W into 4ohm at 5V",
      audioInterface: "I2S / Left-Justified (8kHz to 96kHz)",
      gainSetting: "9dB via 100kohm to GND",
    },
  },
  {
    id: "electret_mic_preamp",
    name: "Low-Noise Electret Microphone Preamplifier",
    category: "audio",
    kind: "block",
    difficulty: "starter",
    targetDimensionsMm: [24, 18],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "Single-supply inverting electret microphone preamplifier stage (OPA344 / LMV358 SOIC-8) with 2.2kohm bias resistor, mid-rail virtual ground divider, and 20dB band-limited gain.",
    tags: ["microphone", "electret", "preamp", "opamp", "audio", "analog"],
    atoSource: `component OpAmpSOIC8:
    pin out_a
    pin in_neg_a
    pin in_pos_a
    pin vss
    pin in_pos_b
    pin in_neg_b
    pin out_b
    pin vcc

component ElectretMic2Pin:
    pin pos
    pin gnd

component Header4PinAudioOut:
    pin vcc
    pin gnd
    pin audio_out
    pin vref

module ElectretMicPreamp:
    signal vcc_3v3
    signal gnd
    signal mic_raw
    signal vref_mid
    signal inv_node
    signal audio_out

    u_opamp = new OpAmpSOIC8
    mk_mic = new ElectretMic2Pin
    j_out = new Header4PinAudioOut
    r_bias = new Resistor
    c_ac = new Capacitor
    r_in = new Resistor
    r_fb = new Resistor
    c_fb = new Capacitor
    r_vref1 = new Resistor
    r_vref2 = new Resistor
    c_vref = new Capacitor
    c_vdd = new Capacitor

    u_opamp.footprint = "SOIC-8"
    u_opamp.mpn = "OPA2344UA"
    mk_mic.footprint = "PinHeader_1x02"
    mk_mic.mpn = "CMA-4544PF-W"
    j_out.footprint = "PinHeader_1x04"
    j_out.mpn = "HDR-1x04-2.54"
    r_bias.resistance = 2.2kohm +/- 1%
    r_bias.footprint = "0603"
    r_bias.mpn = "RC0603FR-072K2L"
    c_ac.capacitance = 1uF +/- 10%
    c_ac.footprint = "0603"
    c_ac.mpn = "CL10A105KB8NNNC"
    r_in.resistance = 10kohm +/- 1%
    r_in.footprint = "0603"
    r_in.mpn = "RC0603FR-0710KL"
    r_fb.resistance = 100kohm +/- 1%
    r_fb.footprint = "0603"
    r_fb.mpn = "RC0603FR-07100KL"
    c_fb.capacitance = 47pF +/- 5%
    c_fb.footprint = "0402"
    c_fb.mpn = "CL05C470JB5NNNC"
    r_vref1.resistance = 10kohm +/- 1%
    r_vref1.footprint = "0603"
    r_vref1.mpn = "RC0603FR-0710KL"
    r_vref2.resistance = 10kohm +/- 1%
    r_vref2.footprint = "0603"
    r_vref2.mpn = "RC0603FR-0710KL"
    c_vref.capacitance = 10uF +/- 10%
    c_vref.footprint = "0805"
    c_vref.mpn = "CL21A106KOQNNNE"
    c_vdd.capacitance = 100nF +/- 10%
    c_vdd.footprint = "0402"
    c_vdd.mpn = "CL05B104KO5NNNC"

    u_opamp.vcc ~ vcc_3v3
    u_opamp.vss ~ gnd
    u_opamp.in_pos_a ~ vref_mid
    u_opamp.in_neg_a ~ inv_node
    u_opamp.out_a ~ audio_out

    mk_mic.pos ~ mic_raw
    mk_mic.gnd ~ gnd

    j_out.vcc ~ vcc_3v3
    j_out.gnd ~ gnd
    j_out.audio_out ~ audio_out
    j_out.vref ~ vref_mid

    vcc_3v3 ~> r_bias ~> mic_raw
    mic_raw ~> c_ac ~> r_in ~> inv_node
    inv_node ~> r_fb ~> audio_out
    inv_node ~> c_fb ~> audio_out
    vcc_3v3 ~> r_vref1 ~> vref_mid
    vref_mid ~> r_vref2 ~> gnd
    vref_mid ~> c_vref ~> gnd
    vcc_3v3 ~> c_vdd ~> gnd
`,
    defaultFootprints: {
      u_opamp: "SOIC-8",
      mk_mic: "PinHeader_1x02",
      j_out: "PinHeader_1x04",
      r_bias: "0603",
      c_ac: "0603",
      r_in: "0603",
      r_fb: "0603",
      c_fb: "0402",
      r_vref1: "0603",
      r_vref2: "0603",
      c_vref: "0805",
      c_vdd: "0402",
    },
    electricalSpecs: {
      supplyVoltage: "3.3V",
      voltageGain: "20dB (10x inverting)",
      biasCurrent: "0.5mA via 2.2kohm",
      bandwidth: "16Hz to 33kHz",
    },
  },

  // ── Power & Interface (3) ─────────────────────────────────────────────────
  {
    id: "rs485_transceiver_max485",
    name: "MAX485 Half-Duplex RS-485 Differential Transceiver",
    category: "interface",
    kind: "block",
    difficulty: "starter",
    targetDimensionsMm: [26, 20],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "MAX485 half-duplex RS-485 transceiver (SOIC-8) with 120-ohm line termination, 680-ohm fail-safe bus biasing resistors, supply decoupling, and UART/bus headers.",
    tags: ["rs485", "max485", "modbus", "differential", "transceiver", "interface"],
    atoSource: `component MAX485_SOIC8:
    pin ro
    pin re_n
    pin de
    pin di
    pin gnd
    pin a
    pin b
    pin vcc

component Header4PinRS485:
    pin vcc
    pin gnd
    pin bus_a
    pin bus_b

component Header6PinUartDE:
    pin vcc
    pin gnd
    pin ro
    pin di
    pin de
    pin re_n

module Rs485TransceiverMax485:
    signal vcc_5v
    signal gnd
    signal bus_a
    signal bus_b
    signal ro
    signal di
    signal de
    signal re_n

    u_rs485 = new MAX485_SOIC8
    j_bus = new Header4PinRS485
    j_uart = new Header6PinUartDE
    r_term = new Resistor
    r_pu_a = new Resistor
    r_pd_b = new Resistor
    c_vcc = new Capacitor

    u_rs485.footprint = "SOIC-8"
    u_rs485.mpn = "MAX485ESA+"
    j_bus.footprint = "PinHeader_1x04"
    j_bus.mpn = "HDR-1x04-2.54"
    j_uart.footprint = "PinHeader_1x06"
    j_uart.mpn = "HDR-1x06-2.54"
    r_term.resistance = 120ohm +/- 1%
    r_term.footprint = "0805"
    r_term.mpn = "RC0805FR-07120RL"
    r_pu_a.resistance = 680ohm +/- 1%
    r_pu_a.footprint = "0603"
    r_pu_a.mpn = "RC0603FR-07680RL"
    r_pd_b.resistance = 680ohm +/- 1%
    r_pd_b.footprint = "0603"
    r_pd_b.mpn = "RC0603FR-07680RL"
    c_vcc.capacitance = 100nF +/- 10%
    c_vcc.footprint = "0603"
    c_vcc.mpn = "CL10B104KB8NNNC"

    u_rs485.vcc ~ vcc_5v
    u_rs485.gnd ~ gnd
    u_rs485.a ~ bus_a
    u_rs485.b ~ bus_b
    u_rs485.ro ~ ro
    u_rs485.di ~ di
    u_rs485.de ~ de
    u_rs485.re_n ~ re_n

    j_bus.vcc ~ vcc_5v
    j_bus.gnd ~ gnd
    j_bus.bus_a ~ bus_a
    j_bus.bus_b ~ bus_b

    j_uart.vcc ~ vcc_5v
    j_uart.gnd ~ gnd
    j_uart.ro ~ ro
    j_uart.di ~ di
    j_uart.de ~ de
    j_uart.re_n ~ re_n

    bus_a ~> r_term ~> bus_b
    vcc_5v ~> r_pu_a ~> bus_a
    bus_b ~> r_pd_b ~> gnd
    vcc_5v ~> c_vcc ~> gnd
`,
    defaultFootprints: {
      u_rs485: "SOIC-8",
      j_bus: "PinHeader_1x04",
      j_uart: "PinHeader_1x06",
      r_term: "0805",
      r_pu_a: "0603",
      r_pd_b: "0603",
      c_vcc: "0603",
    },
    electricalSpecs: {
      supplyVoltage: "5.0V +/- 5%",
      maxDataRate: "2.5 Mbps",
      termination: "120ohm +/- 1%",
      failSafeBias: "680ohm pull-up / pull-down",
    },
  },
  {
    id: "usb_to_uart_cp2102",
    name: "CP2102N USB-to-UART Bridge with VBUS Divider",
    category: "interface",
    kind: "block",
    difficulty: "intermediate",
    targetDimensionsMm: [30, 22],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "Silicon Labs CP2102N USB-to-UART bridge (QFN-28) with internal 3.3V regulator decoupling, 22.1k/47.5k VBUS voltage divider, reset pull-up, and USB/UART breakout headers.",
    tags: ["cp2102", "cp2102n", "usb-uart", "serial", "bridge", "interface"],
    atoSource: `component CP2102N_QFN28:
    pin dcd
    pin ri
    pin gnd
    pin d_pos
    pin d_neg
    pin vdd
    pin vregin
    pin vbus
    pin rst_n
    pin suspend
    pin txd
    pin rxd
    pin rts
    pin cts

component Header4PinUSB:
    pin vbus
    pin gnd
    pin dp
    pin dn

component Header6PinSerial:
    pin vcc_3v3
    pin gnd
    pin txd
    pin rxd
    pin rts
    pin cts

module UsbToUartCp2102:
    signal vbus_5v
    signal vcc_3v3
    signal gnd
    signal usb_dp
    signal usb_dn
    signal vbus_sense
    signal rst_n
    signal uart_txd
    signal uart_rxd
    signal uart_rts
    signal uart_cts

    u_uart = new CP2102N_QFN28
    j_usb = new Header4PinUSB
    j_ser = new Header6PinSerial
    c_vdd_bulk = new Capacitor
    c_vdd_hf = new Capacitor
    c_vregin = new Capacitor
    r_vbus_top = new Resistor
    r_vbus_bot = new Resistor
    r_rst = new Resistor

    u_uart.footprint = "QFN-32"
    u_uart.mpn = "CP2102N-A02-GQFN28"
    j_usb.footprint = "PinHeader_1x04"
    j_usb.mpn = "HDR-1x04-2.54"
    j_ser.footprint = "PinHeader_1x06"
    j_ser.mpn = "HDR-1x06-2.54"
    c_vdd_bulk.capacitance = 4.7uF +/- 10%
    c_vdd_bulk.footprint = "0603"
    c_vdd_bulk.mpn = "CL10A475KQ8NNNC"
    c_vdd_hf.capacitance = 100nF +/- 10%
    c_vdd_hf.footprint = "0402"
    c_vdd_hf.mpn = "CL05B104KO5NNNC"
    c_vregin.capacitance = 1uF +/- 10%
    c_vregin.footprint = "0603"
    c_vregin.mpn = "CL10A105KB8NNNC"
    r_vbus_top.resistance = 22.1kohm +/- 1%
    r_vbus_top.footprint = "0402"
    r_vbus_top.mpn = "RC0402FR-0722K1L"
    r_vbus_bot.resistance = 47.5kohm +/- 1%
    r_vbus_bot.footprint = "0402"
    r_vbus_bot.mpn = "RC0402FR-0747K5L"
    r_rst.resistance = 1kohm +/- 1%
    r_rst.footprint = "0402"
    r_rst.mpn = "RC0402FR-071KL"

    u_uart.vregin ~ vbus_5v
    u_uart.vdd ~ vcc_3v3
    u_uart.gnd ~ gnd
    u_uart.d_pos ~ usb_dp
    u_uart.d_neg ~ usb_dn
    u_uart.vbus ~ vbus_sense
    u_uart.rst_n ~ rst_n
    u_uart.txd ~ uart_txd
    u_uart.rxd ~ uart_rxd
    u_uart.rts ~ uart_rts
    u_uart.cts ~ uart_cts

    j_usb.vbus ~ vbus_5v
    j_usb.gnd ~ gnd
    j_usb.dp ~ usb_dp
    j_usb.dn ~ usb_dn

    j_ser.vcc_3v3 ~ vcc_3v3
    j_ser.gnd ~ gnd
    j_ser.txd ~ uart_txd
    j_ser.rxd ~ uart_rxd
    j_ser.rts ~ uart_rts
    j_ser.cts ~ uart_cts

    vcc_3v3 ~> c_vdd_bulk ~> gnd
    vcc_3v3 ~> c_vdd_hf ~> gnd
    vbus_5v ~> c_vregin ~> gnd
    vbus_5v ~> r_vbus_top ~> vbus_sense
    vbus_sense ~> r_vbus_bot ~> gnd
    vcc_3v3 ~> r_rst ~> rst_n
`,
    defaultFootprints: {
      u_uart: "QFN-32",
      j_usb: "PinHeader_1x04",
      j_ser: "PinHeader_1x06",
      c_vdd_bulk: "0603",
      c_vdd_hf: "0402",
      c_vregin: "0603",
      r_vbus_top: "0402",
      r_vbus_bot: "0402",
      r_rst: "0402",
    },
    electricalSpecs: {
      usbSpeed: "Full-Speed 12 Mbps",
      maxBaudRate: "3 Mbps",
      ioVoltage: "3.3V",
      vbusDivider: "22.1kohm / 47.5kohm",
    },
  },
  {
    id: "li_ion_charger_tp4056",
    name: "TP4056 1A Li-Ion / LiPo Linear Battery Charger",
    category: "power",
    kind: "block",
    difficulty: "starter",
    targetDimensionsMm: [26, 18],
    layerCount: 2,
    license: "CERN-OHL-P-2.0",
    description:
      "TP4056 4.2V constant-current / constant-voltage single-cell Li-Ion battery charger (SOIC-8) with 1.2kohm 1A PROG resistor, dual CHRG/STDBY status LEDs, and input/battery caps.",
    tags: ["tp4056", "charger", "li-ion", "lipo", "battery", "power"],
    atoSource: `component TP4056_SOIC8:
    pin temp
    pin prog
    pin gnd
    pin vcc
    pin bat
    pin stdby_n
    pin chrg_n
    pin ce

component Header2PinSupply:
    pin pos
    pin gnd

component Header2PinBattery:
    pin vbat
    pin gnd

module LiIonChargerTp4056:
    signal vin_5v
    signal vbat
    signal gnd
    signal prog_pin
    signal chrg_n
    signal stdby_n
    signal led_chg_k
    signal led_done_k

    u_chg = new TP4056_SOIC8
    j_in = new Header2PinSupply
    j_bat = new Header2PinBattery
    r_prog = new Resistor
    r_chg = new Resistor
    d_chg = new LED
    r_done = new Resistor
    d_done = new LED
    c_in = new Capacitor
    c_bat = new Capacitor

    u_chg.footprint = "SOIC-8"
    u_chg.mpn = "TP4056-42-ESOP8"
    j_in.footprint = "PinHeader_1x02"
    j_in.mpn = "HDR-1x02-2.54"
    j_bat.footprint = "PinHeader_1x02"
    j_bat.mpn = "HDR-1x02-2.54"
    r_prog.resistance = 1.2kohm +/- 1%
    r_prog.footprint = "0603"
    r_prog.mpn = "RC0603FR-071K2L"
    r_chg.resistance = 1kohm +/- 1%
    r_chg.footprint = "0603"
    r_chg.mpn = "RC0603FR-071KL"
    d_chg.footprint = "0603"
    d_chg.mpn = "LTST-C190KRKT"
    r_done.resistance = 1kohm +/- 1%
    r_done.footprint = "0603"
    r_done.mpn = "RC0603FR-071KL"
    d_done.footprint = "0603"
    d_done.mpn = "LTST-C190KGKT"
    c_in.capacitance = 10uF +/- 10%
    c_in.footprint = "0805"
    c_in.mpn = "CL21A106KOQNNNE"
    c_bat.capacitance = 10uF +/- 10%
    c_bat.footprint = "0805"
    c_bat.mpn = "CL21A106KOQNNNE"

    u_chg.vcc ~ u_chg.ce ~ vin_5v
    u_chg.gnd ~ u_chg.temp ~ gnd
    u_chg.bat ~ vbat
    u_chg.prog ~ prog_pin
    u_chg.chrg_n ~ chrg_n
    u_chg.stdby_n ~ stdby_n

    j_in.pos ~ vin_5v
    j_in.gnd ~ gnd
    j_bat.vbat ~ vbat
    j_bat.gnd ~ gnd

    prog_pin ~> r_prog ~> gnd
    vin_5v ~> d_chg ~> led_chg_k
    led_chg_k ~> r_chg ~> chrg_n
    vin_5v ~> d_done ~> led_done_k
    led_done_k ~> r_done ~> stdby_n
    vin_5v ~> c_in ~> gnd
    vbat ~> c_bat ~> gnd
`,
    defaultFootprints: {
      u_chg: "SOIC-8",
      j_in: "PinHeader_1x02",
      j_bat: "PinHeader_1x02",
      r_prog: "0603",
      r_chg: "0603",
      d_chg: "0603",
      r_done: "0603",
      d_done: "0603",
      c_in: "0805",
      c_bat: "0805",
    },
    electricalSpecs: {
      inputVoltage: "4.5V to 5.5V",
      chargeVoltage: "4.20V +/- 1%",
      chargeCurrent: "1.0A (R_PROG = 1.2kohm)",
    },
  },

  // ── Reference Boards (2) ──────────────────────────────────────────────────
  {
    id: "ref_usb_c_macro_pad",
    name: "USB-C 4-Key Programmable Macro Pad Reference Board",
    category: "mcu",
    kind: "reference_board",
    difficulty: "intermediate",
    targetDimensionsMm: [65, 45],
    layerCount: 2,
    license: "MIT",
    description:
      "Complete forkable 4-key programmable USB-C macro pad PCB integrating Type-C 5V power with CC pull-downs and ESD clamp, 3.3V AMS1117 LDO, USB HID microcontroller, 4 key switches, SWD debug header, and status LED.",
    tags: ["reference-board", "macro-pad", "keyboard", "usb-c", "mcu", "hid", "forkable"],
    atoSource: `component USBCReceptaclePad:
    pin gnd1
    pin vbus1
    pin cc1
    pin dn1
    pin dp1
    pin cc2
    pin vbus2
    pin gnd2

component AMS1117_LDO:
    pin gnd
    pin vout
    pin vin
    pin tab

component MacroPadMCU_TSSOP20:
    pin vdd
    pin gnd
    pin usb_dp
    pin usb_dn
    pin swclk
    pin swdio
    pin nrst
    pin key1
    pin key2
    pin key3
    pin key4
    pin led_pin

component KeySwitch2Pin:
    pin p1
    pin p2

component Header4PinSWDPad:
    pin vcc
    pin gnd
    pin swclk
    pin swdio

module RefUsbCMacroPad:
    signal vbus_5v
    signal vcc_3v3
    signal gnd
    signal cc1
    signal cc2
    signal usb_dp_conn
    signal usb_dn_conn
    signal usb_dp_mcu
    signal usb_dn_mcu
    signal swclk
    signal swdio
    signal nrst
    signal key1_sig
    signal key2_sig
    signal key3_sig
    signal key4_sig
    signal led_ctrl
    signal led_anode

    j_usb = new USBCReceptaclePad
    u_ldo = new AMS1117_LDO
    u_mcu = new MacroPadMCU_TSSOP20
    j_swd = new Header4PinSWDPad
    sw_k1 = new KeySwitch2Pin
    sw_k2 = new KeySwitch2Pin
    sw_k3 = new KeySwitch2Pin
    sw_k4 = new KeySwitch2Pin
    r_cc1 = new Resistor
    r_cc2 = new Resistor
    r_dp = new Resistor
    r_dn = new Resistor
    r_rst = new Resistor
    r_led = new Resistor
    d_stat = new LED
    c_vbus = new Capacitor
    c_3v3_bulk = new Capacitor
    c_3v3_hf = new Capacitor

    j_usb.footprint = "USB-C"
    j_usb.mpn = "TYPE-C-31-M-12"
    u_ldo.footprint = "SOT-223"
    u_ldo.mpn = "AMS1117-3.3"
    u_mcu.footprint = "TSSOP-20"
    u_mcu.mpn = "STM32F072F6P6"
    j_swd.footprint = "PinHeader_1x04"
    j_swd.mpn = "HDR-1x04-2.54"
    sw_k1.footprint = "PinHeader_1x02"
    sw_k1.mpn = "CPG151101S11"
    sw_k2.footprint = "PinHeader_1x02"
    sw_k2.mpn = "CPG151101S11"
    sw_k3.footprint = "PinHeader_1x02"
    sw_k3.mpn = "CPG151101S11"
    sw_k4.footprint = "PinHeader_1x02"
    sw_k4.mpn = "CPG151101S11"
    r_cc1.resistance = 5.1kohm +/- 1%
    r_cc1.footprint = "0603"
    r_cc1.mpn = "RC0603FR-075K1L"
    r_cc2.resistance = 5.1kohm +/- 1%
    r_cc2.footprint = "0603"
    r_cc2.mpn = "RC0603FR-075K1L"
    r_dp.resistance = 22ohm +/- 1%
    r_dp.footprint = "0402"
    r_dp.mpn = "RC0402FR-0722RL"
    r_dn.resistance = 22ohm +/- 1%
    r_dn.footprint = "0402"
    r_dn.mpn = "RC0402FR-0722RL"
    r_rst.resistance = 10kohm +/- 1%
    r_rst.footprint = "0402"
    r_rst.mpn = "RC0402FR-0710KL"
    r_led.resistance = 1kohm +/- 1%
    r_led.footprint = "0603"
    r_led.mpn = "RC0603FR-071KL"
    d_stat.footprint = "0603"
    d_stat.mpn = "LTST-C190KGKT"
    c_vbus.capacitance = 10uF +/- 10%
    c_vbus.footprint = "0805"
    c_vbus.mpn = "CL21A106KOQNNNE"
    c_3v3_bulk.capacitance = 10uF +/- 10%
    c_3v3_bulk.footprint = "0805"
    c_3v3_bulk.mpn = "CL21A106KOQNNNE"
    c_3v3_hf.capacitance = 100nF +/- 10%
    c_3v3_hf.footprint = "0402"
    c_3v3_hf.mpn = "CL05B104KO5NNNC"

    j_usb.vbus1 ~ j_usb.vbus2 ~ vbus_5v
    j_usb.gnd1 ~ j_usb.gnd2 ~ gnd
    j_usb.cc1 ~ cc1
    j_usb.cc2 ~ cc2
    j_usb.dp1 ~ usb_dp_conn
    j_usb.dn1 ~ usb_dn_conn

    u_ldo.vin ~ vbus_5v
    u_ldo.vout ~ u_ldo.tab ~ vcc_3v3
    u_ldo.gnd ~ gnd

    u_mcu.vdd ~ vcc_3v3
    u_mcu.gnd ~ gnd
    u_mcu.usb_dp ~ usb_dp_mcu
    u_mcu.usb_dn ~ usb_dn_mcu
    u_mcu.swclk ~ swclk
    u_mcu.swdio ~ swdio
    u_mcu.nrst ~ nrst
    u_mcu.key1 ~ key1_sig
    u_mcu.key2 ~ key2_sig
    u_mcu.key3 ~ key3_sig
    u_mcu.key4 ~ key4_sig
    u_mcu.led_pin ~ led_ctrl

    j_swd.vcc ~ vcc_3v3
    j_swd.gnd ~ gnd
    j_swd.swclk ~ swclk
    j_swd.swdio ~ swdio

    sw_k1.p1 ~ key1_sig
    sw_k1.p2 ~ gnd
    sw_k2.p1 ~ key2_sig
    sw_k2.p2 ~ gnd
    sw_k3.p1 ~ key3_sig
    sw_k3.p2 ~ gnd
    sw_k4.p1 ~ key4_sig
    sw_k4.p2 ~ gnd

    cc1 ~> r_cc1 ~> gnd
    cc2 ~> r_cc2 ~> gnd
    usb_dp_conn ~> r_dp ~> usb_dp_mcu
    usb_dn_conn ~> r_dn ~> usb_dn_mcu
    vcc_3v3 ~> r_rst ~> nrst
    led_ctrl ~> r_led ~> led_anode
    led_anode ~> d_stat ~> gnd
    vbus_5v ~> c_vbus ~> gnd
    vcc_3v3 ~> c_3v3_bulk ~> gnd
    vcc_3v3 ~> c_3v3_hf ~> gnd
`,
    defaultFootprints: {
      j_usb: "USB-C",
      u_ldo: "SOT-223",
      u_mcu: "TSSOP-20",
      j_swd: "PinHeader_1x04",
      sw_k1: "PinHeader_1x02",
      sw_k2: "PinHeader_1x02",
      sw_k3: "PinHeader_1x02",
      sw_k4: "PinHeader_1x02",
      r_cc1: "0603",
      r_cc2: "0603",
      r_dp: "0402",
      r_dn: "0402",
      r_rst: "0402",
      r_led: "0603",
      d_stat: "0603",
      c_vbus: "0805",
      c_3v3_bulk: "0805",
      c_3v3_hf: "0402",
    },
    electricalSpecs: {
      inputSupply: "5V USB-C (5.1k CC pull-down)",
      logicRail: "3.3V / 1.0A LDO",
      switches: "4x mechanical key inputs",
      debugInterface: "4-pin SWD",
    },
  },
  {
    id: "ref_robot_motor_carrier",
    name: "Differential-Drive Robot Motor & CAN Carrier Board",
    category: "robotics",
    kind: "reference_board",
    difficulty: "advanced",
    targetDimensionsMm: [80, 60],
    layerCount: 4,
    license: "CERN-OHL-S-2.0",
    description:
      "Complete forkable differential-drive robotics carrier board combining battery power input, 5V LDO logic rail, DRV8833 dual H-bridge motor driver with current sense, MCP2551 CAN bus transceiver with 120-ohm termination, and host control headers.",
    tags: ["reference-board", "robotics", "motor", "can-bus", "carrier", "h-bridge", "forkable"],
    atoSource: `component Header2PinBatIn:
    pin vbat
    pin gnd

component LDO5V_SOT223:
    pin gnd
    pin vout
    pin vin
    pin tab

component DualHBridge_SOIC16:
    pin nsleep
    pin aout1
    pin aisense
    pin aout2
    pin bout2
    pin bisense
    pin bout1
    pin nfault
    pin bin1
    pin bin2
    pin vm
    pin vint
    pin gnd
    pin vcp
    pin ain2
    pin ain1

component CanBusTransceiver_SOIC8:
    pin txd
    pin vss
    pin vdd
    pin rxd
    pin vref
    pin canl
    pin canh
    pin rs

component Header2PinMotorOut:
    pin m_pos
    pin m_neg

component Header4PinCanBus:
    pin vcc
    pin gnd
    pin canh
    pin canl

component Header8PinHostCtrl:
    pin vcc_5v
    pin gnd
    pin ain1
    pin ain2
    pin bin1
    pin bin2
    pin can_txd
    pin can_rxd

module RefRobotMotorCarrier:
    signal vbat
    signal vcc_5v
    signal gnd
    signal vint
    signal vcp
    signal nsleep
    signal aisense
    signal bisense
    signal m_a1
    signal m_a2
    signal m_b1
    signal m_b2
    signal ain1
    signal ain2
    signal bin1
    signal bin2
    signal can_txd
    signal can_rxd
    signal canh
    signal canl
    signal can_rs
    signal led_anode

    j_bat = new Header2PinBatIn
    u_ldo = new LDO5V_SOT223
    u_drv = new DualHBridge_SOIC16
    u_can = new CanBusTransceiver_SOIC8
    j_mota = new Header2PinMotorOut
    j_motb = new Header2PinMotorOut
    j_can = new Header4PinCanBus
    j_host = new Header8PinHostCtrl
    c_bat_bulk = new Capacitor
    c_bat_hf = new Capacitor
    c_5v_out = new Capacitor
    c_vint = new Capacitor
    c_vcp = new Capacitor
    c_can = new Capacitor
    r_sense_a = new Resistor
    r_sense_b = new Resistor
    r_sleep = new Resistor
    r_can_term = new Resistor
    r_can_rs = new Resistor
    r_pwr_led = new Resistor
    d_pwr = new LED

    j_bat.footprint = "PinHeader_1x02"
    j_bat.mpn = "HDR-1x02-2.54"
    u_ldo.footprint = "SOT-223"
    u_ldo.mpn = "AMS1117-5.0"
    u_drv.footprint = "SOIC-16"
    u_drv.mpn = "DRV8833PWPR"
    u_can.footprint = "SOIC-8"
    u_can.mpn = "MCP2551-I/SN"
    j_mota.footprint = "PinHeader_1x02"
    j_mota.mpn = "HDR-1x02-2.54"
    j_motb.footprint = "PinHeader_1x02"
    j_motb.mpn = "HDR-1x02-2.54"
    j_can.footprint = "PinHeader_1x04"
    j_can.mpn = "HDR-1x04-2.54"
    j_host.footprint = "PinHeader_1x08"
    j_host.mpn = "HDR-1x08-2.54"
    c_bat_bulk.capacitance = 22uF +/- 20%
    c_bat_bulk.footprint = "1206"
    c_bat_bulk.mpn = "CL31A226KAHNNNE"
    c_bat_hf.capacitance = 100nF +/- 10%
    c_bat_hf.footprint = "0603"
    c_bat_hf.mpn = "CL10B104KB8NNNC"
    c_5v_out.capacitance = 10uF +/- 10%
    c_5v_out.footprint = "0805"
    c_5v_out.mpn = "CL21A106KOQNNNE"
    c_vint.capacitance = 2.2uF +/- 10%
    c_vint.footprint = "0603"
    c_vint.mpn = "CL10A225KO8NNNC"
    c_vcp.capacitance = 10nF +/- 10%
    c_vcp.footprint = "0402"
    c_vcp.mpn = "CL05B103KO5NNNC"
    c_can.capacitance = 100nF +/- 10%
    c_can.footprint = "0603"
    c_can.mpn = "CL10B104KB8NNNC"
    r_sense_a.resistance = 200mohm +/- 1%
    r_sense_a.footprint = "0805"
    r_sense_a.mpn = "RL1220S-R20-F"
    r_sense_b.resistance = 200mohm +/- 1%
    r_sense_b.footprint = "0805"
    r_sense_b.mpn = "RL1220S-R20-F"
    r_sleep.resistance = 10kohm +/- 1%
    r_sleep.footprint = "0402"
    r_sleep.mpn = "RC0402FR-0710KL"
    r_can_term.resistance = 120ohm +/- 1%
    r_can_term.footprint = "0805"
    r_can_term.mpn = "RC0805FR-07120RL"
    r_can_rs.resistance = 10kohm +/- 5%
    r_can_rs.footprint = "0603"
    r_can_rs.mpn = "RC0603JR-0710KL"
    r_pwr_led.resistance = 1.5kohm +/- 1%
    r_pwr_led.footprint = "0603"
    r_pwr_led.mpn = "RC0603FR-071K5L"
    d_pwr.footprint = "0603"
    d_pwr.mpn = "LTST-C190KGKT"

    j_bat.vbat ~ vbat
    j_bat.gnd ~ gnd

    u_ldo.vin ~ vbat
    u_ldo.vout ~ u_ldo.tab ~ vcc_5v
    u_ldo.gnd ~ gnd

    u_drv.vm ~ vbat
    u_drv.gnd ~ gnd
    u_drv.vint ~ vint
    u_drv.vcp ~ vcp
    u_drv.nsleep ~ nsleep
    u_drv.aisense ~ aisense
    u_drv.bisense ~ bisense
    u_drv.aout1 ~ m_a1
    u_drv.aout2 ~ m_a2
    u_drv.bout1 ~ m_b1
    u_drv.bout2 ~ m_b2
    u_drv.ain1 ~ ain1
    u_drv.ain2 ~ ain2
    u_drv.bin1 ~ bin1
    u_drv.bin2 ~ bin2

    u_can.vdd ~ vcc_5v
    u_can.vss ~ gnd
    u_can.txd ~ can_txd
    u_can.rxd ~ can_rxd
    u_can.canh ~ canh
    u_can.canl ~ canl
    u_can.rs ~ can_rs

    j_mota.m_pos ~ m_a1
    j_mota.m_neg ~ m_a2
    j_motb.m_pos ~ m_b1
    j_motb.m_neg ~ m_b2

    j_can.vcc ~ vcc_5v
    j_can.gnd ~ gnd
    j_can.canh ~ canh
    j_can.canl ~ canl

    j_host.vcc_5v ~ vcc_5v
    j_host.gnd ~ gnd
    j_host.ain1 ~ ain1
    j_host.ain2 ~ ain2
    j_host.bin1 ~ bin1
    j_host.bin2 ~ bin2
    j_host.can_txd ~ can_txd
    j_host.can_rxd ~ can_rxd

    vbat ~> c_bat_bulk ~> gnd
    vbat ~> c_bat_hf ~> gnd
    vcc_5v ~> c_5v_out ~> gnd
    vint ~> c_vint ~> gnd
    vbat ~> c_vcp ~> vcp
    vcc_5v ~> c_can ~> gnd
    vbat ~> r_sleep ~> nsleep
    aisense ~> r_sense_a ~> gnd
    bisense ~> r_sense_b ~> gnd
    canh ~> r_can_term ~> canl
    can_rs ~> r_can_rs ~> gnd
    vcc_5v ~> r_pwr_led ~> led_anode
    led_anode ~> d_pwr ~> gnd
`,
    defaultFootprints: {
      j_bat: "PinHeader_1x02",
      u_ldo: "SOT-223",
      u_drv: "SOIC-16",
      u_can: "SOIC-8",
      j_mota: "PinHeader_1x02",
      j_motb: "PinHeader_1x02",
      j_can: "PinHeader_1x04",
      j_host: "PinHeader_1x08",
      c_bat_bulk: "1206",
      c_bat_hf: "0603",
      c_5v_out: "0805",
      c_vint: "0603",
      c_vcp: "0402",
      c_can: "0603",
      r_sense_a: "0805",
      r_sense_b: "0805",
      r_sleep: "0402",
      r_can_term: "0805",
      r_can_rs: "0603",
      r_pwr_led: "0603",
      d_pwr: "0603",
    },
    electricalSpecs: {
      motorSupply: "6.5V to 10.8V",
      logicSupply: "5.0V LDO (1.0A)",
      motorChannels: "2x 1.5A RMS H-Bridge",
      fieldbus: "ISO-11898 CAN (1Mbps, 120ohm term)",
    },
  },
];

export const OPEN_HARDWARE_CATALOG: readonly CircuitCatalogEntry[] = [
  ...CONVERTED_BASE_BLOCKS,
  ...EXTENDED_CATALOG_ENTRIES,
];

const CATALOG_BY_ID = new Map<string, CircuitCatalogEntry>(OPEN_HARDWARE_CATALOG.map((entry) => [entry.id, entry]));

/** Look up a circuit catalog entry by its unique ID. */
export function getCatalogEntry(id: string): CircuitCatalogEntry | undefined {
  return CATALOG_BY_ID.get(id);
}

/** Search and filter the open-hardware circuit catalog by query, category, kind, difficulty, and tag. */
export function searchCircuitCatalog(
  filter: {
    query?: string;
    category?: string;
    kind?: "block" | "reference_board";
    difficulty?: "starter" | "intermediate" | "advanced";
    tag?: string;
  } = {},
): CircuitCatalogEntry[] {
  const catFilter = filter.category?.trim().toLowerCase();
  const tagFilter = filter.tag?.trim().toLowerCase();
  const terms = (filter.query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  return OPEN_HARDWARE_CATALOG.filter((entry) => {
    if (catFilter && entry.category.toLowerCase() !== catFilter) {
      return false;
    }
    if (filter.kind && entry.kind !== filter.kind) {
      return false;
    }
    if (filter.difficulty && entry.difficulty !== filter.difficulty) {
      return false;
    }
    if (tagFilter && !entry.tags.some((t) => t.toLowerCase() === tagFilter)) {
      return false;
    }
    if (terms.length === 0) {
      return true;
    }

    const haystack = [
      entry.id,
      entry.name,
      entry.category,
      entry.kind,
      entry.difficulty,
      entry.license,
      entry.description,
      ...entry.tags,
      ...Object.keys(entry.defaultFootprints),
      ...Object.values(entry.defaultFootprints),
      ...Object.keys(entry.electricalSpecs),
      ...Object.values(entry.electricalSpecs),
    ]
      .join(" ")
      .toLowerCase();

    return terms.every((term) => haystack.includes(term));
  });
}

/**
 * Clone a catalog entry's `.ato` source and optionally rename its top-level `module <Name>:` declaration.
 */
export function forkCatalogEntry(id: string, newModuleName?: string): string {
  const entry = CATALOG_BY_ID.get(id);
  if (!entry) {
    throw new Error(`Unknown circuit catalog entry '${id}'.`);
  }
  if (newModuleName === undefined) {
    return entry.atoSource;
  }

  const trimmedName = newModuleName.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedName)) {
    throw new Error(`Invalid atopile module identifier '${newModuleName}'. Expected [A-Za-z_][A-Za-z0-9_]*.`);
  }

  const moduleHeaderRe = /^(module\s+)([A-Za-z_][A-Za-z0-9_]*)((?:\s+from\s+[A-Za-z_][A-Za-z0-9_]*)?\s*:)$/m;
  if (!moduleHeaderRe.test(entry.atoSource)) {
    throw new Error(`Catalog entry '${id}' does not contain a top-level module declaration.`);
  }

  return entry.atoSource.replace(moduleHeaderRe, `$1${trimmedName}$3`);
}
