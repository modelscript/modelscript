// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Searchable KiCad `.kicad_sym` Library Browser (`packages/editor`).
 *
 * Provides a curated built-in catalog of KiCad-aligned schematic symbols
 * (on the 1.27 mm / 50 mil grid), dynamic `.kicad_sym` library parsing from
 * `projectFiles` via `@modelscript/kicad/parser`, category & substring search,
 * and an interactive drawer UI with inline SVG symbol previews.
 */

import { parseKiCadSExpr, parseKiCadSymbolLib } from "@modelscript/kicad/parser";
import type { SchematicPinSpec } from "@modelscript/kicad/schematic-editor";
import type { KiCadLibSymbol, SExprList } from "@modelscript/kicad/types";
import React, { useMemo, useState } from "react";

export type SymbolCatalogCategory =
  "Passives" | "Semiconductors" | "ICs & Amplifiers" | "MCUs" | "Connectors" | "Power" | "Project";

export const SYMBOL_CATALOG_CATEGORIES: ReadonlyArray<"All" | SymbolCatalogCategory> = [
  "All",
  "Passives",
  "Semiconductors",
  "ICs & Amplifiers",
  "MCUs",
  "Connectors",
  "Power",
  "Project",
];

export interface SymbolCatalogEntry {
  libId: string;
  name: string;
  category: string;
  prefix: string;
  defaultValue: string;
  description: string;
  pins: SchematicPinSpec[];
  source: "builtin" | "project";
}

export const BUILTIN_KICAD_SYMBOL_CATALOG: ReadonlyArray<SymbolCatalogEntry> = [
  // ── Passives ──
  {
    libId: "Device:R",
    name: "R",
    category: "Passives",
    prefix: "R",
    defaultValue: "10k",
    description: "Resistor",
    source: "builtin",
    pins: [
      { number: "1", name: "~", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "~", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:C",
    name: "C",
    category: "Passives",
    prefix: "C",
    defaultValue: "100nF",
    description: "Unpolarized capacitor",
    source: "builtin",
    pins: [
      { number: "1", name: "~", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "~", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:C_Polarized",
    name: "C_Polarized",
    category: "Passives",
    prefix: "C",
    defaultValue: "10uF",
    description: "Polarized electrolytic or tantalum capacitor",
    source: "builtin",
    pins: [
      { number: "1", name: "+", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "-", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:L",
    name: "L",
    category: "Passives",
    prefix: "L",
    defaultValue: "10uH",
    description: "Inductor",
    source: "builtin",
    pins: [
      { number: "1", name: "1", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "2", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:R_Potentiometer",
    name: "R_Potentiometer",
    category: "Passives",
    prefix: "RV",
    defaultValue: "10k",
    description: "Potentiometer (3-terminal variable resistor)",
    source: "builtin",
    pins: [
      { number: "1", name: "1", x: -5.08, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "2", x: 0, y: -5.08, electricalType: "passive", rotation: 270 },
      { number: "3", name: "3", x: 5.08, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },

  // ── Semiconductors ──
  {
    libId: "Device:D",
    name: "D",
    category: "Semiconductors",
    prefix: "D",
    defaultValue: "1N4148",
    description: "Standard switching or rectifier diode",
    source: "builtin",
    pins: [
      { number: "1", name: "K", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "A", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:D_Schottky",
    name: "D_Schottky",
    category: "Semiconductors",
    prefix: "D",
    defaultValue: "SS34",
    description: "Schottky barrier diode",
    source: "builtin",
    pins: [
      { number: "1", name: "K", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "A", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:D_Zener",
    name: "D_Zener",
    category: "Semiconductors",
    prefix: "D",
    defaultValue: "BZX84C5V1",
    description: "Zener voltage reference diode",
    source: "builtin",
    pins: [
      { number: "1", name: "K", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "A", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:LED",
    name: "LED",
    category: "Semiconductors",
    prefix: "D",
    defaultValue: "RED",
    description: "Light emitting diode",
    source: "builtin",
    pins: [
      { number: "1", name: "K", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "A", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Transistor_BJT:Q_NPN_BCE",
    name: "Q_NPN_BCE",
    category: "Semiconductors",
    prefix: "Q",
    defaultValue: "2N3904",
    description: "NPN bipolar junction transistor (Base-Collector-Emitter)",
    source: "builtin",
    pins: [
      { number: "1", name: "B", x: -5.08, y: 0, electricalType: "input", rotation: 0 },
      { number: "2", name: "C", x: 2.54, y: -5.08, electricalType: "passive", rotation: 270 },
      { number: "3", name: "E", x: 2.54, y: 5.08, electricalType: "passive", rotation: 90 },
    ],
  },
  {
    libId: "Transistor_FET:Q_NMOS_GSD",
    name: "Q_NMOS_GSD",
    category: "Semiconductors",
    prefix: "Q",
    defaultValue: "2N7002",
    description: "N-channel enhancement MOSFET (Gate-Source-Drain)",
    source: "builtin",
    pins: [
      { number: "1", name: "G", x: -5.08, y: 0, electricalType: "input", rotation: 0 },
      { number: "2", name: "S", x: 2.54, y: 5.08, electricalType: "passive", rotation: 90 },
      { number: "3", name: "D", x: 2.54, y: -5.08, electricalType: "passive", rotation: 270 },
    ],
  },

  // ── ICs & Amplifiers ──
  {
    libId: "Amplifier_Operational:LM358",
    name: "LM358",
    category: "ICs & Amplifiers",
    prefix: "U",
    defaultValue: "LM358",
    description: "Dual low-power operational amplifier, DIP-8/SOIC-8",
    source: "builtin",
    pins: [
      { number: "1", name: "OUTA", x: 7.62, y: -3.81, electricalType: "output", rotation: 180 },
      { number: "2", name: "INA-", x: -7.62, y: -1.27, electricalType: "input", rotation: 0 },
      { number: "3", name: "INA+", x: -7.62, y: -3.81, electricalType: "input", rotation: 0 },
      { number: "4", name: "V-", x: 0, y: 6.35, electricalType: "power_in", rotation: 90 },
      { number: "5", name: "INB+", x: -7.62, y: 1.27, electricalType: "input", rotation: 0 },
      { number: "6", name: "INB-", x: -7.62, y: 3.81, electricalType: "input", rotation: 0 },
      { number: "7", name: "OUTB", x: 7.62, y: 3.81, electricalType: "output", rotation: 180 },
      { number: "8", name: "V+", x: 0, y: -6.35, electricalType: "power_in", rotation: 270 },
    ],
  },
  {
    libId: "Timer:NE555",
    name: "NE555",
    category: "ICs & Amplifiers",
    prefix: "U",
    defaultValue: "NE555",
    description: "Precision timer IC, DIP-8/SOIC-8",
    source: "builtin",
    pins: [
      { number: "1", name: "GND", x: 0, y: 7.62, electricalType: "power_in", rotation: 90 },
      { number: "2", name: "TR", x: -7.62, y: 1.27, electricalType: "input", rotation: 0 },
      { number: "3", name: "Q", x: 7.62, y: -1.27, electricalType: "output", rotation: 180 },
      { number: "4", name: "R", x: -7.62, y: -3.81, electricalType: "input", rotation: 0 },
      { number: "5", name: "CV", x: 7.62, y: 3.81, electricalType: "input", rotation: 180 },
      { number: "6", name: "THR", x: -7.62, y: 3.81, electricalType: "input", rotation: 0 },
      { number: "7", name: "DIS", x: 7.62, y: 1.27, electricalType: "open_collector", rotation: 180 },
      { number: "8", name: "VCC", x: 0, y: -7.62, electricalType: "power_in", rotation: 270 },
    ],
  },
  {
    libId: "Regulator_Linear:AMS1117-3.3",
    name: "AMS1117-3.3",
    category: "ICs & Amplifiers",
    prefix: "U",
    defaultValue: "AMS1117-3.3",
    description: "1A low-dropout 3.3V fixed positive linear regulator",
    source: "builtin",
    pins: [
      { number: "1", name: "GND", x: 0, y: 5.08, electricalType: "power_in", rotation: 90 },
      { number: "2", name: "VO", x: 7.62, y: 0, electricalType: "power_out", rotation: 180 },
      { number: "3", name: "VI", x: -7.62, y: 0, electricalType: "power_in", rotation: 0 },
    ],
  },
  {
    libId: "Logic_74xx:74HC595",
    name: "74HC595",
    category: "ICs & Amplifiers",
    prefix: "U",
    defaultValue: "74HC595",
    description: "8-bit serial-in, serial or parallel-out shift register",
    source: "builtin",
    pins: [
      { number: "14", name: "SER", x: -10.16, y: -5.08, electricalType: "input", rotation: 0 },
      { number: "11", name: "SRCLK", x: -10.16, y: -2.54, electricalType: "input", rotation: 0 },
      { number: "12", name: "RCLK", x: -10.16, y: 0, electricalType: "input", rotation: 0 },
      { number: "10", name: "~SRCLR", x: -10.16, y: 2.54, electricalType: "input", rotation: 0 },
      { number: "13", name: "~OE", x: -10.16, y: 5.08, electricalType: "input", rotation: 0 },
      { number: "16", name: "VCC", x: 0, y: -12.7, electricalType: "power_in", rotation: 270 },
      { number: "8", name: "GND", x: 0, y: 12.7, electricalType: "power_in", rotation: 90 },
      { number: "15", name: "QA", x: 10.16, y: -10.16, electricalType: "tri_state", rotation: 180 },
      { number: "1", name: "QB", x: 10.16, y: -7.62, electricalType: "tri_state", rotation: 180 },
      { number: "2", name: "QC", x: 10.16, y: -5.08, electricalType: "tri_state", rotation: 180 },
      { number: "3", name: "QD", x: 10.16, y: -2.54, electricalType: "tri_state", rotation: 180 },
      { number: "4", name: "QE", x: 10.16, y: 0, electricalType: "tri_state", rotation: 180 },
      { number: "5", name: "QF", x: 10.16, y: 2.54, electricalType: "tri_state", rotation: 180 },
      { number: "6", name: "QG", x: 10.16, y: 5.08, electricalType: "tri_state", rotation: 180 },
      { number: "7", name: "QH", x: 10.16, y: 7.62, electricalType: "tri_state", rotation: 180 },
      { number: "9", name: "QH'", x: 10.16, y: 10.16, electricalType: "output", rotation: 180 },
    ],
  },

  // ── MCUs ──
  {
    libId: "MCU_ST_STM32G4:STM32G431CBUx",
    name: "STM32G431CBUx",
    category: "MCUs",
    prefix: "U",
    defaultValue: "STM32G431CBUx",
    description: "ARM Cortex-M4 MCU, 128KB Flash, 32KB RAM, UFQFPN-48",
    source: "builtin",
    pins: [
      { number: "1", name: "VBAT", x: -12.7, y: -7.62, electricalType: "power_in", rotation: 0 },
      { number: "7", name: "NRST", x: -12.7, y: -5.08, electricalType: "input", rotation: 0 },
      { number: "10", name: "PA0", x: -12.7, y: -2.54, electricalType: "bidirectional", rotation: 0 },
      { number: "11", name: "PA1", x: -12.7, y: 0, electricalType: "bidirectional", rotation: 0 },
      { number: "12", name: "PA2", x: -12.7, y: 2.54, electricalType: "bidirectional", rotation: 0 },
      { number: "13", name: "PA3", x: -12.7, y: 5.08, electricalType: "bidirectional", rotation: 0 },
      { number: "44", name: "BOOT0", x: -12.7, y: 7.62, electricalType: "input", rotation: 0 },
      { number: "24", name: "VDD", x: -2.54, y: -11.43, electricalType: "power_in", rotation: 270 },
      { number: "9", name: "VDDA", x: 2.54, y: -11.43, electricalType: "power_in", rotation: 270 },
      { number: "23", name: "VSS", x: 0, y: 11.43, electricalType: "power_in", rotation: 90 },
      { number: "30", name: "PA9", x: 12.7, y: -7.62, electricalType: "bidirectional", rotation: 180 },
      { number: "31", name: "PA10", x: 12.7, y: -5.08, electricalType: "bidirectional", rotation: 180 },
      { number: "34", name: "PA13", x: 12.7, y: -2.54, electricalType: "bidirectional", rotation: 180 },
      { number: "37", name: "PA14", x: 12.7, y: 0, electricalType: "bidirectional", rotation: 180 },
      { number: "42", name: "PB6", x: 12.7, y: 2.54, electricalType: "bidirectional", rotation: 180 },
      { number: "43", name: "PB7", x: 12.7, y: 5.08, electricalType: "bidirectional", rotation: 180 },
    ],
  },
  {
    libId: "RF_Module:ESP32-S3-WROOM-1",
    name: "ESP32-S3-WROOM-1",
    category: "MCUs",
    prefix: "U",
    defaultValue: "ESP32-S3-WROOM-1",
    description: "2.4 GHz Wi-Fi & Bluetooth 5 LE dual-core MCU module",
    source: "builtin",
    pins: [
      { number: "2", name: "3V3", x: 0, y: -10.16, electricalType: "power_in", rotation: 270 },
      { number: "1", name: "GND", x: 0, y: 10.16, electricalType: "power_in", rotation: 90 },
      { number: "3", name: "EN", x: -12.7, y: -6.35, electricalType: "input", rotation: 0 },
      { number: "27", name: "IO0", x: -12.7, y: -3.81, electricalType: "bidirectional", rotation: 0 },
      { number: "4", name: "IO4", x: -12.7, y: -1.27, electricalType: "bidirectional", rotation: 0 },
      { number: "5", name: "IO5", x: -12.7, y: 1.27, electricalType: "bidirectional", rotation: 0 },
      { number: "6", name: "IO6", x: -12.7, y: 3.81, electricalType: "bidirectional", rotation: 0 },
      { number: "7", name: "IO7", x: -12.7, y: 6.35, electricalType: "bidirectional", rotation: 0 },
      { number: "37", name: "TXD0", x: 12.7, y: -5.08, electricalType: "bidirectional", rotation: 180 },
      { number: "36", name: "RXD0", x: 12.7, y: -2.54, electricalType: "bidirectional", rotation: 180 },
      { number: "13", name: "IO19", x: 12.7, y: 0, electricalType: "bidirectional", rotation: 180 },
      { number: "14", name: "IO20", x: 12.7, y: 2.54, electricalType: "bidirectional", rotation: 180 },
      { number: "39", name: "IO42", x: 12.7, y: 5.08, electricalType: "bidirectional", rotation: 180 },
    ],
  },

  // ── Connectors ──
  {
    libId: "Connector_Generic:Conn_01x02",
    name: "Conn_01x02",
    category: "Connectors",
    prefix: "J",
    defaultValue: "Conn_01x02",
    description: "Generic 1x02 single-row pin header",
    source: "builtin",
    pins: [
      { number: "1", name: "Pin_1", x: -5.08, y: -1.27, electricalType: "passive", rotation: 0 },
      { number: "2", name: "Pin_2", x: -5.08, y: 1.27, electricalType: "passive", rotation: 0 },
    ],
  },
  {
    libId: "Connector_Generic:Conn_01x04",
    name: "Conn_01x04",
    category: "Connectors",
    prefix: "J",
    defaultValue: "Conn_01x04",
    description: "Generic 1x04 single-row pin header",
    source: "builtin",
    pins: [
      { number: "1", name: "Pin_1", x: -5.08, y: -3.81, electricalType: "passive", rotation: 0 },
      { number: "2", name: "Pin_2", x: -5.08, y: -1.27, electricalType: "passive", rotation: 0 },
      { number: "3", name: "Pin_3", x: -5.08, y: 1.27, electricalType: "passive", rotation: 0 },
      { number: "4", name: "Pin_4", x: -5.08, y: 3.81, electricalType: "passive", rotation: 0 },
    ],
  },
  {
    libId: "Connector:USB_C_Receptacle_USB2.0",
    name: "USB_C_Receptacle_USB2.0",
    category: "Connectors",
    prefix: "J",
    defaultValue: "USB_C_Receptacle_USB2.0",
    description: "USB 2.0 Type-C receptacle (VBUS, CC1/CC2, D+/D-, GND, Shield)",
    source: "builtin",
    pins: [
      { number: "A4", name: "VBUS", x: -7.62, y: -6.35, electricalType: "power_out", rotation: 0 },
      { number: "A5", name: "CC1", x: -7.62, y: -3.81, electricalType: "bidirectional", rotation: 0 },
      { number: "A6", name: "D+", x: -7.62, y: -1.27, electricalType: "bidirectional", rotation: 0 },
      { number: "A7", name: "D-", x: -7.62, y: 1.27, electricalType: "bidirectional", rotation: 0 },
      { number: "B5", name: "CC2", x: -7.62, y: 3.81, electricalType: "bidirectional", rotation: 0 },
      { number: "A1", name: "GND", x: -7.62, y: 6.35, electricalType: "power_in", rotation: 0 },
      { number: "S1", name: "SHIELD", x: 0, y: 8.89, electricalType: "passive", rotation: 90 },
    ],
  },

  // ── Power ──
  {
    libId: "power:VCC",
    name: "VCC",
    category: "Power",
    prefix: "#PWR",
    defaultValue: "VCC",
    description: "Power rail symbol (VCC)",
    source: "builtin",
    pins: [{ number: "1", name: "VCC", x: 0, y: 0, electricalType: "power_in", rotation: 90 }],
  },
  {
    libId: "power:GND",
    name: "GND",
    category: "Power",
    prefix: "#PWR",
    defaultValue: "GND",
    description: "Ground reference symbol (GND)",
    source: "builtin",
    pins: [{ number: "1", name: "GND", x: 0, y: 0, electricalType: "power_in", rotation: 270 }],
  },
  {
    libId: "power:+3V3",
    name: "+3V3",
    category: "Power",
    prefix: "#PWR",
    defaultValue: "+3V3",
    description: "Power rail symbol (+3.3V)",
    source: "builtin",
    pins: [{ number: "1", name: "+3V3", x: 0, y: 0, electricalType: "power_in", rotation: 90 }],
  },
  {
    libId: "power:+5V",
    name: "+5V",
    category: "Power",
    prefix: "#PWR",
    defaultValue: "+5V",
    description: "Power rail symbol (+5V)",
    source: "builtin",
    pins: [{ number: "1", name: "+5V", x: 0, y: 0, electricalType: "power_in", rotation: 90 }],
  },
];

interface RawSymbolProperties {
  reference?: string;
  value?: string;
  description?: string;
}

function normalizeZero(n: number): number {
  const rounded = Math.round(n * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function atomText(list: SExprList, idx: number): string | undefined {
  const item = list.items[idx];
  return item && item.kind === "atom" ? item.value : undefined;
}

function extractSymbolPropertiesMap(source: string): Map<string, RawSymbolProperties> {
  const propsById = new Map<string, RawSymbolProperties>();
  try {
    const { roots } = parseKiCadSExpr(source);
    const root = roots.find((r) => r.head === "kicad_symbol_lib");
    if (!root) return propsById;

    for (const item of root.items) {
      if (item.kind !== "list" || item.head !== "symbol") continue;
      const libId = atomText(item, 0);
      if (!libId) continue;

      const props: RawSymbolProperties = {};
      for (const child of item.items) {
        if (child.kind !== "list" || child.head !== "property") continue;
        const key = (atomText(child, 0) ?? "").toLowerCase();
        const val = atomText(child, 1) ?? "";
        if (!val) continue;
        if (key === "reference") props.reference = val;
        else if (key === "value") props.value = val;
        else if (key === "description" || key === "ki_description") {
          if (!props.description || key === "description") {
            props.description = val;
          }
        }
      }
      propsById.set(libId, props);
    }
  } catch {
    return propsById;
  }
  return propsById;
}

function resolveInheritedProperties(
  libSym: KiCadLibSymbol,
  propsById: Map<string, RawSymbolProperties>,
  allSymbols: Record<string, KiCadLibSymbol>,
): RawSymbolProperties {
  const direct = propsById.get(libSym.libId) ?? {};
  const result: RawSymbolProperties = { ...direct };
  const visited = new Set<string>([libSym.libId]);
  let current: KiCadLibSymbol | undefined = libSym;

  while (current?.extends && !visited.has(current.extends)) {
    const parentId: string = current.extends;
    visited.add(parentId);
    const colonIdx: number = current.libId.indexOf(":");
    const prefix: string = colonIdx > 0 ? current.libId.slice(0, colonIdx) : "";
    const qualifiedParent: string =
      allSymbols[parentId] !== undefined
        ? parentId
        : prefix && allSymbols[`${prefix}:${parentId}`] !== undefined
          ? `${prefix}:${parentId}`
          : parentId;

    const parentProps = propsById.get(qualifiedParent) ?? propsById.get(parentId);
    if (parentProps) {
      if (!result.reference && parentProps.reference) result.reference = parentProps.reference;
      if (!result.value && parentProps.value) result.value = parentProps.value;
      if (!result.description && parentProps.description) result.description = parentProps.description;
    }
    const nextSym: KiCadLibSymbol | undefined = allSymbols[qualifiedParent];
    current = nextSym;
  }
  return result;
}

function convertLibSymbolToCatalogEntry(
  libSym: KiCadLibSymbol,
  props: RawSymbolProperties,
  fileBaseName: string,
): SymbolCatalogEntry {
  const name = libSym.libId.includes(":") ? libSym.libId.split(":").slice(1).join(":") || libSym.libId : libSym.libId;
  const prefix = props.reference?.trim() || (libSym.isPower ? "#PWR" : "U");
  const defaultValue = props.value?.trim() || name;
  const description = props.description?.trim() || `Project symbol from ${fileBaseName}`;
  const pins: SchematicPinSpec[] = libSym.pins.map((p) => ({
    number: p.number,
    name: p.name,
    // KiCad .kicad_sym uses Y-up coordinates; schematic sheet uses Y-down.
    x: normalizeZero(p.at[0]),
    y: normalizeZero(-p.at[1]),
    electricalType: p.electricalType,
    rotation: p.rotation,
  }));

  return {
    libId: libSym.libId,
    name,
    category: "Project",
    prefix,
    defaultValue,
    description,
    pins,
    source: "project",
  };
}

/**
 * Builds the combined symbol catalog starting with `BUILTIN_KICAD_SYMBOL_CATALOG`
 * and overlaying symbols parsed from any `.kicad_sym` files in `projectFiles`.
 * Project symbols take precedence over built-in entries with the same `libId`.
 */
export function buildSymbolCatalog(projectFiles?: Record<string, string>): SymbolCatalogEntry[] {
  const byLibId = new Map<string, SymbolCatalogEntry>();
  for (const entry of BUILTIN_KICAD_SYMBOL_CATALOG) {
    byLibId.set(entry.libId, {
      ...entry,
      pins: entry.pins.map((p) => ({ ...p })),
    });
  }

  if (!projectFiles) {
    return Array.from(byLibId.values());
  }

  const symFileNames = Object.keys(projectFiles)
    .filter((fileName) => fileName.toLowerCase().endsWith(".kicad_sym"))
    .sort((a, b) => a.localeCompare(b));

  for (const fileName of symFileNames) {
    const content = projectFiles[fileName];
    if (!content) continue;
    try {
      const parsedLib = parseKiCadSymbolLib(content);
      const propsById = extractSymbolPropertiesMap(content);
      const baseName = fileName.split(/[/\\]/).pop() ?? fileName;

      for (const libSym of Object.values(parsedLib.symbols)) {
        const props = resolveInheritedProperties(libSym, propsById, parsedLib.symbols);
        const entry = convertLibSymbolToCatalogEntry(libSym, props, baseName);
        byLibId.set(entry.libId, entry);
      }
    } catch {
      // Ignore malformed project library files so valid symbols remain accessible.
    }
  }

  return Array.from(byLibId.values());
}

/**
 * Filters a symbol catalog by case-insensitive substring match across `libId`,
 * `name`, `description`, `defaultValue`, and `category`, plus optional exact category filter.
 */
export function searchSymbolCatalog(
  catalog: readonly SymbolCatalogEntry[],
  query: string,
  category?: string,
): SymbolCatalogEntry[] {
  const cleanQuery = query.trim().toLowerCase();
  const cleanCategory = category?.trim();

  return catalog.filter((entry) => {
    if (cleanCategory && cleanCategory !== "All" && entry.category !== cleanCategory) {
      return false;
    }
    if (!cleanQuery) return true;
    return (
      entry.libId.toLowerCase().includes(cleanQuery) ||
      entry.name.toLowerCase().includes(cleanQuery) ||
      entry.description.toLowerCase().includes(cleanQuery) ||
      entry.defaultValue.toLowerCase().includes(cleanQuery) ||
      entry.category.toLowerCase().includes(cleanQuery)
    );
  });
}

export interface KiCadLibraryBrowserProps {
  catalog?: readonly SymbolCatalogEntry[];
  projectFiles?: Record<string, string> | undefined;
  selectedLibId?: string | undefined;
  colorMode: "dark" | "light";
  onSelectSymbol: (entry: SymbolCatalogEntry) => void;
  onClose?: (() => void) | undefined;
}

const SymbolMiniPreview: React.FC<{
  entry: SymbolCatalogEntry;
  strokeColor: string;
  fillColor: string;
  pinColor: string;
  powerColor: string;
}> = ({ entry, strokeColor, fillColor, pinColor, powerColor }) => {
  const isPower = entry.category === "Power" || entry.libId.startsWith("power:");

  if (isPower) {
    const isGnd = entry.name.toUpperCase().includes("GND") || entry.libId.toUpperCase().includes("GND");
    return (
      <svg width={40} height={32} viewBox="-6 -6 12 12" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle cx={0} cy={0} r={0.6} fill={powerColor} />
        {isGnd ? (
          <g stroke={powerColor} strokeWidth={0.75} strokeLinecap="round">
            <line x1={0} y1={0} x2={0} y2={2.2} />
            <line x1={-2.8} y1={2.2} x2={2.8} y2={2.2} />
            <line x1={-1.8} y1={3.4} x2={1.8} y2={3.4} />
            <line x1={-0.8} y1={4.6} x2={0.8} y2={4.6} />
          </g>
        ) : (
          <g stroke={powerColor} strokeWidth={0.75} strokeLinecap="round" fill="none">
            <line x1={0} y1={0} x2={0} y2={-3.0} />
            <polyline points="-1.9,-1.7 0,-3.4 1.9,-1.7" />
          </g>
        )}
      </svg>
    );
  }

  let minX = -3.5;
  let maxX = 3.5;
  let minY = -2.5;
  let maxY = 2.5;
  for (const pin of entry.pins) {
    if (pin.x < minX) minX = pin.x;
    if (pin.x > maxX) maxX = pin.x;
    if (pin.y < minY) minY = pin.y;
    if (pin.y > maxY) maxY = pin.y;
  }

  const pad = 2.2;
  const vbX = minX - pad;
  const vbY = minY - pad;
  const vbW = Math.max(8, maxX - minX + pad * 2);
  const vbH = Math.max(6, maxY - minY + pad * 2);
  const strokeW = Math.max(0.35, Math.min(0.85, vbW * 0.032));
  const pinDotR = Math.max(0.38, Math.min(0.8, vbW * 0.035));

  const bodyHalfW = entry.pins.length > 4 ? Math.max(2.6, Math.min(6.5, (maxX - minX) * 0.36)) : 2.1;
  const bodyHalfH =
    entry.pins.length > 2
      ? Math.max(2.2, Math.min(Math.max(2.4, (maxY - minY) * 0.44), entry.pins.length * 0.85))
      : 1.45;

  return (
    <svg
      width={40}
      height={32}
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      {entry.pins.map((pin, idx) => (
        <g key={`${entry.libId}-pin-${pin.number}-${idx}`}>
          <line
            x1={0}
            y1={0}
            x2={pin.x}
            y2={pin.y}
            stroke={pinColor}
            strokeWidth={strokeW * 0.85}
            strokeLinecap="round"
          />
          <circle cx={pin.x} cy={pin.y} r={pinDotR} fill={pinColor} />
        </g>
      ))}
      <rect
        x={-bodyHalfW}
        y={-bodyHalfH}
        width={bodyHalfW * 2}
        height={bodyHalfH * 2}
        rx={0.35}
        fill={fillColor}
        stroke={strokeColor}
        strokeWidth={strokeW}
      />
      {(entry.libId === "Device:C" || entry.libId === "Device:C_Polarized") && (
        <g stroke={strokeColor} strokeWidth={strokeW * 0.9}>
          <line x1={-0.6} y1={-0.95} x2={-0.6} y2={0.95} />
          <line x1={0.6} y1={-0.95} x2={0.6} y2={0.95} />
        </g>
      )}
      {(entry.libId === "Device:D" ||
        entry.libId === "Device:D_Schottky" ||
        entry.libId === "Device:D_Zener" ||
        entry.libId === "Device:LED") && (
        <g stroke={strokeColor} strokeWidth={strokeW * 0.85} fill="none">
          <polygon points="0.8,-0.85 -0.8,0 0.8,0.85" />
          <line x1={-0.8} y1={-0.85} x2={-0.8} y2={0.85} />
        </g>
      )}
      {entry.libId === "Device:L" && (
        <path
          d="M -1.5 0 Q -1.0 -0.9 -0.5 0 Q 0 -0.9 0.5 0 Q 1.0 -0.9 1.5 0"
          fill="none"
          stroke={strokeColor}
          strokeWidth={strokeW * 0.85}
        />
      )}
    </svg>
  );
};

/**
 * Searchable KiCad symbol library drawer with category pills, pin-count badges,
 * and inline SVG symbol previews.
 */
export const KiCadLibraryBrowser: React.FC<KiCadLibraryBrowserProps> = ({
  catalog,
  projectFiles,
  selectedLibId,
  colorMode,
  onSelectSymbol,
  onClose,
}) => {
  const isDark = colorMode === "dark";
  const [query, setQuery] = useState<string>("");
  const [activeCategory, setActiveCategory] = useState<string>("All");

  const resolvedCatalog = useMemo(() => catalog ?? buildSymbolCatalog(projectFiles), [catalog, projectFiles]);

  const filteredSymbols = useMemo(
    () => searchSymbolCatalog(resolvedCatalog, query, activeCategory),
    [activeCategory, query, resolvedCatalog],
  );

  const projectCount = useMemo(
    () => resolvedCatalog.filter((entry) => entry.source === "project").length,
    [resolvedCatalog],
  );

  const palette = useMemo(
    () => ({
      bg: isDark ? "#0d1117" : "#ffffff",
      surface: isDark ? "#161b22" : "#f6f8fa",
      surfaceAlt: isDark ? "#1c2128" : "#eaeef2",
      border: isDark ? "#30363d" : "#d0d7de",
      text: isDark ? "#e6edf3" : "#1f2328",
      muted: isDark ? "#8b949e" : "#656d76",
      accent: isDark ? "#3fb950" : "#1a7f37",
      accentSoft: isDark ? "rgba(63, 185, 80, 0.16)" : "rgba(26, 127, 55, 0.10)",
      blue: isDark ? "#58a6ff" : "#0969da",
      blueSoft: isDark ? "rgba(88, 166, 255, 0.16)" : "rgba(9, 105, 218, 0.10)",
      symbolStroke: isDark ? "#f87171" : "#b91c1c",
      symbolFill: isDark ? "rgba(248, 113, 113, 0.10)" : "rgba(185, 28, 28, 0.06)",
      pinStroke: isDark ? "#fb923c" : "#c2410c",
      powerColor: isDark ? "#f59e0b" : "#b45309",
    }),
    [isDark],
  );

  return (
    <aside
      aria-label="KiCad Symbol Library Browser"
      style={{
        width: 296,
        minWidth: 250,
        borderRight: `1px solid ${palette.border}`,
        background: palette.surface,
        color: palette.text,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        fontSize: 11,
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "8px 10px",
          borderBottom: `1px solid ${palette.border}`,
          background: palette.surfaceAlt,
          gap: 6,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontWeight: 700, fontSize: 12 }}>Symbol Library</span>
          <span
            style={{
              padding: "1px 6px",
              borderRadius: 999,
              background: palette.bg,
              border: `1px solid ${palette.border}`,
              color: palette.muted,
              fontSize: 10,
              fontWeight: 600,
            }}
          >
            {filteredSymbols.length}
          </span>
          {projectCount > 0 && (
            <span
              style={{
                padding: "1px 6px",
                borderRadius: 999,
                background: palette.blueSoft,
                color: palette.blue,
                fontSize: 10,
                fontWeight: 600,
              }}
            >
              +{projectCount} proj
            </span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            aria-label="Close symbol library"
            onClick={onClose}
            style={{
              background: "transparent",
              border: `1px solid ${palette.border}`,
              borderRadius: 4,
              color: palette.muted,
              cursor: "pointer",
              fontSize: 12,
              lineHeight: 1,
              padding: "2px 6px",
            }}
          >
            ×
          </button>
        )}
      </div>

      {/* Search Box */}
      <div style={{ padding: "8px 10px 6px", borderBottom: `1px solid ${palette.border}` }}>
        <input
          type="search"
          aria-label="Search symbol library"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search symbols (e.g. LM358, R, USB)..."
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: "5px 8px",
            borderRadius: 5,
            border: `1px solid ${palette.border}`,
            background: palette.bg,
            color: palette.text,
            fontSize: 11,
            outline: "none",
          }}
        />

        {/* Category Filter Pills */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 4,
            marginTop: 7,
          }}
        >
          {SYMBOL_CATALOG_CATEGORIES.map((category) => {
            const active = activeCategory === category;
            return (
              <button
                key={category}
                type="button"
                onClick={() => setActiveCategory(category)}
                style={{
                  padding: "2px 7px",
                  borderRadius: 999,
                  border: `1px solid ${active ? palette.accent : palette.border}`,
                  background: active ? palette.accentSoft : palette.bg,
                  color: active ? palette.accent : palette.muted,
                  fontSize: 10,
                  fontWeight: active ? 600 : 500,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {category}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable Symbol List */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: 8,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        {filteredSymbols.length === 0 ? (
          <div
            style={{
              padding: 12,
              borderRadius: 6,
              border: `1px solid ${palette.border}`,
              background: palette.bg,
              color: palette.muted,
              textAlign: "center",
              fontSize: 11,
            }}
          >
            No symbols match &ldquo;{query.trim() || activeCategory}&rdquo;.
          </div>
        ) : (
          filteredSymbols.map((entry) => {
            const isSelected = selectedLibId === entry.libId;
            return (
              <button
                key={entry.libId}
                type="button"
                onClick={() => onSelectSymbol(entry)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  width: "100%",
                  textAlign: "left",
                  padding: "7px 8px",
                  borderRadius: 6,
                  border: `1px solid ${isSelected ? palette.accent : palette.border}`,
                  background: isSelected ? palette.accentSoft : palette.bg,
                  color: palette.text,
                  cursor: "pointer",
                }}
              >
                <div
                  style={{
                    width: 44,
                    height: 36,
                    borderRadius: 4,
                    border: `1px solid ${palette.border}`,
                    background: palette.surface,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <SymbolMiniPreview
                    entry={entry}
                    strokeColor={palette.symbolStroke}
                    fillColor={palette.symbolFill}
                    pinColor={palette.pinStroke}
                    powerColor={palette.powerColor}
                  />
                </div>

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 4,
                    }}
                  >
                    <span
                      style={{
                        fontWeight: 700,
                        fontSize: 11,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {entry.name}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
                      {entry.source === "project" && (
                        <span
                          style={{
                            padding: "1px 5px",
                            borderRadius: 999,
                            background: palette.blueSoft,
                            color: palette.blue,
                            fontSize: 9,
                            fontWeight: 600,
                          }}
                        >
                          Project
                        </span>
                      )}
                      <span
                        style={{
                          padding: "1px 5px",
                          borderRadius: 999,
                          background: palette.surfaceAlt,
                          color: palette.muted,
                          fontSize: 9,
                          fontWeight: 600,
                        }}
                      >
                        {entry.pins.length} {entry.pins.length === 1 ? "pin" : "pins"}
                      </span>
                    </div>
                  </div>

                  <div
                    style={{
                      marginTop: 1,
                      color: palette.muted,
                      fontFamily: "var(--ms-font-mono, monospace)",
                      fontSize: 9.5,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {entry.libId}
                  </div>

                  <div
                    style={{
                      marginTop: 2,
                      color: palette.muted,
                      fontSize: 10,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={entry.description}
                  >
                    {entry.description}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
};

export default KiCadLibraryBrowser;
