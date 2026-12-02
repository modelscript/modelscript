// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sidecar Exporters for Brownfield SCADA Integration:
 *   1. OPC UA NodeSet2 XML Information Model
 *   2. Inductive Automation Ignition 8.x UDT / Tag Provider JSON
 *   3. Eclipse Tahu Sparkplug B NBIRTH/DBIRTH Metric Payload
 */

import type { ElectricTagDef } from "../types.js";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function mapOpcUaDataType(dt: ElectricTagDef["dataType"]): string {
  switch (dt) {
    case "BOOL":
      return "Boolean";
    case "INT":
      return "Int32";
    case "STRING":
      return "String";
    default:
      return "Double";
  }
}

/**
 * Exports compiled Electric UNS tags into an OPC UA NodeSet2 XML document.
 */
export function exportOpcUaNodeSet2Xml(
  tags: readonly ElectricTagDef[],
  namespaceUri = "urn:modelscript:scada:electric",
): string {
  const nowIso = new Date().toISOString();
  const lines: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<UANodeSet xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="http://opcfoundation.org/UA/2011/03/UANodeSet.xsd">`,
    `  <NamespaceUris>`,
    `    <Uri>${escapeXml(namespaceUri)}</Uri>`,
    `  </NamespaceUris>`,
    `  <Models>`,
    `    <Model ModelUri="${escapeXml(namespaceUri)}" Version="1.0.0" PublicationDate="${nowIso}" />`,
    `  </Models>`,
    `  <UAObject NodeId="ns=1;s=ElectricSubstationUNS" BrowseName="1:ElectricSubstationUNS">`,
    `    <DisplayName>ElectricSubstationUNS</DisplayName>`,
    `    <References>`,
    `      <Reference ReferenceType="HasTypeDefinition">i=61</Reference>`,
    `      <Reference ReferenceType="Organizes" IsForward="false">i=85</Reference>`,
    `    </References>`,
    `  </UAObject>`,
  ];

  for (const tag of tags) {
    const nodeId = tag.opcUaNodeId ?? `ns=1;s=${tag.tagId}`;
    const dataType = mapOpcUaDataType(tag.dataType);
    const accessLevel = tag.controllable ? "3" : "1";
    lines.push(
      `  <UAVariable NodeId="${escapeXml(nodeId)}" BrowseName="1:${escapeXml(tag.tagId)}" DataType="${dataType}" AccessLevel="${accessLevel}" UserAccessLevel="${accessLevel}">`,
      `    <DisplayName>${escapeXml(tag.tagId)}</DisplayName>`,
      `    <Description>${escapeXml(tag.description ?? `${tag.topic} [${tag.unit}]`)}</Description>`,
      `    <References>`,
      `      <Reference ReferenceType="Organizes" IsForward="false">ns=1;s=ElectricSubstationUNS</Reference>`,
      `      <Reference ReferenceType="HasTypeDefinition">i=63</Reference>`,
      `    </References>`,
      `  </UAVariable>`,
    );
  }

  lines.push(`</UANodeSet>`);
  return lines.join("\n");
}

export interface IgnitionUdtDocument {
  name: string;
  tagType: "Folder";
  tags: Record<string, unknown>[];
}

/**
 * Exports compiled Electric UNS tags into Ignition 8.x Tag Provider JSON.
 */
export function exportIgnitionUdtJson(
  tags: readonly ElectricTagDef[],
  rootFolderName = "ModelScriptElectricUNS",
): IgnitionUdtDocument {
  const bySubstation = new Map<string, Record<string, unknown>[]>();

  for (const tag of tags) {
    const subKey = tag.address.substation;
    let list = bySubstation.get(subKey);
    if (!list) {
      list = [];
      bySubstation.set(subKey, list);
    }

    const ignitionDataType =
      tag.dataType === "BOOL"
        ? "Boolean"
        : tag.dataType === "INT"
          ? "Int4"
          : tag.dataType === "STRING"
            ? "String"
            : "Float8";

    list.push({
      name: `${tag.address.bay}_${tag.address.ied}_${tag.address.lnClass}_${tag.address.doName}`,
      tagType: "AtomicTag",
      dataType: ignitionDataType,
      engUnit: tag.unit,
      documentation: tag.description ?? tag.topic,
      opcItemPath: tag.opcUaNodeId ?? `ns=1;s=${tag.tagId}`,
      deadband: tag.deadbandAbs ?? 0,
      ...(tag.minValue !== undefined ? { engLow: tag.minValue } : {}),
      ...(tag.maxValue !== undefined ? { engHigh: tag.maxValue } : {}),
      customProperties: {
        modelscriptTopic: tag.topic,
        dnp3PointIndex: tag.dnp3PointIndex ?? null,
        iec61850Ref: tag.iec61850Ref ?? null,
      },
    });
  }

  const folders: Record<string, unknown>[] = [];
  for (const [subName, subTags] of bySubstation.entries()) {
    folders.push({
      name: subName,
      tagType: "Folder",
      tags: subTags,
    });
  }

  return {
    name: rootFolderName,
    tagType: "Folder",
    tags: folders,
  };
}

export interface SparkplugBMetric {
  name: string;
  timestamp: number;
  dataType: "Boolean" | "Int32" | "Double" | "String";
  value: number | boolean | string;
  properties?: Record<string, string | number | boolean> | undefined;
}

export interface SparkplugBBirthPayload {
  topic: string;
  timestamp: number;
  seq: number;
  metrics: SparkplugBMetric[];
}

/**
 * Generates an Eclipse Tahu Sparkplug B DBIRTH payload for sidecar or edge gateway publishing.
 */
export function exportSparkplugBBirthPayload(
  groupId: string,
  edgeNodeId: string,
  deviceId: string,
  tags: readonly ElectricTagDef[],
  timestampMs = Date.now(),
): SparkplugBBirthPayload {
  const metrics: SparkplugBMetric[] = tags.map((tag) => ({
    name: tag.topic,
    timestamp: timestampMs,
    dataType:
      tag.dataType === "BOOL"
        ? "Boolean"
        : tag.dataType === "INT"
          ? "Int32"
          : tag.dataType === "STRING"
            ? "String"
            : "Double",
    value: tag.dataType === "BOOL" ? false : tag.dataType === "STRING" ? "" : 0,
    properties: {
      unit: tag.unit,
      controllable: Boolean(tag.controllable),
      ...(tag.iec61850Ref ? { iec61850Ref: tag.iec61850Ref } : {}),
    },
  }));

  return {
    topic: `spBv1.0/${groupId}/DBIRTH/${edgeNodeId}/${deviceId}`,
    timestamp: timestampMs,
    seq: 0,
    metrics,
  };
}
