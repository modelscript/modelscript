// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Built-in ISO 21127 CIDOC-CRM v7.1.3 & LRMoo core class and property registry.
 */

export const CIDOC_CRM_NS = "http://www.cidoc-crm.org/cidoc-crm/";
export const LRMOO_NS = "http://iflastandards.info/ns/lrm/lrmoo/";

export interface CrmClassSpec {
  readonly id: string;
  readonly label: string;
  readonly namespace: "crm" | "lrmoo";
  readonly superclasses: readonly string[];
  readonly isPrimitive?: boolean | undefined;
}

export interface CrmPropertySpec {
  readonly id: string;
  readonly label: string;
  readonly namespace: "crm" | "lrmoo";
  readonly domain: string;
  readonly range: string;
  readonly inverseId?: string | undefined;
  readonly superproperties?: readonly string[] | undefined;
}

const CRM_CLASS_LIST: readonly CrmClassSpec[] = [
  { id: "E1_CRM_Entity", label: "CRM Entity", namespace: "crm", superclasses: [] },
  { id: "E2_Temporal_Entity", label: "Temporal Entity", namespace: "crm", superclasses: ["E1_CRM_Entity"] },
  { id: "E3_Condition_State", label: "Condition State", namespace: "crm", superclasses: ["E2_Temporal_Entity"] },
  { id: "E4_Period", label: "Period", namespace: "crm", superclasses: ["E2_Temporal_Entity", "E92_Spacetime_Volume"] },
  { id: "E5_Event", label: "Event", namespace: "crm", superclasses: ["E4_Period"] },
  { id: "E7_Activity", label: "Activity", namespace: "crm", superclasses: ["E5_Event"] },
  { id: "E8_Acquisition", label: "Acquisition", namespace: "crm", superclasses: ["E7_Activity"] },
  { id: "E9_Move", label: "Move", namespace: "crm", superclasses: ["E7_Activity"] },
  { id: "E10_Transfer_of_Custody", label: "Transfer of Custody", namespace: "crm", superclasses: ["E7_Activity"] },
  { id: "E11_Modification", label: "Modification", namespace: "crm", superclasses: ["E7_Activity"] },
  {
    id: "E12_Production",
    label: "Production",
    namespace: "crm",
    superclasses: ["E11_Modification", "E63_Beginning_of_Existence"],
  },
  { id: "E13_Attribute_Assignment", label: "Attribute Assignment", namespace: "crm", superclasses: ["E7_Activity"] },
  {
    id: "E14_Condition_Assessment",
    label: "Condition Assessment",
    namespace: "crm",
    superclasses: ["E13_Attribute_Assignment"],
  },
  {
    id: "E15_Identifier_Assignment",
    label: "Identifier Assignment",
    namespace: "crm",
    superclasses: ["E13_Attribute_Assignment"],
  },
  { id: "E16_Measurement", label: "Measurement", namespace: "crm", superclasses: ["E13_Attribute_Assignment"] },
  { id: "E17_Type_Assignment", label: "Type Assignment", namespace: "crm", superclasses: ["E13_Attribute_Assignment"] },
  {
    id: "E18_Physical_Thing",
    label: "Physical Thing",
    namespace: "crm",
    superclasses: ["E72_Legal_Object", "E92_Spacetime_Volume"],
  },
  { id: "E19_Physical_Object", label: "Physical Object", namespace: "crm", superclasses: ["E18_Physical_Thing"] },
  { id: "E20_Biological_Object", label: "Biological Object", namespace: "crm", superclasses: ["E19_Physical_Object"] },
  { id: "E21_Person", label: "Person", namespace: "crm", superclasses: ["E20_Biological_Object", "E39_Actor"] },
  {
    id: "E22_Human-Made_Object",
    label: "Human-Made Object",
    namespace: "crm",
    superclasses: ["E19_Physical_Object", "E24_Physical_Human-Made_Thing"],
  },
  {
    id: "E24_Physical_Human-Made_Thing",
    label: "Physical Human-Made Thing",
    namespace: "crm",
    superclasses: ["E18_Physical_Thing", "E71_Human-Made_Thing"],
  },
  {
    id: "E25_Human-Made_Feature",
    label: "Human-Made Feature",
    namespace: "crm",
    superclasses: ["E24_Physical_Human-Made_Thing", "E26_Physical_Feature"],
  },
  { id: "E26_Physical_Feature", label: "Physical Feature", namespace: "crm", superclasses: ["E18_Physical_Thing"] },
  { id: "E27_Site", label: "Site", namespace: "crm", superclasses: ["E26_Physical_Feature"] },
  { id: "E28_Conceptual_Object", label: "Conceptual Object", namespace: "crm", superclasses: ["E71_Human-Made_Thing"] },
  {
    id: "E29_Design_or_Procedure",
    label: "Design or Procedure",
    namespace: "crm",
    superclasses: ["E73_Information_Object"],
  },
  { id: "E30_Right", label: "Right", namespace: "crm", superclasses: ["E89_Propositional_Object"] },
  { id: "E31_Document", label: "Document", namespace: "crm", superclasses: ["E73_Information_Object"] },
  { id: "E32_Authority_Document", label: "Authority Document", namespace: "crm", superclasses: ["E31_Document"] },
  {
    id: "E33_Linguistic_Object",
    label: "Linguistic Object",
    namespace: "crm",
    superclasses: ["E73_Information_Object"],
  },
  {
    id: "E34_Inscription",
    label: "Inscription",
    namespace: "crm",
    superclasses: ["E33_Linguistic_Object", "E37_Mark"],
  },
  { id: "E35_Title", label: "Title", namespace: "crm", superclasses: ["E33_Linguistic_Object", "E41_Appellation"] },
  { id: "E36_Visual_Item", label: "Visual Item", namespace: "crm", superclasses: ["E73_Information_Object"] },
  { id: "E37_Mark", label: "Mark", namespace: "crm", superclasses: ["E90_Symbolic_Object"] },
  { id: "E39_Actor", label: "Actor", namespace: "crm", superclasses: ["E77_Persistent_Item"] },
  { id: "E41_Appellation", label: "Appellation", namespace: "crm", superclasses: ["E90_Symbolic_Object"] },
  { id: "E42_Identifier", label: "Identifier", namespace: "crm", superclasses: ["E41_Appellation"] },
  { id: "E52_Time-Span", label: "Time-Span", namespace: "crm", superclasses: ["E1_CRM_Entity"] },
  { id: "E53_Place", label: "Place", namespace: "crm", superclasses: ["E1_CRM_Entity"] },
  { id: "E54_Dimension", label: "Dimension", namespace: "crm", superclasses: ["E1_CRM_Entity"] },
  { id: "E55_Type", label: "Type", namespace: "crm", superclasses: ["E28_Conceptual_Object"] },
  { id: "E56_Language", label: "Language", namespace: "crm", superclasses: ["E55_Type"] },
  { id: "E57_Material", label: "Material", namespace: "crm", superclasses: ["E55_Type"] },
  { id: "E58_Measurement_Unit", label: "Measurement Unit", namespace: "crm", superclasses: ["E55_Type"] },
  { id: "E59_Primitive_Value", label: "Primitive Value", namespace: "crm", superclasses: [], isPrimitive: true },
  { id: "E60_Number", label: "Number", namespace: "crm", superclasses: ["E59_Primitive_Value"], isPrimitive: true },
  {
    id: "E61_Time_Primitive",
    label: "Time Primitive",
    namespace: "crm",
    superclasses: ["E59_Primitive_Value"],
    isPrimitive: true,
  },
  { id: "E62_String", label: "String", namespace: "crm", superclasses: ["E59_Primitive_Value"], isPrimitive: true },
  { id: "E63_Beginning_of_Existence", label: "Beginning of Existence", namespace: "crm", superclasses: ["E5_Event"] },
  { id: "E64_End_of_Existence", label: "End of Existence", namespace: "crm", superclasses: ["E5_Event"] },
  {
    id: "E65_Creation",
    label: "Creation",
    namespace: "crm",
    superclasses: ["E7_Activity", "E63_Beginning_of_Existence"],
  },
  {
    id: "E66_Formation",
    label: "Formation",
    namespace: "crm",
    superclasses: ["E7_Activity", "E63_Beginning_of_Existence"],
  },
  { id: "E67_Birth", label: "Birth", namespace: "crm", superclasses: ["E63_Beginning_of_Existence"] },
  { id: "E68_Dissolution", label: "Dissolution", namespace: "crm", superclasses: ["E64_End_of_Existence"] },
  { id: "E69_Death", label: "Death", namespace: "crm", superclasses: ["E64_End_of_Existence"] },
  { id: "E70_Thing", label: "Thing", namespace: "crm", superclasses: ["E77_Persistent_Item"] },
  { id: "E71_Human-Made_Thing", label: "Human-Made Thing", namespace: "crm", superclasses: ["E70_Thing"] },
  { id: "E72_Legal_Object", label: "Legal Object", namespace: "crm", superclasses: ["E70_Thing"] },
  {
    id: "E73_Information_Object",
    label: "Information Object",
    namespace: "crm",
    superclasses: ["E89_Propositional_Object", "E90_Symbolic_Object"],
  },
  { id: "E74_Group", label: "Group", namespace: "crm", superclasses: ["E39_Actor"] },
  { id: "E77_Persistent_Item", label: "Persistent Item", namespace: "crm", superclasses: ["E1_CRM_Entity"] },
  {
    id: "E78_Curated_Holding",
    label: "Curated Holding",
    namespace: "crm",
    superclasses: ["E24_Physical_Human-Made_Thing"],
  },
  { id: "E79_Part_Addition", label: "Part Addition", namespace: "crm", superclasses: ["E11_Modification"] },
  { id: "E80_Part_Removal", label: "Part Removal", namespace: "crm", superclasses: ["E11_Modification"] },
  {
    id: "E81_Transformation",
    label: "Transformation",
    namespace: "crm",
    superclasses: ["E63_Beginning_of_Existence", "E64_End_of_Existence"],
  },
  {
    id: "E89_Propositional_Object",
    label: "Propositional Object",
    namespace: "crm",
    superclasses: ["E28_Conceptual_Object"],
  },
  {
    id: "E90_Symbolic_Object",
    label: "Symbolic Object",
    namespace: "crm",
    superclasses: ["E28_Conceptual_Object", "E72_Legal_Object"],
  },
  { id: "E92_Spacetime_Volume", label: "Spacetime Volume", namespace: "crm", superclasses: ["E1_CRM_Entity"] },
  { id: "E93_Presence", label: "Presence", namespace: "crm", superclasses: ["E92_Spacetime_Volume"] },
  { id: "E96_Purchase", label: "Purchase", namespace: "crm", superclasses: ["E8_Acquisition"] },
  { id: "E97_Monetary_Amount", label: "Monetary Amount", namespace: "crm", superclasses: ["E54_Dimension"] },
  { id: "E98_Currency", label: "Currency", namespace: "crm", superclasses: ["E58_Measurement_Unit"] },
  // LRMoo classes (IFLA Library Reference Model object-oriented extension of CIDOC-CRM)
  { id: "F1_Work", label: "Work", namespace: "lrmoo", superclasses: ["E89_Propositional_Object"] },
  { id: "F2_Expression", label: "Expression", namespace: "lrmoo", superclasses: ["E73_Information_Object"] },
  { id: "F3_Manifestation", label: "Manifestation", namespace: "lrmoo", superclasses: ["E73_Information_Object"] },
  { id: "F5_Item", label: "Item", namespace: "lrmoo", superclasses: ["E24_Physical_Human-Made_Thing"] },
  { id: "F11_Corporate_Body", label: "Corporate Body", namespace: "lrmoo", superclasses: ["E74_Group"] },
  {
    id: "F12_Nomen",
    label: "Nomen",
    namespace: "lrmoo",
    superclasses: ["E89_Propositional_Object", "E41_Appellation"],
  },
  { id: "F27_Work_Creation", label: "Work Creation", namespace: "lrmoo", superclasses: ["E65_Creation"] },
  { id: "F28_Expression_Creation", label: "Expression Creation", namespace: "lrmoo", superclasses: ["E65_Creation"] },
  {
    id: "F30_Manifestation_Creation",
    label: "Manifestation Creation",
    namespace: "lrmoo",
    superclasses: ["E65_Creation"],
  },
  {
    id: "F32_Item_Production_Event",
    label: "Item Production Event",
    namespace: "lrmoo",
    superclasses: ["E12_Production"],
  },
];

const CRM_PROPERTY_LIST: readonly CrmPropertySpec[] = [
  {
    id: "P1_is_identified_by",
    label: "is identified by",
    namespace: "crm",
    domain: "E1_CRM_Entity",
    range: "E41_Appellation",
    inverseId: "P1i_identifies",
  },
  {
    id: "P2_has_type",
    label: "has type",
    namespace: "crm",
    domain: "E1_CRM_Entity",
    range: "E55_Type",
    inverseId: "P2i_is_type_of",
  },
  { id: "P3_has_note", label: "has note", namespace: "crm", domain: "E1_CRM_Entity", range: "E62_String" },
  {
    id: "P4_has_time-span",
    label: "has time-span",
    namespace: "crm",
    domain: "E2_Temporal_Entity",
    range: "E52_Time-Span",
    inverseId: "P4i_is_time-span_of",
  },
  {
    id: "P7_took_place_at",
    label: "took place at",
    namespace: "crm",
    domain: "E4_Period",
    range: "E53_Place",
    inverseId: "P7i_witnessed",
  },
  {
    id: "P8_took_place_on_or_within",
    label: "took place on or within",
    namespace: "crm",
    domain: "E4_Period",
    range: "E18_Physical_Thing",
    inverseId: "P8i_witnessed",
  },
  {
    id: "P9_consists_of",
    label: "consists of",
    namespace: "crm",
    domain: "E4_Period",
    range: "E4_Period",
    inverseId: "P9i_forms_part_of",
  },
  {
    id: "P10_falls_within",
    label: "falls within",
    namespace: "crm",
    domain: "E4_Period",
    range: "E4_Period",
    inverseId: "P10i_contains",
  },
  {
    id: "P11_had_participant",
    label: "had participant",
    namespace: "crm",
    domain: "E5_Event",
    range: "E39_Actor",
    inverseId: "P11i_participated_in",
    superproperties: ["P12_occurred_in_the_presence_of"],
  },
  {
    id: "P12_occurred_in_the_presence_of",
    label: "occurred in the presence of",
    namespace: "crm",
    domain: "E5_Event",
    range: "E77_Persistent_Item",
    inverseId: "P12i_was_present_at",
  },
  {
    id: "P14_carried_out_by",
    label: "carried out by",
    namespace: "crm",
    domain: "E7_Activity",
    range: "E39_Actor",
    inverseId: "P14i_performed",
    superproperties: ["P11_had_participant"],
  },
  {
    id: "P15_was_influenced_by",
    label: "was influenced by",
    namespace: "crm",
    domain: "E7_Activity",
    range: "E1_CRM_Entity",
    inverseId: "P15i_influenced",
  },
  {
    id: "P16_used_specific_object",
    label: "used specific object",
    namespace: "crm",
    domain: "E7_Activity",
    range: "E70_Thing",
    inverseId: "P16i_was_used_for",
    superproperties: ["P12_occurred_in_the_presence_of", "P15_was_influenced_by"],
  },
  {
    id: "P17_was_motivated_by",
    label: "was motivated by",
    namespace: "crm",
    domain: "E7_Activity",
    range: "E1_CRM_Entity",
    inverseId: "P17i_motivated",
  },
  {
    id: "P19_was_intended_use_of",
    label: "was intended use of",
    namespace: "crm",
    domain: "E7_Activity",
    range: "E71_Human-Made_Thing",
  },
  {
    id: "P20_had_specific_purpose",
    label: "had specific purpose",
    namespace: "crm",
    domain: "E7_Activity",
    range: "E5_Event",
  },
  {
    id: "P22_transferred_title_to",
    label: "transferred title to",
    namespace: "crm",
    domain: "E8_Acquisition",
    range: "E39_Actor",
    superproperties: ["P14_carried_out_by"],
  },
  {
    id: "P23_transferred_title_from",
    label: "transferred title from",
    namespace: "crm",
    domain: "E8_Acquisition",
    range: "E39_Actor",
    superproperties: ["P14_carried_out_by"],
  },
  {
    id: "P24_transferred_title_of",
    label: "transferred title of",
    namespace: "crm",
    domain: "E8_Acquisition",
    range: "E18_Physical_Thing",
  },
  { id: "P25_moved", label: "moved", namespace: "crm", domain: "E9_Move", range: "E19_Physical_Object" },
  { id: "P26_moved_to", label: "moved to", namespace: "crm", domain: "E9_Move", range: "E53_Place" },
  { id: "P27_moved_from", label: "moved from", namespace: "crm", domain: "E9_Move", range: "E53_Place" },
  {
    id: "P31_has_modified",
    label: "has modified",
    namespace: "crm",
    domain: "E11_Modification",
    range: "E18_Physical_Thing",
  },
  {
    id: "P32_used_general_technique",
    label: "used general technique",
    namespace: "crm",
    domain: "E7_Activity",
    range: "E55_Type",
  },
  {
    id: "P33_used_specific_technique",
    label: "used specific technique",
    namespace: "crm",
    domain: "E7_Activity",
    range: "E29_Design_or_Procedure",
  },
  { id: "P43_has_dimension", label: "has dimension", namespace: "crm", domain: "E70_Thing", range: "E54_Dimension" },
  {
    id: "P45_consists_of",
    label: "consists of",
    namespace: "crm",
    domain: "E18_Physical_Thing",
    range: "E57_Material",
  },
  {
    id: "P46_is_composed_of",
    label: "is composed of",
    namespace: "crm",
    domain: "E18_Physical_Thing",
    range: "E18_Physical_Thing",
  },
  {
    id: "P48_has_preferred_identifier",
    label: "has preferred identifier",
    namespace: "crm",
    domain: "E1_CRM_Entity",
    range: "E42_Identifier",
    superproperties: ["P1_is_identified_by"],
  },
  {
    id: "P49_has_former_or_current_keeper",
    label: "has former or current keeper",
    namespace: "crm",
    domain: "E18_Physical_Thing",
    range: "E39_Actor",
  },
  {
    id: "P50_has_current_keeper",
    label: "has current keeper",
    namespace: "crm",
    domain: "E18_Physical_Thing",
    range: "E39_Actor",
    superproperties: ["P49_has_former_or_current_keeper"],
  },
  {
    id: "P51_has_former_or_current_owner",
    label: "has former or current owner",
    namespace: "crm",
    domain: "E18_Physical_Thing",
    range: "E39_Actor",
  },
  {
    id: "P52_has_current_owner",
    label: "has current owner",
    namespace: "crm",
    domain: "E18_Physical_Thing",
    range: "E39_Actor",
    superproperties: ["P51_has_former_or_current_owner"],
  },
  {
    id: "P53_has_former_or_current_location",
    label: "has former or current location",
    namespace: "crm",
    domain: "E18_Physical_Thing",
    range: "E53_Place",
  },
  {
    id: "P55_has_current_location",
    label: "has current location",
    namespace: "crm",
    domain: "E19_Physical_Object",
    range: "E53_Place",
    superproperties: ["P53_has_former_or_current_location"],
  },
  {
    id: "P62_depicts",
    label: "depicts",
    namespace: "crm",
    domain: "E24_Physical_Human-Made_Thing",
    range: "E1_CRM_Entity",
  },
  {
    id: "P65_shows_visual_item",
    label: "shows visual item",
    namespace: "crm",
    domain: "E24_Physical_Human-Made_Thing",
    range: "E36_Visual_Item",
  },
  {
    id: "P67_refers_to",
    label: "refers to",
    namespace: "crm",
    domain: "E89_Propositional_Object",
    range: "E1_CRM_Entity",
  },
  {
    id: "P70_documents",
    label: "documents",
    namespace: "crm",
    domain: "E31_Document",
    range: "E1_CRM_Entity",
    superproperties: ["P67_refers_to"],
  },
  {
    id: "P72_has_language",
    label: "has language",
    namespace: "crm",
    domain: "E33_Linguistic_Object",
    range: "E56_Language",
  },
  { id: "P89_falls_within", label: "falls within", namespace: "crm", domain: "E53_Place", range: "E53_Place" },
  { id: "P90_has_value", label: "has value", namespace: "crm", domain: "E54_Dimension", range: "E60_Number" },
  { id: "P91_has_unit", label: "has unit", namespace: "crm", domain: "E54_Dimension", range: "E58_Measurement_Unit" },
  {
    id: "P92_brought_into_existence",
    label: "brought into existence",
    namespace: "crm",
    domain: "E63_Beginning_of_Existence",
    range: "E77_Persistent_Item",
    inverseId: "P92i_was_brought_into_existence_by",
  },
  {
    id: "P93_took_out_of_existence",
    label: "took out of existence",
    namespace: "crm",
    domain: "E64_End_of_Existence",
    range: "E77_Persistent_Item",
    inverseId: "P93i_was_taken_out_of_existence_by",
  },
  {
    id: "P94_has_created",
    label: "has created",
    namespace: "crm",
    domain: "E65_Creation",
    range: "E28_Conceptual_Object",
    superproperties: ["P92_brought_into_existence"],
  },
  {
    id: "P98_brought_into_life",
    label: "brought into life",
    namespace: "crm",
    domain: "E67_Birth",
    range: "E21_Person",
    inverseId: "P98i_was_born",
    superproperties: ["P92_brought_into_existence"],
  },
  {
    id: "P100_was_death_of",
    label: "was death of",
    namespace: "crm",
    domain: "E69_Death",
    range: "E21_Person",
    inverseId: "P100i_died_in",
    superproperties: ["P93_took_out_of_existence"],
  },
  {
    id: "P102_has_title",
    label: "has title",
    namespace: "crm",
    domain: "E71_Human-Made_Thing",
    range: "E35_Title",
    superproperties: ["P1_is_identified_by"],
  },
  {
    id: "P107_has_current_or_former_member",
    label: "has current or former member",
    namespace: "crm",
    domain: "E74_Group",
    range: "E39_Actor",
  },
  {
    id: "P108_has_produced",
    label: "has produced",
    namespace: "crm",
    domain: "E12_Production",
    range: "E24_Physical_Human-Made_Thing",
    inverseId: "P108i_was_produced_by",
    superproperties: ["P31_has_modified", "P92_brought_into_existence"],
  },
  {
    id: "P129_is_about",
    label: "is about",
    namespace: "crm",
    domain: "E89_Propositional_Object",
    range: "E1_CRM_Entity",
    superproperties: ["P67_refers_to"],
  },
  {
    id: "P138_represents",
    label: "represents",
    namespace: "crm",
    domain: "E36_Visual_Item",
    range: "E1_CRM_Entity",
    superproperties: ["P67_refers_to"],
  },
  {
    id: "P148_has_component",
    label: "has component",
    namespace: "crm",
    domain: "E89_Propositional_Object",
    range: "E89_Propositional_Object",
  },
  // LRMoo properties
  {
    id: "R3_is_realised_in",
    label: "is realised in",
    namespace: "lrmoo",
    domain: "F1_Work",
    range: "F2_Expression",
    inverseId: "R3i_realises",
  },
  {
    id: "R4_embodies",
    label: "embodies",
    namespace: "lrmoo",
    domain: "F3_Manifestation",
    range: "F2_Expression",
    inverseId: "R4i_is_embodied_in",
  },
  {
    id: "R7_exemplifies",
    label: "exemplifies",
    namespace: "lrmoo",
    domain: "F5_Item",
    range: "F3_Manifestation",
    inverseId: "R7i_is_exemplified_by",
  },
  {
    id: "R16_initiated",
    label: "initiated",
    namespace: "lrmoo",
    domain: "F27_Work_Creation",
    range: "F1_Work",
    superproperties: ["P94_has_created"],
  },
  {
    id: "R17_created",
    label: "created",
    namespace: "lrmoo",
    domain: "F28_Expression_Creation",
    range: "F2_Expression",
    superproperties: ["P94_has_created"],
  },
  {
    id: "R24_created",
    label: "created",
    namespace: "lrmoo",
    domain: "F30_Manifestation_Creation",
    range: "F3_Manifestation",
    superproperties: ["P94_has_created"],
  },
  {
    id: "R28_produced",
    label: "produced",
    namespace: "lrmoo",
    domain: "F32_Item_Production_Event",
    range: "F5_Item",
    superproperties: ["P108_has_produced"],
  },
];

export const CRM_CLASSES: ReadonlyMap<string, CrmClassSpec> = new Map(CRM_CLASS_LIST.map((c) => [c.id, c]));

export const CRM_PROPERTIES: ReadonlyMap<string, CrmPropertySpec> = new Map(CRM_PROPERTY_LIST.map((p) => [p.id, p]));

const KNOWN_CRM_PREFIXES = new Set(["crm", "cidoc", "lrm", "lrmoo"]);

/**
 * Normalizes a class or property reference (bare ID, `crm:E21_Person`, `lrmoo:F1_Work`,
 * or full CIDOC-CRM / LRMoo IRI) to its canonical registry ID when applicable.
 */
export function normalizeCrmIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    const inner = trimmed.slice(1, -1);
    if (inner.startsWith(CIDOC_CRM_NS)) {
      return inner.slice(CIDOC_CRM_NS.length);
    }
    if (inner.startsWith(LRMOO_NS)) {
      return inner.slice(LRMOO_NS.length);
    }
    return trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const pfx = trimmed.slice(0, colonIdx);
    const local = trimmed.slice(colonIdx + 1);
    if (KNOWN_CRM_PREFIXES.has(pfx)) {
      return local;
    }
  }
  return trimmed;
}

/** Looks up a CIDOC-CRM or LRMoo class specification by bare name, QName, or IRI. */
export function lookupCrmClass(name: string): CrmClassSpec | undefined {
  return CRM_CLASSES.get(normalizeCrmIdentifier(name));
}

/** Looks up a CIDOC-CRM or LRMoo property specification by bare name, QName, or IRI. */
export function lookupCrmProperty(name: string): CrmPropertySpec | undefined {
  return CRM_PROPERTIES.get(normalizeCrmIdentifier(name));
}

/**
 * Returns true if `subClass` is equal to or a transitive subclass of `superClass`.
 */
export function isCrmSubclassOf(subClass: string, superClass: string): boolean {
  const subNorm = normalizeCrmIdentifier(subClass);
  const supNorm = normalizeCrmIdentifier(superClass);
  if (subNorm === supNorm) return true;
  if (!CRM_CLASSES.has(subNorm) || !CRM_CLASSES.has(supNorm)) return false;

  const visited = new Set<string>([subNorm]);
  const queue: string[] = [subNorm];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const spec = CRM_CLASSES.get(cur);
    if (!spec) continue;
    for (const parent of spec.superclasses) {
      if (parent === supNorm) return true;
      if (!visited.has(parent)) {
        visited.add(parent);
        queue.push(parent);
      }
    }
  }
  return false;
}
