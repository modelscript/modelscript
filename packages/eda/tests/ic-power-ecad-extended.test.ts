// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyzeSwitchingConverter,
  auditIpXactRegisters,
  parseAltiumAsciiNetlist,
  parseEagleSchNetlist,
  parseIpXact,
  parsePlecsNetlist,
  parseSystemC,
  parseVhdlAms,
  serializeIpXact,
} from "../src/index.js";

describe("Extended Electrical, IC, Mixed-Signal & Power Electronics Formats", () => {
  it("parses, serializes, and audits IP-XACT (IEEE 1685) register maps", () => {
    const xml = `<?xml version="1.0"?>
    <ipxact:component>
      <ipxact:vendor>modelscript</ipxact:vendor>
      <ipxact:library>soc</ipxact:library>
      <ipxact:name>uart</ipxact:name>
      <ipxact:version>1.0</ipxact:version>
      <ipxact:memoryMaps><ipxact:memoryMap><ipxact:addressBlock>
        <ipxact:register>
          <ipxact:name>CTRL</ipxact:name>
          <ipxact:addressOffset>0x00</ipxact:addressOffset>
          <ipxact:size>32</ipxact:size>
          <ipxact:field><ipxact:name>EN</ipxact:name><ipxact:bitOffset>0</ipxact:bitOffset><ipxact:bitWidth>1</ipxact:bitWidth></ipxact:field>
          <ipxact:field><ipxact:name>MODE</ipxact:name><ipxact:bitOffset>0</ipxact:bitOffset><ipxact:bitWidth>2</ipxact:bitWidth></ipxact:field>
        </ipxact:register>
      </ipxact:addressBlock></ipxact:memoryMap></ipxact:memoryMaps>
    </ipxact:component>`;

    const comp = parseIpXact(xml);
    assert.equal(comp.name, "uart");
    const audit = auditIpXactRegisters(comp);
    assert.equal(audit.valid, false);
    assert.ok(audit.issues.some((i) => i.code === "IPXACT_OVERLAPPING_BITS"));

    comp.registers[0]!.fields[1]!.bitOffset = 1;
    const rt = parseIpXact(serializeIpXact(comp));
    assert.equal(auditIpXactRegisters(rt).valid, true);
  });

  it("extracts SystemC (IEEE 1666) modules/TLM sockets and VHDL-AMS (IEEE 1076.1) equations", () => {
    const sc = parseSystemC(`
      SC_MODULE(DmaEngine) {
        sc_in<bool> clk;
        sc_out<uint32_t> irq;
        tlm_utils::simple_initiator_socket<DmaEngine> bus_init;
        SC_CTOR(DmaEngine) {
          SC_METHOD(on_clk);
          SC_THREAD(run_dma);
        }
      };
    `);
    assert.equal(sc.length, 1);
    assert.equal(sc[0]!.ports.length, 2);
    assert.equal(sc[0]!.tlmSockets[0]!.kind, "initiator");
    assert.equal(sc[0]!.processes.length, 2);

    const vams = parseVhdlAms(`
      entity resistor is
        port (terminal p, n : electrical);
      end entity resistor;
      architecture beh of resistor is
        quantity v across i through p to n;
      begin
        v == i * 1000.0;
      end architecture beh;
    `);
    assert.equal(vams.entityName, "resistor");
    assert.equal(vams.terminals.length, 2);
    assert.equal(vams.quantities[0]!.across, "v");
    assert.equal(vams.simultaneousEquations[0], "v == i * 1000.0");
  });

  it("imports Eagle XML & Altium ASCII netlists and analyzes PLECS buck/boost converters", () => {
    const eagle = parseEagleSchNetlist(`
      <eagle><drawing><schematic>
        <parts><part name="R1" deviceset="R0603" /><part name="C1" deviceset="C0603" /></parts>
        <nets><net name="VCC"><segment><pinref part="R1" pin="1" /><pinref part="C1" pin="1" /></segment></net></nets>
      </schematic></drawing></eagle>
    `);
    assert.equal(eagle.components.length, 2);
    assert.equal(eagle.nets[0]!.pins.length, 2);

    const altium = parseAltiumAsciiNetlist(`
      [
      U1
      QFN16
      ]
      (
      CLK
      U1-3
      )
    `);
    assert.equal(altium.components[0]!.name, "U1");
    assert.equal(altium.nets[0]!.id, "CLK");

    const plecs = parsePlecsNetlist(`
      <Schematic>
        <Component Name="L1" Type="Inductor"><Parameter Name="L" Value="100e-6" /></Component>
        <Connection SrcComponent="Vin" DstComponent="L1" />
      </Schematic>
    `);
    assert.equal(plecs.components[0]!.params["L"], "100e-6");

    const buck = analyzeSwitchingConverter({
      topology: "buck",
      vinV: 24,
      dutyCycle: 0.5,
      switchingFreqHz: 100e3,
      inductanceH: 100e-6,
      capacitanceF: 47e-6,
      loadResistanceOhm: 6,
    });
    assert.ok(Math.abs(buck.voutV - 12) < 1e-9);
    assert.equal(buck.mode, "CCM");
  });
});
