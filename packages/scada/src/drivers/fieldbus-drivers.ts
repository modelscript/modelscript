// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Deterministic OT Fieldbus Drivers (Modbus TCP, Siemens S7, EtherNet/IP)
 * for virtual commissioning, PLC I/O loopback, and factory automation.
 */

import { BaseElectricScadaDriver, type DriverProtocol } from "./driver-spi.js";

export type FieldbusScalarValue = number | boolean | string;

export interface FieldbusWriteAck {
  accepted: boolean;
  protocol: DriverProtocol;
  address: string;
  value: FieldbusScalarValue;
  writtenAtMs: number;
  reason: string;
}

/**
 * Shared base class for fieldbus PLC drivers with connection-gated coil/register writes.
 */
export abstract class FieldbusScadaDriver extends BaseElectricScadaDriver {
  public readonly outputWrites: FieldbusWriteAck[] = [];

  /**
   * Writes an output coil, register, or tag value on the fieldbus when connected.
   * Rejects writes fail-closed when the driver is disconnected.
   */
  public writeOutputCoilOrRegister(
    address: string,
    value: FieldbusScalarValue,
    timestampMs = Date.now(),
  ): FieldbusWriteAck {
    if (!this.health().connected) {
      return {
        accepted: false,
        protocol: this.protocol,
        address,
        value,
        writtenAtMs: timestampMs,
        reason: `${this.protocol} driver is disconnected.`,
      };
    }

    this.ingestFieldSample(address, value, "GOOD", timestampMs);
    const ack: FieldbusWriteAck = {
      accepted: true,
      protocol: this.protocol,
      address,
      value,
      writtenAtMs: timestampMs,
      reason: `${this.protocol} wrote output '${address}'.`,
    };
    this.outputWrites.push(ack);
    return ack;
  }
}

export class ModbusTcpDriver extends FieldbusScadaDriver {
  constructor(endpoint = "modbus://127.0.0.1:502") {
    super("MODBUS_TCP", endpoint);
  }
}

export class SiemensS7Driver extends FieldbusScadaDriver {
  constructor(endpoint = "s7://127.0.0.1:102") {
    super("SIEMENS_S7", endpoint);
  }
}

export class EtherNetIpDriver extends FieldbusScadaDriver {
  constructor(endpoint = "eip://127.0.0.1:44818") {
    super("ETHERNET_IP", endpoint);
  }
}
