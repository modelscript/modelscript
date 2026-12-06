// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/atopile — Verified Hardware Block Library.
 *
 * Provides 9 reusable, parser- and elaborator-verified `.ato` hardware circuit
 * modules across power, MCU, interface, indicator, and debug categories.
 */

export interface VerifiedHardwareBlock {
  id: string;
  name: string;
  category: "power" | "mcu" | "interface" | "indicator" | "debug";
  description: string;
  tags: string[];
  atoSource: string;
  defaultFootprints: Record<string, string>;
  electricalSpecs: Record<string, string>;
}

export const VERIFIED_HARDWARE_BLOCKS: readonly VerifiedHardwareBlock[] = [
  {
    id: "usb_c_power_5v",
    name: "USB-C 5V Power Input & ESD Protection",
    category: "power",
    description:
      "USB Type-C 16-pin receptacle wired for 5V UFP sink with dual 5.1k CC pull-down resistors, SOT-23 TVS/ESD diode clamp, and bulk/HF decoupling capacitors.",
    tags: ["usb-c", "5v", "power", "esd", "tvs", "cc-pulldown", "connector"],
    atoSource: `component USBCReceptacle:
    pin gnd1
    pin vbus1
    pin sbu2
    pin cc1
    pin dn1
    pin dp1
    pin dp2
    pin dn2
    pin cc2
    pin sbu1
    pin vbus2
    pin gnd2

component TVSDiode3Pin:
    pin io
    pin vbus
    pin gnd

module USBCPower5V:
    signal vbus_5v
    signal gnd
    signal cc1
    signal cc2
    signal usb_dp
    signal usb_dn

    j_usb = new USBCReceptacle
    d_esd = new TVSDiode3Pin
    r_cc1 = new Resistor
    r_cc2 = new Resistor
    c_bulk = new Capacitor
    c_hf = new Capacitor

    j_usb.footprint = "USB-C"
    j_usb.mpn = "TYPE-C-31-M-12"
    d_esd.footprint = "SOT-23"
    d_esd.mpn = "PESD5V0S1BL"
    r_cc1.resistance = 5.1kohm +/- 1%
    r_cc1.footprint = "0603"
    r_cc1.mpn = "RC0603FR-075K1L"
    r_cc2.resistance = 5.1kohm +/- 1%
    r_cc2.footprint = "0603"
    r_cc2.mpn = "RC0603FR-075K1L"
    c_bulk.capacitance = 10uF +/- 10%
    c_bulk.footprint = "0805"
    c_bulk.mpn = "CL21A106KOQNNNE"
    c_hf.capacitance = 100nF +/- 10%
    c_hf.footprint = "0402"
    c_hf.mpn = "CL05B104KO5NNNC"

    j_usb.vbus1 ~ j_usb.vbus2 ~ vbus_5v
    j_usb.gnd1 ~ j_usb.gnd2 ~ gnd
    j_usb.cc1 ~ cc1
    j_usb.cc2 ~ cc2
    j_usb.dp1 ~ j_usb.dp2 ~ usb_dp
    j_usb.dn1 ~ j_usb.dn2 ~ usb_dn

    d_esd.vbus ~ vbus_5v
    d_esd.gnd ~ gnd
    d_esd.io ~ usb_dp

    cc1 ~> r_cc1 ~> gnd
    cc2 ~> r_cc2 ~> gnd
    vbus_5v ~> c_bulk ~> gnd
    vbus_5v ~> c_hf ~> gnd
`,
    defaultFootprints: {
      j_usb: "USB-C",
      d_esd: "SOT-23",
      r_cc1: "0603",
      r_cc2: "0603",
      c_bulk: "0805",
      c_hf: "0402",
    },
    electricalSpecs: {
      inputVoltage: "5.0V +/- 5%",
      maxCurrent: "3.0A",
      ccPullDown: "5.1kohm +/- 1%",
      esdProtection: "IEC 61000-4-2 +/- 15kV",
    },
  },
  {
    id: "ldo_3v3_ams1117",
    name: "AMS1117 3.3V LDO Linear Regulator",
    category: "power",
    description:
      "5V to 3.3V 1A low-dropout linear regulator stage (SOT-223) with 10uF bulk and 100nF high-frequency input/output bypass capacitors.",
    tags: ["ldo", "3v3", "regulator", "ams1117", "power", "sot-223"],
    atoSource: `component AMS1117_3V3:
    pin gnd
    pin vout
    pin vin
    pin tab

module Ldo3V3AMS1117:
    signal vcc_5v
    signal vcc_3v3
    signal gnd

    u_reg = new AMS1117_3V3
    c_in_bulk = new Capacitor
    c_in_hf = new Capacitor
    c_out_bulk = new Capacitor
    c_out_hf = new Capacitor

    u_reg.footprint = "SOT-223"
    u_reg.mpn = "AMS1117-3.3"
    c_in_bulk.capacitance = 10uF +/- 10%
    c_in_bulk.footprint = "0805"
    c_in_bulk.mpn = "CL21A106KOQNNNE"
    c_in_hf.capacitance = 100nF +/- 10%
    c_in_hf.footprint = "0603"
    c_in_hf.mpn = "CL10B104KB8NNNC"
    c_out_bulk.capacitance = 10uF +/- 10%
    c_out_bulk.footprint = "0805"
    c_out_bulk.mpn = "CL21A106KOQNNNE"
    c_out_hf.capacitance = 100nF +/- 10%
    c_out_hf.footprint = "0603"
    c_out_hf.mpn = "CL10B104KB8NNNC"

    u_reg.vin ~ vcc_5v
    u_reg.vout ~ u_reg.tab ~ vcc_3v3
    u_reg.gnd ~ gnd

    vcc_5v ~> c_in_bulk ~> gnd
    vcc_5v ~> c_in_hf ~> gnd
    vcc_3v3 ~> c_out_bulk ~> gnd
    vcc_3v3 ~> c_out_hf ~> gnd
`,
    defaultFootprints: {
      u_reg: "SOT-223",
      c_in_bulk: "0805",
      c_in_hf: "0603",
      c_out_bulk: "0805",
      c_out_hf: "0603",
    },
    electricalSpecs: {
      inputVoltage: "4.75V to 12.0V",
      outputVoltage: "3.3V +/- 1.5%",
      maxOutputCurrent: "1.0A",
      dropoutVoltage: "1.1V typical",
    },
  },
  {
    id: "buck_5v_to_3v3",
    name: "5V to 3.3V Synchronous/Asynchronous Buck Converter",
    category: "power",
    description:
      "High-efficiency 5V-to-3.3V step-down buck converter featuring an SOIC-8 switching controller, 4.7uH power inductor, Schottky catch diode, bootstrap cap, feedback divider, and input/output filtering.",
    tags: ["buck", "dc-dc", "smps", "5v", "3v3", "inductor", "power"],
    atoSource: `component BuckControllerSOIC8:
    pin boot
    pin vin
    pin en
    pin ss
    pin fb
    pin comp
    pin gnd
    pin sw

module Buck5VTo3V3:
    signal vin_5v
    signal vout_3v3
    signal gnd
    signal sw_node
    signal boot_node
    signal fb_node
    signal en_node

    u_buck = new BuckControllerSOIC8
    l_main = new Inductor
    d_catch = new Diode
    c_boot = new Capacitor
    c_in = new Capacitor
    c_out = new Capacitor
    r_en = new Resistor
    r_fb_top = new Resistor
    r_fb_bot = new Resistor

    u_buck.footprint = "SOIC-8"
    u_buck.mpn = "MP1584EN-LF-Z"
    l_main.inductance = 4.7uH +/- 20%
    l_main.footprint = "1206"
    l_main.mpn = "MLZ3216M4R7WT"
    d_catch.footprint = "1206"
    d_catch.mpn = "B340A-13-F"
    c_boot.capacitance = 100nF +/- 10%
    c_boot.footprint = "0603"
    c_boot.mpn = "CL10B104KB8NNNC"
    c_in.capacitance = 22uF +/- 20%
    c_in.footprint = "1206"
    c_in.mpn = "CL31A226KAHNNNE"
    c_out.capacitance = 22uF +/- 20%
    c_out.footprint = "1206"
    c_out.mpn = "CL31A226KAHNNNE"
    r_en.resistance = 100kohm +/- 5%
    r_en.footprint = "0603"
    r_en.mpn = "RC0603JR-07100KL"
    r_fb_top.resistance = 33kohm +/- 1%
    r_fb_top.footprint = "0603"
    r_fb_top.mpn = "RC0603FR-0733KL"
    r_fb_bot.resistance = 10.5kohm +/- 1%
    r_fb_bot.footprint = "0603"
    r_fb_bot.mpn = "RC0603FR-0710K5L"

    u_buck.vin ~ vin_5v
    u_buck.gnd ~ gnd
    u_buck.sw ~ sw_node
    u_buck.boot ~ boot_node
    u_buck.fb ~ fb_node
    u_buck.en ~ en_node

    vin_5v ~> c_in ~> gnd
    vin_5v ~> r_en ~> en_node
    boot_node ~> c_boot ~> sw_node
    gnd ~> d_catch ~> sw_node
    sw_node ~> l_main ~> vout_3v3
    vout_3v3 ~> c_out ~> gnd
    vout_3v3 ~> r_fb_top ~> fb_node
    fb_node ~> r_fb_bot ~> gnd
`,
    defaultFootprints: {
      u_buck: "SOIC-8",
      l_main: "1206",
      d_catch: "1206",
      c_boot: "0603",
      c_in: "1206",
      c_out: "1206",
      r_en: "0603",
      r_fb_top: "0603",
      r_fb_bot: "0603",
    },
    electricalSpecs: {
      inputVoltage: "4.5V to 28.0V",
      outputVoltage: "3.3V +/- 2%",
      maxOutputCurrent: "2.0A",
      switchingFrequency: "500kHz",
      inductorValue: "4.7uH",
    },
  },
  {
    id: "mcu_esp32_s3_core",
    name: "ESP32-S3 QFN-48 Core Circuit",
    category: "mcu",
    description:
      "Minimal ESP32-S3 QFN-48 microcontroller core with 3.3V decoupling network, RC EN reset delay circuit, GPIO0 boot strap pull-up/switch, and UART/USB breakout header.",
    tags: ["esp32", "esp32-s3", "mcu", "qfn-48", "wifi", "ble", "usb"],
    atoSource: `component ESP32S3_QFN48:
    pin vdda1
    pin vdd3p3
    pin chip_pu
    pin gpio4
    pin gpio5
    pin gpio6
    pin gpio7
    pin gpio15
    pin gpio16
    pin gpio17
    pin gpio18
    pin vdd3p3_rtc
    pin gpio19_dn
    pin gpio20_dp
    pin gpio21
    pin spics1
    pin vdd_spi
    pin spihd
    pin spiwp
    pin spics0
    pin spiclk
    pin spiq
    pin spid
    pin gpio0_boot
    pin u0txd
    pin u0rxd
    pin gnd1
    pin gnd2

component TactSwitch2Pin:
    pin p1
    pin p2

component Header4Pin:
    pin p1
    pin p2
    pin p3
    pin p4

module McuEsp32S3Core:
    signal vcc_3v3
    signal gnd
    signal chip_en
    signal io0_boot
    signal usb_dp
    signal usb_dn
    signal uart_tx
    signal uart_rx

    u_mcu = new ESP32S3_QFN48
    c_vdd_bulk = new Capacitor
    c_vdd1 = new Capacitor
    c_vdd2 = new Capacitor
    r_en = new Resistor
    c_en = new Capacitor
    r_boot = new Resistor
    sw_boot = new TactSwitch2Pin
    j_uart = new Header4Pin

    u_mcu.footprint = "QFN-48"
    u_mcu.mpn = "ESP32-S3FN8"
    c_vdd_bulk.capacitance = 10uF +/- 10%
    c_vdd_bulk.footprint = "0805"
    c_vdd_bulk.mpn = "CL21A106KOQNNNE"
    c_vdd1.capacitance = 100nF +/- 10%
    c_vdd1.footprint = "0402"
    c_vdd1.mpn = "CL05B104KO5NNNC"
    c_vdd2.capacitance = 100nF +/- 10%
    c_vdd2.footprint = "0402"
    c_vdd2.mpn = "CL05B104KO5NNNC"
    r_en.resistance = 10kohm +/- 1%
    r_en.footprint = "0603"
    r_en.mpn = "RC0603FR-0710KL"
    c_en.capacitance = 1uF +/- 10%
    c_en.footprint = "0603"
    c_en.mpn = "CL10A105KB8NNNC"
    r_boot.resistance = 10kohm +/- 1%
    r_boot.footprint = "0603"
    r_boot.mpn = "RC0603FR-0710KL"
    sw_boot.footprint = "PinHeader_1x02"
    sw_boot.mpn = "PTS810SJM250SMTRLFS"
    j_uart.footprint = "PinHeader_1x04"
    j_uart.mpn = "HDR-1x04-2.54"

    u_mcu.vdda1 ~ u_mcu.vdd3p3 ~ u_mcu.vdd3p3_rtc ~ u_mcu.vdd_spi ~ vcc_3v3
    u_mcu.gnd1 ~ u_mcu.gnd2 ~ gnd
    u_mcu.chip_pu ~ chip_en
    u_mcu.gpio0_boot ~ io0_boot
    u_mcu.gpio20_dp ~ usb_dp
    u_mcu.gpio19_dn ~ usb_dn
    u_mcu.u0txd ~ uart_tx
    u_mcu.u0rxd ~ uart_rx

    vcc_3v3 ~> c_vdd_bulk ~> gnd
    vcc_3v3 ~> c_vdd1 ~> gnd
    vcc_3v3 ~> c_vdd2 ~> gnd
    vcc_3v3 ~> r_en ~> chip_en
    chip_en ~> c_en ~> gnd
    vcc_3v3 ~> r_boot ~> io0_boot
    io0_boot ~ sw_boot.p1
    gnd ~ sw_boot.p2

    j_uart.p1 ~ vcc_3v3
    j_uart.p2 ~ gnd
    j_uart.p3 ~ uart_tx
    j_uart.p4 ~ uart_rx
`,
    defaultFootprints: {
      u_mcu: "QFN-48",
      c_vdd_bulk: "0805",
      c_vdd1: "0402",
      c_vdd2: "0402",
      r_en: "0603",
      c_en: "0603",
      r_boot: "0603",
      sw_boot: "PinHeader_1x02",
      j_uart: "PinHeader_1x04",
    },
    electricalSpecs: {
      supplyVoltage: "3.0V to 3.6V",
      cpuClock: "240MHz Dual-Core LX7",
      usbInterface: "Full-Speed USB OTG",
      resetDelay: "10ms RC (10kohm / 1uF)",
    },
  },
  {
    id: "mcu_rp2040_core",
    name: "RP2040 Dual-Core MCU & QSPI Flash Core",
    category: "mcu",
    description:
      "Raspberry Pi RP2040 microcontroller core with 12MHz crystal oscillator and load capacitors, W25Q128 SOIC-8 QSPI flash, USB termination resistors, core decoupling, and SWD header.",
    tags: ["rp2040", "mcu", "arm", "cortex-m0+", "qspi", "crystal", "swd"],
    atoSource: `component RP2040_QFN48:
    pin iovdd1
    pin iovdd2
    pin dvdd
    pin vreg_in
    pin vreg_vout
    pin usb_vdd
    pin usb_dp
    pin usb_dn
    pin xin
    pin xout
    pin run
    pin swclk
    pin swd
    pin qspi_ss
    pin qspi_sclk
    pin qspi_sd0
    pin qspi_sd1
    pin qspi_sd2
    pin qspi_sd3
    pin gpio0
    pin gpio1
    pin gpio2
    pin gpio3
    pin gnd1
    pin gnd2

component Crystal4Pin:
    pin xin
    pin gnd1
    pin xout
    pin gnd2

component QSPIFlashSOIC8:
    pin cs
    pin do_io1
    pin wp_io2
    pin gnd
    pin di_io0
    pin clk
    pin hold_io3
    pin vcc

component Header4PinSWD:
    pin vcc
    pin swclk
    pin gnd
    pin swdio

module McuRp2040Core:
    signal vcc_3v3
    signal vcore_1v1
    signal gnd
    signal xin
    signal xout
    signal swclk
    signal swdio
    signal usb_dp_mcu
    signal usb_dn_mcu
    signal usb_dp
    signal usb_dn
    signal qspi_cs
    signal qspi_sclk
    signal qspi_d0
    signal qspi_d1
    signal qspi_d2
    signal qspi_d3

    u_mcu = new RP2040_QFN48
    y_xtal = new Crystal4Pin
    u_flash = new QSPIFlashSOIC8
    j_swd = new Header4PinSWD
    c_xtal1 = new Capacitor
    c_xtal2 = new Capacitor
    c_vreg = new Capacitor
    c_vdd1 = new Capacitor
    c_vdd2 = new Capacitor
    r_usb_dp = new Resistor
    r_usb_dn = new Resistor

    u_mcu.footprint = "QFN-48"
    u_mcu.mpn = "RP2040"
    y_xtal.footprint = "PinHeader_1x04"
    y_xtal.mpn = "ABM8-12.000MHZ-B2-T"
    u_flash.footprint = "SOIC-8"
    u_flash.mpn = "W25Q128JVSIQ"
    j_swd.footprint = "PinHeader_1x04"
    j_swd.mpn = "HDR-1x04-2.54"
    c_xtal1.capacitance = 27pF +/- 5%
    c_xtal1.footprint = "0402"
    c_xtal1.mpn = "CL05C270JB5NNNC"
    c_xtal2.capacitance = 27pF +/- 5%
    c_xtal2.footprint = "0402"
    c_xtal2.mpn = "CL05C270JB5NNNC"
    c_vreg.capacitance = 1uF +/- 10%
    c_vreg.footprint = "0402"
    c_vreg.mpn = "CL05A105KA5NQNC"
    c_vdd1.capacitance = 100nF +/- 10%
    c_vdd1.footprint = "0402"
    c_vdd1.mpn = "CL05B104KO5NNNC"
    c_vdd2.capacitance = 100nF +/- 10%
    c_vdd2.footprint = "0402"
    c_vdd2.mpn = "CL05B104KO5NNNC"
    r_usb_dp.resistance = 27ohm +/- 1%
    r_usb_dp.footprint = "0402"
    r_usb_dp.mpn = "RC0402FR-0727RL"
    r_usb_dn.resistance = 27ohm +/- 1%
    r_usb_dn.footprint = "0402"
    r_usb_dn.mpn = "RC0402FR-0727RL"

    u_mcu.iovdd1 ~ u_mcu.iovdd2 ~ u_mcu.vreg_in ~ u_mcu.usb_vdd ~ vcc_3v3
    u_mcu.dvdd ~ u_mcu.vreg_vout ~ vcore_1v1
    u_mcu.gnd1 ~ u_mcu.gnd2 ~ gnd
    u_mcu.xin ~ y_xtal.xin ~ xin
    u_mcu.xout ~ y_xtal.xout ~ xout
    y_xtal.gnd1 ~ y_xtal.gnd2 ~ gnd
    u_mcu.swclk ~ swclk
    u_mcu.swd ~ swdio
    u_mcu.usb_dp ~ usb_dp_mcu
    u_mcu.usb_dn ~ usb_dn_mcu
    u_mcu.qspi_ss ~ qspi_cs
    u_mcu.qspi_sclk ~ qspi_sclk
    u_mcu.qspi_sd0 ~ qspi_d0
    u_mcu.qspi_sd1 ~ qspi_d1
    u_mcu.qspi_sd2 ~ qspi_d2
    u_mcu.qspi_sd3 ~ qspi_d3

    u_flash.vcc ~ vcc_3v3
    u_flash.gnd ~ gnd
    u_flash.cs ~ qspi_cs
    u_flash.clk ~ qspi_sclk
    u_flash.di_io0 ~ qspi_d0
    u_flash.do_io1 ~ qspi_d1
    u_flash.wp_io2 ~ qspi_d2
    u_flash.hold_io3 ~ qspi_d3

    j_swd.vcc ~ vcc_3v3
    j_swd.gnd ~ gnd
    j_swd.swclk ~ swclk
    j_swd.swdio ~ swdio

    xin ~> c_xtal1 ~> gnd
    xout ~> c_xtal2 ~> gnd
    vcore_1v1 ~> c_vreg ~> gnd
    vcc_3v3 ~> c_vdd1 ~> gnd
    vcc_3v3 ~> c_vdd2 ~> gnd
    usb_dp_mcu ~> r_usb_dp ~> usb_dp
    usb_dn_mcu ~> r_usb_dn ~> usb_dn
`,
    defaultFootprints: {
      u_mcu: "QFN-48",
      y_xtal: "PinHeader_1x04",
      u_flash: "SOIC-8",
      j_swd: "PinHeader_1x04",
      c_xtal1: "0402",
      c_xtal2: "0402",
      c_vreg: "0402",
      c_vdd1: "0402",
      c_vdd2: "0402",
      r_usb_dp: "0402",
      r_usb_dn: "0402",
    },
    electricalSpecs: {
      ioVoltage: "3.3V",
      coreVoltage: "1.1V internal LDO",
      crystalFreq: "12.000MHz",
      flashMemory: "16MB QSPI (W25Q128)",
    },
  },
  {
    id: "i2c_pullups",
    name: "I2C Dual 4.7kOhm Bus Pull-Up Network",
    category: "interface",
    description:
      "Standard-mode and Fast-mode I2C bus termination block with dual 4.7kohm pull-up resistors on SDA and SCL to 3.3V, decoupling capacitor, and 4-pin bus header.",
    tags: ["i2c", "sda", "scl", "pullup", "4.7k", "interface"],
    atoSource: `component Header4PinI2C:
    pin vcc
    pin gnd
    pin sda
    pin scl

module I2CPullups:
    signal vcc_3v3
    signal gnd
    signal sda
    signal scl

    r_sda = new Resistor
    r_scl = new Resistor
    c_vcc = new Capacitor
    j_i2c = new Header4PinI2C

    r_sda.resistance = 4.7kohm +/- 1%
    r_sda.footprint = "0603"
    r_sda.mpn = "RC0603FR-074K7L"
    r_scl.resistance = 4.7kohm +/- 1%
    r_scl.footprint = "0603"
    r_scl.mpn = "RC0603FR-074K7L"
    c_vcc.capacitance = 100nF +/- 10%
    c_vcc.footprint = "0402"
    c_vcc.mpn = "CL05B104KO5NNNC"
    j_i2c.footprint = "PinHeader_1x04"
    j_i2c.mpn = "HDR-1x04-2.54"

    j_i2c.vcc ~ vcc_3v3
    j_i2c.gnd ~ gnd
    j_i2c.sda ~ sda
    j_i2c.scl ~ scl

    vcc_3v3 ~> r_sda ~> sda
    vcc_3v3 ~> r_scl ~> scl
    vcc_3v3 ~> c_vcc ~> gnd
`,
    defaultFootprints: {
      r_sda: "0603",
      r_scl: "0603",
      c_vcc: "0402",
      j_i2c: "PinHeader_1x04",
    },
    electricalSpecs: {
      busVoltage: "3.3V",
      pullupResistance: "4.7kohm +/- 1%",
      busSpeed: "100kHz / 400kHz",
    },
  },
  {
    id: "status_led",
    name: "0603 Status Indicator LED",
    category: "indicator",
    description:
      "Single-channel 0603 SMD LED status indicator with 1kohm current-limiting resistor (~1.3mA at 3.3V) and 2-pin control header.",
    tags: ["led", "indicator", "status", "0603", "resistor"],
    atoSource: `component Header2PinCtrl:
    pin ctrl
    pin gnd

module StatusLed:
    signal ctrl
    signal led_anode
    signal gnd

    r_limit = new Resistor
    d_led = new LED
    j_ctrl = new Header2PinCtrl

    r_limit.resistance = 1kohm +/- 1%
    r_limit.footprint = "0603"
    r_limit.mpn = "RC0603FR-071KL"
    d_led.footprint = "0603"
    d_led.mpn = "LTST-C190KGKT"
    j_ctrl.footprint = "PinHeader_1x02"
    j_ctrl.mpn = "HDR-1x02-2.54"

    j_ctrl.ctrl ~ ctrl
    j_ctrl.gnd ~ gnd

    ctrl ~> r_limit ~> led_anode
    led_anode ~> d_led ~> gnd
`,
    defaultFootprints: {
      r_limit: "0603",
      d_led: "0603",
      j_ctrl: "PinHeader_1x02",
    },
    electricalSpecs: {
      driveVoltage: "3.3V to 5.0V",
      forwardCurrent: "1.3mA at 3.3V",
      seriesResistor: "1.0kohm +/- 1%",
    },
  },
  {
    id: "can_transceiver_mcp2551",
    name: "MCP2551 High-Speed CAN Transceiver",
    category: "interface",
    description:
      "ISO-11898 CAN bus physical-layer transceiver (SOIC-8) with 120-ohm split/differential bus termination resistor, slope-control resistor, bypass capacitor, and 4-pin bus header.",
    tags: ["can", "can-bus", "mcp2551", "transceiver", "soic-8", "automotive", "interface"],
    atoSource: `component MCP2551_SOIC8:
    pin txd
    pin vss
    pin vdd
    pin rxd
    pin vref
    pin canl
    pin canh
    pin rs

component Header4PinCAN:
    pin vdd
    pin gnd
    pin canh
    pin canl

module CanTransceiverMCP2551:
    signal vcc_5v
    signal gnd
    signal can_txd
    signal can_rxd
    signal canh
    signal canl
    signal rs_node

    u_can = new MCP2551_SOIC8
    r_term = new Resistor
    r_slope = new Resistor
    c_vdd = new Capacitor
    j_can = new Header4PinCAN

    u_can.footprint = "SOIC-8"
    u_can.mpn = "MCP2551-I/SN"
    r_term.resistance = 120ohm +/- 1%
    r_term.footprint = "0805"
    r_term.mpn = "RC0805FR-07120RL"
    r_slope.resistance = 10kohm +/- 5%
    r_slope.footprint = "0603"
    r_slope.mpn = "RC0603JR-0710KL"
    c_vdd.capacitance = 100nF +/- 10%
    c_vdd.footprint = "0603"
    c_vdd.mpn = "CL10B104KB8NNNC"
    j_can.footprint = "PinHeader_1x04"
    j_can.mpn = "HDR-1x04-2.54"

    u_can.vdd ~ vcc_5v
    u_can.vss ~ gnd
    u_can.txd ~ can_txd
    u_can.rxd ~ can_rxd
    u_can.canh ~ canh
    u_can.canl ~ canl
    u_can.rs ~ rs_node

    j_can.vdd ~ vcc_5v
    j_can.gnd ~ gnd
    j_can.canh ~ canh
    j_can.canl ~ canl

    canh ~> r_term ~> canl
    rs_node ~> r_slope ~> gnd
    vcc_5v ~> c_vdd ~> gnd
`,
    defaultFootprints: {
      u_can: "SOIC-8",
      r_term: "0805",
      r_slope: "0603",
      c_vdd: "0603",
      j_can: "PinHeader_1x04",
    },
    electricalSpecs: {
      supplyVoltage: "4.5V to 5.5V",
      maxBaudRate: "1Mbps",
      terminationResistance: "120ohm +/- 1%",
      standard: "ISO-11898",
    },
  },
  {
    id: "swd_debug_header",
    name: "SWD 6-Pin Debug Header with Series Damping",
    category: "debug",
    description:
      "6-pin ARM Serial Wire Debug (SWD) header with 33-ohm series damping resistors on SWCLK/SWDIO/nRST, 10kohm SWDIO pull-up, and target voltage reference decoupling.",
    tags: ["swd", "debug", "jtag", "arm", "cortex", "header"],
    atoSource: `component Header6PinSWD:
    pin vref
    pin swclk
    pin gnd
    pin swdio
    pin nrst
    pin swo

module SwdDebugHeader:
    signal vcc_3v3
    signal gnd
    signal swclk_hdr
    signal swdio_hdr
    signal nrst_hdr
    signal swclk_mcu
    signal swdio_mcu
    signal nrst_mcu

    j_swd = new Header6PinSWD
    r_swclk = new Resistor
    r_swdio = new Resistor
    r_nrst = new Resistor
    r_pu_swdio = new Resistor
    c_vref = new Capacitor

    j_swd.footprint = "PinHeader_1x06"
    j_swd.mpn = "HDR-1x06-2.54"
    r_swclk.resistance = 33ohm +/- 1%
    r_swclk.footprint = "0402"
    r_swclk.mpn = "RC0402FR-0733RL"
    r_swdio.resistance = 33ohm +/- 1%
    r_swdio.footprint = "0402"
    r_swdio.mpn = "RC0402FR-0733RL"
    r_nrst.resistance = 33ohm +/- 1%
    r_nrst.footprint = "0402"
    r_nrst.mpn = "RC0402FR-0733RL"
    r_pu_swdio.resistance = 10kohm +/- 1%
    r_pu_swdio.footprint = "0402"
    r_pu_swdio.mpn = "RC0402FR-0710KL"
    c_vref.capacitance = 100nF +/- 10%
    c_vref.footprint = "0402"
    c_vref.mpn = "CL05B104KO5NNNC"

    j_swd.vref ~ vcc_3v3
    j_swd.gnd ~ gnd
    j_swd.swclk ~ swclk_hdr
    j_swd.swdio ~ swdio_hdr
    j_swd.nrst ~ nrst_hdr

    swclk_hdr ~> r_swclk ~> swclk_mcu
    swdio_hdr ~> r_swdio ~> swdio_mcu
    nrst_hdr ~> r_nrst ~> nrst_mcu
    vcc_3v3 ~> r_pu_swdio ~> swdio_mcu
    vcc_3v3 ~> c_vref ~> gnd
`,
    defaultFootprints: {
      j_swd: "PinHeader_1x06",
      r_swclk: "0402",
      r_swdio: "0402",
      r_nrst: "0402",
      r_pu_swdio: "0402",
      c_vref: "0402",
    },
    electricalSpecs: {
      targetVoltage: "1.8V to 3.3V",
      seriesDamping: "33ohm +/- 1%",
      pullupResistance: "10kohm +/- 1%",
      pinout: "VREF, SWCLK, GND, SWDIO, nRST, SWO",
    },
  },
];

const BLOCKS_BY_ID = new Map<string, VerifiedHardwareBlock>(VERIFIED_HARDWARE_BLOCKS.map((block) => [block.id, block]));

/** Look up a verified hardware block by its unique ID. */
export function getHardwareBlock(id: string): VerifiedHardwareBlock | undefined {
  return BLOCKS_BY_ID.get(id);
}

/** Search verified hardware blocks by keyword query and optional category filter. */
export function searchHardwareBlocks(query: string, category?: string): VerifiedHardwareBlock[] {
  const catFilter = category?.trim().toLowerCase();
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  return VERIFIED_HARDWARE_BLOCKS.filter((block) => {
    if (catFilter && block.category.toLowerCase() !== catFilter) {
      return false;
    }
    if (terms.length === 0) {
      return true;
    }
    const haystack = [
      block.id,
      block.name,
      block.category,
      block.description,
      ...block.tags,
      ...Object.values(block.defaultFootprints),
      ...Object.values(block.electricalSpecs),
    ]
      .join(" ")
      .toLowerCase();

    return terms.every((term) => haystack.includes(term));
  });
}
