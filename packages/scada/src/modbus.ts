// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Modbus RTU (CRC-16/MODBUS) & Modbus TCP (MBAP) Frame Codec,
 * Register Map Parser, and Bidirectional Electric UNS Tag Mapper.
 */

import type { ElectricTagDef, TagDataType } from "./types.js";

export type ModbusFunctionCode = 1 | 2 | 3 | 4 | 5 | 6 | 15 | 16;

export interface ModbusPdu {
  functionCode: ModbusFunctionCode | number;
  startAddress: number;
  quantityOrValue: number;
  values?: number[];
}

export interface ModbusRtuFrame extends ModbusPdu {
  slaveId: number;
  crc16: number;
}

export interface ModbusTcpFrame extends ModbusPdu {
  transactionId: number;
  protocolId: number;
  unitId: number;
}

export interface ModbusRegisterEntry {
  name: string;
  registerType: "coil" | "discrete" | "holding" | "input";
  address: number;
  dataType: TagDataType;
  unit?: string;
  scale?: number;
  offset?: number;
  bay?: string;
  ied?: string;
}

export interface ModbusRegisterMap {
  deviceName: string;
  slaveId: number;
  registers: ModbusRegisterEntry[];
}

export function computeModbusCrc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let b = 0; b < 8; b++) {
      if ((crc & 0x0001) !== 0) {
        crc = (crc >>> 1) ^ 0xa001;
      } else {
        crc = crc >>> 1;
      }
    }
  }
  return crc & 0xffff;
}

function encodePdu(pdu: ModbusPdu): number[] {
  const bytes: number[] = [
    pdu.functionCode & 0xff,
    (pdu.startAddress >>> 8) & 0xff,
    pdu.startAddress & 0xff,
    (pdu.quantityOrValue >>> 8) & 0xff,
    pdu.quantityOrValue & 0xff,
  ];
  if (pdu.functionCode === 16 && pdu.values) {
    bytes.push((pdu.values.length * 2) & 0xff);
    for (const v of pdu.values) {
      bytes.push((v >>> 8) & 0xff, v & 0xff);
    }
  } else if (pdu.functionCode === 15 && pdu.values) {
    const byteCount = Math.ceil(pdu.quantityOrValue / 8);
    bytes.push(byteCount & 0xff);
    for (let b = 0; b < byteCount; b++) {
      let packed = 0;
      for (let bit = 0; bit < 8; bit++) {
        if (pdu.values[b * 8 + bit]) packed |= 1 << bit;
      }
      bytes.push(packed);
    }
  }
  return bytes;
}

function decodePdu(pduBytes: Uint8Array): ModbusPdu {
  if (pduBytes.length < 5) throw new Error("Modbus PDU too short.");
  const functionCode = pduBytes[0]!;
  const startAddress = (pduBytes[1]! << 8) | pduBytes[2]!;
  const quantityOrValue = (pduBytes[3]! << 8) | pduBytes[4]!;
  let values: number[] | undefined;

  if (functionCode === 16 && pduBytes.length >= 6) {
    const byteCount = pduBytes[5]!;
    values = [];
    for (let i = 0; i + 1 < byteCount && 6 + i + 1 < pduBytes.length; i += 2) {
      values.push((pduBytes[6 + i]! << 8) | pduBytes[6 + i + 1]!);
    }
  } else if (functionCode === 15 && pduBytes.length >= 6) {
    values = [];
    for (let bit = 0; bit < quantityOrValue; bit++) {
      const byteVal = pduBytes[6 + Math.floor(bit / 8)] ?? 0;
      values.push((byteVal & (1 << (bit % 8))) !== 0 ? 1 : 0);
    }
  }

  return { functionCode, startAddress, quantityOrValue, ...(values ? { values } : {}) };
}

export function encodeModbusRtuFrame(slaveId: number, pdu: ModbusPdu): Uint8Array {
  const payload = [slaveId & 0xff, ...encodePdu(pdu)];
  const crc = computeModbusCrc16(Uint8Array.from(payload));
  return Uint8Array.from([...payload, crc & 0xff, (crc >>> 8) & 0xff]);
}

export function decodeModbusRtuFrame(frame: Uint8Array): ModbusRtuFrame {
  if (frame.length < 8) throw new Error("Modbus RTU frame too short.");
  const body = frame.subarray(0, frame.length - 2);
  const crcRecv = frame[frame.length - 2]! | (frame[frame.length - 1]! << 8);
  const crcCalc = computeModbusCrc16(body);
  if (crcRecv !== crcCalc) {
    throw new Error(`Modbus RTU CRC mismatch: received 0x${crcRecv.toString(16)}, expected 0x${crcCalc.toString(16)}.`);
  }
  const pdu = decodePdu(body.subarray(1));
  return { slaveId: body[0]!, ...pdu, crc16: crcRecv };
}

export function encodeModbusTcpFrame(transactionId: number, unitId: number, pdu: ModbusPdu): Uint8Array {
  const pduBytes = encodePdu(pdu);
  const length = 1 + pduBytes.length;
  return Uint8Array.from([
    (transactionId >>> 8) & 0xff,
    transactionId & 0xff,
    0,
    0, // Protocol ID = 0
    (length >>> 8) & 0xff,
    length & 0xff,
    unitId & 0xff,
    ...pduBytes,
  ]);
}

export function decodeModbusTcpFrame(frame: Uint8Array): ModbusTcpFrame {
  if (frame.length < 12) throw new Error("Modbus TCP frame too short.");
  const transactionId = (frame[0]! << 8) | frame[1]!;
  const protocolId = (frame[2]! << 8) | frame[3]!;
  const unitId = frame[6]!;
  const pdu = decodePdu(frame.subarray(7));
  return { transactionId, protocolId, unitId, ...pdu };
}

export function parseModbusRegisterMap(jsonOrCsv: string): ModbusRegisterMap {
  const trimmed = jsonOrCsv.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as ModbusRegisterMap;
  }
  const lines = trimmed
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const registers: ModbusRegisterEntry[] = [];
  for (const line of lines) {
    if (line.startsWith("#") || line.toLowerCase().startsWith("name,")) continue;
    const cols = line.split(",").map((c) => c.trim());
    registers.push({
      name: cols[0] ?? "REG",
      registerType: (cols[1] ?? "holding") as ModbusRegisterEntry["registerType"],
      address: Number(cols[2] ?? 0),
      dataType: (cols[3] ?? "REAL") as TagDataType,
      ...(cols[4] ? { unit: cols[4] } : {}),
      ...(cols[5] ? { scale: Number(cols[5]) } : {}),
    });
  }
  return { deviceName: "ModbusDevice", slaveId: 1, registers };
}

export function modbusMapToUnsTags(
  map: ModbusRegisterMap,
  defaults?: { balancingAuthority?: string; substation?: string; voltageKv?: number },
): ElectricTagDef[] {
  const ba = defaults?.balancingAuthority ?? "PLANT";
  const sub = defaults?.substation ?? map.deviceName;
  return map.registers.map((r) => {
    const bay = r.bay ?? `SLAVE_${map.slaveId}`;
    const ied = r.ied ?? map.deviceName;
    const controllable = r.registerType === "coil" || r.registerType === "holding";
    return {
      tagId: `${map.deviceName}.${r.registerType}.${r.address}`,
      topic: `uns/${ba}/${sub}/${bay}/${ied}/${r.name}`,
      address: {
        balancingAuthority: ba,
        substation: sub,
        voltageKv: defaults?.voltageKv ?? 0.48,
        bay,
        ied,
        lnClass: r.registerType === "coil" || r.registerType === "discrete" ? "GGIO" : "MMXU",
        doName: r.name,
      },
      dataType: r.dataType,
      unit: r.unit ?? "",
      ...(r.scale !== undefined ? { scale: r.scale } : {}),
      ...(r.offset !== undefined ? { offset: r.offset } : {}),
      controllable,
    };
  });
}
