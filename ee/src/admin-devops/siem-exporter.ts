// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

/**
 * ModelScript Enterprise Edition — SIEM Audit Exporter.
 *
 * Formats Enterprise audit events for offline/intranet ingestion by:
 * - Splunk HEC / File Monitor (`jsonl`)
 * - Microsoft Sentinel / Micro Focus ArcSight (`cef` — Common Event Format v0)
 * - IBM QRadar / RFC 5424 Syslog Collectors (`syslog`)
 */

export interface SiemAuditEvent {
  timestamp: string;
  eventId: string;
  category: string;
  action: string;
  severity: "info" | "warn" | "critical";
  actor: string;
  orgId?: string | undefined;
  sourceIp?: string | undefined;
  resource?: string | undefined;
  outcome: "allow" | "deny" | "error";
  metadata?: Record<string, unknown> | undefined;
}

export type SiemFormat = "jsonl" | "cef" | "syslog";

const CEF_VENDOR = "ModelScript";
const CEF_PRODUCT = "EnterpriseAppliance";
const CEF_VERSION = "0.1.0";

function stripControlNewlines(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function escapeCefHeaderField(value: string): string {
  return stripControlNewlines(value).replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

function escapeCefExtensionValue(value: string): string {
  return stripControlNewlines(value).replace(/\\/g, "\\\\").replace(/=/g, "\\=");
}

function escapeSyslogSdValue(value: string): string {
  return stripControlNewlines(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\]/g, "\\]");
}

function sanitizeSyslogToken(value: string, fallback = "-"): string {
  const cleaned = stripControlNewlines(value).replace(/\s+/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 128) : fallback;
}

function mapCefSeverity(severity: SiemAuditEvent["severity"]): number {
  switch (severity) {
    case "critical":
      return 9;
    case "warn":
      return 6;
    case "info":
    default:
      return 3;
  }
}

function mapSyslogPriority(severity: SiemAuditEvent["severity"]): number {
  // RFC 5424 facility 13 (log audit): 13 * 8 = 104
  const facilityOffset = 13 * 8;
  switch (severity) {
    case "critical":
      return facilityOffset + 2; // Critical (106)
    case "warn":
      return facilityOffset + 4; // Warning (108)
    case "info":
    default:
      return facilityOffset + 6; // Informational (110)
  }
}

function normalizeIsoTimestamp(timestamp: string): string {
  const parsed = Date.parse(timestamp);
  if (Number.isNaN(parsed)) {
    return sanitizeSyslogToken(timestamp, "-");
  }
  return new Date(parsed).toISOString();
}

function formatJsonlRecord(event: SiemAuditEvent): string {
  return JSON.stringify({
    timestamp: event.timestamp,
    eventId: event.eventId,
    category: event.category,
    action: event.action,
    severity: event.severity,
    actor: event.actor,
    ...(event.orgId !== undefined ? { orgId: event.orgId } : {}),
    ...(event.sourceIp !== undefined ? { sourceIp: event.sourceIp } : {}),
    ...(event.resource !== undefined ? { resource: event.resource } : {}),
    outcome: event.outcome,
    ...(event.metadata !== undefined ? { metadata: event.metadata } : {}),
    vendor: CEF_VENDOR,
    product: CEF_PRODUCT,
    version: CEF_VERSION,
  });
}

function formatCefRecord(event: SiemAuditEvent): string {
  const signatureId = escapeCefHeaderField(`${event.category}:${event.action}`);
  const name = escapeCefHeaderField(`${event.category} ${event.action}`);
  const cefSeverity = mapCefSeverity(event.severity);

  const extParts: string[] = [];
  const parsedMs = Date.parse(event.timestamp);
  extParts.push(`rt=${Number.isNaN(parsedMs) ? escapeCefExtensionValue(event.timestamp) : String(parsedMs)}`);
  extParts.push(`externalId=${escapeCefExtensionValue(event.eventId)}`);
  extParts.push(`cat=${escapeCefExtensionValue(event.category)}`);
  extParts.push(`act=${escapeCefExtensionValue(event.action)}`);
  extParts.push(`suser=${escapeCefExtensionValue(event.actor)}`);
  extParts.push(`outcome=${escapeCefExtensionValue(event.outcome)}`);

  if (event.sourceIp !== undefined) {
    extParts.push(`src=${escapeCefExtensionValue(event.sourceIp)}`);
  }
  if (event.orgId !== undefined) {
    extParts.push(`cs1Label=orgId`, `cs1=${escapeCefExtensionValue(event.orgId)}`);
  }
  if (event.resource !== undefined) {
    extParts.push(`cs2Label=resource`, `cs2=${escapeCefExtensionValue(event.resource)}`);
  }
  if (event.metadata !== undefined) {
    extParts.push(`cs3Label=metadata`, `cs3=${escapeCefExtensionValue(JSON.stringify(event.metadata))}`);
  }

  return `CEF:0|${CEF_VENDOR}|${CEF_PRODUCT}|${CEF_VERSION}|${signatureId}|${name}|${cefSeverity}|${extParts.join(" ")}`;
}

function formatSyslogRecord(event: SiemAuditEvent): string {
  const pri = mapSyslogPriority(event.severity);
  const isoTs = normalizeIsoTimestamp(event.timestamp);
  const hostname = "modelscript-appliance";
  const appName = "modelscript-ee";
  const procId = "-";
  const msgId = sanitizeSyslogToken(event.eventId);

  const sdParams: string[] = [
    `eventId="${escapeSyslogSdValue(event.eventId)}"`,
    `category="${escapeSyslogSdValue(event.category)}"`,
    `action="${escapeSyslogSdValue(event.action)}"`,
    `severity="${escapeSyslogSdValue(event.severity)}"`,
    `actor="${escapeSyslogSdValue(event.actor)}"`,
    `outcome="${escapeSyslogSdValue(event.outcome)}"`,
  ];
  if (event.orgId !== undefined) {
    sdParams.push(`orgId="${escapeSyslogSdValue(event.orgId)}"`);
  }
  if (event.sourceIp !== undefined) {
    sdParams.push(`sourceIp="${escapeSyslogSdValue(event.sourceIp)}"`);
  }
  if (event.resource !== undefined) {
    sdParams.push(`resource="${escapeSyslogSdValue(event.resource)}"`);
  }
  if (event.metadata !== undefined) {
    sdParams.push(`metadata="${escapeSyslogSdValue(JSON.stringify(event.metadata))}"`);
  }

  const structuredData = `[msx@55555 ${sdParams.join(" ")}]`;
  const msgParts = [
    `category=${stripControlNewlines(event.category)}`,
    `action=${stripControlNewlines(event.action)}`,
    `actor=${stripControlNewlines(event.actor)}`,
    `outcome=${stripControlNewlines(event.outcome)}`,
    ...(event.resource !== undefined ? [`resource=${stripControlNewlines(event.resource)}`] : []),
  ];

  return `<${pri}>1 ${isoTs} ${hostname} ${appName} ${procId} ${msgId} ${structuredData} ${msgParts.join(" ")}`;
}

/**
 * Formats a single Enterprise audit event into the target SIEM wire format (`jsonl`, `cef`, or `syslog`).
 */
export function formatSiemAuditRecord(event: SiemAuditEvent, format: SiemFormat): string {
  switch (format) {
    case "jsonl":
      return formatJsonlRecord(event);
    case "cef":
      return formatCefRecord(event);
    case "syslog":
      return formatSyslogRecord(event);
    default: {
      const exhaustive: never = format;
      throw new Error(`Unsupported SIEM export format: ${String(exhaustive)}`);
    }
  }
}

/**
 * Exports a batch of Enterprise audit events as newline-delimited SIEM records.
 */
export function exportSiemAuditBatch(events: readonly SiemAuditEvent[], format: SiemFormat): string {
  if (events.length === 0) return "";
  return events.map((event) => formatSiemAuditRecord(event, format)).join("\n");
}
