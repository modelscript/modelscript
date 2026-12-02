// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Projection from Vector CAN / CAN-FD DBC to AUTOSAR Classic ARXML (`I-SIGNAL-I-PDU` / `I-SIGNAL`).
 */

import type { DbcDocument } from "../types.js";

export interface DbcAutosarProjectionOptions {
  packageName?: string | undefined;
  schemaVersion?: "4.4" | "4.5" | "R22-11" | undefined;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Converts a parsed `DbcDocument` into an AUTOSAR ARXML communication matrix containing
 * `<CAN-FRAME>`, `<I-SIGNAL-I-PDU>`, `<I-SIGNAL>`, and `<COMPU-METHOD>` definitions.
 */
export function dbcToAutosarArxml(doc: DbcDocument, options?: DbcAutosarProjectionOptions): string {
  const pkgName = escapeXml(options?.packageName ?? "CanCommunication");
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<AUTOSAR xmlns="http://autosar.org/schema/r4.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`,
    `  <AR-PACKAGES>`,
    `    <AR-PACKAGE>`,
    `      <SHORT-NAME>${pkgName}</SHORT-NAME>`,
    `      <ELEMENTS>`,
  ];

  // Emit I-SIGNAL elements and COMPU-METHODs
  for (const msg of doc.messages) {
    for (const sig of msg.signals) {
      const sigShort = escapeXml(`${msg.name}_${sig.name}`);
      const compuShort = escapeXml(`CM_${msg.name}_${sig.name}`);
      const baseType = sig.isSigned ? "SINT32" : "UINT32";

      lines.push(`        <COMPU-METHOD>`);
      lines.push(`          <SHORT-NAME>${compuShort}</SHORT-NAME>`);
      lines.push(`          <CATEGORY>LINEAR</CATEGORY>`);
      lines.push(`          <COMPU-INTERNAL-TO-PHYS>`);
      lines.push(`            <COMPU-SCALES>`);
      lines.push(`              <COMPU-SCALE>`);
      lines.push(`                <LOWER-LIMIT>${sig.min}</LOWER-LIMIT>`);
      lines.push(`                <UPPER-LIMIT>${sig.max}</UPPER-LIMIT>`);
      lines.push(`                <COMPU-RATIONAL-COEFFS>`);
      lines.push(`                  <COMPU-NUMERATOR>`);
      lines.push(`                    <V>${sig.offset}</V>`);
      lines.push(`                    <V>${sig.factor}</V>`);
      lines.push(`                  </COMPU-NUMERATOR>`);
      lines.push(`                  <COMPU-DENOMINATOR>`);
      lines.push(`                    <V>1</V>`);
      lines.push(`                  </COMPU-DENOMINATOR>`);
      lines.push(`                </COMPU-RATIONAL-COEFFS>`);
      lines.push(`              </COMPU-SCALE>`);
      lines.push(`            </COMPU-SCALES>`);
      lines.push(`          </COMPU-INTERNAL-TO-PHYS>`);
      lines.push(`        </COMPU-METHOD>`);

      lines.push(`        <I-SIGNAL>`);
      lines.push(`          <SHORT-NAME>${sigShort}</SHORT-NAME>`);
      lines.push(`          <LENGTH>${sig.bitLength}</LENGTH>`);
      lines.push(`          <NETWORK-REPRESENTATION-PROPS>`);
      lines.push(`            <SW-DATA-DEF-PROPS-VARIANTS>`);
      lines.push(`              <SW-DATA-DEF-PROPS-CONDITIONAL>`);
      lines.push(
        `                <BASE-TYPE-REF DEST="SW-BASE-TYPE">/AUTOSAR_Platform/BaseTypes/${baseType}</BASE-TYPE-REF>`,
      );
      lines.push(`                <COMPU-METHOD-REF DEST="COMPU-METHOD">/${pkgName}/${compuShort}</COMPU-METHOD-REF>`);
      lines.push(`              </SW-DATA-DEF-PROPS-CONDITIONAL>`);
      lines.push(`            </SW-DATA-DEF-PROPS-VARIANTS>`);
      lines.push(`          </NETWORK-REPRESENTATION-PROPS>`);
      if (sig.unit) {
        lines.push(
          `          <ADMIN-DATA><SDGS><SDG GID="Unit"><SD>${escapeXml(sig.unit)}</SD></SDG></SDGS></ADMIN-DATA>`,
        );
      }
      lines.push(`        </I-SIGNAL>`);
    }
  }

  // Emit I-SIGNAL-I-PDU and CAN-FRAME elements
  for (const msg of doc.messages) {
    const pduShort = escapeXml(`PDU_${msg.name}`);
    const frameShort = escapeXml(msg.name);

    lines.push(`        <I-SIGNAL-I-PDU>`);
    lines.push(`          <SHORT-NAME>${pduShort}</SHORT-NAME>`);
    lines.push(`          <LENGTH>${msg.dlc * 8}</LENGTH>`);
    lines.push(`          <I-SIGNAL-TO-PDU-MAPPINGS>`);
    for (const sig of msg.signals) {
      const sigShort = escapeXml(`${msg.name}_${sig.name}`);
      const mapShort = escapeXml(`MAP_${msg.name}_${sig.name}`);
      const byteOrder = sig.byteOrder === "motorola" ? "MOST-SIGNIFICANT-BYTE-FIRST" : "MOST-SIGNIFICANT-BYTE-LAST";
      lines.push(`            <I-SIGNAL-TO-I-PDU-MAPPING>`);
      lines.push(`              <SHORT-NAME>${mapShort}</SHORT-NAME>`);
      lines.push(`              <I-SIGNAL-REF DEST="I-SIGNAL">/${pkgName}/${sigShort}</I-SIGNAL-REF>`);
      lines.push(`              <PACKING-BYTE-ORDER>${byteOrder}</PACKING-BYTE-ORDER>`);
      lines.push(`              <START-POSITION>${sig.startBit}</START-POSITION>`);
      lines.push(`            </I-SIGNAL-TO-I-PDU-MAPPING>`);
    }
    lines.push(`          </I-SIGNAL-TO-PDU-MAPPINGS>`);
    lines.push(`        </I-SIGNAL-I-PDU>`);

    lines.push(`        <CAN-FRAME>`);
    lines.push(`          <SHORT-NAME>${frameShort}</SHORT-NAME>`);
    lines.push(`          <FRAME-LENGTH>${msg.dlc}</FRAME-LENGTH>`);
    lines.push(`          <PDU-TO-FRAME-MAPPINGS>`);
    lines.push(`            <PDU-TO-FRAME-MAPPING>`);
    lines.push(`              <SHORT-NAME>MAP_${frameShort}</SHORT-NAME>`);
    lines.push(`              <PDU-REF DEST="I-SIGNAL-I-PDU">/${pkgName}/${pduShort}</PDU-REF>`);
    lines.push(`              <START-POSITION>0</START-POSITION>`);
    lines.push(`            </PDU-TO-FRAME-MAPPING>`);
    lines.push(`          </PDU-TO-FRAME-MAPPINGS>`);
    lines.push(
      `          <ADMIN-DATA><SDGS><SDG GID="CAN"><SD GID="ID">${msg.id}</SD><SD GID="EXTENDED">${msg.isExtended}</SD></SDG></SDGS></ADMIN-DATA>`,
    );
    lines.push(`        </CAN-FRAME>`);
  }

  lines.push(`      </ELEMENTS>`);
  lines.push(`    </AR-PACKAGE>`);
  lines.push(`  </AR-PACKAGES>`);
  lines.push(`</AUTOSAR>`);
  return lines.join("\n") + "\n";
}
