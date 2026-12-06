// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Cross-Discipline Engineering Domain Packs:
 *   1. Civil Infrastructure Pack (OpenSees, LandXML, AGS 4.0, gbXML)
 *   2. Low-Power IC & SoC Verification Pack (SystemVerilog, UPF, IP-XACT)
 *   3. Industrial OT & SCADA Pack (OPC UA Nodeset2, Modbus RTU/TCP, Electric UNS)
 */

import { BFO, IOF } from "./bfo_vocabulary.js";
import type { OWL2Axiom, SHACLNodeShape } from "./owl2-types.js";

export const CIVIL_ONT = {
  StructuralNode: "civil:StructuralNode",
  StructuralElement: "civil:StructuralElement",
  TinSurface: "civil:TinSurface",
  HorizontalAlignment: "civil:HorizontalAlignment",
  Borehole: "civil:Borehole",
  BuildingEnvelopeSurface: "civil:BuildingEnvelopeSurface",
  has_fixity: "civil:hasFixity",
  has_material: "civil:hasMaterial",
  has_station_start: "civil:hasStationStart",
  has_u_value: "civil:hasUValue",
} as const;

export const IC_ONT = {
  RtlModule: "eda:RtlModule",
  PowerDomain: "eda:PowerDomain",
  IsolationStrategy: "eda:IsolationStrategy",
  LevelShifter: "eda:LevelShifter",
  RegisterMap: "eda:RegisterMap",
  RegisterField: "eda:RegisterField",
  has_primary_power_net: "eda:hasPrimaryPowerNet",
  has_isolation: "eda:hasIsolation",
  has_bit_offset: "eda:hasBitOffset",
  has_bit_width: "eda:hasBitWidth",
} as const;

export const OT_ONT = {
  OpcUaNode: "scada:OpcUaNode",
  OpcUaVariable: "scada:OpcUaVariable",
  ModbusRegister: "scada:ModbusRegister",
  UnsTag: "scada:UnsTag",
  has_node_id: "scada:hasNodeId",
  has_register_address: "scada:hasRegisterAddress",
  maps_to_uns_topic: "scada:mapsToUnsTopic",
} as const;

export function getCivilInfrastructurePack(): { axioms: OWL2Axiom[]; shaclShapes: SHACLNodeShape[] } {
  const axioms: OWL2Axiom[] = [
    { type: "ClassDeclaration", iri: CIVIL_ONT.StructuralNode, sourceLang: "opensees" },
    { type: "ClassDeclaration", iri: CIVIL_ONT.StructuralElement, sourceLang: "opensees" },
    { type: "ClassDeclaration", iri: CIVIL_ONT.TinSurface, sourceLang: "landxml" },
    { type: "ClassDeclaration", iri: CIVIL_ONT.HorizontalAlignment, sourceLang: "landxml" },
    { type: "ClassDeclaration", iri: CIVIL_ONT.Borehole, sourceLang: "ags" },
    { type: "ClassDeclaration", iri: CIVIL_ONT.BuildingEnvelopeSurface, sourceLang: "gbxml" },
    {
      type: "SubClassOf",
      subClassIri: CIVIL_ONT.StructuralElement,
      superClassIri: IOF.Component,
      sourceLang: "opensees",
    },
    {
      type: "SubClassOf",
      subClassIri: CIVIL_ONT.TinSurface,
      superClassIri: BFO.GenericallyDependentContinuant,
      sourceLang: "landxml",
    },
    { type: "SubClassOf", subClassIri: CIVIL_ONT.Borehole, superClassIri: BFO.Site, sourceLang: "ags" },
    {
      type: "SubClassOf",
      subClassIri: CIVIL_ONT.BuildingEnvelopeSurface,
      superClassIri: IOF.Component,
      sourceLang: "gbxml",
    },
    { type: "DataPropertyDeclaration", iri: CIVIL_ONT.has_material, sourceLang: "opensees" },
    { type: "DataPropertyDeclaration", iri: CIVIL_ONT.has_u_value, sourceLang: "gbxml" },
  ];

  const shaclShapes: SHACLNodeShape[] = [
    {
      targetClass: CIVIL_ONT.StructuralElement,
      propertyShapes: [{ path: CIVIL_ONT.has_material, minCount: 1 }],
    },
    {
      targetClass: CIVIL_ONT.BuildingEnvelopeSurface,
      propertyShapes: [{ path: CIVIL_ONT.has_u_value, minCount: 1, minInclusive: 0.01 }],
    },
  ];

  return { axioms, shaclShapes };
}

export function getLowPowerIcPack(): { axioms: OWL2Axiom[]; shaclShapes: SHACLNodeShape[] } {
  const axioms: OWL2Axiom[] = [
    { type: "ClassDeclaration", iri: IC_ONT.RtlModule, sourceLang: "systemverilog" },
    { type: "ClassDeclaration", iri: IC_ONT.PowerDomain, sourceLang: "upf" },
    { type: "ClassDeclaration", iri: IC_ONT.IsolationStrategy, sourceLang: "upf" },
    { type: "ClassDeclaration", iri: IC_ONT.LevelShifter, sourceLang: "upf" },
    { type: "ClassDeclaration", iri: IC_ONT.RegisterMap, sourceLang: "ipxact" },
    { type: "ClassDeclaration", iri: IC_ONT.RegisterField, sourceLang: "ipxact" },
    { type: "SubClassOf", subClassIri: IC_ONT.RtlModule, superClassIri: IOF.Component, sourceLang: "systemverilog" },
    { type: "SubClassOf", subClassIri: IC_ONT.PowerDomain, superClassIri: BFO.Site, sourceLang: "upf" },
    {
      type: "SubClassOf",
      subClassIri: IC_ONT.RegisterMap,
      superClassIri: BFO.GenericallyDependentContinuant,
      sourceLang: "ipxact",
    },
    { type: "DataPropertyDeclaration", iri: IC_ONT.has_primary_power_net, sourceLang: "upf" },
    { type: "DataPropertyDeclaration", iri: IC_ONT.has_bit_width, sourceLang: "ipxact" },
  ];

  const shaclShapes: SHACLNodeShape[] = [
    {
      targetClass: IC_ONT.PowerDomain,
      propertyShapes: [{ path: IC_ONT.has_primary_power_net, minCount: 1 }],
    },
    {
      targetClass: IC_ONT.RegisterField,
      propertyShapes: [{ path: IC_ONT.has_bit_width, minCount: 1, minInclusive: 1 }],
    },
  ];

  return { axioms, shaclShapes };
}

export function getIndustrialOtPack(): { axioms: OWL2Axiom[]; shaclShapes: SHACLNodeShape[] } {
  const axioms: OWL2Axiom[] = [
    { type: "ClassDeclaration", iri: OT_ONT.OpcUaNode, sourceLang: "opcua" },
    { type: "ClassDeclaration", iri: OT_ONT.OpcUaVariable, sourceLang: "opcua" },
    { type: "ClassDeclaration", iri: OT_ONT.ModbusRegister, sourceLang: "modbus" },
    { type: "ClassDeclaration", iri: OT_ONT.UnsTag, sourceLang: "scada" },
    { type: "SubClassOf", subClassIri: OT_ONT.OpcUaVariable, superClassIri: OT_ONT.OpcUaNode, sourceLang: "opcua" },
    { type: "EquivalentClasses", classIris: [OT_ONT.OpcUaVariable, OT_ONT.UnsTag], sourceLang: "scada" },
    { type: "DataPropertyDeclaration", iri: OT_ONT.has_node_id, sourceLang: "opcua" },
    { type: "DataPropertyDeclaration", iri: OT_ONT.has_register_address, sourceLang: "modbus" },
    { type: "DataPropertyDeclaration", iri: OT_ONT.maps_to_uns_topic, sourceLang: "scada" },
  ];

  const shaclShapes: SHACLNodeShape[] = [
    {
      targetClass: OT_ONT.OpcUaVariable,
      propertyShapes: [{ path: OT_ONT.has_node_id, minCount: 1 }],
    },
    {
      targetClass: OT_ONT.ModbusRegister,
      propertyShapes: [
        { path: OT_ONT.has_register_address, minCount: 1, minInclusive: 0 },
        { path: OT_ONT.maps_to_uns_topic, minCount: 1 },
      ],
    },
  ];

  return { axioms, shaclShapes };
}
