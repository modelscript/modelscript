// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  nodesetToUnsTags,
  parseOpcUaNodeset,
  resolveBrowsePaths,
  serializeOpcUaNodeset,
  unsTagsToNodeset,
  validateOpcUaNodeset,
  type ElectricTagDef,
} from "../src/index.js";

describe("SCADA OPC UA Nodeset2 XML & Electric UNS Mapping", () => {
  const sampleXml = `<?xml version="1.0" encoding="utf-8"?>
  <UANodeSet xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd" xmlns:uax="http://opcfoundation.org/UA/2008/02/Types.xsd">
    <NamespaceUris>
      <Uri>urn:modelscript:substation</Uri>
    </NamespaceUris>
    <Aliases>
      <Alias Alias="Double">i=11</Alias>
      <Alias Alias="Boolean">i=1</Alias>
      <Alias Alias="Organizes">i=35</Alias>
      <Alias Alias="HasTypeDefinition">i=40</Alias>
      <Alias Alias="HasComponent">i=47</Alias>
    </Aliases>
    <UAObject NodeId="ns=1;s=SubstationA" BrowseName="1:SubstationA" ParentNodeId="i=85">
      <DisplayName>SubstationA</DisplayName>
      <References>
        <Reference ReferenceType="HasTypeDefinition">i=61</Reference>
        <Reference ReferenceType="Organizes" IsForward="false">i=85</Reference>
      </References>
    </UAObject>
    <UAVariable NodeId="ns=1;s=SubstationA.Bus1.Vpu" BrowseName="1:Vpu" ParentNodeId="ns=1;s=SubstationA" DataType="Double" ValueRank="-1" AccessLevel="1">
      <DisplayName>Bus1 Voltage</DisplayName>
      <Description>Per-unit bus voltage</Description>
      <References>
        <Reference ReferenceType="HasTypeDefinition">i=63</Reference>
        <Reference ReferenceType="HasComponent" IsForward="false">ns=1;s=SubstationA</Reference>
      </References>
      <Value><uax:Double>1.02</uax:Double></Value>
    </UAVariable>
    <UAVariable NodeId="ns=1;s=SubstationA.Breaker1.Cmd" BrowseName="1:BreakerCmd" ParentNodeId="ns=1;s=SubstationA" DataType="Boolean" ValueRank="-1" AccessLevel="3">
      <DisplayName>Breaker Command</DisplayName>
      <References>
        <Reference ReferenceType="HasTypeDefinition">i=63</Reference>
        <Reference ReferenceType="HasComponent" IsForward="false">ns=1;s=SubstationA</Reference>
      </References>
      <Value><uax:Boolean>true</uax:Boolean></Value>
    </UAVariable>
  </UANodeSet>`;

  it("parses, validates, resolves browse paths, and serializes OPC UA Nodeset2 XML", () => {
    const ns = parseOpcUaNodeset(sampleXml);
    assert.equal(ns.namespaceUris[0], "urn:modelscript:substation");
    assert.equal(ns.nodes.length, 3);
    assert.equal(ns.nodes[1]!.value, 1.02);
    assert.equal(ns.nodes[2]!.value, true);

    const val = validateOpcUaNodeset(ns);
    assert.equal(val.valid, true);

    const paths = resolveBrowsePaths(ns);
    assert.equal(paths["ns=1;s=SubstationA.Bus1.Vpu"], "/SubstationA/Vpu");

    const rt = parseOpcUaNodeset(serializeOpcUaNodeset(ns));
    assert.equal(rt.nodes.length, 3);
    assert.equal(rt.nodes[1]!.value, 1.02);
  });

  it("detects dangling NodeId references and roundtrips ElectricTagDef <-> OPC UA Nodeset", () => {
    const broken = parseOpcUaNodeset(`
      <UANodeSet>
        <UAObject NodeId="ns=1;s=Orphan" BrowseName="1:Orphan">
          <DisplayName>Orphan</DisplayName>
          <References>
            <Reference ReferenceType="HasComponent">ns=1;s=DoesNotExist</Reference>
          </References>
        </UAObject>
      </UANodeSet>
    `);
    const v = validateOpcUaNodeset(broken);
    assert.equal(v.valid, false);
    assert.ok(v.issues.some((i) => i.code === "OPCUA_DANGLING_REF"));

    const ns = parseOpcUaNodeset(sampleXml);
    const tags = nodesetToUnsTags(ns, { balancingAuthority: "ERCOT", voltageKv: 138 });
    assert.equal(tags.length, 2);
    assert.equal(tags[0]!.dataType, "REAL");
    assert.equal(tags[0]!.controllable, false);
    assert.equal(tags[1]!.dataType, "BOOL");
    assert.equal(tags[1]!.controllable, true);

    const extraTags: ElectricTagDef[] = [
      ...tags,
      {
        tagId: "freq_hz",
        topic: "uns/ERCOT/SubstationA/Bay1/IED1/Freq",
        address: {
          balancingAuthority: "ERCOT",
          substation: "SubstationA",
          voltageKv: 138,
          bay: "Bay1",
          ied: "IED1",
          lnClass: "MMXU",
          doName: "Hz",
        },
        dataType: "REAL",
        unit: "Hz",
        controllable: false,
      },
    ];
    const generatedNs = unsTagsToNodeset(extraTags);
    assert.equal(validateOpcUaNodeset(generatedNs).valid, true);
    assert.equal(generatedNs.nodes.filter((n) => n.nodeClass === "UAVariable").length, 3);
  });
});
