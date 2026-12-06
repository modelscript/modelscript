// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeModbusCrc16,
  decodeModbusRtuFrame,
  decodeModbusTcpFrame,
  encodeModbusRtuFrame,
  encodeModbusTcpFrame,
  modbusMapToUnsTags,
  parseModbusRegisterMap,
} from "../src/index.js";

describe("SCADA Modbus RTU/TCP Codec & Electric UNS Mapping", () => {
  it("encodes and decodes Modbus RTU with CRC-16 and Modbus TCP MBAP frames", () => {
    const rtu = encodeModbusRtuFrame(1, { functionCode: 3, startAddress: 100, quantityOrValue: 4 });
    assert.equal(rtu.length, 8);
    assert.equal(computeModbusCrc16(rtu.subarray(0, 6)), rtu[6]! | (rtu[7]! << 8));
    const decRtu = decodeModbusRtuFrame(rtu);
    assert.equal(decRtu.slaveId, 1);
    assert.equal(decRtu.functionCode, 3);
    assert.equal(decRtu.startAddress, 100);

    // Corrupt CRC detection
    const badRtu = Uint8Array.from(rtu);
    badRtu[7] = (badRtu[7]! ^ 0xff) & 0xff;
    assert.throws(() => decodeModbusRtuFrame(badRtu), /CRC mismatch/);

    const tcp = encodeModbusTcpFrame(42, 3, {
      functionCode: 16,
      startAddress: 40001,
      quantityOrValue: 2,
      values: [1200, 2400],
    });
    const decTcp = decodeModbusTcpFrame(tcp);
    assert.equal(decTcp.transactionId, 42);
    assert.equal(decTcp.unitId, 3);
    assert.deepEqual(decTcp.values, [1200, 2400]);
  });

  it("parses CSV/JSON Modbus register maps and converts to ElectricTagDef", () => {
    const csv = `name,registerType,address,dataType,unit,scale
BusVoltage,holding,40001,REAL,kV,0.1
BreakerStatus,coil,1,BOOL,,
`;
    const map = parseModbusRegisterMap(csv);
    assert.equal(map.registers.length, 2);
    const tags = modbusMapToUnsTags(map, { balancingAuthority: "WECC", substation: "SubB", voltageKv: 69 });
    assert.equal(tags.length, 2);
    assert.equal(tags[0]!.dataType, "REAL");
    assert.equal(tags[0]!.controllable, true);
    assert.equal(tags[1]!.dataType, "BOOL");
    assert.ok(tags[0]!.topic.includes("WECC/SubB"));
  });
});
